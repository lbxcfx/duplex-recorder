"""会议数据归档到阿里云 OSS（install.md §9.1）。

方案 A：录音与流水线仍在本地处理；每场会议经流水线处理后（交付 .ok 或阻断 .blocked），
把原始数据与交付物上传到 OSS 并逐个核对 MD5，归档满 RETENTION_DAYS 天后再删除本地副本。

OSS 目录（每场会议一个前缀）：
    sessions/<sid>/raw/<speaker>/<分片与 .meta.json>   ← data/raw/<sid>/
    sessions/<sid>/ref/<参考轨、掩码与索引>           ← data/ref/<sid>/
    sessions/<sid>/manifest.json                      ← data/manifests/<sid>.json
    sessions/<sid>/qa.json                            ← data/qa/<sid>.json（可缺）
    sessions/<sid>/delivery/<交付相对路径>            ← 交付目录（按 path_mapping 列出的文件）
    sessions/<sid>/pipeline/result.json|stderr.txt    ← 流水线结果
    sessions/<sid>/ARCHIVE.json                       ← 归档索引（最后写入 = 本场归档完成标记）
    consents/<sid>/<音频保存名称>_<签署人姓名>.pdf     ← 数据采集授权书（install.md §9.2）
    system/wal/<YYYY-MM-DD>/<HH>/*.wal.json           ← 会话/账号/预定等状态快照（每小时）

安全约束：
  - 凭证只从环境变量读（systemd EnvironmentFile=/etc/duplex-recorder/oss.env），绝不打印。
  - RAM 策略不含删除权限：本程序只上传/读取，从不删除 OSS 对象。
  - 删除本地副本前：重新 HEAD 核对 OSS 上每个对象的大小与 MD5，并重算本地 MD5 与索引一致；
    任一不符则本场一个文件都不删。

用法（项目根目录，.venv/bin/python）：
    python scripts/oss_archive.py run                 # 定时任务：归档 + 到期清理 + 状态快照
    python scripts/oss_archive.py archive [--only SID]
    python scripts/oss_archive.py backup-pending      # 一次性：把尚未处理完的会议原始数据也先传一份
    python scripts/oss_archive.py cleanup [--retention-days N] [--only SID]
    python scripts/oss_archive.py restore SID --to DIR
    python scripts/oss_archive.py status
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import shutil
import sys
import time
from dataclasses import dataclass
from pathlib import Path

# 复用流水线命名（与交付音频文件名严格一致：{topic}_{speaker_id}_{record_time}）
_ROOT = Path(__file__).resolve().parents[1]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))
from src.pipeline.naming import sanitize, sanitize_topic  # noqa: E402
from contracts import NAMING  # noqa: E402

RETENTION_DAYS = 7
INDEX_NAME = "ARCHIVE.json"
INDEX_VERSION = 1
WAL_FILES = ("sessions.wal.json", "speaker-meta.wal.json", "auth.wal.json", "meetings.wal.json")


# ───────────────────────── 存储适配 ─────────────────────────

class OssBucket:
    """oss2.Bucket 的最小封装（便于单测注入假实现）。"""

    def __init__(self, bucket):
        self._b = bucket

    @classmethod
    def from_env(cls) -> "OssBucket":
        import oss2
        missing = [k for k in ("OSS_ACCESS_KEY_ID", "OSS_ACCESS_KEY_SECRET", "OSS_ENDPOINT", "OSS_BUCKET")
                   if not os.environ.get(k)]
        if missing:
            raise SystemExit(f"缺少环境变量：{', '.join(missing)}（见 /etc/duplex-recorder/oss.env）")
        auth = oss2.Auth(os.environ["OSS_ACCESS_KEY_ID"], os.environ["OSS_ACCESS_KEY_SECRET"])
        endpoint = os.environ["OSS_ENDPOINT"]
        if not endpoint.startswith("http"):
            endpoint = "https://" + endpoint
        return cls(oss2.Bucket(auth, endpoint, os.environ["OSS_BUCKET"]))

    def head(self, key: str) -> tuple[int, str | None] | None:
        """→ (size, md5hex) ；不存在 → None。"""
        import oss2
        try:
            h = self._b.head_object(key)
        except oss2.exceptions.NotFound:
            return None
        md5 = (h.headers.get("x-oss-meta-md5") or "").lower() or None
        if md5 is None and h.etag and "-" not in h.etag:
            md5 = h.etag.strip('"').lower()   # 简单上传的 ETag 即内容 MD5
        return int(h.content_length), md5

    def put_file(self, key: str, path: Path, md5hex: str) -> None:
        b64 = base64.b64encode(bytes.fromhex(md5hex)).decode()
        with open(path, "rb") as f:
            # Content-MD5：OSS 服务端校验，传输损坏直接拒收
            self._b.put_object(key, f, headers={"Content-MD5": b64, "x-oss-meta-md5": md5hex})

    def put_bytes(self, key: str, data: bytes) -> None:
        md5hex = hashlib.md5(data).hexdigest()
        b64 = base64.b64encode(bytes.fromhex(md5hex)).decode()
        self._b.put_object(key, data, headers={"Content-MD5": b64, "x-oss-meta-md5": md5hex})

    def get_bytes(self, key: str) -> bytes:
        return self._b.get_object(key).read()

    def get_to_file(self, key: str, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        self._b.get_object_to_file(key, str(path))


# ───────────────────────── 工具 ─────────────────────────

def md5_file(path: Path) -> str:
    h = hashlib.md5()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


@dataclass
class Paths:
    store: Path       # STORE_ROOT（data/）
    delivery: Path    # 交付目录
    state: Path       # 流水线状态目录
    consents: "Path | None" = None   # 授权书目录（CONSENT_ROOT）

    @classmethod
    def from_args(cls, a) -> "Paths":
        return cls(Path(a.store), Path(a.delivery), Path(a.state),
                   Path(getattr(a, "consents", None) or os.environ.get("CONSENT_ROOT", "/srv/duplex/consents")))


def session_files(p: Paths, sid: str) -> list[tuple[str, Path]]:
    """本场需要归档的 (OSS 相对键, 本地路径)。键相对 sessions/<sid>/。"""
    out: list[tuple[str, Path]] = []
    for sub in ("raw", "ref"):
        root = p.store / sub / sid
        if root.is_dir():
            for f in sorted(root.rglob("*")):
                if f.is_file():
                    out.append((f"{sub}/{f.relative_to(root).as_posix()}", f))
    for name, f in (("manifest.json", p.store / "manifests" / f"{sid}.json"),
                    ("qa.json", p.store / "qa" / f"{sid}.json"),
                    ("pipeline/result.json", p.state / f"{sid}.json"),
                    ("pipeline/stderr.txt", p.state / f"{sid}.err")):
        if f.is_file():
            out.append((name, f))
    mapping = p.delivery / "path_mapping" / f"{sid}.json"
    if mapping.is_file():
        for item in json.loads(mapping.read_text(encoding="utf-8")):
            rel = item.get("relative_path")
            if not rel or ".." in Path(rel).parts:
                continue
            f = p.delivery / rel
            if f.is_file():
                out.append((f"delivery/{rel}", f))
        out.append((f"delivery/path_mapping/{sid}.json", mapping))
    return out


def pipeline_outcome(p: Paths, sid: str) -> str | None:
    if (p.state / f"{sid}.ok").exists():
        return "ok"
    if (p.state / f"{sid}.blocked").exists():
        return "blocked"
    return None


def log(msg: str) -> None:
    print(time.strftime("%Y-%m-%d %H:%M:%S"), msg, flush=True)


# ───────────────────────── 归档 ─────────────────────────

def upload_files(bucket, sid: str, files: list[tuple[str, Path]]) -> tuple[list[dict], int, int]:
    """上传（已存在且 MD5 相同则跳过）→ 返回索引条目、上传数、跳过数。"""
    entries, uploaded, skipped = [], 0, 0
    for rel, f in files:
        key = f"sessions/{sid}/{rel}"
        size, md5 = f.stat().st_size, md5_file(f)
        have = bucket.head(key)
        if have == (size, md5):
            skipped += 1
        else:
            bucket.put_file(key, f, md5)
            uploaded += 1
        entries.append({"key": key, "path": rel, "size": size, "md5": md5})
    return entries, uploaded, skipped


def verify_remote(bucket, entries: list[dict]) -> list[str]:
    bad = []
    for e in entries:
        have = bucket.head(e["key"])
        if have != (e["size"], e["md5"]):
            bad.append(f"{e['key']}: OSS={have} 本地=({e['size']}, {e['md5']})")
    return bad


def archive_session(bucket, p: Paths, sid: str) -> dict:
    outcome = pipeline_outcome(p, sid)
    files = session_files(p, sid)
    entries, up, skip = upload_files(bucket, sid, files)
    bad = verify_remote(bucket, entries)
    if bad:
        raise RuntimeError(f"{sid} 归档核对失败：" + "; ".join(bad[:5]))
    index = {
        "version": INDEX_VERSION, "session_id": sid, "pipeline": outcome,
        "archived_at": time.strftime("%Y-%m-%dT%H:%M:%S%z"), "archived_at_epoch": int(time.time()),
        "file_count": len(entries), "total_bytes": sum(e["size"] for e in entries), "files": entries,
    }
    data = json.dumps(index, ensure_ascii=False, indent=1).encode("utf-8")
    bucket.put_bytes(f"sessions/{sid}/{INDEX_NAME}", data)   # 最后写索引 = 本场完成标记
    (p.state / f"{sid}.archived").write_text(json.dumps(
        {k: index[k] for k in ("archived_at", "archived_at_epoch", "file_count", "total_bytes", "pipeline")}),
        encoding="utf-8")
    return {"sid": sid, "files": len(entries), "uploaded": up, "skipped": skip,
            "bytes": index["total_bytes"], "pipeline": outcome}


def archive_all(bucket, p: Paths, only: str | None = None) -> list[dict]:
    done = []
    for marker in sorted(p.state.glob("*.json")):
        sid = marker.stem
        if only and sid != only:
            continue
        if pipeline_outcome(p, sid) is None or (p.state / f"{sid}.archived").exists():
            continue
        try:
            r = archive_session(bucket, p, sid)
            log(f"已归档 {sid}（流水线 {r['pipeline']}）：{r['files']} 个文件 "
                f"{r['bytes'] / 1e6:.1f}MB，新传 {r['uploaded']}，已存在 {r['skipped']}")
            done.append(r)
        except Exception as e:   # 单场失败不影响其他场；下次重试
            log(f"归档失败 {sid}：{type(e).__name__}: {e}")
    return done


def backup_pending(bucket, p: Paths) -> int:
    """尚未处理完的会议（无 .ok/.blocked）：原始数据先传一份（不写索引、不标记归档，不删本地）。"""
    n = 0
    sids = sorted({d.name for sub in ("raw", "ref") if (p.store / sub).is_dir()
                   for d in (p.store / sub).iterdir() if d.is_dir()})
    for sid in sids:
        if pipeline_outcome(p, sid) is not None:
            continue
        files = [(k, f) for k, f in session_files(p, sid) if k.startswith(("raw/", "ref/", "manifest"))]
        entries, up, skip = upload_files(bucket, sid, files)
        bad = verify_remote(bucket, entries)
        log(f"预备份 {sid}：{len(entries)} 个文件，新传 {up}，已存在 {skip}"
            + (f"，核对失败 {len(bad)}" if bad else "，核对一致"))
        n += 1
    return n


def _track_stems(p: Paths, sid: str, uid: str) -> list[str]:
    """该用户在本场会议对应的交付分轨文件名主干（与 tracks/*.wav 去后缀一致）。

    manifest 未产出（会议尚未 CLOSED）时返回 []，本轮跳过、下轮重试——
    避免先按回退名上传、manifest 出来后再按音频名重复上传，留下孤儿对象。
    """
    mf = p.store / "manifests" / f"{sid}.json"
    if not mf.is_file():
        return []
    try:
        m = json.loads(mf.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []
    base = f"u_{uid}"
    out = []
    for sp in m.get("speakers") or []:
        ident = str(sp.get("identity") or "")
        if ident != base and not ident.startswith(base + "_"):
            continue
        try:
            stem = NAMING["TRACK_PATTERN"].format(
                topic=sanitize_topic(m.get("topic") or sid),
                speaker_id=sanitize(str(sp.get("speaker_id") or "")),
                record_time=sanitize(str(m.get("record_time") or "")),
            )
        except ValueError:
            continue
        out.append(stem[:-4] if stem.endswith(".wav") else stem)
    return out


def backup_consents(bucket, p: Paths) -> dict:
    """授权书 PDF 上传到独立前缀 consents/<sid>/（不与数据集 sessions/ 混放）。

    命名 = 音频保存名称 + 签署人姓名（需求方 2026-12-14）：
      consents/<sid>/{topic}_{speaker_id}_{record_time}_{name}.pdf
    一人多轨（同场多设备）→ 每条分轨同名各存一份；本地原件始终保留（法律凭证）。
    幂等：远端同名同 MD5 跳过；<state>/<sid>.consents.json 记录已传映射，整场一致则不再逐个 HEAD。
    """
    stats = {"files": 0, "uploaded": 0, "skipped": 0, "pending": 0, "sessions": 0}
    if not p.consents or not p.consents.is_dir():
        return stats
    for cdir in sorted(p.consents.iterdir()):
        if not cdir.is_dir():
            continue
        sid = cdir.name
        marker = p.state / f"{sid}.consents.json"
        current: dict[str, str] = {}
        changed = False
        for rec in sorted(cdir.glob("*.json")):
            try:
                record = json.loads(rec.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                continue
            pdf = cdir / f"{record.get('user_id', rec.stem)}.pdf"
            if not pdf.is_file():
                continue
            uid = str(record.get("user_id") or rec.stem)
            try:
                name = sanitize(str((record.get("fields") or {}).get("name") or ""))
            except ValueError:
                name = "name"
            stems = _track_stems(p, sid, uid)
            if not stems:
                stats["pending"] += 1   # manifest 未产出或该用户无分轨：下轮再试
                continue
            size, md5 = pdf.stat().st_size, md5_file(pdf)
            for stem in stems:
                key = f"consents/{sid}/{stem}_{name}.pdf"
                current[key] = md5
                # 以远端为准判幂等（标记文件仅作审计）：标记丢失也不会重复上传
                if bucket.head(key) == (size, md5):
                    stats["skipped"] += 1
                    continue
                bucket.put_file(key, pdf, md5)
                if bucket.head(key) != (size, md5):
                    raise RuntimeError(f"授权书归档核对失败：{key}")
                stats["uploaded"] += 1
                stats["files"] += 1
                changed = True
        if current and (changed or not marker.is_file()):
            marker.write_text(json.dumps(
                {"uploaded": current, "at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}, ensure_ascii=False),
                encoding="utf-8")
        if current:
            stats["sessions"] += 1
    return stats


def backup_wal(bucket, p: Paths) -> int:
    stamp = time.strftime("%Y-%m-%d/%H")
    n = 0
    for name in WAL_FILES:
        f = p.store / name
        if f.is_file():
            bucket.put_file(f"system/wal/{stamp}/{name}", f, md5_file(f))
            n += 1
    return n


# ───────────────────────── 到期清理本地副本 ─────────────────────────

def cleanup(bucket, p: Paths, retention_days: float, only: str | None = None,
            now: float | None = None) -> list[str]:
    now = time.time() if now is None else now
    purged = []
    for mark in sorted(p.state.glob("*.archived")):
        sid = mark.stem
        if only and sid != only:
            continue
        if (p.state / f"{sid}.purged").exists():
            continue
        info = json.loads(mark.read_text(encoding="utf-8"))
        if now - info["archived_at_epoch"] < retention_days * 86400:
            continue
        try:
            index = json.loads(bucket.get_bytes(f"sessions/{sid}/{INDEX_NAME}"))
        except Exception as e:
            log(f"跳过清理 {sid}：读取 OSS 归档索引失败（{type(e).__name__}）")
            continue
        bad = verify_remote(bucket, index["files"])
        local = {rel: f for rel, f in session_files(p, sid)}
        for e in index["files"]:
            f = local.get(e["path"])
            if f is not None and md5_file(f) != e["md5"]:
                bad.append(f"本地 {e['path']} 与归档时不一致")
        extra = sorted(set(local) - {e["path"] for e in index["files"]})
        if extra:
            bad.append(f"本地有未归档文件 {extra[:3]}")
        if bad:
            log(f"跳过清理 {sid}：核对不通过（{'; '.join(bad[:3])}），本地数据保留")
            continue
        # 只删音频与交付物；manifest / qa / 流水线结果（体积小）保留在本地供报表与排查
        for sub in ("raw", "ref"):
            shutil.rmtree(p.store / sub / sid, ignore_errors=True)
        for e in index["files"]:
            if e["path"].startswith("delivery/"):
                (p.delivery / e["path"][len("delivery/"):]).unlink(missing_ok=True)
        for sub in ("tracks", "mix"):
            d = p.delivery / sub / sid
            if d.is_dir() and not any(d.iterdir()):
                d.rmdir()
        (p.state / f"{sid}.purged").write_text(
            json.dumps({"purged_at": time.strftime("%Y-%m-%dT%H:%M:%S%z")}), encoding="utf-8")
        log(f"已删除本地副本 {sid}（OSS 已核对 {len(index['files'])} 个文件）")
        purged.append(sid)
    return purged


# ───────────────────────── 恢复 ─────────────────────────

def restore(bucket, sid: str, to: Path) -> dict:
    """按归档索引下载到 to/（保持 raw/ ref/ delivery/ … 相对结构），逐个核对 MD5。"""
    index = json.loads(bucket.get_bytes(f"sessions/{sid}/{INDEX_NAME}"))
    bad = []
    for e in index["files"]:
        dst = to / e["path"]
        bucket.get_to_file(e["key"], dst)
        if md5_file(dst) != e["md5"]:
            bad.append(e["path"])
    return {"files": len(index["files"]), "bytes": index["total_bytes"], "md5_mismatch": bad}


# ───────────────────────── CLI ─────────────────────────

def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="会议数据归档到阿里云 OSS")
    ap.add_argument("--store", default=os.environ.get("STORE_ROOT", "data"))
    ap.add_argument("--delivery", default="/srv/duplex/delivery")
    ap.add_argument("--state", default="/srv/duplex/pipeline-state")
    ap.add_argument("--consents", default=os.environ.get("CONSENT_ROOT", "/srv/duplex/consents"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("run")
    a1 = sub.add_parser("archive"); a1.add_argument("--only")
    sub.add_parser("backup-pending")
    sub.add_parser("backup-wal")
    sub.add_parser("backup-consents")
    c = sub.add_parser("cleanup")
    c.add_argument("--retention-days", type=float, default=RETENTION_DAYS)
    c.add_argument("--only")
    r = sub.add_parser("restore"); r.add_argument("sid"); r.add_argument("--to", required=True)
    sub.add_parser("status")
    args = ap.parse_args(argv)
    p = Paths.from_args(args)
    bucket = OssBucket.from_env()

    if args.cmd == "run":
        archive_all(bucket, p)
        cleanup(bucket, p, RETENTION_DAYS)
        backup_wal(bucket, p)
        cs = backup_consents(bucket, p)
        if cs["uploaded"] or cs["pending"]:
            log(f"授权书归档：新传 {cs['uploaded']}，已存在 {cs['skipped']}，待 manifest {cs['pending']}")
    elif args.cmd == "archive":
        archive_all(bucket, p, args.only)
    elif args.cmd == "backup-pending":
        backup_pending(bucket, p)
    elif args.cmd == "backup-wal":
        log(f"状态快照：{backup_wal(bucket, p)} 个文件")
    elif args.cmd == "backup-consents":
        cs = backup_consents(bucket, p)
        log(f"授权书归档：{json.dumps(cs, ensure_ascii=False)}")
    elif args.cmd == "cleanup":
        cleanup(bucket, p, args.retention_days, args.only)
    elif args.cmd == "restore":
        res = restore(bucket, args.sid, Path(args.to))
        print(json.dumps(res, ensure_ascii=False))
        return 1 if res["md5_mismatch"] else 0
    elif args.cmd == "status":
        for mark in sorted(p.state.glob("*.json")):
            sid = mark.stem
            st = ("已删本地" if (p.state / f"{sid}.purged").exists()
                  else "已归档" if (p.state / f"{sid}.archived").exists()
                  else "待归档" if pipeline_outcome(p, sid) else "流水线未完成")
            print(sid, pipeline_outcome(p, sid) or "-", st)
    return 0


if __name__ == "__main__":
    sys.exit(main())

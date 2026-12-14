"""OSS 归档（scripts/oss_archive.py）：上传核对、幂等、到期清理的安全条件、恢复。"""
import hashlib
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import oss_archive as oa  # noqa: E402


class FakeBucket:
    """内存 OSS：与 OssBucket 同接口；无删除接口（与 RAM 策略一致）。"""

    def __init__(self):
        self.objects: dict[str, bytes] = {}
        self.puts = 0

    def head(self, key):
        d = self.objects.get(key)
        return None if d is None else (len(d), hashlib.md5(d).hexdigest())

    def put_file(self, key, path, md5hex):
        data = Path(path).read_bytes()
        assert hashlib.md5(data).hexdigest() == md5hex, "Content-MD5 不符应被服务端拒收"
        self.objects[key] = data
        self.puts += 1

    def put_bytes(self, key, data):
        self.objects[key] = data
        self.puts += 1

    def get_bytes(self, key):
        return self.objects[key]

    def get_to_file(self, key, path):
        Path(path).parent.mkdir(parents=True, exist_ok=True)
        Path(path).write_bytes(self.objects[key])


SID = "de_20261214010101_0001"


def make_env(tmp_path, outcome="ok"):
    store, delivery, state = tmp_path / "data", tmp_path / "delivery", tmp_path / "state"
    for d in (store / "raw" / SID / "spk1", store / "ref" / SID, store / "manifests",
              delivery / "tracks" / SID, delivery / "path_mapping", state):
        d.mkdir(parents=True, exist_ok=True)
    (store / "raw" / SID / "spk1" / "seg_1_chunk_0000.pcm").write_bytes(b"\x01" * 4000)
    (store / "raw" / SID / "spk1" / "seg_1_chunk_0000.pcm.meta.json").write_text("{}")
    (store / "ref" / SID / "spk1_p1.pcm").write_bytes(b"\x02" * 3000)
    (store / "manifests" / f"{SID}.json").write_text('{"m":1}')
    (state / f"{SID}.json").write_text('{"ok":true}')
    (state / f"{SID}.err").write_text("")
    (state / f"{SID}.{outcome}").write_text("")
    if outcome == "ok":
        (delivery / "tracks" / SID / "t.wav").write_bytes(b"\x03" * 5000)
        (delivery / "path_mapping" / f"{SID}.json").write_text(json.dumps(
            [{"relative_path": f"tracks/{SID}/t.wav"}]))
    return oa.Paths(store, delivery, state)


def test_archive_uploads_verifies_and_writes_index(tmp_path):
    p, b = make_env(tmp_path), FakeBucket()
    done = oa.archive_all(b, p)
    assert [r["sid"] for r in done] == [SID]
    idx = json.loads(b.objects[f"sessions/{SID}/ARCHIVE.json"])
    paths = sorted(e["path"] for e in idx["files"])
    assert paths == sorted([
        "raw/spk1/seg_1_chunk_0000.pcm", "raw/spk1/seg_1_chunk_0000.pcm.meta.json",
        "ref/spk1_p1.pcm", "manifest.json", "pipeline/result.json", "pipeline/stderr.txt",
        f"delivery/tracks/{SID}/t.wav", f"delivery/path_mapping/{SID}.json"])
    assert idx["pipeline"] == "ok"
    assert (p.state / f"{SID}.archived").exists()
    # 已归档的不重复处理
    assert oa.archive_all(b, p) == []


def test_archive_skips_identical_objects(tmp_path):
    """预备份过的对象（同大小同 MD5）不重传。"""
    p, b = make_env(tmp_path, outcome="blocked"), FakeBucket()
    oa.backup_pending(b, p)            # 有 .blocked → 不算"未完成"，不预备份
    assert b.puts == 0
    (p.state / f"{SID}.blocked").unlink()
    oa.backup_pending(b, p)
    first = b.puts
    assert first >= 3
    (p.state / f"{SID}.blocked").write_text("")
    r = oa.archive_session(b, p, SID)
    assert r["skipped"] == first and r["pipeline"] == "blocked"


def test_archive_detects_remote_mismatch(tmp_path):
    p = make_env(tmp_path)

    class Corrupting(FakeBucket):
        def put_file(self, key, path, md5hex):
            super().put_file(key, path, md5hex)
            if key.endswith(".pcm"):
                self.objects[key] = b"corrupt"

    b = Corrupting()
    assert oa.archive_all(b, p) == []
    assert not (p.state / f"{SID}.archived").exists(), "核对失败不得标记已归档"
    assert f"sessions/{SID}/ARCHIVE.json" not in b.objects


def test_cleanup_respects_retention_and_deletes_only_after_verify(tmp_path):
    p, b = make_env(tmp_path), FakeBucket()
    oa.archive_all(b, p)
    t0 = json.loads((p.state / f"{SID}.archived").read_text())["archived_at_epoch"]
    assert oa.cleanup(b, p, 7, now=t0 + 6 * 86400) == [], "未满 7 天不删"
    assert (p.store / "raw" / SID).exists()
    assert oa.cleanup(b, p, 7, now=t0 + 7 * 86400 + 1) == [SID]
    assert not (p.store / "raw" / SID).exists()
    assert not (p.store / "ref" / SID).exists()
    assert not (p.delivery / "tracks" / SID).exists()
    assert (p.store / "manifests" / f"{SID}.json").exists(), "manifest 保留"
    assert (p.state / f"{SID}.purged").exists()


def test_cleanup_keeps_local_when_remote_missing_or_local_changed(tmp_path):
    p, b = make_env(tmp_path), FakeBucket()
    oa.archive_all(b, p)
    t = json.loads((p.state / f"{SID}.archived").read_text())["archived_at_epoch"] + 30 * 86400
    del b.objects[f"sessions/{SID}/ref/spk1_p1.pcm"]
    assert oa.cleanup(b, p, 7, now=t) == []
    assert (p.store / "ref" / SID / "spk1_p1.pcm").exists()
    # OSS 补齐后，若本地文件被改动过也不删
    oa.upload_files(b, SID, [("ref/spk1_p1.pcm", p.store / "ref" / SID / "spk1_p1.pcm")])
    (p.store / "raw" / SID / "spk1" / "seg_1_chunk_0000.pcm").write_bytes(b"changed")
    assert oa.cleanup(b, p, 7, now=t) == []
    assert (p.store / "raw" / SID).exists()


def test_restore_roundtrip(tmp_path):
    p, b = make_env(tmp_path), FakeBucket()
    oa.archive_all(b, p)
    orig = (p.store / "raw" / SID / "spk1" / "seg_1_chunk_0000.pcm").read_bytes()
    t = json.loads((p.state / f"{SID}.archived").read_text())["archived_at_epoch"] + 8 * 86400
    oa.cleanup(b, p, 7, now=t)
    res = oa.restore(b, SID, tmp_path / "restored")
    assert res["md5_mismatch"] == [] and res["files"] == 8
    assert (tmp_path / "restored" / "raw" / "spk1" / "seg_1_chunk_0000.pcm").read_bytes() == orig


def test_session_files_rejects_path_traversal(tmp_path):
    p = make_env(tmp_path)
    (p.delivery / "path_mapping" / f"{SID}.json").write_text(json.dumps(
        [{"relative_path": "../../etc/passwd"}, {"relative_path": f"tracks/{SID}/t.wav"}]))
    keys = [k for k, _ in oa.session_files(p, SID)]
    assert not any("passwd" in k for k in keys)


def make_consent_env(tmp_path, with_manifest=True):
    store, delivery, state = tmp_path / "data", tmp_path / "delivery", tmp_path / "state"
    (store / "manifests").mkdir(parents=True)
    state.mkdir(parents=True)
    consents = tmp_path / "consents" / SID / "usr_000042"
    consents.mkdir(parents=True)
    (tmp_path / "data/manifests").rmdir()
    (store / "manifests").mkdir(parents=True, exist_ok=True)
    if with_manifest:
        (store / "manifests" / f"{SID}.json").write_text(json.dumps({
            "session_id": SID, "topic": "WebRTC 实测", "record_time": "20261213120405",
            "speakers": [
                {"speaker_id": "spk_000007_abc", "identity": "u_usr_000042_dev1"},
                {"speaker_id": "spk_000008_def", "identity": "u_usr_000099_dev1"},
            ],
        }, ensure_ascii=False), encoding="utf-8")
    rec = tmp_path / "consents" / SID / "usr_000042.json"
    rec.write_text(json.dumps({"user_id": "usr_000042", "fields": {"name": "王小明"}}), encoding="utf-8")
    (tmp_path / "consents" / SID / "usr_000042.pdf").write_bytes(b"%PDF-1.4 consent" * 100)
    return oa.Paths(store, delivery, state, tmp_path / "consents")


def test_backup_consents_命名与幂等(tmp_path):
    p = make_consent_env(tmp_path)
    b = FakeBucket()
    r1 = oa.backup_consents(b, p)
    assert r1["uploaded"] == 1 and r1["sessions"] == 1
    key = f"consents/{SID}/WebRTC_实测_spk_000007_abc_20261213120405_王小明.pdf"
    assert key in b.objects, list(b.objects)
    puts_after = b.puts
    r2 = oa.backup_consents(b, p)
    assert r2["uploaded"] == 0 and r2["skipped"] == 1
    assert b.puts == puts_after, "标记一致时不应重复上传"
    # 标记丢失也能靠 HEAD 幂等
    (p.state / f"{SID}.consents.json").unlink()
    r3 = oa.backup_consents(b, p)
    assert r3["uploaded"] == 0 and r3["skipped"] == 1


def test_backup_consents_manifest未产出则等待(tmp_path):
    p = make_consent_env(tmp_path, with_manifest=False)
    b = FakeBucket()
    r = oa.backup_consents(b, p)
    assert r["pending"] == 1 and r["uploaded"] == 0 and not b.objects
    assert not (p.state / f"{SID}.consents.json").exists()

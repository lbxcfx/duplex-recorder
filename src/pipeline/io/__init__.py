"""M11 io：PCM/WAV/mask 读写、manifest 校验与对象存储抽象。

方案 v3.0 §2.2 / §2.3 / §4.1：
  - PCM16LE mono 原始域文件（raw/ 与 ref/）；
  - loss_mask：uint8，每 20ms 帧一字节，长度 = ceil(sample_count / 960)；
  - manifest 是流水线唯一输入，六条不变量在消费前必须重新断言
    （不信任生产端——文件可能被截断/篡改/传输损坏）。
"""
from __future__ import annotations

import hashlib
import json
import struct
from pathlib import Path
from typing import Any, Protocol

import numpy as np

from contracts import (
    A, RECORDER, SESSION, mask_length, ref_samples_raw, target_samples_16k,
)


class ManifestInvariantError(ValueError):
    """manifest 不变量违反（与 JS 侧 ManifestInvariantError 对齐）。"""

    def __init__(self, msg: str, invariant: str = "unknown"):
        super().__init__(msg)
        self.invariant = invariant


# ─────────────────────────── PCM / WAV / mask ───────────────────────────

def read_pcm16(path: str | Path) -> np.ndarray:
    """读原始 PCM16LE mono → int16 ndarray。字节数必须为偶数。"""
    data = Path(path).read_bytes()
    if len(data) % A["BYTES_PER_SAMPLE"] != 0:
        raise ValueError(f"PCM 字节数必须为偶数：{path} 有 {len(data)} 字节")
    return np.frombuffer(data, dtype="<i2").copy()


def write_pcm16(path: str | Path, samples: np.ndarray) -> None:
    """写 int16 mono 原始 PCM（小端）。"""
    x = np.asarray(samples)
    if x.ndim != 1 or x.dtype != np.int16:
        raise ValueError("write_pcm16 需要一维 int16 数组")
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(x.astype("<i2", copy=False).tobytes())


def wav_header(sample_count: int, sample_rate: int) -> bytes:
    """44 字节标准 RIFF/WAVE 头（PCM s16le mono）。§4.1 头字段严格。"""
    data_size = sample_count * A["BYTES_PER_SAMPLE"]
    byte_rate = sample_rate * A["OUT_CHANNELS"] * A["BYTES_PER_SAMPLE"]
    block_align = A["OUT_CHANNELS"] * A["BYTES_PER_SAMPLE"]
    return (
        b"RIFF" + struct.pack("<I", 36 + data_size) + b"WAVE"
        + b"fmt " + struct.pack("<IHHIIHH", 16, 1, A["OUT_CHANNELS"],
                                sample_rate, byte_rate, block_align, A["OUT_BITS"])
        + b"data" + struct.pack("<I", data_size)
    )


def write_wav16(path: str | Path, samples: np.ndarray, sample_rate: int) -> None:
    """写 16bit PCM WAV（头字段严格：sr/1ch/16bit/dataSize=2N）。"""
    x = np.asarray(samples)
    if x.ndim != 1 or x.dtype != np.int16:
        raise ValueError("write_wav16 需要一维 int16 数组")
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(wav_header(len(x), sample_rate) + x.astype("<i2", copy=False).tobytes())


def read_wav16(path: str | Path) -> tuple[np.ndarray, int]:
    """读 WAV → (int16 samples, sample_rate)。校验头字段（§4.1）。"""
    data = Path(path).read_bytes()
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        raise ValueError(f"非法 WAV 头：{path}")
    fmt_size = struct.unpack_from("<I", data, 16)[0]
    audio_fmt, channels, sr, _byte_rate, _align, bits = struct.unpack_from(
        "<HHIIHH", data, 20)
    if audio_fmt != 1 or channels != A["OUT_CHANNELS"] or bits != A["OUT_BITS"]:
        raise ValueError(f"WAV 必须为 PCM/{A['OUT_CHANNELS']}ch/{A['OUT_BITS']}bit：{path}")
    off = 20 + fmt_size
    while off + 8 <= len(data):
        chunk_id = data[off:off + 4]
        chunk_size = struct.unpack_from("<I", data, off + 4)[0]
        if chunk_id == b"data":
            payload = data[off + 8:off + 8 + chunk_size]
            if len(payload) != chunk_size or chunk_size % 2 != 0:
                raise ValueError(f"WAV data 块长度不符：{path}")
            return np.frombuffer(payload, dtype="<i2").copy(), sr
        off += 8 + chunk_size + (chunk_size % 2)
    raise ValueError(f"WAV 缺少 data 块：{path}")


def read_mask(path: str | Path) -> np.ndarray:
    """读 loss_mask（uint8，每帧一字节）。取值必须 ∈ {0,1,2,3}。"""
    m = np.frombuffer(Path(path).read_bytes(), dtype=np.uint8).copy()
    valid = {RECORDER["MASK_OK"], RECORDER["MASK_LOSS"],
             RECORDER["MASK_PLC"], RECORDER["MASK_RECORDER_GAP"]}
    bad = set(np.unique(m).tolist()) - valid
    if bad:
        raise ValueError(f"loss_mask 含非法取值 {sorted(bad)}：{path}")
    return m


def write_mask(path: str | Path, mask: np.ndarray) -> None:
    m = np.asarray(mask)
    if m.ndim != 1 or m.dtype != np.uint8:
        raise ValueError("write_mask 需要一维 uint8 数组")
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(m.tobytes())


def expand_mask(mask: np.ndarray, sample_count: int) -> np.ndarray:
    """帧级掩码 → 采样级掩码（长度 == sample_count）。§2.3。"""
    if len(mask) != mask_length(sample_count):
        raise ValueError(
            f"mask 长度 {len(mask)} 应为 {mask_length(sample_count)}")
    frame = A["FRAME_SAMPLES_RAW"]
    return np.repeat(mask, frame)[:sample_count]


# ─────────────────────────── manifest ───────────────────────────

def read_manifest(path: str | Path) -> dict:
    with open(path, encoding="utf-8") as f:
        return json.load(f)


def validate_manifest(m: dict) -> None:
    """断言 §2.2 六条不变量（与 JS assertManifestInvariants 同语义）。

    流水线消费前必须调用：宁可在错误前提下拒绝运行，
    也不产出不可复核的交付物。
    """
    problems: list[tuple[str, str]] = []

    # I1: duration == t_end − t0，且 0 < duration ≤ MAX_SEC×1000
    t0, t_end = m.get("t0_mono_ms"), m.get("t_end_mono_ms")
    if t0 is None or t_end is None:
        problems.append(("I1", "t0_mono_ms / t_end_mono_ms 缺失"))
    else:
        d = t_end - t0
        if d != m.get("duration_ms"):
            problems.append(("I1", f"duration_ms={m.get('duration_ms')} 与 t_end−t0={d} 不一致"))
        if d <= 0:
            problems.append(("I1", f"duration_ms 必须为正：{d}"))
        if d > SESSION["MAX_SEC"] * 1000:
            problems.append(("I1", f"duration_ms={d} 超过硬上限 {SESSION['MAX_SEC'] * 1000}"))

    # I2: target_samples_16k == round(D × 16000 / 1000)
    expect_n = target_samples_16k(m.get("duration_ms", 0))
    if m.get("target_samples_16k") != expect_n:
        problems.append(("I2", f"target_samples_16k={m.get('target_samples_16k')} 应为 {expect_n}"))

    expect_ref = ref_samples_raw(m.get("duration_ms", 0))
    for sp in m.get("speakers", []):
        sid = sp.get("speaker_id")
        parts = sp.get("ref_parts", [])
        # I3: 参考轨整场等长
        ref_sum = sum(p["sample_count"] for p in parts)
        if ref_sum != expect_ref:
            problems.append(("I3", f"{sid} 参考轨采样点数之和 {ref_sum} 应为 {expect_ref}"))
        for p in parts:
            if p.get("mask_length") != mask_length(p["sample_count"]):
                problems.append(("I3", f"{sid} part{p['part']} mask_length="
                                       f"{p.get('mask_length')} 应为 {mask_length(p['sample_count'])}"))

        # I4: local_chunks 总长 == recording_segments 总长
        segs = sp.get("recording_segments", [])
        seg_len = sum(s["audio_sample_index_end"] - s["audio_sample_index_start"] for s in segs)
        chunks = sp.get("local_chunks", [])
        chunk_sum = sum(c["sample_count"] for c in chunks)
        if seg_len != chunk_sum:
            problems.append(("I4", f"{sid} 分段总长 {seg_len} 与分片总长 {chunk_sum} 不一致"))

        # I4b（§5.2 B1）：分片采样率必须是 48k。本流水线全部索引/时长换算都基于
        # A.RAW_SAMPLE_RATE，非 48k 源会被静默按 48k 解读（时间轴整体缩放），
        # 因此必须显式拦截，而不是按 48k 硬算后交付失真数据。
        for c in chunks:
            rate = c.get("sample_rate")
            if rate is not None and rate != A["RAW_SAMPLE_RATE"]:
                problems.append((
                    "I4",
                    f"{sid} seg{c['segment_id']} chunk{c['chunk_index']} 采样率 {rate} "
                    f"≠ {A['RAW_SAMPLE_RATE']}（方案 §5.2 B1：须按实测值重采样，"
                    "当前流水线仅支持 48k 源）",
                ))
                break

        # I5: 分片按 (segment_id, chunk_index) 连续无空洞无重叠
        by_seg: dict[int, list[dict]] = {}
        for c in chunks:
            by_seg.setdefault(c["segment_id"], []).append(c)
        for seg_id, cs in by_seg.items():
            cs.sort(key=lambda c: c["chunk_index"])
            for i, c in enumerate(cs):
                if c["chunk_index"] != i:
                    problems.append(("I5", f"{sid} seg{seg_id} chunk_index 不连续："
                                           f"期望 {i}，实际 {c['chunk_index']}"))
                    break
            seg = next((s for s in segs if s["segment_id"] == seg_id), None)
            if seg is None:
                problems.append(("I5", f"{sid} 分片引用了不存在的 segment_id={seg_id}"))
                continue
            cursor = seg["audio_sample_index_start"]
            for c in cs:
                if c["first_sample_index"] != cursor:
                    problems.append(("I5", f"{sid} seg{seg_id} chunk{c['chunk_index']} "
                                           f"first_sample_index={c['first_sample_index']} 应为 {cursor}"))
                    break
                cursor += c["sample_count"]
            if cursor != seg["audio_sample_index_end"]:
                problems.append(("I5", f"{sid} seg{seg_id} 分片末尾 {cursor} "
                                       f"应等于分段末尾 {seg['audio_sample_index_end']}"))

        # I5b: 超时收尾截断段的期望尾段必须 ≥ 实际段尾（expected 字段语义）
        for s in segs:
            exp = s.get("expected_audio_sample_index_end")
            if exp is not None and exp < s["audio_sample_index_end"]:
                problems.append(("I5", f"{sid} seg{s['segment_id']} "
                                       f"expected_audio_sample_index_end={exp} 小于实际段尾"))

        # I6: recording_segments 互不重叠且长度为正
        ordered = sorted(segs, key=lambda s: s["audio_sample_index_start"])
        for i in range(1, len(ordered)):
            if ordered[i]["audio_sample_index_start"] < ordered[i - 1]["audio_sample_index_end"]:
                problems.append(("I6", f"{sid} 分段 {ordered[i-1]['segment_id']} "
                                       f"与 {ordered[i]['segment_id']} 重叠"))
        for s in ordered:
            if s["audio_sample_index_end"] <= s["audio_sample_index_start"]:
                problems.append(("I6", f"{sid} 分段 {s['segment_id']} 长度非正"))

    if problems:
        detail = "\n".join(f"  [{inv}] {msg}" for inv, msg in problems)
        raise ManifestInvariantError(
            f"manifest 不变量违反（{len(problems)} 项）：\n{detail}", problems[0][0])


# ─────────────────────────── 对象存储 ───────────────────────────

class ObjectStore(Protocol):
    """与 JS ObjectStore 接口语义一致（同步版，离线场景无需异步）。"""

    def get(self, key: str) -> bytes: ...
    def has(self, key: str) -> bool: ...
    def list(self, prefix: str) -> list[str]: ...


class FileSystemObjectStore:
    """本地文件系统实现：读取服务端 FileSystemObjectStore 落盘的对象。

    key 中的 `/` 映射为目录分隔；拒绝越界路径。
    put 仅为测试/联调构造输入用；生产流水线只读。
    """

    def __init__(self, root: str | Path):
        self._root = Path(root).resolve()

    def _resolve(self, key: str) -> Path:
        if not key:
            raise ValueError("对象 key 不能为空")
        if "\\" in key:
            raise ValueError(f"对象 key 不允许反斜杠：{key}")
        parts = key.split("/")
        if any(p in ("..", ".", "") for p in parts):
            raise ValueError(f"对象 key 含非法路径段：{key}")
        full = (self._root / key).resolve()
        if not full.is_relative_to(self._root):
            raise ValueError(f"对象 key 越界：{key}")
        return full

    def put(self, key: str, body: bytes, meta: dict[str, str] | None = None) -> None:
        full = self._resolve(key)
        full.parent.mkdir(parents=True, exist_ok=True)
        full.write_bytes(body)
        if meta:
            full.with_name(full.name + ".meta.json").write_text(
                json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8")

    def get(self, key: str) -> bytes:
        return self._resolve(key).read_bytes()

    def has(self, key: str) -> bool:
        return self._resolve(key).is_file()

    def list(self, prefix: str) -> list[str]:
        out: list[str] = []
        if not self._root.is_dir():
            return out
        for p in self._root.rglob("*"):
            if p.is_file() and not p.name.endswith(".meta.json"):
                rel = p.relative_to(self._root).as_posix()
                if rel.startswith(prefix):
                    out.append(rel)
        return sorted(out)


def md5_hex(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def load_ref_track(sp: dict, store: ObjectStore,
                   duration_ms: int) -> tuple[np.ndarray, np.ndarray]:
    """按 manifest 拼出整场参考轨（int16 @48k）与帧级掩码。

    - 逐 part 校验 MD5 与采样点数（防传输损坏，§4.1 精神前移到输入侧）；
    - part 按 t0_offset 落位，整场长度 == round(D×48000/1000)。
    """
    total = ref_samples_raw(duration_ms)
    pcm = np.zeros(total, dtype=np.int16)
    mask = np.full(mask_length(total), RECORDER["MASK_LOSS"], dtype=np.uint8)
    frame = A["FRAME_SAMPLES_RAW"]
    cursor = 0
    for p in sorted(sp.get("ref_parts", []), key=lambda x: x["part"]):
        body = store.get(p["object_key"])
        if md5_hex(body) != p["md5"]:
            raise ValueError(f"参考轨 MD5 不符：{p['object_key']}")
        x = np.frombuffer(body, dtype="<i2")
        if len(x) != p["sample_count"]:
            raise ValueError(f"参考轨采样点数不符：{p['object_key']}")
        mbody = store.get(p["mask_object_key"])
        if "mask_md5" in p and md5_hex(mbody) != p["mask_md5"]:
            raise ValueError(f"参考轨掩码 MD5 不符：{p['mask_object_key']}")
        m = np.frombuffer(mbody, dtype=np.uint8)
        if len(m) != mask_length(p["sample_count"]):
            raise ValueError(f"参考轨掩码长度不符：{p['mask_object_key']}")
        # part 首采样位置以 t0_offset_ms 换算（与写入端同一公式）
        start = round(p["t0_offset_ms"] * A["RAW_SAMPLE_RATE"] / 1000)
        end = start + len(x)
        if start != cursor or end > total:
            raise ValueError(f"参考轨 part{p['part']} 落位非法：[{start},{end})，期望起点 {cursor}")
        pcm[start:end] = x
        f0 = start // frame
        mask[f0:f0 + len(m)] = m
        cursor = end
    if cursor != total:
        raise ValueError(f"参考轨总长 {cursor} 应为 {total}")
    return pcm, mask


def load_local_segments(sp: dict, store: ObjectStore,
                        allow_missing: bool = False) -> list[dict[str, Any]]:
    """按 recording_segments 拼出各开麦段的本地 PCM（含段元信息与覆盖区间）。

    返回 [{segment, samples, coverage}]：
      samples 为该段完整原始域 PCM（int16 @48k，缺块处为 0）；
      coverage 为**实际有分片覆盖**的子区间（段内绝对索引，供热备拼接统计）。
    逐分片校验 MD5 / 采样点数 / first_sample_index 连续性。

    allow_missing=False（默认）：分片缺失即抛错（manifest 已过 I4/I5 时不应发生）。
    allow_missing=True：UPLOADING 超时收尾路径（§3.1）——manifest 已按实际到账
    分片重建，段内允许缺块，交由 M14 热备拼接兜底。
    """
    out: list[dict[str, Any]] = []
    chunks = sp.get("local_chunks", [])
    for seg in sorted(sp.get("recording_segments", []),
                      key=lambda s: s["audio_sample_index_start"]):
        n = seg["audio_sample_index_end"] - seg["audio_sample_index_start"]
        buf = np.zeros(n, dtype=np.int16)
        coverage: list[tuple[int, int]] = []
        cs = sorted((c for c in chunks if c["segment_id"] == seg["segment_id"]),
                    key=lambda c: c["chunk_index"])
        for c in cs:
            body = store.get(c["object_key"])
            if md5_hex(body) != c["md5"]:
                raise ValueError(f"本地分片 MD5 不符：{c['object_key']}")
            x = np.frombuffer(body, dtype="<i2")
            if len(x) != c["sample_count"]:
                raise ValueError(f"本地分片采样点数不符：{c['object_key']}")
            rel = c["first_sample_index"] - seg["audio_sample_index_start"]
            if rel < 0 or rel + len(x) > n:
                raise ValueError(f"本地分片越界：{c['object_key']}")
            if not allow_missing and coverage and rel != coverage[-1][1]:
                raise ValueError(f"本地分片落位非法：{c['object_key']} rel={rel} "
                                 f"期望 {coverage[-1][1]}")
            buf[rel:rel + len(x)] = x
            if coverage and rel == coverage[-1][1]:
                coverage[-1] = (coverage[-1][0], rel + len(x))
            else:
                coverage.append((rel, rel + len(x)))
        if not allow_missing:
            covered = sum(e - s for s, e in coverage)
            if covered != n:
                raise ValueError(f"seg{seg['segment_id']} 分片未覆盖整段：{covered}/{n}")
        out.append({"segment": seg, "samples": buf, "coverage": coverage})
    return out


__all__ = [
    "ManifestInvariantError", "ObjectStore", "FileSystemObjectStore",
    "read_pcm16", "write_pcm16", "write_wav16", "read_wav16", "wav_header",
    "read_mask", "write_mask", "expand_mask",
    "read_manifest", "validate_manifest", "md5_hex",
    "load_ref_track", "load_local_segments",
]

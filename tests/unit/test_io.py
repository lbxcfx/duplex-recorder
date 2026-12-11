"""M11 io 单测：PCM/WAV/mask 读写 + manifest 六条不变量（正例 + 违反例）。

每个不变量至少一条直接对应方案条款的用例（§2.2）。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import (  # noqa: E402
    A, RECORDER, mask_length, raw_samples, ref_samples, target_samples,
)
from src.pipeline.io import (  # noqa: E402
    FileSystemObjectStore, ManifestInvariantError, expand_mask, md5_hex,
    read_mask, read_pcm16, read_wav16, validate_manifest, wav_header,
    write_mask, write_pcm16, write_wav16, load_ref_track, load_local_segments, _load_ref_live,
)

SR = A["RAW_SAMPLE_RATE"]


# ─────────────────────────── 读写往返 ───────────────────────────

def test_pcm16_roundtrip(tmp_path):
    x = np.array([-32768, -1, 0, 1, 32767], dtype=np.int16)
    p = tmp_path / "a.pcm"
    write_pcm16(p, x)
    assert p.stat().st_size == len(x) * 2
    y = read_pcm16(p)
    assert np.array_equal(x, y)


def test_pcm16_odd_bytes_rejected(tmp_path):
    p = tmp_path / "bad.pcm"
    p.write_bytes(b"\x00\x01\x02")
    with pytest.raises(ValueError):
        read_pcm16(p)


def test_wav16_header_strict(tmp_path):
    """§4.1：WAV 头字段 sr/1ch/16bit/dataSize=2N 严格匹配。"""
    x = (np.random.default_rng(7).standard_normal(16000) * 8000).astype(np.int16)
    p = tmp_path / "a.wav"
    write_wav16(p, x, 16000)
    raw = p.read_bytes()
    assert raw[:4] == b"RIFF" and raw[8:12] == b"WAVE"
    h = wav_header(len(x), 16000)
    assert raw[:44] == h
    y, sr = read_wav16(p)
    assert sr == 16000 and np.array_equal(x, y)
    assert len(raw) == 44 + 2 * len(x)


def test_wav16_truncated_rejected(tmp_path):
    x = np.zeros(100, dtype=np.int16)
    p = tmp_path / "cut.wav"
    write_wav16(p, x, 16000)
    p.write_bytes(p.read_bytes()[:-10])
    with pytest.raises(ValueError):
        read_wav16(p)


def test_mask_roundtrip_and_validation(tmp_path):
    """§2.3：四态掩码，长度 = ceil(sampleCount/960)。"""
    m = np.array([0, 1, 2, 3, 0], dtype=np.uint8)
    p = tmp_path / "a.mask"
    write_mask(p, m)
    assert np.array_equal(read_mask(p), m)
    p.write_bytes(bytes([0, 4]))
    with pytest.raises(ValueError):
        read_mask(p)


def test_expand_mask():
    m = np.array([0, 3], dtype=np.uint8)
    s = expand_mask(m, 1000)
    assert len(s) == 1000
    assert np.all(s[:960] == 0) and np.all(s[960:] == 3)
    with pytest.raises(ValueError):
        expand_mask(m, 2000)  # 长度不匹配


# ─────────────────────────── manifest 夹具 ───────────────────────────

def make_manifest(duration_ms=600_000):
    """合法的最小双段单说话人 manifest。"""
    n_ref = ref_samples(duration_ms)
    seg1_len = SR * 100          # 100s
    seg2_len = SR * 100
    return {
        "schema_version": "2.0",
        "session_id": "de_test_0001",
        "topic": "tech_talk",
        "language": "de",
        "record_time": "20261209_180000",
        "t0_mono_ms": 1000,
        "t_end_mono_ms": 1000 + duration_ms,
        "duration_ms": duration_ms,
        "target_samples": target_samples(duration_ms),
        "sample_rate": A["OUT_SAMPLE_RATE"],
        "ref_sample_rate": A["LIVE_SAMPLE_RATE"],
        "anchor_mode": "arrival",
        "speakers": [{
            "speaker_id": "spk01",
            "recording_segments": [
                {"segment_id": 1, "audio_sample_index_start": 0,
                 "audio_sample_index_end": seg1_len},
                {"segment_id": 2, "audio_sample_index_start": seg1_len + SR * 60,
                 "audio_sample_index_end": seg1_len + SR * 60 + seg2_len},
            ],
            "local_chunks": [
                {"segment_id": 1, "chunk_index": 0, "object_key": "raw/s1c0",
                 "sample_rate": SR, "sample_count": seg1_len,
                 "first_sample_index": 0, "md5": "x"},
                {"segment_id": 2, "chunk_index": 0, "object_key": "raw/s2c0",
                 "sample_rate": SR, "sample_count": seg2_len,
                 "first_sample_index": seg1_len + SR * 60, "md5": "x"},
            ],
            "ref_parts": [
                {"part": 1, "object_key": "ref/p1", "mask_object_key": "ref/p1.mask",
                 "sample_rate": A["LIVE_SAMPLE_RATE"], "sample_count": n_ref, "mask_length": mask_length(n_ref),
                 "t0_offset_ms": 0, "md5": "x"},
            ],
        }],
        "recorder": {"leader_identity": "__recorder__leader", "parts": [], "switchovers": []},
    }


def test_manifest_valid():
    assert validate_manifest(make_manifest()) is None


def test_i1_duration_mismatch():
    """§2.2 不变量 1：duration == t_end − t0。"""
    m = make_manifest()
    m["duration_ms"] += 1
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I1"


def test_i1_over_max_session():
    m = make_manifest(duration_ms=2_700_001)
    with pytest.raises(ManifestInvariantError):
        validate_manifest(m)


def test_i2_target_samples():
    """§2.2 不变量 2：N = round(D×48000/1000)（v3.1 交付 48k）。"""
    m = make_manifest()
    m["target_samples"] += 1
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I2"


def test_i3_ref_total_and_mask_length():
    """§2.2 不变量 3：参考轨整场等长 + mask 长度匹配。"""
    m = make_manifest()
    m["speakers"][0]["ref_parts"][0]["sample_count"] -= A["LIVE_FRAME_SAMPLES"]
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I3"
    m = make_manifest()
    m["speakers"][0]["ref_parts"][0]["mask_length"] += 1
    with pytest.raises(ManifestInvariantError):
        validate_manifest(m)


def test_i3_ref_part_must_be_16k():
    """v3.1：参考轨 part 必须声明 16k（旧 48k 参考轨不得被当成 16k 静默读取）。"""
    m = make_manifest()
    m["speakers"][0]["ref_parts"][0]["sample_rate"] = A["RAW_SAMPLE_RATE"]
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I3"


def test_schema_version_1_rejected():
    """v3.1：1.0 manifest（16k 交付、48k 参考轨口径）必须显式拒绝。"""
    m = make_manifest()
    m["schema_version"] = "1.0"
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "schema"


def test_i4_chunk_segment_sum():
    """§2.2 不变量 4：分片总长 == 分段总长。"""
    m = make_manifest()
    m["speakers"][0]["local_chunks"][0]["sample_count"] -= 1
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I4"


def test_i4b_non_48k_chunk_sample_rate():
    """§5.2 B1：非 48k 源必须显式拦截（否则整条时间轴被静默按 48k 缩放）。"""
    m = make_manifest()
    m["speakers"][0]["local_chunks"][0]["sample_rate"] = 44100
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I4"
    assert "44100" in str(ei.value)


def test_i5_chunk_hole():
    """§2.2 不变量 5：分片连续无空洞（first_sample_index 首尾相接）。"""
    m = make_manifest()
    sp = m["speakers"][0]
    big = sp["local_chunks"][0]
    half = big["sample_count"] // 2
    big["sample_count"] = half
    sp["local_chunks"].insert(1, {
        "segment_id": 1, "chunk_index": 1, "object_key": "raw/s1c1",
        "sample_rate": SR, "sample_count": half,
        "first_sample_index": half + 48, "md5": "x",  # 48 采样空洞
    })
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I5"


def test_i6_segments_overlap():
    """§2.2 不变量 6：开麦分段互不重叠。"""
    m = make_manifest()
    sp = m["speakers"][0]
    segs = sp["recording_segments"]
    segs[1]["audio_sample_index_start"] = segs[0]["audio_sample_index_end"] - 10
    # 同步调整 seg2 分片，保证只有 I6 被违反（隔离变量）
    c2 = sp["local_chunks"][1]
    c2["first_sample_index"] = segs[1]["audio_sample_index_start"]
    c2["sample_count"] = segs[1]["audio_sample_index_end"] - c2["first_sample_index"]
    with pytest.raises(ManifestInvariantError) as ei:
        validate_manifest(m)
    assert ei.value.invariant == "I6"


# ─────────────────────────── 对象存储与整场装载 ───────────────────────────

def test_store_path_traversal_rejected(tmp_path):
    store = FileSystemObjectStore(tmp_path)
    for bad in ("../escape", "a/../../b", "a\\b", ""):
        with pytest.raises(ValueError):
            store.get(bad)


def test_load_ref_track_multi_part(tmp_path):
    """跨 part 在 16k 域拼出整场参考轨，再升到 48k；MD5 损坏必须拒绝。"""
    store = FileSystemObjectStore(tmp_path)
    duration_ms = 600_000
    total = ref_samples(duration_ms)
    half = total // 2
    x1 = np.arange(half, dtype=np.int16)
    x2 = np.arange(total - half, dtype=np.int16)
    m1 = np.zeros(mask_length(half), dtype=np.uint8)
    m2 = np.full(mask_length(total - half), RECORDER["MASK_RECORDER_GAP"], dtype=np.uint8)
    store.put("ref/p1.pcm", x1.tobytes())
    store.put("ref/p1.mask", m1.tobytes())
    store.put("ref/p2.pcm", x2.tobytes())
    store.put("ref/p2.mask", m2.tobytes())
    sp = {"ref_parts": [
        {"part": 1, "object_key": "ref/p1.pcm", "mask_object_key": "ref/p1.mask",
         "sample_count": half, "t0_offset_ms": 0, "md5": md5_hex(x1.tobytes())},
        {"part": 2, "object_key": "ref/p2.pcm", "mask_object_key": "ref/p2.mask",
         "sample_count": total - half, "t0_offset_ms": half * 1000 // A["LIVE_SAMPLE_RATE"],
         "md5": md5_hex(x2.tobytes())},
    ]}
    pcm16, mask16 = _load_ref_live(sp, store, duration_ms)
    assert len(pcm16) == total
    assert np.array_equal(pcm16[:half], x1) and np.array_equal(pcm16[half:], x2)
    pcm, mask = load_ref_track(sp, store, duration_ms)
    assert len(pcm) == raw_samples(duration_ms), "升采样到 48k 原始域，整场等长"
    assert pcm.dtype == np.int16
    assert np.array_equal(mask, mask16), "掩码按 20ms 帧，与采样率无关"
    assert mask[0] == 0 and mask[-1] == 3
    # MD5 损坏
    sp["ref_parts"][0]["md5"] = "deadbeef"
    with pytest.raises(ValueError):
        load_ref_track(sp, store, duration_ms)


def test_load_local_segments(tmp_path):
    store = FileSystemObjectStore(tmp_path)
    m = make_manifest()
    sp = m["speakers"][0]
    for c in sp["local_chunks"]:
        x = np.full(c["sample_count"], c["segment_id"], dtype=np.int16)
        store.put(c["object_key"], x.tobytes())
        c["md5"] = md5_hex(x.tobytes())
    segs = load_local_segments(sp, store)
    assert len(segs) == 2
    assert np.all(segs[0]["samples"] == 1) and np.all(segs[1]["samples"] == 2)

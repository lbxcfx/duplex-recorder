"""M19 verify + M20 naming 单测。"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, NAMING, QC  # noqa: E402
from src.pipeline.align import AlignResult  # noqa: E402
from src.pipeline.heal import HealStats  # noqa: E402
from src.pipeline.io import md5_hex, write_wav16  # noqa: E402
from src.pipeline.naming import (  # noqa: E402
    annotation_path, assert_no_pii, meta_path, mix_path, path_mapping,
    sanitize, track_path,
)
from src.pipeline.qc import ProcessingReport, SpectralReport  # noqa: E402
from src.pipeline.verify import (  # noqa: E402
    layer1_equal_length, layer2_alignment, layer3_quality,
)

OUT = A["OUT_SAMPLE_RATE"]


# ─────────────────────────── M19 第一层 ───────────────────────────

def test_layer1_pass(tmp_path):
    n = 16000
    files = {}
    md5s = {}
    for name in ("spk01", "spk02", "mix"):
        p = tmp_path / f"{name}.wav"
        write_wav16(p, np.zeros(n, dtype=np.int16), OUT)
        files[name] = p
        md5s[name] = md5_hex(p.read_bytes())
    rep = layer1_equal_length(files, n, md5s)
    assert rep.ok and rep.checked == 3


def test_layer1_length_mismatch_blocks(tmp_path):
    """§4.1：任一文件采样点数不符 → 整条阻断。"""
    n = 16000
    p1 = tmp_path / "a.wav"
    p2 = tmp_path / "b.wav"
    write_wav16(p1, np.zeros(n, dtype=np.int16), OUT)
    write_wav16(p2, np.zeros(n - 1, dtype=np.int16), OUT)
    rep = layer1_equal_length({"a": p1, "b": p2}, n)
    assert not rep.ok


def test_layer1_md5_mismatch_blocks(tmp_path):
    n = 16000
    p = tmp_path / "a.wav"
    write_wav16(p, np.zeros(n, dtype=np.int16), OUT)
    rep = layer1_equal_length({"a": p}, n, {"a": "deadbeef"})
    assert not rep.ok


# ─────────────────────────── M19 第二层 ───────────────────────────

def _al(method, resid, conf="high"):
    return AlignResult(align_method=method, residual_ms=resid, confidence=conf)


def test_layer2_pass():
    aligns = {"a": _al("xcorr_high", 2.0), "b": _al("xcorr_medium", 3.0, "medium")}
    rep = layer2_alignment(aligns)
    assert rep.ok and rep.p95_residual_ms < 10


def test_layer2_residual_gate():
    """§4.2：可用轨残差 ≥ 5ms → 失败。"""
    rep = layer2_alignment({"a": _al("xcorr_high", 6.0)})
    assert not rep.ok


def test_layer2_unavailable_stats():
    """§4.3 M5：arrival_only 计数；有效说话人未对齐 → 告警计数。"""
    aligns = {
        "a": _al("xcorr_high", 1.0),
        "silent": _al("arrival_only", float("inf"), "unavailable"),
        "bad": _al("xcorr_rejected", 8.0, "low"),
    }
    rep = layer2_alignment(aligns, valid_speakers={"a", "bad"})
    assert rep.ok  # 不可用轨不参与残差门禁
    assert rep.unavailable_alignment_count == 1
    assert rep.valid_speaker_unaligned_count == 1


# ─────────────────────────── M19 第三层 ───────────────────────────

def test_layer3_all_pass():
    rep = layer3_quality(
        crosstalk=-40.0, mix_clipping=0,
        heal_stats={"a": HealStats()}, spectral_reports={"a": SpectralReport()},
        processing_reports={"a": ProcessingReport()})
    assert rep.ok and not rep.warnings


def test_layer3_crosstalk_block():
    rep = layer3_quality(
        crosstalk=-20.0, mix_clipping=0, heal_stats={}, spectral_reports={},
        processing_reports={})
    assert not rep.ok


def test_layer3_heal_block_and_unhealable():
    hs = HealStats(healed_by_ref_ratio=0.4, healed_by_ref_sec=80.0,
                   verdict="block", reason="超硬门槛")
    rep = layer3_quality(crosstalk=-40, mix_clipping=0, heal_stats={"a": hs},
                         spectral_reports={}, processing_reports={})
    assert not rep.ok
    hs2 = HealStats(unhealable_gap_sec=70.0, unhealable_verdict="block")
    rep2 = layer3_quality(crosstalk=-40, mix_clipping=0, heal_stats={"a": hs2},
                          spectral_reports={}, processing_reports={})
    assert not rep2.ok


def test_layer3_uncalibrated_processing_warn_only():
    """§4.3 M4：未标定前疑似被处理只告警不重录。"""
    pr = ProcessingReport(suspected_ns=True, verdict="warn", reasons=["NS"])
    rep = layer3_quality(crosstalk=-40, mix_clipping=0, heal_stats={},
                         spectral_reports={}, processing_reports={"a": pr})
    assert rep.ok
    assert rep.suspected_processing_detected
    assert rep.warnings


def test_layer3_overflow_block():
    rep = layer3_quality(crosstalk=-40, mix_clipping=0, heal_stats={},
                         spectral_reports={}, processing_reports={},
                         buffer_overflow_sec={"a": 61.0})
    assert not rep.ok


# ─────────────────────────── M20 ───────────────────────────

def test_track_path_pattern():
    """§6.3：tracks/{session}/{topic}_{speaker}_{time}.wav。"""
    p = track_path("de_20261209_180000_0001", "tech_talk", "spk01", "20261209_180000")
    assert p == "tracks/de_20261209_180000_0001/tech_talk_spk01_20261209_180000.wav"
    assert mix_path("s1", "t", "20261209_180000") == "mix/s1/t_mix_20261209_180000.wav"
    assert annotation_path("s1", "t", "rt").startswith("annotations/")
    assert meta_path("s1", "t", "rt").endswith("_meta.json")


def test_sanitize_injection():
    assert sanitize("a/b/../c") == "a_b_c"
    with pytest.raises(ValueError):
        sanitize("///")


def test_no_pii_in_paths():
    """L-d：nickname / 性别 / 年龄不得出现在交付路径。"""
    for bad in ("tracks/nickname_zhang.wav", "tracks/real_name_spk.wav",
                "tracks/age_group_18.wav"):
        with pytest.raises(ValueError):
            assert_no_pii(bad)
    assert_no_pii("tracks/tech_talk_spk01_20261209_180000.wav") is None


def test_path_mapping_rows():
    m = {"session_id": "s1", "duration_ms": 600_000}
    files = [
        {"type": "track", "path": "tracks/s1/t_spk01_rt.wav",
         "speaker_id": "spk01", "samples": 9_600_000, "md5": "abc"},
        {"type": "mix", "path": "mix/s1/t_mix_rt.wav", "samples": 9_600_000, "md5": "def"},
    ]
    rows = path_mapping(m, files)
    assert len(rows) == 2
    assert rows[0]["duration_sec"] == 600.0
    assert rows[0]["speaker_id"] == "spk01"
    assert set(rows[0]) == {"session_id", "file_type", "relative_path",
                            "speaker_id", "duration_sec", "sample_count", "md5"}


# ───────────────────────── §3.4.3 ⑥ / §4.3 新增门禁 ─────────────────────────

def test_layer3_online_below_floor_blocks():
    """§3.4.3 ⑥：在线人数跌破 2 人**持续** > 30s → 内部重录（硬阻断）。"""
    from src.pipeline.verify import layer3_quality
    base = dict(crosstalk=-120.0, mix_clipping=0, heal_stats={},
                spectral_reports={}, processing_reports={})
    ok = layer3_quality(**base, online_below_floor_sec=29.9,
                        online_below_floor_streak_sec=29.9)
    assert ok.ok, "未超 30s 不阻断"
    bad = layer3_quality(**base, online_below_floor_sec=30.1,
                         online_below_floor_streak_sec=30.1)
    assert not bad.ok
    assert any("跌破" in p for p in bad.problems)


def test_layer3_online_below_floor_uses_streak_not_total():
    """判据取最长连续段：多次短跌破累计 > 30s 但单次均 ≤ 30s → 不阻断。"""
    from src.pipeline.verify import layer3_quality
    base = dict(crosstalk=-120.0, mix_clipping=0, heal_stats={},
                spectral_reports={}, processing_reports={})
    rep = layer3_quality(**base, online_below_floor_sec=120.0,
                         online_below_floor_streak_sec=20.0)
    assert rep.ok, "累计超限但无单次持续超限 → 不阻断"
    # 旧 manifest 无 streak 字段时回退到累计值
    legacy = layer3_quality(**base, online_below_floor_sec=45.0)
    assert not legacy.ok


def test_layer3_two_speaker_mute_ratio_warns_only():
    """§4.3：2 人场 mute_ratio > 30% 仅告警（不作硬卡点）。"""
    from src.pipeline.verify import layer3_quality
    base = dict(crosstalk=-120.0, mix_clipping=0, heal_stats={},
                spectral_reports={}, processing_reports={})
    rep = layer3_quality(**base, room_mute_ratio=0.45, speaker_count=2)
    assert rep.ok, "mute_ratio 不得硬阻断"
    assert any("mute_ratio" in w for w in rep.warnings)


def test_room_seconds_uses_alignment_when_usable():
    """§3.5 ②：有可用对齐按逆映射换算，不可用按到达锚定。"""
    from src.pipeline.cli import _room_seconds
    from src.pipeline.align import AlignResult

    unusable = AlignResult()
    assert not unusable.usable
    assert _room_seconds(48000, unusable) == 1.0

    usable = AlignResult(offset_samples=4800, drift_ppm=100.0,
                         confidence="high", align_method="xcorr_high")
    assert usable.usable
    got = _room_seconds(48000, usable)
    # 与 timeline.paste_back 同一逆映射：t = (pos + b0) / (1 − drift)
    assert abs(got - (48000 + 4800) / (1 - 100e-6) / 48000) < 1e-9


def test_source_segments_cover_whole_timeline():
    """source_segments 必须覆盖 [0, D]：local / ref / mute 三类首尾相接。"""
    from src.pipeline.cli import _source_segments
    from src.pipeline.align import AlignResult

    seg_items = [{
        "segment": {"segment_id": 1, "audio_sample_index_start": 48000,
                    "audio_sample_index_end": 96000},
        "coverage": [(0, 24000)],          # 段内前半有本地分片 → 48000–72000
    }]
    healable = [(72000, 96000)]            # 段内后半由参考轨补齐 → 72000–96000
    out = _source_segments(seg_items, healable, AlignResult(), 144000)

    assert [(o["source"], o["start"], o["end"]) for o in out] == [
        ("mute", 0.0, 1.0),
        ("local", 1.0, 1.5),
        ("ref", 1.5, 2.0),
        ("mute", 2.0, 3.0),
    ]
    assert out[1]["segment_id"] == 1
    assert "segment_id" not in out[2], "ref 区间不归属任何本地分段"
    # 首尾相接、无空洞
    for a, b in zip(out, out[1:]):
        assert abs(a["end"] - b["start"]) < 1e-6


def test_mute_events_get_room_timeline_start_end():
    """mute_events 补 start/end（房间时间轴），保留三套时间基（附录 A）。"""
    from src.pipeline.cli import _mute_events
    from src.pipeline.align import AlignResult

    events = [{
        "audio_sample_index_start": 48000,
        "audio_sample_index_end": 96000,
        "click_mono_ms_start": 1000.0,
        "click_mono_ms_end": 2000.0,
    }]
    out = _mute_events(events, AlignResult())
    assert out[0]["start"] == 1.0 and out[0]["end"] == 2.0
    assert out[0]["fill"] == "digital_silence"
    assert out[0]["audio_sample_index_start"] == 48000
    assert out[0]["click_mono_ms_start"] == 1000.0

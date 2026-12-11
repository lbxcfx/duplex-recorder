"""流水线正确性与鲁棒性回归（上线前审查发现的缺陷）。

- drift 逆映射方向 + 只补偿一次（贴回后与参考轨在整段尾部对齐）；
- 热备修复段（取自参考轨）按 offset=0 贴回；
- 贴回分块 gather 与整数平移精确等价；
- heal 掩码按全局帧网格落位（seg_start 非 960 倍数）、轨尾钳制；
- crosstalk 有限时延分块实现与整段互相关一致；
- interaction_stats 线性复杂度 + 事件上限；
- 命名：Unicode 主题、多场映射表、临时目录原子提交；
- source_segments 对 None segment_id 排序不再 TypeError。
"""
from __future__ import annotations

import sys
import time
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, RECORDER  # noqa: E402
from src.pipeline.align import AlignResult, estimate_segment  # noqa: E402
from src.pipeline.heal import plan_heal_segment, plan_heal_span  # noqa: E402
from src.pipeline.timeline import paste_back, room_position  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
FRAME = A["FRAME_SAMPLES_RAW"]


def _noise(n, seed=7, amp=9000.0):
    rng = np.random.default_rng(seed)
    w = rng.standard_normal(n + 64)
    k = np.hanning(33)
    k /= k.sum()
    y = np.convolve(w, k, mode="same")[:n]
    return y / np.max(np.abs(y)) * amp


def _warp(content, offset, drift_ppm, n):
    """local[u] = content[u + offset + drift·u]（与 test_align 同一生成约定）。"""
    t = np.arange(n, dtype=np.float64)
    src = t + offset + drift_ppm * 1e-6 * t
    si = np.clip(np.floor(src).astype(np.int64), 0, len(content) - 2)
    fr = src - si
    return content[si] * (1 - fr) + content[si + 1] * fr


def _lag(a, b, radius=200):
    """b 相对 a 的亚采样时延（b[i] ≈ a[i − lag]）。"""
    a = a.astype(np.float64)
    b = b.astype(np.float64)
    n = len(a) - 2 * radius
    core = b[radius:radius + n]
    c = np.array([np.dot(a[radius + k:radius + k + n], core) for k in range(-radius, radius + 1)])
    i = int(np.argmax(c))
    if 0 < i < len(c) - 1:
        y0, y1, y2 = c[i - 1], c[i], c[i + 1]
        frac = 0.5 * (y0 - y2) / (y0 - 2 * y1 + y2)
    else:
        frac = 0.0
    return -(i - radius + frac)


# ─────────────────────────── drift ───────────────────────────

@pytest.mark.parametrize("drift_ppm", [100.0, -80.0])
def test_drift_pasted_track_aligns_with_ref_at_tail(drift_ppm):
    """注入 ±100ppm / 60s：估计 → 贴回后，段尾与参考轨残差 ≤ 2 采样。

    旧实现用 (1 + drift) 做逆映射，误差 ≈ 2·d·u（100ppm·60s 尾部 ≈ 570 采样）。
    """
    n = 60 * SR
    ref = _noise(n + 2 * SR)[:n]
    offset = 960
    local = _warp(ref, offset, drift_ppm, n).astype(np.int16)
    ref_i16 = np.round(ref).astype(np.int16)
    mask = np.zeros((n + FRAME - 1) // FRAME, dtype=np.uint8)
    vad = np.ones(n, dtype=bool)
    al = estimate_segment(local, 0, ref_i16, mask, vad, SR)
    assert al.usable, al
    assert abs(al.drift_ppm - drift_ppm) < 2.0, al

    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": 0,
                       "audio_sample_index_end": n}, "samples": local}
    out = paste_back([seg], [al], n, SR)
    for start in (2 * SR, 30 * SR, n - 3 * SR):
        w = slice(start, start + SR)
        lag = _lag(ref_i16[w], out[w])
        assert abs(lag) <= 2.0, (start, lag)

    # 旧公式（1 + drift）在尾部误差 > 100 采样：证明本用例能抓住方向错误
    wrong = AlignResult(offset_samples=al.offset_samples, drift_ppm=-al.drift_ppm,
                        align_method=al.align_method, confidence=al.confidence)
    bad = paste_back([seg], [wrong], n, SR)
    w = slice(n - 3 * SR, n - 2 * SR)
    assert abs(_lag(ref_i16[w], bad[w])) > 100


def test_room_position_matches_paste_back():
    al = AlignResult(offset_samples=480, drift_ppm=50.0,
                     align_method="xcorr_high", confidence="high")
    n = 20 * SR
    x = np.zeros(n, dtype=np.int16)
    u0 = 19 * SR
    x[u0] = 20000
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": 1000,
                       "audio_sample_index_end": 1000 + n}, "samples": x}
    out = paste_back([seg], [al], 22 * SR, SR)
    assert abs(int(np.argmax(out)) - room_position(1000 + u0, al)) < 1.0


def test_paste_back_none_alignment_is_zero_offset():
    """修复段（参考轨来源）以 None 对齐贴回 = 原位精确拷贝。"""
    x = (np.arange(5000) % 300 - 150).astype(np.int16)
    seg = {"segment": {"segment_id": 1000, "audio_sample_index_start": 7777,
                       "audio_sample_index_end": 12777}, "samples": x}
    out = paste_back([seg], [None], 20000, SR)
    assert np.array_equal(out[7777:12777], x)
    assert not np.any(out[:7777]) and not np.any(out[12777:])


def test_paste_back_blockwise_long_segment_matches_formula():
    """跨多个分块（> 1M 采样）的 drift 贴回与逐点公式一致。"""
    n = 3 * (1 << 20) + 123
    x = (np.sin(np.arange(n) * 0.001) * 10000).astype(np.int16)
    al = AlignResult(offset_samples=-300, drift_ppm=40.0,
                     align_method="xcorr_high", confidence="high")
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": 500,
                       "audio_sample_index_end": 500 + n}, "samples": x}
    total = n + 2000
    out = paste_back([seg], [al], total, SR)
    d = 40e-6
    for t in (1000, 1 << 20, (1 << 20) + 1, 2 * (1 << 20) + 7, n - 10):
        u = t * (1 - d) + 300 - 500
        i0 = int(np.floor(u))
        fr = u - i0
        expect = x[i0] * (1 - fr) + x[i0 + 1] * fr
        assert abs(int(out[t]) - expect) <= 1


# ─────────────────────────── heal ───────────────────────────

def test_plan_heal_segment_non_frame_aligned_start():
    """seg_start 非 960 倍数：可补区间按全局帧网格判定，不再错位。"""
    total_frames = 20
    mask = np.zeros(total_frames, dtype=np.uint8)
    mask[5:7] = RECORDER["MASK_LOSS"]          # 全局帧 5–6 = 采样 [4800, 6720)
    seg_start = 3000                            # 非 960 倍数
    seg_len = 8000
    plan = plan_heal_segment([], seg_start, seg_len, mask, FRAME)
    # 整段都是缺块；不可补部分必须恰为 [4800, 6720)
    assert plan.unhealable == [(4800, 6720)], plan
    assert plan.healable == [(3000, 4800), (6720, 11000)], plan


def test_plan_heal_span_clamped_to_track_end():
    total = 10 * FRAME + 100                   # 末帧不满 960
    mask = np.zeros(11, dtype=np.uint8)
    plan = plan_heal_span([(0, total)], [(0, 5 * FRAME)], mask, FRAME,
                          total_samples=total)
    assert plan.healable == [(5 * FRAME, total)]
    assert max(e for _, e in plan.healable) <= total


# ─────────────────────────── qc / vad ───────────────────────────

def test_crosstalk_blockwise_equals_full_within_lag():
    from scipy.signal import fftconvolve
    from src.pipeline.qc import crosstalk_db
    rng = np.random.default_rng(3)
    sr = 16000
    n = 70 * sr + 17                            # 跨多个 30s 块
    a = rng.standard_normal(n)
    b = rng.standard_normal(n) + 0.2 * np.roll(a, 4000)   # 250ms 泄漏
    got = crosstalk_db(a, b, sr=sr)
    full = fftconvolve(a, b[::-1], mode="full")
    mid = n - 1
    L = sr
    peak = np.max(np.abs(full[mid - L:mid + L + 1])) / np.sqrt(np.dot(a, a) * np.dot(b, b))
    assert abs(got - 20 * np.log10(peak)) < 1e-6


def test_interaction_stats_linear_and_capped():
    """长会大量短语音段：线性复杂度（秒级内完成）+ 事件条数上限。"""
    from src.pipeline.vad import interaction_stats

    class PassThrough:
        def speech_mask(self, x, sr):
            return np.asarray(x) > 0

    sr = 100
    n = 2700 * sr                               # 45min @ 100Hz 掩码
    ids = [f"spk{i:02d}" for i in range(6)]
    rng = np.random.default_rng(0)
    tracks = {}
    for sid in ids:
        m = np.zeros(n, dtype=np.int16)
        pos = int(rng.integers(0, 50))
        while pos < n:
            ln = int(rng.integers(20, 120))
            m[pos:pos + ln] = 1
            pos += ln + int(rng.integers(20, 200))
        tracks[sid] = m
    t0 = time.perf_counter()
    st = interaction_stats(tracks, PassThrough(), sr, {s: 50.0 for s in ids}, "arrival",
                           max_events=500)
    assert time.perf_counter() - t0 < 20.0
    assert len(st.overlaps) <= 500 and len(st.response_delays) <= 500
    assert len(st.interruptions) <= 500
    assert st.interruption_count >= len(st.interruptions)


def test_interaction_stats_matches_bruteforce_small():
    from src.pipeline.vad import _runs, interaction_stats

    class PassThrough:
        def speech_mask(self, x, sr):
            return np.asarray(x) > 0

    sr = 10
    rng = np.random.default_rng(11)
    tracks = {s: (rng.random(3000) < 0.5).astype(np.int16) for s in ("a", "b", "c")}
    # 平滑成段
    for s in tracks:
        tracks[s] = (np.convolve(tracks[s], np.ones(7), "same") > 3).astype(np.int16)
    excl = {"a": [(100, 140)], "b": [(500, 520), (510, 600)]}
    st = interaction_stats(tracks, PassThrough(), sr, {}, "arrival",
                           excluded_boundaries=excl)
    runs = {s: _runs(tracks[s] > 0) for s in tracks}

    def allowed(s, p):
        return not any(a <= p < b for a, b in excl.get(s, []))
    ov = sum(1 for i, a in enumerate(sorted(runs)) for b in sorted(runs)[i + 1:]
             for sa, ea in runs[a] for sb, eb in runs[b] if min(ea, eb) > max(sa, sb))
    assert len(st.overlaps) == ov
    intr = sum(1 for a in runs for b in runs if a != b for sa, ea in runs[a]
               for sb, _ in runs[b]
               if sa < sb < ea and allowed(a, sb) and allowed(b, sb) and ea - sb <= int(0.5 * sr))
    assert st.interruption_count == intr
    resp = 0
    for a in runs:
        for b in runs:
            if a == b:
                continue
            for _, ea in runs[a]:
                if not allowed(a, ea - 1) or not allowed(b, ea):
                    continue
                for sb, _ in runs[b]:
                    if sb >= ea and sb - ea <= int(5.0 * sr):
                        resp += 1
                        break
    assert len(st.response_delays) == resp


def test_energy_vad_chunked_matches_reference():
    from src.pipeline.vad import EnergyVad
    rng = np.random.default_rng(5)
    sr = 48000
    n = 40 * sr + 333                           # 跨块 + 末帧不满
    x = (rng.standard_normal(n) * 30).astype(np.int16)
    for s in range(0, n, 3 * sr):
        x[s:s + sr // 2] = (rng.standard_normal(min(sr // 2, n - s)) * 5000).astype(np.int16)
    got = EnergyVad().speech_mask(x, sr)
    # 参考实现（旧逻辑）
    f = sr * 20 // 1000
    nf = (n + f - 1) // f
    padded = np.zeros(nf * f)
    padded[:n] = x / 32768.0
    rms = np.sqrt(np.mean(padded.reshape(nf, f) ** 2, axis=1))
    active = 20 * np.log10(np.maximum(rms, 1e-12)) >= -45.0
    act2 = active.copy()
    for i in np.flatnonzero(active):
        act2[i:min(nf, i + 150 // 20 + 1)] = True
    assert np.array_equal(got, np.repeat(act2, f)[:n])


def test_suspected_processing_overlap_mask_equals_other_vads():
    from src.pipeline.qc import suspected_processing
    rng = np.random.default_rng(9)
    n = 12 * SR
    x = (rng.standard_normal(n) * 3000).astype(np.int16)
    own = np.zeros(n, dtype=bool)
    own[SR:8 * SR] = True
    other = np.zeros(n, dtype=bool)
    other[5 * SR:10 * SR] = True
    x[5 * SR:8 * SR] //= 4                      # 双讲段电平骤降
    r1 = suspected_processing(x, SR, [], own_vad=own, other_vads=[other])
    r2 = suspected_processing(x, SR, [], own_vad=own, overlap_mask=other)
    assert r1.suspected_aec and r2.suspected_aec
    assert abs(r1.aec_drop_db - r2.aec_drop_db) < 1e-9


# ─────────────────────────── naming / cli ───────────────────────────

def test_unicode_topic_paths():
    from src.pipeline.naming import mix_path, sanitize, sanitize_topic, track_path
    assert sanitize("技术分享") == "技术分享"
    assert sanitize("AI 讨论") == "AI_讨论"
    assert sanitize("../../etc/passwd") == "etc_passwd"
    assert sanitize_topic("!!!").startswith("topic_")
    assert sanitize_topic("!!!") == sanitize_topic("!!!")
    p = track_path("de_1", "技术分享", "spk01", "20261209")
    assert p == "tracks/de_1/技术分享_spk01_20261209.wav"
    assert "/" not in mix_path("de_1", "a/b", "rt").split("/", 2)[2]


def test_source_segments_with_identical_local_and_ref_no_typeerror():
    from src.pipeline.cli import _source_segments
    items = [{"segment": {"segment_id": 3, "audio_sample_index_start": 0,
                          "audio_sample_index_end": 48000},
              "coverage": [(0, 48000)]}]
    out = _source_segments(items, [(0, 48000)], AlignResult(), 96000)
    assert out[-1]["source"] == "mute"
    for a, b in zip(out, out[1:]):
        assert abs(a["end"] - b["start"]) < 1e-6

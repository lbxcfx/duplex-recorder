"""M12 qc / M17 mix / M18 vad 单测。"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, MIX, QC  # noqa: E402
from src.pipeline.mix import clipping_samples, mix_tracks  # noqa: E402
from src.pipeline.qc import (  # noqa: E402
    crosstalk_db, r1_r2, spectral_qc, suspected_processing,
)
from src.pipeline.vad import (  # noqa: E402
    EnergyVad, est_network_bias_ms, interaction_stats, is_valid_session,
    speech_seconds, valid_speaker,
)

SR = A["RAW_SAMPLE_RATE"]
rng = np.random.default_rng(3)


def bandlimited_noise(n, sr, lo, hi, amp=8000):
    """带限噪声（FFT 掩膜法）。"""
    x = rng.standard_normal(n)
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1 / sr)
    X[(f < lo) | (f > hi)] = 0
    y = np.fft.irfft(X, n)
    y /= max(np.max(np.abs(y)), 1e-9)
    return (y * amp).astype(np.int16)


# ─────────────────────────── M12 ───────────────────────────

def test_r1_r2_wideband_vs_narrowband():
    """宽带信号 R2 明显高于 3.4kHz 一刀切信号。"""
    n = SR * 3
    wide = bandlimited_noise(n, SR, 300, 16000)
    narrow = bandlimited_noise(n, SR, 300, 3300)
    vad = np.ones(n, dtype=bool)
    r1w, r2w = r1_r2(wide, vad)
    r1n, r2n = r1_r2(narrow, vad)
    assert r2w > 10 * max(r2n, 1e-12)
    assert r1w > r1n


def test_narrowband_hard_block():
    """§4.3：确凿 3.4kHz 一刀切 → 硬拦截。"""
    n = SR * 3
    narrow = bandlimited_noise(n, SR, 300, 3300)
    rep = spectral_qc(narrow, np.ones(n, dtype=bool))
    assert rep.narrowband_hard_block is True
    wide = bandlimited_noise(n, SR, 300, 16000)
    rep2 = spectral_qc(wide, np.ones(n, dtype=bool))
    assert rep2.narrowband_hard_block is False


def test_r1_r2_only_on_vad():
    """R1/R2 仅在 VAD=1 帧计算：语音区带限、静音区宽带 → 结果反映语音区。"""
    n = SR * 4
    x = bandlimited_noise(n, SR, 20000, 23000)  # 全场超高频
    x[:SR * 2] = bandlimited_noise(SR * 2, SR, 300, 3300)
    vad = np.zeros(n, dtype=bool)
    vad[:SR * 2] = True
    r1, r2 = r1_r2(x, vad)
    assert r2 < 0.01  # 若误算全轨会引入高频能量


def test_suspected_ns_detection():
    """§4.3 M4 ①：底噪 RMS 方差异常偏低 → 疑似 NS（未标定只告警）。"""
    n = SR * 6
    # 语音区（前半）+ 极平稳底噪（后半，恒定幅度噪声 → CV 极低）
    speech = bandlimited_noise(SR * 3, SR, 300, 3400, amp=10000)
    steady = (rng.standard_normal(SR * 3) * 30)  # 白噪 RMS 天然平稳
    x = np.concatenate([speech.astype(np.float64), steady]).astype(np.int16)
    vad = np.zeros(n, dtype=bool)
    vad[:SR * 3] = True
    rep = suspected_processing(x, SR, [], own_vad=vad)
    assert rep.suspected_ns is True
    assert rep.verdict == "warn"  # QC.SUSPECTED_PROCESSING_CALIBRATED = false
    assert QC["SUSPECTED_PROCESSING_CALIBRATED"] is False


def test_suspected_aec_detection():
    """§4.3 M4 ②：重叠区间本轨电平骤降 > 6dB → 疑似 AEC。"""
    n = SR * 6
    x = np.zeros(n, dtype=np.float64)
    solo = rng.standard_normal(SR * 3) * 3000
    x[:SR * 3] = solo
    x[SR * 3:] = rng.standard_normal(SR * 3) * 300  # 双讲区被压低 20dB
    own = np.ones(n, dtype=bool)
    other = np.zeros(n, dtype=bool)
    other[SR * 3:] = True
    rep = suspected_processing(x.astype(np.int16), SR, [], own_vad=own,
                               other_vads=[other])
    assert rep.suspected_aec is True
    assert rep.aec_drop_db > 6.0


def test_crosstalk_independent_vs_leak():
    """§4.3：独立轨串音远低于 −25dB；0.3 倍泄漏轨高于 −25dB。"""
    n = SR * 3
    a = bandlimited_noise(n, SR, 300, 3400).astype(np.float64)
    b = bandlimited_noise(n, SR, 300, 3400).astype(np.float64)
    assert crosstalk_db(a, b) < QC["CROSSTALK_LIMIT_DB"]
    leak = a * 0.3 + b * 0.05
    assert crosstalk_db(a, leak) > QC["CROSSTALK_LIMIT_DB"]


# ─────────────────────────── M17 ───────────────────────────

def test_mix_no_scale_when_below_peak():
    a = np.full(1000, 0.3, dtype=np.float32)
    b = np.full(1000, 0.2, dtype=np.float32)
    mix, gain = mix_tracks([a, b])
    assert gain == 0.0
    assert np.allclose(mix, 0.5)


def test_mix_overpeak_scaled_to_target():
    """P8：超峰输入缩放后峰值 == MIX_TARGET_PEAK 且无削波。"""
    a = np.full(10000, 0.8, dtype=np.float32)
    b = np.full(10000, 0.7, dtype=np.float32)
    mix, gain = mix_tracks([a, b])
    assert abs(float(np.max(np.abs(mix))) - MIX["TARGET_PEAK"]) < 1e-5
    assert gain < 0
    assert gain == pytest.approx(20 * np.log10(MIX["TARGET_PEAK"] / 1.5), abs=1e-3)
    from src.pipeline.resample import to_int16
    assert clipping_samples(to_int16(mix)) == 0


def test_mix_length_mismatch_rejected():
    with pytest.raises(ValueError):
        mix_tracks([np.zeros(100, dtype=np.float32), np.zeros(99, dtype=np.float32)])


def test_clipping_detection():
    x = np.array([0, 32767, 32767, 32767, 0, -32768, -32768, 0], dtype=np.int16)
    assert clipping_samples(x) == 5


# ─────────────────────────── M18 ───────────────────────────

def test_energy_vad_basic():
    n = SR * 2
    x = np.zeros(n, dtype=np.int16)
    x[SR // 2:SR] = bandlimited_noise(SR // 2, SR, 300, 3400, amp=12000)
    vad = EnergyVad()
    m = vad.speech_mask(x, SR)
    assert m[SR // 2 + 1000:SR - 1000].mean() > 0.9
    assert m[:SR // 4].mean() < 0.1


def test_valid_speaker_60s():
    """Q6：VAD ≥ 60s 为有效说话人。"""
    m = np.zeros(SR * 100, dtype=bool)
    m[:SR * 59] = True
    assert valid_speaker(m, SR) is False
    m[:SR * 61] = True
    assert valid_speaker(m, SR) is True


def test_session_relative_gate():
    """§3.4.3 ①（L-c）：D≥15min 且占比<25% 拦截；无最短时长限制（SESSION.MIN_SEC=0）。"""
    ok, _ = is_valid_session(200_000, [10.0], 2)   # 3.3min：不设最短时长，放行
    assert ok is True
    ok, _ = is_valid_session(1_000_000, [400.0, 400.0], 2)  # 16.7min 占比 40%
    assert ok is True
    ok, reason = is_valid_session(1_000_000, [100.0, 100.0], 2)  # 占比 10%
    assert ok is False and "占比" in reason
    ok, _ = is_valid_session(600_000, [10.0, 10.0], 2)  # 10min：占比判据不适用
    assert ok is True


def test_bias_formula_arrival_vs_abs():
    """N1：arrival → rtt_B；abs_capture_time → (rtt_A+rtt_B)/2。两式不可混用。"""
    # 方案示例：A=40ms、B=200ms
    assert est_network_bias_ms("arrival", 200, 40) == 200
    assert est_network_bias_ms("abs_capture_time", 200, 40) == 120
    with pytest.raises(ValueError):
        est_network_bias_ms("mixed", 200, 40)


def test_interaction_overlap_and_response():
    """重叠率与回应延迟：A 说 0–2s，B 说 1–3s → 重叠 1s；B 回应偏置 = rtt_B。"""
    sr = 16000
    n = sr * 5
    a = np.zeros(n, dtype=np.int16)
    b = np.zeros(n, dtype=np.int16)
    a[:sr * 2] = bandlimited_noise(sr * 2, sr, 300, 3400, amp=12000)
    b[sr:sr * 3] = bandlimited_noise(sr * 2, sr, 300, 3400, amp=12000)

    class FixedVad:
        def __init__(self, spans):
            self.spans = spans

        def speech_mask(self, x, sr):
            m = np.zeros(len(x), dtype=bool)
            for s, e in self.spans:
                m[s * sr:e * sr] = True
            return m

    tracks = {"spk01": a, "spk02": b}

    class PerTrack:
        """按数组身份返回固定掩码（测试夹具，避免能量 VAD 的边界抖动）。"""

        def speech_mask(self, x, sr):
            m = np.zeros(len(x), dtype=bool)
            if x is a:
                m[:sr * 2] = True
            else:
                m[sr:sr * 3] = True
            return m

    stats = interaction_stats(tracks, PerTrack(), sr,
                              rtt={"spk01": 40.0, "spk02": 200.0},
                              anchor_mode="arrival")
    assert stats.overlap_ratio == pytest.approx(1 / 3, abs=0.01)
    assert len(stats.overlaps) == 1
    # A 结束(2s) → B 已在说话，无"回应"事件；构造回应场景另测
    n2 = sr * 6
    a2 = np.zeros(n2, dtype=np.int16)
    b2 = np.zeros(n2, dtype=np.int16)
    a2[:sr * 2] = 1
    b2[int(sr * 2.5):sr * 4] = 1

    class PerTrack2:
        def speech_mask(self, x, sr):
            m = np.zeros(len(x), dtype=bool)
            if x[0] != 0:
                m[:sr * 2] = True
            else:
                m[int(sr * 2.5):sr * 4] = True
            return m

    stats2 = interaction_stats({"spk01": a2, "spk02": b2}, PerTrack2(), sr,
                               rtt={"spk01": 40.0, "spk02": 200.0},
                               anchor_mode="arrival")
    assert len(stats2.response_delays) == 1
    rd = stats2.response_delays[0]
    assert rd["speaker_id"] == "spk02"
    assert rd["est_network_bias_ms"] == 200.0  # rtt_B（回应方）
    assert rd["delay_ms"] == pytest.approx(500.0, abs=1.0)


def test_excluded_boundaries_skip_events():
    """§4.2：禁用区间内的回应事件不计入。"""
    sr = 16000
    n = sr * 6
    a = np.zeros(n, dtype=np.int16)
    b = np.zeros(n, dtype=np.int16)
    a[:sr * 2] = 1
    b[int(sr * 2.5):sr * 4] = 1

    class PerTrack:
        def speech_mask(self, x, sr):
            m = np.zeros(len(x), dtype=bool)
            if x[0] != 0:
                m[:sr * 2] = True
            else:
                m[int(sr * 2.5):sr * 4] = True
            return m

    excl = {"spk01": [(sr * 2 - 3200, sr * 2 + 3200)]}  # A 结束边界 ±200ms
    stats = interaction_stats({"spk01": a, "spk02": b}, PerTrack(), sr,
                              rtt={"spk01": 40.0, "spk02": 200.0},
                              anchor_mode="arrival", excluded_boundaries=excl)
    assert len(stats.response_delays) == 0

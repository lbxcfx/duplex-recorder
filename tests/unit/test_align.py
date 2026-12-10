"""M13 align 单测：合成信号注入已知偏移 + drift，验证估计精度与置信度分级。

方案 §4.2 / §6.2 DSP 正确性测试：估计误差 < 1 采样（无噪声条件下）。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, ALIGN, RECORDER, mask_length  # noqa: E402
from src.pipeline.align import AlignResult, estimate_segment  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
FRAME = A["FRAME_SAMPLES_RAW"]
rng = np.random.default_rng(42)


def make_session(seconds=30, offset=960, drift_ppm=0.0, speech_spans=None):
    """构造 (local_seg, seg_start, ref, mask, vad)。

    ref：整场参考轨 = 带限噪声语音（低通白噪），只在 speech_spans 有内容；
    local：ref 内容按 offset(t) = offset + drift×t 重排（本地领先参考 offset）。
    简化：local[t] = ref[t + offset(t)]，即本地内容超前。
    """
    n = seconds * SR
    if speech_spans is None:
        speech_spans = [(2, 6), (9, 14), (18, 24), (26, 29)]
    # 带限噪声（模拟语音频谱，互相关有唯一峰）
    white = rng.standard_normal(n + SR)
    kernel = np.hanning(65)
    kernel /= kernel.sum()
    ref_full = np.convolve(white, kernel, mode="same")[:n + SR]
    ref_full /= np.max(np.abs(ref_full)) / 12000
    vad = np.zeros(n, dtype=bool)
    ref = np.zeros(n, dtype=np.float64)
    for s, e in speech_spans:
        vad[s * SR:e * SR] = True
        ref[s * SR:e * SR] = ref_full[s * SR:e * SR]
    ref = ref.astype(np.int16)

    # local：会话域上按 offset(t) 采样 ref（无漂移时就是平移）
    seg_start = 0
    t = np.arange(n, dtype=np.float64)
    src_pos = t + offset + drift_ppm * 1e-6 * t
    src_int = np.floor(src_pos).astype(np.int64)
    frac = src_pos - src_int
    src_clipped = np.clip(src_int, 0, n - 2)
    local = (ref[src_clipped] * (1 - frac) + ref[src_clipped + 1] * frac).astype(np.int16)
    mask = np.zeros(mask_length(n), dtype=np.uint8)
    return local, seg_start, ref, mask, vad


def test_known_offset_no_drift():
    """§4.2：注入已知偏移，高置信估计误差 < 1 采样。"""
    offset = 960  # 20ms
    local, ss, ref, mask, vad = make_session(offset=offset)
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.align_method == "xcorr_high"
    assert r.confidence == "high"
    assert r.valid_windows >= ALIGN["MIN_WINDOWS_HIGH"]
    assert abs(r.offset_samples - offset) < 1, r
    assert abs(r.drift_ppm) < 1.0
    assert r.residual_ms < ALIGN["RESIDUAL_MS"]


def test_known_offset_and_drift():
    """§3.5：注入 30ppm 漂移，30s 会话末端偏移差 43 采样，须被回归捕获。"""
    offset, drift = 480, 30.0
    local, ss, ref, mask, vad = make_session(offset=offset, drift_ppm=drift)
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.usable
    assert abs(r.offset_samples - offset) < 2, r
    assert abs(r.drift_ppm - drift) < 2.0, r


def test_negative_offset():
    """offset < 0：本地滞后参考（到达锚定下 uplink 延迟方向）。"""
    local, ss, ref, mask, vad = make_session(offset=-720)
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.usable
    assert abs(r.offset_samples - (-720)) < 1


def test_mask_nonzero_windows_excluded():
    """§3.3.2：loss_mask ∈ {1,2,3} 的窗口不得用于互相关。

    把全部语音窗的 mask 标为 PLC(2)，即使内容完好也必须得到 arrival_only。
    """
    local, ss, ref, mask, vad = make_session(offset=960)
    mask[:] = RECORDER["MASK_PLC"]
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.align_method == "arrival_only"
    assert r.confidence == "unavailable"
    assert r.valid_windows == 0


def test_no_speech_arrival_only():
    """§4.2 M5：有效窗 = 0 → alignment 不可用。"""
    local, ss, ref, mask, vad = make_session(speech_spans=[])
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.align_method == "arrival_only"
    assert not r.usable


def test_short_single_window_medium():
    """§4.2：有效窗 1–2 个 → 中置信。"""
    local, ss, ref, mask, vad = make_session(speech_spans=[(5, 6)])  # 1s → 1 窗
    r = estimate_segment(local, ss, ref, mask, vad, SR)
    assert r.valid_windows in (1, 2)
    assert r.align_method == "xcorr_medium"
    assert r.confidence == "medium"


def test_plc_content_rejected_by_psr():
    """P2/P8 精神：掩码为 0 但内容是伪峰（与本地无关的噪声）→ PSR 不足，拒窗。"""
    local, ss, ref, mask, vad = make_session(offset=960)
    # 用独立噪声替换参考轨语音内容（模拟 PLC 合成但未标记的最坏情形）
    noise = (rng.standard_normal(len(ref)) * 3000).astype(np.int16)
    ref_bad = np.where(vad, noise, ref)
    r = estimate_segment(local, ss, ref_bad, mask, vad, SR)
    assert not r.usable


def test_offset_at_linear():
    r = AlignResult(offset_samples=480, drift_ppm=20.0)
    assert r.offset_at(0) == 480
    assert abs(r.offset_at(48_000 * 45 * 60) - (480 + 20e-6 * 48_000 * 2700)) < 1e-6

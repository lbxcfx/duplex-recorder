"""M14 heal + M15 timeline 单测。

覆盖：mask 三态跳过、双门槛、unhealable 门禁、交叉淡化无咔哒、
贴回等长/闭麦补零/截断、drift 逆映射、钉死。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, HEAL, RECORDER, mask_length  # noqa: E402
from src.pipeline.align import AlignResult  # noqa: E402
from src.pipeline.heal import apply_heal, plan_heal  # noqa: E402
from src.pipeline.timeline import paste_back, pin_length  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
FRAME = A["FRAME_SAMPLES_RAW"]


def make_mask(total, bad_spans=(), value=RECORDER["MASK_LOSS"]):
    m = np.zeros(mask_length(total), dtype=np.uint8)
    for s, e in bad_spans:
        m[s // FRAME:e // FRAME] = value
    return m


# ─────────────────────────── M14 ───────────────────────────

def test_plan_skips_all_bad_mask_states():
    """§3.4.2：拼接必须跳过 loss_mask ∈ {1,2,3}。"""
    total = SR * 10
    for val in (RECORDER["MASK_LOSS"], RECORDER["MASK_PLC"], RECORDER["MASK_RECORDER_GAP"]):
        mask = make_mask(total, [(SR * 2, SR * 4)], val)
        plan = plan_heal([(0, SR * 2), (SR * 4, total)], mask, FRAME, total)
        assert plan.gaps == [(SR * 2, SR * 4)]
        assert plan.healable == []
        assert plan.unhealable == [(SR * 2, SR * 4)]


def test_heal_fills_and_crossfades():
    """可补缺块用 ref 补齐；边界 15ms 淡化（无阶跃）。"""
    total = SR * 10
    ref = (np.sin(np.arange(total) * 2 * np.pi * 440 / SR) * 10000).astype(np.int16)
    track = ref.copy()
    gap = (SR * 3, SR * 5)
    track[gap[0]:gap[1]] = 0
    mask = make_mask(total)
    plan = plan_heal([(0, gap[0]), (gap[1], total)], mask, FRAME, total)
    out, stats = apply_heal(track, plan, ref, SR)
    assert stats.verdict == "ok"
    assert abs(stats.healed_by_ref_sec - 2.0) < 0.01
    # 缺块中心已补为 ref 内容
    mid = (gap[0] + gap[1]) // 2
    assert abs(int(out[mid]) - int(ref[mid])) <= 1
    # 边界处无满幅阶跃（淡化生效）：边界采样与邻域差远小于信号幅度
    edge_jump = abs(int(out[gap[0]]) - int(out[gap[0] - 1]))
    assert edge_jump < 1000


def test_block_double_threshold():
    """§3.4.2：ratio > 30% 且 sec > 60s → 阻断。"""
    total = SR * 200
    gap = (0, SR * 80)  # 40% / 80s
    mask = make_mask(total)
    plan = plan_heal([(gap[1], total)], mask, FRAME, total)
    track = np.zeros(total, dtype=np.int16)
    ref = np.ones(total, dtype=np.int16)
    _, stats = apply_heal(track, plan, ref, SR, coverage=[(0, total)])
    assert stats.verdict == "block"


def test_block_absolute_300s():
    """§3.4.2：单轨 healed_by_ref_sec > 300s → 阻断（即使 ratio 低）。"""
    total = SR * 2000
    gap = (0, SR * 310)  # 15.5% / 310s
    mask = make_mask(total)
    plan = plan_heal([(gap[1], total)], mask, FRAME, total)
    _, stats = apply_heal(np.zeros(total, dtype=np.int16), plan,
                          np.ones(total, dtype=np.int16), SR)
    assert stats.verdict == "block"


def test_warn_threshold():
    total = SR * 200
    gap = (0, SR * 40)  # 20% / 40s：超告警未超阻断
    mask = make_mask(total)
    plan = plan_heal([(gap[1], total)], mask, FRAME, total)
    _, stats = apply_heal(np.zeros(total, dtype=np.int16), plan,
                          np.ones(total, dtype=np.int16), SR)
    assert stats.verdict == "warn"


def test_unhealable_gate():
    """§4.3：unhealable_gap_sec > 60s → block；> 30s → warn。"""
    total = SR * 200
    mask = make_mask(total, [(0, SR * 70)], RECORDER["MASK_RECORDER_GAP"])
    plan = plan_heal([(SR * 70, total)], mask, FRAME, total)
    _, stats = apply_heal(np.zeros(total, dtype=np.int16), plan,
                          np.zeros(total, dtype=np.int16), SR)
    assert stats.unhealable_gap_sec == pytest.approx(70.0)
    assert stats.unhealable_verdict == "block"


# ─────────────────────────── M15 ───────────────────────────

def test_paste_back_zero_offset():
    """无偏移贴回：内容原位落盘，闭麦区间为数字静音 0。"""
    total = SR * 10
    seg1 = {"segment": {"segment_id": 1, "audio_sample_index_start": SR,
                        "audio_sample_index_end": SR * 3},
            "samples": np.full(SR * 2, 500, dtype=np.int16)}
    seg2 = {"segment": {"segment_id": 2, "audio_sample_index_start": SR * 6,
                        "audio_sample_index_end": SR * 8},
            "samples": np.full(SR * 2, -500, dtype=np.int16)}
    al = AlignResult(offset_samples=0, drift_ppm=0.0, align_method="xcorr_high",
                     confidence="high")
    out = paste_back([seg1, seg2], [al, al], total, SR)
    assert len(out) == total
    assert np.all(out[SR:SR * 3] == 500)
    assert np.all(out[SR * 6:SR * 8] == -500)
    assert np.all(out[:SR] == 0) and np.all(out[SR * 3:SR * 6] == 0)
    assert np.all(out[SR * 8:] == 0)


def test_paste_back_with_offset():
    """offset=960（本地领先 20ms）→ 内容后移 960 采样。"""
    total = SR * 10
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": 0,
                       "audio_sample_index_end": SR * 2},
           "samples": np.full(SR * 2, 700, dtype=np.int16)}
    al = AlignResult(offset_samples=960, drift_ppm=0.0, align_method="xcorr_high",
                     confidence="high")
    out = paste_back([seg], [al], total, SR)
    assert np.all(out[960:SR * 2 + 960] == 700)
    assert np.all(out[:960] == 0)


def test_paste_back_unusable_alignment_arrival():
    """§4.2 M5：xcorr_rejected / arrival_only 按到达锚定（offset=0）贴回。"""
    total = SR * 5
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": SR,
                       "audio_sample_index_end": SR * 2},
           "samples": np.full(SR, 300, dtype=np.int16)}
    al = AlignResult(offset_samples=5000, drift_ppm=50.0,
                     align_method="xcorr_rejected", confidence="low")
    out = paste_back([seg], [al], total, SR)
    assert np.all(out[SR:SR * 2] == 300)  # 偏移不采用


def test_paste_back_truncates_beyond_tend():
    """§3.5：超出 T_end 截断，输出仍严格等长。"""
    total = SR * 2
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": SR,
                       "audio_sample_index_end": SR * 3},  # 超出 total
           "samples": np.full(SR * 2, 100, dtype=np.int16)}
    al = AlignResult(align_method="xcorr_high", confidence="high")
    out = paste_back([seg], [al], total, SR)
    assert len(out) == total
    assert np.all(out[SR:] == 100)


def test_pin_length():
    """§3.5 ④：超出截断、不足补零，严格 == N。"""
    x = np.arange(100, dtype=np.int16)
    assert len(pin_length(x, 60)) == 60
    assert np.array_equal(pin_length(x, 60), x[:60])
    y = pin_length(x, 150)
    assert len(y) == 150 and np.all(y[100:] == 0)
    assert len(pin_length(x, 100)) == 100


def test_paste_back_drift_inverse():
    """drift 逆映射：t = (pos + b0) / (1 − drift)（与 align 约定 offset(t)=b0+d·t 互逆）。"""
    total = SR * 30
    n = SR * 29
    seg = {"segment": {"segment_id": 1, "audio_sample_index_start": 0,
                       "audio_sample_index_end": n},
           "samples": np.zeros(n, dtype=np.int16)}
    # 在本地位置 u0 放一个脉冲，会话域应落在 (u0+b0)/(1−drift)
    u0 = SR * 28
    seg["samples"][u0] = 10000
    al = AlignResult(offset_samples=480, drift_ppm=30.0,
                     align_method="xcorr_high", confidence="high")
    out = paste_back([seg], [al], total, SR)
    expect = (u0 + 480) / (1 - 30e-6)
    peak = int(np.argmax(np.abs(out)))
    assert abs(peak - expect) < 2

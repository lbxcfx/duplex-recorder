"""流水线不跑 VAD 后的关键路径。

- 对齐只按参考轨 mask==0 选窗（vad=None）：仍能还原注入的偏移/漂移；
  静音窗（零能量）被剔除，不产生伪点。
- 频谱质检用整条开麦数据（speech_mask=None）：数字静音轨不得被误判为
  "3.4kHz 一刀切"硬拦截；真实窄带仍拦截、宽带不拦截。
- 全员未开麦（manifest.speakers 为空）：结构化阻断，不产出交付物。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from contracts import A, RECORDER, target_samples  # noqa: E402
from src.pipeline.align import estimate_segment  # noqa: E402
from src.pipeline.cli import PipelineBlocked, run  # noqa: E402
from src.pipeline.qc import spectral_qc  # noqa: E402
from test_align import make_session  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]


def test_align_without_vad_recovers_offset():
    local, ss, ref, mask, _ = make_session(offset=960)
    r = estimate_segment(local, ss, ref, mask, None, SR)
    assert r.confidence == "high", r
    assert abs(r.offset_samples - 960) < 1, r


def test_align_without_vad_recovers_drift():
    """无 VAD 时窗口按固定网格切分（会跨语音/静音边界），精度略低于 VAD 选窗：
    实测偏差 ≈2 采样（0.04ms）/≈2ppm，远在 Δ2 残差门限 5ms（240 采样）之内。"""
    local, ss, ref, mask, _ = make_session(offset=480, drift_ppm=30.0)
    r = estimate_segment(local, ss, ref, mask, None, SR)
    assert r.usable
    assert abs(r.offset_samples - 480) <= 3, r
    assert abs(r.drift_ppm - 30.0) < 3.0, r
    assert r.residual_ms < 1.0, r


def test_align_without_vad_silence_only_is_unavailable():
    local, ss, ref, mask, _ = make_session(speech_spans=[])
    r = estimate_segment(local, ss, ref, mask, None, SR)
    assert r.align_method == "arrival_only"
    assert not r.usable


def test_align_without_vad_still_honours_mask():
    local, ss, ref, mask, _ = make_session(offset=960)
    mask[:] = RECORDER["MASK_LOSS"]
    r = estimate_segment(local, ss, ref, mask, None, SR)
    assert r.valid_windows == 0


def _bandlimited(n, cutoff_hz, seed=1):
    """FFT 砖墙低通噪声（与 test_qc_mix_vad 同口径：模拟蓝牙 HFP 的硬截止）。"""
    x = np.random.default_rng(seed).standard_normal(n)
    spec = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1 / SR)
    spec[(f < 300) | (f > cutoff_hz)] = 0
    y = np.fft.irfft(spec, n)
    return (y / np.max(np.abs(y)) * 8000).astype(np.int16)


def test_spectral_qc_digital_silence_not_hard_blocked():
    rep = spectral_qc(np.zeros(SR * 5, dtype=np.int16), None)
    assert not rep.narrowband_hard_block
    assert not rep.over_threshold_warn


def test_spectral_qc_without_vad_mask_still_detects_narrowband():
    x = np.zeros(SR * 10, dtype=np.int16)
    x[SR * 2:SR * 8] = _bandlimited(SR * 6, 3300)   # 8k 蓝牙式一刀切 + 前后闭麦零
    rep = spectral_qc(x, None)
    assert rep.narrowband_hard_block, rep


def test_spectral_qc_without_vad_mask_wideband_passes():
    x = np.zeros(SR * 10, dtype=np.int16)
    x[SR * 2:SR * 8] = _bandlimited(SR * 6, 20000)
    rep = spectral_qc(x, None)
    assert not rep.narrowband_hard_block, rep


def test_pipeline_blocks_when_nobody_unmuted(tmp_path):
    duration_ms = 1000
    manifest = {
        "schema_version": "2.0", "session_id": "s1", "topic": "t", "record_time": "x",
        "language": "de", "t0_mono_ms": 0, "t_end_mono_ms": duration_ms,
        "duration_ms": duration_ms, "target_samples": target_samples(duration_ms),
        "anchor_mode": "arrival", "speakers": [],
        "skipped_speakers": [{"speaker_id": "spk01", "person_id": "p_x", "reason": "never_unmuted"}],
    }
    out = tmp_path / "out"
    with pytest.raises(PipelineBlocked) as ei:
        run(manifest, store=None, out_dir=out)
    assert ei.value.stage == "input"
    assert not any(p.name != ".staging" and not p.name.startswith(".staging_")
                   for p in out.iterdir()), "不得留下交付物"

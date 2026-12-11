"""M16 resample 单测（方案 v3.1：参考轨 16k → 48k 升采样）。

- 长度钉死、主频不变、通带幅度无损；
- 时延已补偿：升采样结果与理想内插逐采样对齐（0 lag）；
- 镜像抑制：8kHz 以上无镜像（16k 链路奈奎斯特之上 ≥ 70dB 压制）；
- 流式分块与一次处理一致；
- int16 饱和工具。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A  # noqa: E402
import src.pipeline.resample as rs  # noqa: E402
from src.pipeline.resample import to_int16, upsample_live_to_raw  # noqa: E402

LIVE = A["LIVE_SAMPLE_RATE"]
RAW = A["RAW_SAMPLE_RATE"]


def tone(freq, seconds, sr, amp=0.5):
    t = np.arange(int(seconds * sr)) / sr
    return np.round(np.sin(2 * np.pi * freq * t) * amp * 32767).astype(np.int16)


def band_db(x, sr, lo, hi):
    X = np.abs(np.fft.rfft(x.astype(np.float64) * np.hanning(len(x)))) ** 2
    f = np.fft.rfftfreq(len(x), 1 / sr)
    return 10 * np.log10(max(X[(f >= lo) & (f < hi)].sum(), 1e-30))


def test_length_pinned_and_frequency():
    x = tone(440, 3.0, LIVE)
    y = upsample_live_to_raw(x, 3 * RAW)
    assert y.dtype == np.int16 and len(y) == 3 * RAW
    f = np.fft.rfftfreq(len(y), 1 / RAW)
    assert abs(f[np.argmax(np.abs(np.fft.rfft(y)))] - 440) < 1
    # 不足补零、超出截断
    assert len(upsample_live_to_raw(x, 10 * RAW)) == 10 * RAW
    assert not upsample_live_to_raw(x, 10 * RAW)[4 * RAW:].any()
    assert len(upsample_live_to_raw(x, 100)) == 100


def test_zero_lag_against_ideal_interpolation():
    """滤波器时延已补偿：与同频 48k 理想正弦逐采样对齐，残差 ≤ −60dB。"""
    x = tone(1000, 2.0, LIVE)
    y = upsample_live_to_raw(x, 2 * RAW).astype(np.float64)
    ideal = tone(1000, 2.0, RAW).astype(np.float64)
    core = slice(RAW // 4, -RAW // 4)
    err = y[core] - ideal[core]
    snr = 10 * np.log10(np.sum(ideal[core] ** 2) / max(np.sum(err ** 2), 1e-30))
    assert snr > 60, f"对齐残差 SNR {snr:.1f}dB"


def test_passband_preserved():
    x = tone(3000, 2.0, LIVE)
    y = upsample_live_to_raw(x, 2 * RAW)
    core = y[RAW // 2:-RAW // 2].astype(np.float64) / 32768
    assert abs(np.max(np.abs(core)) - 0.5) < 0.01


def test_no_imaging_above_8k():
    """5kHz 正弦升采样后，16k−5k=11kHz 处的镜像须被压制。"""
    x = tone(5000, 2.0, LIVE)
    y = upsample_live_to_raw(x, 2 * RAW)
    sig = band_db(y, RAW, 4900, 5100)
    img = band_db(y, RAW, 10900, 11100)
    assert sig - img >= 70


def test_streaming_blocks_match_single_pass(monkeypatch):
    x = tone(700, 1.0, LIVE)
    whole = upsample_live_to_raw(x, RAW)
    monkeypatch.setattr(rs, "_STREAM_BLOCK", 1000)
    blocked = upsample_live_to_raw(x, RAW)
    assert np.max(np.abs(whole.astype(np.int32) - blocked.astype(np.int32))) <= 1


def test_empty_input():
    y = upsample_live_to_raw(np.zeros(0, np.int16), 480)
    assert len(y) == 480 and not y.any()


def test_to_int16_saturation():
    x = np.array([-2.0, -1.0, 0.0, 0.5, 1.0, 2.0], dtype=np.float32)
    y = to_int16(x)
    assert y.dtype == np.int16
    # 与输入侧 /32768 对称：-1.0 → -32768；+1.0 饱和到 32767
    assert y[0] == -32768 and y[1] == -32768 and y[-1] == 32767 and y[2] == 0
    assert y[3] == 16384

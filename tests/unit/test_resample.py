"""M16 resample 单测（§6.2 DSP 正确性）。

- 扫频/高频正弦验证 8kHz 以上无混叠（阻带 ≥ 80dB）；
- 已知时长正弦验证长度与频率正确；
- drift 补偿：f_effective 语义 + 无死区；
- 低置信不补偿并标 drift_compensated=false。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import A, RESAMPLE  # noqa: E402
from src.pipeline.resample import resample_to_16k, to_int16  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
OUT = A["OUT_SAMPLE_RATE"]


def tone(freq, seconds, sr=SR, amp=0.5):
    t = np.arange(int(seconds * sr)) / sr
    return (np.sin(2 * np.pi * freq * t) * amp * 32767).astype(np.int16)


def band_db(x, sr, lo, hi):
    X = np.abs(np.fft.rfft(x.astype(np.float64) * np.hanning(len(x)))) ** 2
    f = np.fft.rfftfreq(len(x), 1 / sr)
    return 10 * np.log10(max(X[(f >= lo) & (f < hi)].sum(), 1e-30))


def test_length_and_frequency():
    """3s 440Hz 正弦 → 16k 后长度 ≈ 48000、主频 440Hz。"""
    x = tone(440, 3.0)
    y, comp = resample_to_16k(x, SR, 0.0, compensate=False)
    assert abs(len(y) - 3 * OUT) <= 8
    assert comp is False
    f = np.fft.rfftfreq(len(y), 1 / OUT)
    peak = f[np.argmax(np.abs(np.fft.rfft(y)))]
    assert abs(peak - 440) < 2


def test_no_aliasing_above_nyquist():
    """P8：10kHz 正弦（> 8k 奈奎斯特）必须被压制 ≥ 80dB，不得折叠成 6kHz。"""
    x = tone(10_000, 2.0)
    y, _ = resample_to_16k(x, SR, 0.0, compensate=False)
    in_db = band_db(x.astype(np.float64) / 32768, SR, 9900, 10100)
    alias_db = band_db(y, OUT, 5900, 6100)  # 10k 折叠位置 = 16k−10k = 6k
    assert in_db - alias_db >= RESAMPLE["STOPBAND_DB"] - 10  # 窗泄漏容差


def test_passband_preserved():
    """1kHz 通带信号幅度基本无损（< 0.5dB）。"""
    x = tone(1000, 2.0)
    y, _ = resample_to_16k(x, SR, 0.0, compensate=False)
    core = y[OUT // 2:-OUT // 2]
    assert abs(np.max(np.abs(core)) - 0.5) < 0.03


def test_cutoff_7400():
    """7.4kHz 截止：7kHz 保留、8kHz 压制。"""
    x7 = tone(7000, 1.0)
    x8 = tone(8000, 1.0)
    y7, _ = resample_to_16k(x7, SR, 0.0, False)
    y8, _ = resample_to_16k(x8, SR, 0.0, False)
    p7 = np.max(np.abs(y7[OUT // 4:-OUT // 4]))
    p8 = np.max(np.abs(y8[OUT // 4:-OUT // 4]))
    assert p7 > 0.25          # 过渡带边缘（−6dB 截止附近）允许滚降
    assert p8 < 0.02          # 阻带
    assert p7 > 10 * p8       # 通阻带区分度明确


def test_drift_compensation_length():
    """f_effective = 48000×(1+100ppm)：同一段样本代表的时间变短 → 输出略短。"""
    x = tone(440, 10.0)
    y_comp, c1 = resample_to_16k(x, SR, 100.0, compensate=True)
    y_raw, c2 = resample_to_16k(x, SR, 100.0, compensate=False)
    assert c1 is True and c2 is False
    # 10s × 100ppm = 1ms = 16 采样差
    assert 10 <= len(y_raw) - len(y_comp) <= 22


def test_no_deadzone_small_drift():
    """§3.5：取消 20ppm 死区——5ppm 也必须补偿。"""
    x = tone(440, 1.0)
    _, comp = resample_to_16k(x, SR, 5.0, compensate=True)
    assert comp is True


def test_to_int16_saturation():
    x = np.array([-2.0, -1.0, 0.0, 0.5, 1.0, 2.0], dtype=np.float32)
    y = to_int16(x)
    assert y.dtype == np.int16
    assert y[0] == -32767 and y[-1] == 32767 and y[2] == 0

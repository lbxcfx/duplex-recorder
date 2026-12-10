"""M16 resample：soxr 抗混叠单次重采样 + 全量去漂移。

方案 v3.0 §3.5：
  - soxr VHQ，低通截止 RESAMPLE_CUTOFF_HZ（7.4kHz < 8kHz），阻带 ≥ 80dB；
  - f_effective = f_nominal × (1 + drift)，一步完成 f_effective → 16000；
  - 取消 20ppm 死区（DRIFT_COMPENSATE_MIN_PPM = 0）；
  - 高/中置信一律补偿；低置信（xcorr_rejected）与无对齐（arrival_only）
    按 f_nominal → 16000 直转并标 drift_compensated: false。
"""
from __future__ import annotations

import numpy as np
import soxr
from scipy.signal import firwin, fftconvolve

from contracts import A, ALIGN, RESAMPLE


def _anti_alias_lowpass(x: np.ndarray, f_in: float) -> np.ndarray:
    """显式线性相位 FIR 低通：截止 RESAMPLE_CUTOFF_HZ，阻带 ≥ RESAMPLE_STOPBAND_DB。

    soxr 内建滤波器的截止随比率浮动（约 0.91×奈奎斯特），无法钉死 7.4kHz；
    故先做显式 FIR（Kaiser β 按阻带衰减公式取值），再交给 soxr 做无混叠比率转换。
    """
    cutoff = RESAMPLE["CUTOFF_HZ"]
    stop_db = RESAMPLE["STOPBAND_DB"]
    trans_hz = f_in / 2.0 - cutoff       # 过渡带：cutoff → 输入奈奎斯特
    if trans_hz <= 0:
        return x
    # Kaiser 经验公式：N ≈ (A−8)/(2.285·Δω)，β ≈ 0.1102(A−8.7)（A>50）
    d_omega = 2 * np.pi * trans_hz / f_in
    n_taps = int(np.ceil((stop_db - 8) / (2.285 * d_omega))) | 1
    beta = 0.1102 * (stop_db - 8.7)
    h = firwin(n_taps, cutoff, window=("kaiser", beta), fs=f_in)
    return fftconvolve(x, h, mode="same")


def resample_to_16k(x: np.ndarray, f_nominal: int, drift_ppm: float,
                    compensate: bool) -> tuple[np.ndarray, bool]:
    """单次抗混叠重采样。返回 (16k float32 轨, drift_compensated)。

    compensate 由调用方按对齐置信度决定（usable == high/medium）。
    即使 compensate=True，|drift| < DRIFT_COMPENSATE_MIN_PPM 时仍补偿
    （死区已取消，阈值 0 意味着任何非零漂移都补偿）。
    """
    x = np.asarray(x)
    if x.ndim != 1:
        raise ValueError("resample 需要一维数组")
    if len(x) == 0:
        return np.zeros(0, dtype=np.float32), bool(compensate)
    compensated = bool(compensate) and abs(drift_ppm) >= ALIGN["DRIFT_COMPENSATE_MIN_PPM"] \
        and drift_ppm != 0.0
    f_eff = f_nominal * (1.0 + drift_ppm * 1e-6) if compensated else float(f_nominal)
    xf = x.astype(np.float64) / 32768.0 if x.dtype == np.int16 else x.astype(np.float64)
    xf = _anti_alias_lowpass(xf, f_eff)
    out = soxr.resample(
        xf, f_eff, A["OUT_SAMPLE_RATE"],
        quality=RESAMPLE["QUALITY"],
    )
    return out.astype(np.float32), compensated


def to_int16(x: np.ndarray) -> np.ndarray:
    """float [-1,1] → int16（四舍五入 + 饱和，不引入额外削波）。"""
    y = np.round(np.clip(np.asarray(x, dtype=np.float64), -1.0, 1.0) * 32767.0)
    return y.astype(np.int16)


__all__ = ["resample_to_16k", "to_int16"]

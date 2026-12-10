"""M12 qc：原始 48k 分层频谱质检 + 疑似被处理检测。

方案 v3.0 §4.3：
  - R1 = E[4k–8k]/E[0.3k–3.4k]，R2 = E[8k–16k]/E[0.3k–3.4k]，仅 VAD=1 帧；
  - 阈值按设备档次分层（M1 P6 标定，本表为可配置占位，未标定前只告警）；
  - 硬拦截：确凿 3.4kHz 一刀切（8k 蓝牙 HFP）；
  - 疑似被处理（仅两项可离线测）：
      ① 静音段短时 RMS 方差异常偏低（NS）；
      ② 重叠区间本轨电平相对自身趋势骤降（AEC，重叠由其他分轨 VAD 定位）。
    QC.SUSPECTED_PROCESSING_CALIBRATED = false → 只告警不重录。
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from contracts import A, QC


def band_energy_ratio(x: np.ndarray, sr: int, lo: float, hi: float,
                      ref_lo: float, ref_hi: float) -> float:
    """E[lo–hi] / E[ref_lo–ref_hi]（功率比，Welch 谱）。"""
    from scipy.signal import welch
    xf = np.asarray(x, dtype=np.float64)
    if len(xf) < 256:
        return 0.0
    f, p = welch(xf, fs=sr, nperseg=min(4096, len(xf)))
    num = float(p[(f >= lo) & (f < hi)].sum())
    den = float(p[(f >= ref_lo) & (f < ref_hi)].sum())
    return num / den if den > 1e-30 else 0.0


def r1_r2(x_48k: np.ndarray, speech_mask: np.ndarray) -> tuple[float, float]:
    """仅在 VAD=1 采样上计算 R1/R2（§4.3）。"""
    x = np.asarray(x_48k)
    voiced = x[np.asarray(speech_mask, dtype=bool)]
    if len(voiced) < 256:
        return 0.0, 0.0
    rlo, rhi = QC["REF_BAND_HZ"]
    lo1, hi1 = QC["R1_BAND_HZ"]
    lo2, hi2 = QC["R2_BAND_HZ"]
    r1 = band_energy_ratio(voiced, A["RAW_SAMPLE_RATE"], lo1, hi1, rlo, rhi)
    r2 = band_energy_ratio(voiced, A["RAW_SAMPLE_RATE"], lo2, hi2, rlo, rhi)
    return r1, r2


# 设备档次分层阈值表（M1 P6 标定前的保守占位；标定后替换数值，结构不变）
R1R2_THRESHOLDS: dict[str, dict[str, float]] = {
    "issued_wired_headset": {"r1_min": 0.02, "r2_min": 0.005},
    "builtin_mic": {"r1_min": 0.01, "r2_min": 0.002},
    "unknown": {"r1_min": 0.005, "r2_min": 0.001},
}


@dataclass
class SpectralReport:
    r1: float = 0.0
    r2: float = 0.0
    narrowband_hard_block: bool = False   # 确凿 3.4kHz 一刀切
    over_threshold_warn: bool = False     # 其余超阈 → 告警人工复核
    reason: str | None = None


def spectral_qc(x_48k: np.ndarray, speech_mask: np.ndarray,
                device_tier: str = "unknown") -> SpectralReport:
    """分层频谱质检。硬拦截仅限确凿蓝牙 HFP 频宽坍塌。"""
    r1, r2 = r1_r2(x_48k, speech_mask)
    rep = SpectralReport(r1=r1, r2=r2)
    x = np.asarray(x_48k)
    voiced = x[np.asarray(speech_mask, dtype=bool)]
    if len(voiced) < 256:
        return rep
    # 确凿一刀切：3.4kHz 以上能量几乎为零（相对参考带 < −40dB）
    cutoff = QC["NARROWBAND_CUTOFF_HZ"]
    rlo, rhi = QC["REF_BAND_HZ"]
    above = band_energy_ratio(voiced, A["RAW_SAMPLE_RATE"],
                              cutoff + 200, A["RAW_SAMPLE_RATE"] / 2, rlo, rhi)
    if above < 1e-4:
        rep.narrowband_hard_block = True
        rep.reason = f"3.4kHz 以上能量比 {above:.2e} < 1e-4，疑似 8k 蓝牙 HFP"
        return rep
    th = R1R2_THRESHOLDS.get(device_tier, R1R2_THRESHOLDS["unknown"])
    if r1 < th["r1_min"] or r2 < th["r2_min"]:
        rep.over_threshold_warn = True
        rep.reason = (f"R1={r1:.4f}/R2={r2:.4f} 低于 {device_tier} 档阈值 "
                      f"{th}，告警进人工频谱复核")
    return rep


@dataclass
class ProcessingReport:
    suspected_ns: bool = False
    suspected_aec: bool = False
    ns_cv: float | None = None            # 静音段短时 RMS 变异系数
    aec_drop_db: float | None = None      # 重叠区间电平相对自身趋势的骤降
    calibrated: bool = False
    verdict: str = "ok"                   # ok | warn | block（未标定只 warn）
    reasons: list[str] = field(default_factory=list)


# 未标定占位阈值（M1 P6 用已知已处理/未处理样本对标定后替换）
_NS_CV_MAX = 0.05          # 静音段 RMS 变异系数低于此值 → 疑似 NS
_AEC_DROP_DB_MIN = 6.0     # 重叠区电平骤降超过此 dB → 疑似 AEC（P6 同款判据）


def suspected_processing(x_48k: np.ndarray, sr: int,
                         others: list[np.ndarray],
                         own_vad: np.ndarray | None = None,
                         other_vads: list[np.ndarray] | None = None) -> ProcessingReport:
    """两项离线可测的"疑似被处理"检测（§4.3 M4）。

    others / other_vads：其他分轨 PCM 与其 VAD（重叠区间由其他分轨 VAD 定位）。
    未标定（QC.SUSPECTED_PROCESSING_CALIBRATED=false）时命中只告警不重录。
    """
    from src.pipeline.vad import EnergyVad
    rep = ProcessingReport(calibrated=bool(QC["SUSPECTED_PROCESSING_CALIBRATED"]))
    x = np.asarray(x_48k, dtype=np.float64) / 32768.0
    n = len(x)
    if n == 0:
        return rep
    vad = EnergyVad()
    own = np.asarray(own_vad, dtype=bool) if own_vad is not None else vad.speech_mask(x_48k, sr)

    # ① 静音段底噪平稳度：非语音区 20ms RMS 的变异系数
    silence = ~own
    f = max(1, sr // 50)
    nf = n // f
    if nf >= 25:  # 至少 0.5s 静音
        frames = x[:nf * f].reshape(nf, f)
        sil_frames = silence[:nf * f].reshape(nf, f).mean(axis=1) > 0.9
        rms = np.sqrt(np.mean(frames[sil_frames] ** 2, axis=1))
        rms = rms[rms > 1e-7]  # 排除数字静音（全 0 帧不是底噪）
        if len(rms) >= 25:
            cv = float(np.std(rms) / np.mean(rms))
            rep.ns_cv = cv
            if cv < _NS_CV_MAX:
                rep.suspected_ns = True
                rep.reasons.append(f"静音段 RMS 变异系数 {cv:.4f} < {_NS_CV_MAX}，疑似 NS")

    # ② 双讲段近端能量骤降：其他轨 VAD 定位重叠区，本轨电平相对自身单讲趋势
    if other_vads:
        overlap = np.zeros(n, dtype=bool)
        for ov in other_vads:
            m = min(n, len(ov))
            overlap[:m] |= np.asarray(ov[:m], dtype=bool)
        both = own & overlap
        solo = own & ~overlap
        if np.count_nonzero(both) >= sr // 5 and np.count_nonzero(solo) >= sr // 5:
            e_both = float(np.mean(x[both] ** 2))
            e_solo = float(np.mean(x[solo] ** 2))
            if e_both > 1e-12 and e_solo > 1e-12:
                drop = 10 * np.log10(e_solo / e_both)
                rep.aec_drop_db = float(drop)
                if drop > _AEC_DROP_DB_MIN:
                    rep.suspected_aec = True
                    rep.reasons.append(
                        f"双讲段电平骤降 {drop:.1f}dB > {_AEC_DROP_DB_MIN}dB，疑似 AEC")

    if rep.suspected_ns or rep.suspected_aec:
        rep.verdict = "block" if rep.calibrated else "warn"
    return rep


def crosstalk_db(track_a: np.ndarray, track_b: np.ndarray) -> float:
    """串音泄漏：两轨归一化互相关峰值能量占比（dB，§4.3 −25dB 门禁）。

    返回 20·log10(max|ncc|)。 independent 轨接近 −∞；泄漏轨接近 0。
    """
    a = np.asarray(track_a, dtype=np.float64)
    b = np.asarray(track_b, dtype=np.float64)
    n = min(len(a), len(b))
    if n < 256:
        return -120.0
    a, b = a[:n], b[:n]
    ea, eb = float(np.dot(a, a)), float(np.dot(b, b))
    if ea < 1e-12 or eb < 1e-12:
        return -120.0
    from scipy.signal import fftconvolve
    corr = fftconvolve(a, b[::-1], mode="full")
    peak = float(np.max(np.abs(corr))) / np.sqrt(ea * eb)
    return float(20 * np.log10(max(peak, 1e-12)))


__all__ = ["band_energy_ratio", "r1_r2", "spectral_qc", "SpectralReport",
           "suspected_processing", "ProcessingReport", "crosstalk_db",
           "R1R2_THRESHOLDS"]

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


_WELCH_NPERSEG = 4096
# 分块 Welch：每块 2^22 采样（≈87s@48k），float64 临时量 ≤ 32MB，与时长无关
_WELCH_CHUNK = _WELCH_NPERSEG * 1024


def _welch_psd(x: np.ndarray, sr: int) -> tuple[np.ndarray, np.ndarray] | None:
    """长度加权的分块 Welch 平均功率谱（等价于整段 Welch 的段平均）。"""
    from scipy.signal import welch
    n = len(x)
    if n < 256:
        return None
    nper = min(_WELCH_NPERSEG, n)
    if n <= _WELCH_CHUNK:
        return welch(np.asarray(x, dtype=np.float64), fs=sr, nperseg=nper)
    acc = None
    wsum = 0.0
    f = None
    for s in range(0, n, _WELCH_CHUNK):
        blk = x[s:s + _WELCH_CHUNK]
        if len(blk) < nper:
            continue
        f, p = welch(np.asarray(blk, dtype=np.float64), fs=sr, nperseg=nper)
        acc = p * len(blk) if acc is None else acc + p * len(blk)
        wsum += len(blk)
    if acc is None:
        return None
    return f, acc / wsum


def _band_ratio_from_psd(fp, lo: float, hi: float,
                         ref_lo: float, ref_hi: float) -> float:
    if fp is None:
        return 0.0
    f, p = fp
    num = float(p[(f >= lo) & (f < hi)].sum())
    den = float(p[(f >= ref_lo) & (f < ref_hi)].sum())
    return num / den if den > 1e-30 else 0.0


def band_energy_ratio(x: np.ndarray, sr: int, lo: float, hi: float,
                      ref_lo: float, ref_hi: float) -> float:
    """E[lo–hi] / E[ref_lo–ref_hi]（功率比，Welch 谱；长信号分块平均）。"""
    return _band_ratio_from_psd(_welch_psd(np.asarray(x), sr), lo, hi, ref_lo, ref_hi)


def r1_r2(x_48k: np.ndarray, speech_mask: np.ndarray | None = None) -> tuple[float, float]:
    """计算 R1/R2（§4.3）。speech_mask=None 时用整段信号。"""
    x = np.asarray(x_48k)
    voiced = x if speech_mask is None else x[np.asarray(speech_mask, dtype=bool)]
    fp = _welch_psd(voiced, A["RAW_SAMPLE_RATE"])
    if fp is None:
        return 0.0, 0.0
    rlo, rhi = QC["REF_BAND_HZ"]
    lo1, hi1 = QC["R1_BAND_HZ"]
    lo2, hi2 = QC["R2_BAND_HZ"]
    return (_band_ratio_from_psd(fp, lo1, hi1, rlo, rhi),
            _band_ratio_from_psd(fp, lo2, hi2, rlo, rhi))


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


def spectral_qc(x_48k: np.ndarray, speech_mask: np.ndarray | None,
                device_tier: str = "unknown",
                capture_rate: int | None = None) -> SpectralReport:
    """分层频谱质检。硬拦截仅限确凿蓝牙 HFP 频宽坍塌。

    只抽取一次采样、只算一次功率谱，R1/R2/窄带判据共用。

    speech_mask=None（流水线默认，不跑 VAD）：用整条开麦数据。闭麦/未覆盖处是
    数字零，对各频带功率的贡献都为 0，频带**比值**不受影响；开麦中的停顿/底噪
    会被计入，R1/R2 数值略有不同，但"3.4kHz 以上一刀切"的窄带判据不受影响
    （蓝牙 HFP 的高频在噪声里同样为零）。

    capture_rate：设备实际采集率（客户端已重采样到 48k）。≠48000 时其奈奎斯特
    以上本就无能量——该频带的阈值判据跳过，窄带"一刀切"降级为告警（采集侧已
    如实申报，不做硬拦截）。
    """
    x = np.asarray(x_48k)
    voiced = x if speech_mask is None else x[np.asarray(speech_mask, dtype=bool)]
    sr = A["RAW_SAMPLE_RATE"]
    fp = _welch_psd(voiced, sr)
    del voiced
    if fp is None:
        return SpectralReport()
    rlo, rhi = QC["REF_BAND_HZ"]
    # 参考带（话音带）完全无能量 = 整段数字静音：无从判断频宽，不下结论
    # （否则 0/0 记为 0 会被误判为"3.4kHz 一刀切"硬拦截整场）
    f_, p_ = fp
    if float(p_[(f_ >= rlo) & (f_ < rhi)].sum()) <= 1e-30:
        return SpectralReport()
    lo1, hi1 = QC["R1_BAND_HZ"]
    lo2, hi2 = QC["R2_BAND_HZ"]
    r1 = _band_ratio_from_psd(fp, lo1, hi1, rlo, rhi)
    r2 = _band_ratio_from_psd(fp, lo2, hi2, rlo, rhi)
    rep = SpectralReport(r1=r1, r2=r2)
    # 确凿一刀切：3.4kHz 以上能量几乎为零（相对参考带 < −40dB）
    cutoff = QC["NARROWBAND_CUTOFF_HZ"]
    above = _band_ratio_from_psd(fp, cutoff + 200, sr / 2, rlo, rhi)
    resampled = capture_rate is not None and int(capture_rate) != sr
    if above < 1e-4:
        if resampled:
            rep.over_threshold_warn = True
            rep.reason = (f"3.4kHz 以上能量比 {above:.2e} < 1e-4；设备采集率 "
                          f"{capture_rate}Hz（客户端重采样），窄带告警进人工复核")
            return rep
        rep.narrowband_hard_block = True
        rep.reason = f"3.4kHz 以上能量比 {above:.2e} < 1e-4，疑似 8k 蓝牙 HFP"
        return rep
    th = R1R2_THRESHOLDS.get(device_tier, R1R2_THRESHOLDS["unknown"])
    nyq = (int(capture_rate) / 2.0) if resampled else sr / 2.0
    r1_band_ok = nyq >= QC["R1_BAND_HZ"][1]
    r2_band_ok = nyq >= QC["R2_BAND_HZ"][1]
    if (r1_band_ok and r1 < th["r1_min"]) or (r2_band_ok and r2 < th["r2_min"]):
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


# 流式处理块大小（20ms 帧的整数倍）：float64 临时量与会话时长无关
_STREAM_FRAMES = 1 << 14


def suspected_processing(x_48k: np.ndarray, sr: int,
                         others: list[np.ndarray],
                         own_vad: np.ndarray | None = None,
                         other_vads: list[np.ndarray] | None = None,
                         overlap_mask: np.ndarray | None = None) -> ProcessingReport:
    """两项离线可测的"疑似被处理"检测（§4.3 M4）。

    others / other_vads：其他分轨 PCM 与其 VAD（重叠区间由其他分轨 VAD 定位）。
    overlap_mask：可选，直接给出"其他任一轨在说话"的逐采样掩码（调用方
    预先合并，避免同时持有 N−1 条整场 VAD）。与 other_vads 二选一。
    未标定（QC.SUSPECTED_PROCESSING_CALIBRATED=false）时命中只告警不重录。

    全程分块流式累加，不物化整场 float64 副本。
    """
    from src.pipeline.vad import EnergyVad
    rep = ProcessingReport(calibrated=bool(QC["SUSPECTED_PROCESSING_CALIBRATED"]))
    x = np.asarray(x_48k)
    n = len(x)
    if n == 0:
        return rep
    own = (np.asarray(own_vad, dtype=bool) if own_vad is not None
           else EnergyVad().speech_mask(x, sr))
    if overlap_mask is None and other_vads:
        overlap_mask = np.zeros(n, dtype=bool)
        for ov in other_vads:
            m = min(n, len(ov))
            overlap_mask[:m] |= np.asarray(ov[:m], dtype=bool)
    if overlap_mask is not None and len(overlap_mask) < n:
        om = np.zeros(n, dtype=bool)
        om[:len(overlap_mask)] = overlap_mask
        overlap_mask = om
    is_int = x.dtype == np.int16
    f = max(1, sr // 50)
    nf = n // f
    block = _STREAM_FRAMES * f

    sil_rms: list[np.ndarray] = []
    e_both = e_solo = 0.0
    c_both = c_solo = 0
    for s in range(0, n, block):
        e = min(n, s + block)
        xb = x[s:e].astype(np.float64)
        if is_int:
            xb /= 32768.0
        ob = own[s:e]
        # ① 静音段底噪平稳度：非语音区 20ms RMS 的变异系数（仅完整帧）
        fe = min(e, nf * f)
        if fe > s:
            k = (fe - s) // f
            frames = xb[:k * f].reshape(k, f)
            sil_frames = (~ob[:k * f]).reshape(k, f).mean(axis=1) > 0.9
            if np.any(sil_frames):
                sil_rms.append(np.sqrt(np.mean(frames[sil_frames] ** 2, axis=1)))
        # ② 双讲/单讲能量累加
        if overlap_mask is not None:
            ovb = overlap_mask[s:e]
            both = ob & ovb
            solo = ob & ~ovb
            nb, ns = int(np.count_nonzero(both)), int(np.count_nonzero(solo))
            if nb:
                e_both += float(np.sum(xb[both] ** 2))
                c_both += nb
            if ns:
                e_solo += float(np.sum(xb[solo] ** 2))
                c_solo += ns

    if nf >= 25 and sil_rms:  # 至少 0.5s 静音
        rms = np.concatenate(sil_rms)
        rms = rms[rms > 1e-7]  # 排除数字静音（全 0 帧不是底噪）
        if len(rms) >= 25:
            cv = float(np.std(rms) / np.mean(rms))
            rep.ns_cv = cv
            if cv < _NS_CV_MAX:
                rep.suspected_ns = True
                rep.reasons.append(f"静音段 RMS 变异系数 {cv:.4f} < {_NS_CV_MAX}，疑似 NS")

    if overlap_mask is not None and c_both >= sr // 5 and c_solo >= sr // 5:
        mb, ms = e_both / c_both, e_solo / c_solo
        if mb > 1e-12 and ms > 1e-12:
            drop = 10 * np.log10(ms / mb)
            rep.aec_drop_db = float(drop)
            if drop > _AEC_DROP_DB_MIN:
                rep.suspected_aec = True
                rep.reasons.append(
                    f"双讲段电平骤降 {drop:.1f}dB > {_AEC_DROP_DB_MIN}dB，疑似 AEC")

    if rep.suspected_ns or rep.suspected_aec:
        rep.verdict = "block" if rep.calibrated else "warn"
    return rep


# 串音搜索的最大时延（秒）：泄漏路径（同室声学 + 网络/对齐残差）远小于 1s
CROSSTALK_MAX_LAG_SEC = 1.0
# 分块长度（秒）：每块 float64 临时量 ≈ 块长×(2+…)，与会话时长无关
_XT_BLOCK_SEC = 30.0


def crosstalk_db(track_a: np.ndarray, track_b: np.ndarray, sr: int | None = None,
                 max_lag_sec: float = CROSSTALK_MAX_LAG_SEC) -> float:
    """串音泄漏：两轨归一化互相关峰值能量占比（dB，§4.3 −25dB 门禁）。

    返回 20·log10(max_{|k|≤L} |Σ a[i]·b[i+k]| / sqrt(Ea·Eb))。独立轨接近 −∞；
    泄漏轨接近 0。只在 ±max_lag 内搜索，并按块累加各时延的内积——结果与
    整段互相关在该时延范围内完全一致，但内存 O(块长)、计算 O(N·log 块长)。
    sr 缺省按交付域（48k）；流水线传 16k 分析副本以控制两两比较的开销。
    """
    from scipy.signal import fftconvolve
    sr = int(sr or A["OUT_SAMPLE_RATE"])
    a = np.asarray(track_a)
    b = np.asarray(track_b)
    n = min(len(a), len(b))
    if n < 256:
        return -120.0
    a, b = a[:n], b[:n]
    ea = float(np.dot(a.astype(np.float64), a.astype(np.float64)))
    eb = float(np.dot(b.astype(np.float64), b.astype(np.float64)))
    if ea < 1e-12 or eb < 1e-12:
        return -120.0
    L = max(0, min(n - 1, int(round(max_lag_sec * sr))))
    blk = max(4 * L + 1, int(_XT_BLOCK_SEC * sr))
    corr = np.zeros(2 * L + 1, dtype=np.float64)
    for s in range(0, n, blk):
        e = min(n, s + blk)
        ab = a[s:e].astype(np.float64)
        # b 窗口 [s−L, e+L)，越界补零 → corr[k+L] += Σ_i a[s+i]·b[s+i+k]
        bw = np.zeros(e - s + 2 * L, dtype=np.float64)
        lo, hi = max(0, s - L), min(n, e + L)
        bw[lo - (s - L):hi - (s - L)] = b[lo:hi]
        corr += fftconvolve(bw, ab[::-1], mode="valid")
    peak = float(np.max(np.abs(corr))) / np.sqrt(ea * eb)
    return float(20 * np.log10(max(peak, 1e-12)))


__all__ = ["band_energy_ratio", "r1_r2", "spectral_qc", "SpectralReport",
           "suspected_processing", "ProcessingReport", "crosstalk_db",
           "R1R2_THRESHOLDS"]

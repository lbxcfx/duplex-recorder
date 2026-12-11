"""M13 align：Δ2 互相关对齐 + PSR 筛选 + 稳健回归。

方案 v3.0 §3.3.4 / §4.2：
  - 仅在 VAD=1 且 loss_mask==0 的自适应窗口上做互相关；
  - PSR（峰值显著性）筛高置信窗口；
  - 对窗口偏移序列做稳健回归（Huber IRLS），拟合 初始偏移 + 线性 drift；
  - 置信度：高（窗≥3 且残差<5ms）/ 中（窗 1–2 且残差<5ms）/
    低（窗≥1 但残差≥5ms → xcorr_rejected）/ 无（窗=0 → arrival_only）。

约定（与 M15 贴回共享）：
  offset(t) = offset_samples + drift × t        （t 为参考轨采样位置）
  含义：参考轨位置 t 的内容 = 本地轨位置 t − offset(t) 的内容。
  即 offset > 0 表示本地轨内容在时间上领先参考轨。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Literal

import numpy as np
from scipy.signal import fftconvolve

from contracts import ALIGN, A


@dataclass
class AlignResult:
    offset_samples: int = 0
    drift_ppm: float = 0.0
    residual_ms: float = float("inf")
    valid_windows: int = 0
    confidence: Literal["high", "medium", "low", "unavailable"] = "unavailable"
    align_method: Literal["xcorr_high", "xcorr_medium", "xcorr_rejected", "arrival_only"] = "arrival_only"
    window_offsets: list[tuple[int, int]] = field(default_factory=list)

    @property
    def usable(self) -> bool:
        """是否可用于贴回补偿与边界判定（§4.2 表格）。"""
        return self.align_method in ("xcorr_high", "xcorr_medium")

    def offset_at(self, t_sample: int | float) -> float:
        return self.offset_samples + self.drift_ppm * 1e-6 * t_sample


def _clean_windows(vad: np.ndarray | None, mask_samples: np.ndarray,
                   min_len: int, max_len: int) -> list[tuple[int, int]]:
    """mask==0（且给定 vad 时 VAD=1）的连续区间 → 自适应窗口 [start, end)。

    长区间切成 ≤ max_len 的窗口；不足 min_len 的丢弃。
    vad=None（流水线默认，不跑 VAD）：只按参考轨无丢包选窗；静音/纯噪声窗口
    由 xcorr_offset 的零能量检查与 PSR 门限剔除，Huber 回归再抗离群。
    """
    clean = np.asarray(mask_samples) == 0
    if vad is not None:
        clean = clean & np.asarray(vad, dtype=bool)
    if len(clean) == 0:
        return []
    d = np.diff(clean.astype(np.int8))
    starts = (np.flatnonzero(d == 1) + 1).tolist()
    ends = (np.flatnonzero(d == -1) + 1).tolist()
    if clean[0]:
        starts.insert(0, 0)
    if clean[-1]:
        ends.append(len(clean))
    out: list[tuple[int, int]] = []
    for s, e in zip(starts, ends):
        while e - s >= min_len:
            w_end = min(s + max_len, e)
            out.append((s, w_end))
            s = w_end
    return out


def xcorr_offset(local: np.ndarray, ref_win: np.ndarray,
                 search_radius: int, center: int | None = None) -> tuple[int, float] | None:
    """在 local 中滑动搜索 ref_win，返回 (local 起点 k, psr)。

    为消除长窗互相关的三角包络偏置（fftconvolve valid 模式下两端重叠样本数
    少、能量天然偏低），使用**归一化互相关**：
        ncc[k] = Σ a[k+i]·b[i] / sqrt(Σ a[k+i]² · Σ b²)
    搜索范围限制在 center ± search_radius（center 缺省为区间中点）。
    PSR = (peak − sidelobe_mean) / sidelobe_std，旁瓣排除主峰邻域。
    """
    n = len(ref_win)
    if n == 0 or len(local) < n:
        return None
    a = local.astype(np.float64)
    b = ref_win.astype(np.float64)
    b = b - b.mean()
    b_energy = float(np.dot(b, b))
    if b_energy < 1e-9:
        return None
    # corr[k] = Σ a[k+i]·b[i]，k 为 local 中的滑动起点
    corr = fftconvolve(a, b[::-1], mode="valid")
    if len(corr) == 0:
        return None
    # 滑动窗口能量（前缀和），用于归一化
    a2 = np.concatenate([[0.0], np.cumsum(a * a)])
    win_energy = a2[n:] - a2[:-n]
    ncc = corr / np.sqrt(np.maximum(win_energy * b_energy, 1e-12))

    k_lo, k_hi = 0, len(ncc) - 1
    if center is not None:
        k_lo = max(0, center - search_radius)
        k_hi = min(len(ncc) - 1, center + search_radius)
    if k_hi < k_lo:
        return None
    seg = ncc[k_lo:k_hi + 1]
    k = k_lo + int(np.argmax(seg))
    peak = float(ncc[k])
    if peak <= 0:
        return None
    if center is not None and (k == k_lo or k == k_hi):
        # 峰贴在搜索边界：真峰在搜索范围之外（或根本不存在），结果不可信
        return None
    excl = max(2, A["FRAME_SAMPLES_RAW"] // 48)  # 主峰邻域 ±~20 采样
    side = np.concatenate([seg[:max(0, k - k_lo - excl)],
                           seg[min(len(seg), k - k_lo + excl + 1):]])
    if len(side) < 8:
        return None
    std = float(np.std(side))
    if std < 1e-9:
        return None
    psr = (peak - float(np.mean(side))) / std
    # 抛物线插值细化到亚采样（窗口内漂移使真峰落在两采样之间）
    k_rel = k - k_lo
    if 0 < k_rel < len(seg) - 1:
        y0, y1, y2 = float(seg[k_rel - 1]), peak, float(seg[k_rel + 1])
        denom = y0 - 2 * y1 + y2
        if denom < -1e-12:
            frac = 0.5 * (y0 - y2) / denom
            if abs(frac) <= 0.5:
                return k + frac, float(psr)
    return float(k), float(psr)


def _huber_regression(ts: np.ndarray, offsets: np.ndarray,
                      delta: float) -> tuple[float, float, float]:
    """IRLS Huber 拟合 offset = b0 + b1·t。返回 (b0, b1, robust_residual_rms)。"""
    X = np.column_stack([np.ones_like(ts), ts])
    w = np.ones(len(ts))
    beta = np.linalg.lstsq(X, offsets, rcond=None)[0]
    for _ in range(30):
        r = offsets - X @ beta
        sigma = max(1e-9, 1.4826 * float(np.median(np.abs(r - np.median(r)))))
        u = np.abs(r) / sigma
        w_new = np.where(u <= delta, 1.0, delta / np.maximum(u, 1e-9))
        WX = X * w_new[:, None]
        beta_new = np.linalg.lstsq(WX, offsets * w_new, rcond=None)[0]
        if np.allclose(beta_new, beta, rtol=1e-10, atol=1e-10):
            beta = beta_new
            break
        beta = beta_new
    r = offsets - X @ beta
    # 残差用内点 RMS（剔除 Huber 降权点），避免离群窗污染验收指标
    inlier = np.abs(r) <= delta * max(1e-9, 1.4826 * float(np.median(np.abs(r - np.median(r)))))
    rr = r[inlier] if np.any(inlier) else r
    return float(beta[0]), float(beta[1]), float(np.sqrt(np.mean(rr * rr)))


def estimate(local: np.ndarray, ref: np.ndarray, mask: np.ndarray,
             vad: np.ndarray | None, sr: int,
             search_radius_ms: float | None = None) -> AlignResult:
    """Δ2 对齐估计主入口。

    参数：
      local：本地轨（开麦段拼接后的原始域 PCM，位置 = 原始域索引 − 段起点）
      ref：  整场参考轨（原始域，位置 = 会话采样位置）
      mask： 参考轨帧级 loss_mask（uint8）
      vad：  参考轨逐采样语音掩码（可选；None = 仅按 mask==0 选窗）
      sr：   原始采样率（48000）

    注意：local 的位置基准由调用方保证——本函数假设 local[i] 对应
    参考域位置 i + local_base，其中 local_base 通过传入 ref 的裁剪隐含表达。
    实际使用中（M21），调用方对每个开麦段传入 ref 全量与 local 段，
    并以段起点为搜索中心；见 estimate_segment。
    """
    from src.pipeline.io import expand_mask
    mask_samples = expand_mask(mask, len(ref))
    min_len = int(ALIGN["WINDOW_MIN_MS"] * sr / 1000)
    max_len = int(ALIGN["WINDOW_MAX_MS"] * sr / 1000)
    radius = int((search_radius_ms if search_radius_ms is not None
                  else ALIGN["E_ARRIVAL_UPPER_BOUND_MS"] * 4) * sr / 1000)
    windows = _clean_windows(vad, mask_samples, min_len, max_len)

    pts: list[tuple[float, float]] = []
    for s, e in windows:
        lo = s - radius
        hi = e + radius
        if lo < 0 or hi > len(local):
            # 搜索范围被本地轨边界截断：真匹配可能落在轨外，互相关会锁定伪峰
            continue
        res = xcorr_offset(local[lo:hi], ref[s:e], radius, center=s - lo)
        if res is None:
            continue
        k, psr = res
        if psr < ALIGN["PSR_MIN"]:
            continue
        local_start = lo + k
        t_mid = (s + e) / 2.0      # 峰位对应窗口中心，回归自变量须用中心
        offset = t_mid - (local_start + (e - s) / 2.0)   # offset>0：本地领先参考
        pts.append((float(t_mid), float(offset)))

    return _fit(pts, sr)


def estimate_segment(local_seg: np.ndarray, seg_start: int,
                     ref: np.ndarray, mask: np.ndarray, vad: np.ndarray | None,
                     sr: int, search_radius_ms: float | None = None) -> AlignResult:
    """对一个开麦段做对齐（M21 实际使用的入口）。

    local_seg[i] 的原始域位置 = seg_start + i。
    返回的 offset_samples 以**会话原始域**为基准：
      ref 位置 t 的内容 = local_seg 位置 t − seg_start − offset(t)。
    """
    min_len = int(ALIGN["WINDOW_MIN_MS"] * sr / 1000)
    max_len = int(ALIGN["WINDOW_MAX_MS"] * sr / 1000)
    radius = int((search_radius_ms if search_radius_ms is not None
                  else ALIGN["E_ARRIVAL_UPPER_BOUND_MS"] * 4) * sr / 1000)
    seg_end = seg_start + len(local_seg)
    # 只在本段覆盖的参考轨区间上找干净窗：掩码/VAD 均按段切片展开，
    # 避免每段重建一次整场采样级掩码（45min 时每段 ~130MB）。
    lo_v, hi_v = max(0, seg_start), min(len(ref), seg_end)
    if hi_v <= lo_v:
        return AlignResult()
    frame = A["FRAME_SAMPLES_RAW"]
    mask_arr = np.asarray(mask)
    mask_slice = np.full(hi_v - lo_v, 1, dtype=np.uint8)   # 掩码缺失处视为不可用
    f0 = lo_v // frame
    f1 = min(len(mask_arr), (hi_v + frame - 1) // frame)
    if f1 > f0:
        expanded = np.repeat(mask_arr[f0:f1], frame)
        off = lo_v - f0 * frame
        m = min(len(mask_slice), len(expanded) - off)
        if m > 0:
            mask_slice[:m] = expanded[off:off + m]
    windows = [(s + lo_v, e + lo_v) for s, e in
               _clean_windows(None if vad is None else np.asarray(vad[lo_v:hi_v], dtype=bool),
                              mask_slice, min_len, max_len)]

    pts: list[tuple[float, float]] = []
    for s, e in windows:
        if s < seg_start or e > seg_end:
            continue
        lo = s - seg_start - radius
        hi = e - seg_start + radius
        if lo < 0 or hi > len(local_seg):
            # 窗口距段边界不足一个搜索半径：真匹配位置可能在段外（offset 方向），
            # 被截断的搜索区只会锁定伪峰（实测出现 −5781 vs 真值 1928 的离群点，
            # 拖垮整段回归）。此类窗口直接跳过——段边界 ±200ms 本就是禁区（§4.2）。
            continue
        res = xcorr_offset(local_seg[lo:hi], ref[s:e], radius,
                           center=s - seg_start - lo)
        if res is None:
            continue
        k, psr = res
        if psr < ALIGN["PSR_MIN"]:
            continue
        local_start_abs = seg_start + lo + k
        t_mid = (s + e) / 2.0      # 峰位对应窗口中心，回归自变量须用中心
        offset = t_mid - (local_start_abs + (e - s) / 2.0)
        pts.append((float(t_mid), float(offset)))
    return _fit(pts, sr)


def _fit(pts: list[tuple[float, float]], sr: int) -> AlignResult:
    if not pts:
        return AlignResult()
    ts = np.array([p[0] for p in pts], dtype=np.float64)
    offs = np.array([p[1] for p in pts], dtype=np.float64)
    if len(pts) == 1:
        b0, b1, resid = float(offs[0]), 0.0, 0.0
    else:
        delta = ALIGN["RESIDUAL_MS"] * sr / 1000  # Huber δ = 5ms 对应采样数
        b0, b1, resid = _huber_regression(ts, offs, delta)
    resid_ms = resid * 1000.0 / sr
    n_win = len(pts)
    if resid_ms < ALIGN["RESIDUAL_MS"]:
        if n_win >= ALIGN["MIN_WINDOWS_HIGH"]:
            conf, method = "high", "xcorr_high"
        else:
            conf, method = "medium", "xcorr_medium"
    else:
        conf, method = "low", "xcorr_rejected"
    return AlignResult(
        offset_samples=int(round(b0)),
        drift_ppm=float(b1 * 1e6),
        residual_ms=float(resid_ms),
        valid_windows=n_win,
        confidence=conf,
        align_method=method,
        window_offsets=[(int(t), int(round(o))) for t, o in pts],
    )


__all__ = ["AlignResult", "estimate", "estimate_segment", "xcorr_offset"]

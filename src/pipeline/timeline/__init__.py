"""M15 timeline：原始域时间轴贴回 + 等长钉死。

方案 v3.0 §3.5 ②④：
  - 按拟合偏移将各开麦段贴回 [T0, T_end]；
  - 闭麦/未进房/离场补数字静音（全 0）；超出 T_end 截断；
  - 最终采样点数严格 == N（16k 域钉死在重采样后执行）。

坐标与符号约定（与 M13 一致）：
  offset(t) = offset_samples + drift×t
  参考轨（会话域）位置 t 的内容 = 本地段位置 t − seg_start − offset(t)。
  贴回即求逆映射：本地段位置 u（绝对原始域 pos = seg_start + u）
  → 会话域位置 t，满足 t − offset(t) = pos，即
      t = (pos + offset_samples) / (1 + drift)。
"""
from __future__ import annotations

import numpy as np

from contracts import A


def paste_back(segments: list[dict], aligns: list, total_samples: int,
               sr: int) -> np.ndarray:
    """把开麦段贴回会话原始域等长轨。

    segments：[{"segment": {...}, "samples": int16 ndarray}]（M11 装载结果）
    aligns：  与 segments 一一对应的 AlignResult；不可用（rejected/arrival_only）
              时按 offset=0, drift=0 到达锚定贴回（§4.2 M5）。
    返回：长度 == total_samples 的 int16 轨（未覆盖处为数字静音 0）。
    """
    if len(segments) != len(aligns):
        raise ValueError("segments 与 aligns 必须一一对应")
    out = np.zeros(total_samples, dtype=np.int16)
    for item, al in zip(segments, aligns):
        seg = item["segment"]
        x = item["samples"]
        seg_start = seg["audio_sample_index_start"]
        usable = getattr(al, "usable", False)
        b0 = float(al.offset_samples) if usable else 0.0
        drift = al.drift_ppm * 1e-6 if usable else 0.0
        n = len(x)
        # 逆映射：t = (pos + b0) / (1 + drift)，pos = seg_start + u
        u = np.arange(n, dtype=np.float64)
        t = (seg_start + u + b0) / (1.0 + drift)
        t_int = np.floor(t).astype(np.int64)
        frac = t - t_int
        valid = (t_int >= 0) & (t_int < total_samples)
        ti = t_int[valid]
        fr = frac[valid]
        xv = x[valid].astype(np.float64)
        # 线性插值散布到会话域（相邻目标格可能重叠 → 用累加权重归一）
        acc = np.zeros(total_samples, dtype=np.float64)
        wsum = np.zeros(total_samples, dtype=np.float64)
        np.add.at(acc, ti, xv * (1 - fr))
        np.add.at(wsum, ti, 1 - fr)
        hi_ok = ti + 1 < total_samples   # 末端格的插值伙伴越界 → 只写本格
        np.add.at(acc, ti[hi_ok] + 1, xv[hi_ok] * fr[hi_ok])
        np.add.at(wsum, ti[hi_ok] + 1, fr[hi_ok])
        nz = wsum > 0
        vals = np.zeros(total_samples, dtype=np.float64)
        vals[nz] = acc[nz] / wsum[nz]
        # 只写入本段映射覆盖的格子（段间不重叠由 manifest I6 保证）
        mask = nz
        out[mask] = np.clip(np.round(vals[mask]), -32768, 32767).astype(np.int16)
    return out


def pin_length(x: np.ndarray, n: int) -> np.ndarray:
    """16k 域等长钉死（§3.5 ④）：超出截断、不足补零，严格 == n。"""
    x = np.asarray(x)
    if len(x) > n:
        return x[:n].copy()
    if len(x) < n:
        out = np.zeros(n, dtype=x.dtype)
        out[:len(x)] = x
        return out
    return x.copy()


def mute_boundary_exclusions(sp: dict, sr: int) -> list[tuple[int, int]]:
    """开关麦边界 ±200ms 禁区（§3.2 / §4.2），会话原始域区间。

    以 audio_sample_index 为权威边界（L-a），不用 click_mono_ms。
    段起点即开麦点、段终点即闭麦点（近似，段间为闭麦）。
    """
    from contracts import MUTE
    pad = int(MUTE["BOUNDARY_EXCLUSION_MS"] * sr / 1000)
    out = []
    for s in sp.get("recording_segments", []):
        a = s["audio_sample_index_start"]
        b = s["audio_sample_index_end"]
        out.append((max(0, a - pad), a + pad))
        out.append((max(0, b - pad), b + pad))
    return out


__all__ = ["paste_back", "pin_length", "mute_boundary_exclusions"]

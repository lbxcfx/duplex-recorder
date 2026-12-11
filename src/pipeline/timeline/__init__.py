"""M15 timeline：原始域时间轴贴回 + 等长钉死。

方案 v3.0 §3.5 ②④：
  - 按拟合偏移将各开麦段贴回 [T0, T_end]；
  - 闭麦/未进房/离场补数字静音（全 0）；超出 T_end 截断；
  - 最终采样点数严格 == N（交付域 48k，方案 v3.1）。

坐标与符号约定（与 M13 align 一致）：
  offset(t) = offset_samples + drift×t        （t 为会话域/参考轨采样位置）
  参考轨位置 t 的内容 = 本地绝对位置 pos = t − offset(t) = t(1 − drift) − offset_samples。
  贴回即求逆映射：t = (pos + offset_samples) / (1 − drift)。

drift 补偿的**唯一**位置就是这里的贴回（逆映射把本地时间尺度拉回会话域）。
交付链路不再重采样（方案 v3.1）；若下游另行重采样，不得再次补偿 drift。
热备修复段取自参考轨（已在会话域），须以 offset=0、drift=0 贴回。
"""
from __future__ import annotations

import numpy as np

from contracts import A

# 贴回分块大小（采样）：内存占用与段长无关，仅 O(BLOCK)
_BLOCK = 1 << 20


def room_position(pos: float, al) -> float:
    """本地绝对位置 → 会话域位置（逆映射）。al 不可用时按到达锚定原样返回。"""
    if al is not None and getattr(al, "usable", False):
        return (pos + float(al.offset_samples)) / (1.0 - al.drift_ppm * 1e-6)
    return float(pos)


def paste_back(segments: list[dict], aligns: list, total_samples: int,
               sr: int, out: np.ndarray | None = None) -> np.ndarray:
    """把开麦段贴回会话原始域等长轨。

    segments：[{"segment": {...}, "samples": int16 ndarray}]（M11 装载结果）
    aligns：  与 segments 一一对应的 AlignResult；不可用（rejected/arrival_only）
              或 None 时按 offset=0, drift=0 到达锚定贴回（§4.2 M5）。
    out：     可选的复用输出缓冲（长度 total_samples 的 int16）。
    返回：长度 == total_samples 的 int16 轨（未覆盖处为数字静音 0）。

    实现为"按目标格取样"（gather）：对会话域每个整数位置 t 反求本地位置
    u = t(1−d) − b0 − seg_start 并线性插值。分块处理，峰值内存 O(_BLOCK)，
    与段长、会话时长无关。drift=0 且 b0 为整数时退化为逐采样精确拷贝。
    """
    if len(segments) != len(aligns):
        raise ValueError("segments 与 aligns 必须一一对应")
    if out is None:
        out = np.zeros(total_samples, dtype=np.int16)
    elif len(out) != total_samples or out.dtype != np.int16:
        raise ValueError("out 缓冲必须为 int16 且长度 == total_samples")
    for item, al in zip(segments, aligns):
        seg = item["segment"]
        x = np.asarray(item["samples"])
        n = len(x)
        if n == 0:
            continue
        seg_start = int(seg["audio_sample_index_start"])
        usable = al is not None and getattr(al, "usable", False)
        b0 = float(al.offset_samples) if usable else 0.0
        d = al.drift_ppm * 1e-6 if usable else 0.0
        scale = 1.0 - d
        if abs(d) < 1e-12 and float(b0).is_integer():
            # 纯整数平移：直接切片拷贝（无插值误差，最快）
            t0 = seg_start + int(b0)
            a, b = max(0, t0), min(total_samples, t0 + n)
            if b > a:
                out[a:b] = x[a - t0:b - t0]
            continue
        # 目标格范围：u ∈ [0, n−1]
        t_lo = int(np.ceil((seg_start + b0) / scale))
        t_hi = int(np.floor((seg_start + n - 1 + b0) / scale))
        t_lo, t_hi = max(0, t_lo), min(total_samples - 1, t_hi)
        for bs in range(t_lo, t_hi + 1, _BLOCK):
            be = min(t_hi + 1, bs + _BLOCK)
            t = np.arange(bs, be, dtype=np.float64)
            u = t * scale - b0 - seg_start
            np.clip(u, 0.0, n - 1, out=u)
            i0 = np.floor(u).astype(np.int64)
            fr = u - i0
            i1 = np.minimum(i0 + 1, n - 1)
            v = x[i0].astype(np.float64) * (1.0 - fr) + x[i1].astype(np.float64) * fr
            out[bs:be] = np.clip(np.round(v), -32768, 32767).astype(np.int16)
    return out


def pin_length(x: np.ndarray, n: int) -> np.ndarray:
    """交付域等长钉死（§3.5 ④）：超出截断、不足补零，严格 == n。"""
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
    pad = int(round(MUTE["BOUNDARY_EXCLUSION_MS"] * sr / 1000))
    out = []
    for s in sp.get("recording_segments", []):
        a = s["audio_sample_index_start"]
        b = s["audio_sample_index_end"]
        out.append((max(0, a - pad), a + pad))
        out.append((max(0, b - pad), b + pad))
    return out


__all__ = ["paste_back", "pin_length", "mute_boundary_exclusions", "room_position"]

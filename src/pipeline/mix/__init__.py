"""M17 mix：归一化混音（float32 累加 + 超峰等比缩放）。

方案 v3.0 §6.2：
  - float32 累加全部保留分轨，不做压缩/AGC/降噪；
  - 仅 peak > 1.0 时按 MIX_TARGET_PEAK / peak 全局等比缩放；
  - 记录 mix_gain_db 供响度溯源；
  - 成分必须与交付分轨集合严格一致（由 M21 保证）。
"""
from __future__ import annotations

import numpy as np

from contracts import MIX


def mix_tracks(tracks: list[np.ndarray]) -> tuple[np.ndarray, float]:
    """返回 (mix float32, mix_gain_db)。所有输入必须等长。"""
    if not tracks:
        return np.zeros(0, dtype=np.float32), 0.0
    n = len(tracks[0])
    if any(len(t) != n for t in tracks):
        raise ValueError("混音成分必须等长（第一层等长门禁前置）")
    acc = np.zeros(n, dtype=np.float32)
    for t in tracks:
        acc += np.asarray(t, dtype=np.float32)
    peak = float(np.max(np.abs(acc))) if n else 0.0
    gain_db = 0.0
    if peak > 1.0:
        scale = MIX["TARGET_PEAK"] / peak
        acc *= np.float32(scale)
        gain_db = float(20 * np.log10(scale))
    return acc, gain_db


def clipping_samples(x_int16: np.ndarray) -> int:
    """连续满幅削波点数（§4.3：必须为 0）。"""
    x = np.asarray(x_int16)
    full = np.abs(x.astype(np.int32)) >= 32767
    if not np.any(full):
        return 0
    # 连续 ≥2 个满幅点计为削波（单点满幅可能是合法峰值）
    d = np.diff(full.astype(np.int8))
    starts = (np.flatnonzero(d == 1) + 1)
    ends = (np.flatnonzero(d == -1) + 1)
    if full[0]:
        starts = np.concatenate([[0], starts])
    if full[-1]:
        ends = np.concatenate([ends, [len(full)]])
    runs = ends - starts
    return int(np.sum(runs[runs >= 2]))


__all__ = ["mix_tracks", "clipping_samples"]

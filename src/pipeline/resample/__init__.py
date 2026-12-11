"""M16 resample：参考轨 16k → 48k 升采样 + int16 工具。

方案 v3.1：
  - 交付轨与采集同为 48kHz，**交付链路不再重采样**（漂移仍在 timeline.paste_back 补偿）；
  - 参考轨来自会中实时上行，按 16kHz 原样保存；流水线读入后用 soxr（VHQ）升到
    48k 原始域，供 Δ2 对齐、热备补洞与贴回使用。升采样不增加信息：补洞区间
    只含 8kHz 以下内容，标注以 source=ref 标明。
  - soxr 流式处理，峰值内存只与块长有关；输出已补偿滤波器时延（与输入逐采样对齐）。
"""
from __future__ import annotations

import numpy as np
import soxr

from contracts import A, RESAMPLE

# 流式处理块长（输入采样）：峰值内存 O(块长)，与会话时长无关
_STREAM_BLOCK = 1 << 20


def upsample_live_to_raw(x16: np.ndarray, n_out: int) -> np.ndarray:
    """16k int16 参考轨 → 48k int16，输出长度钉死为 n_out（不足补零、超出截断）。"""
    x = np.asarray(x16)
    if x.ndim != 1:
        raise ValueError("upsample 需要一维数组")
    out = np.zeros(int(n_out), dtype=np.int16)
    if len(x) == 0 or n_out <= 0:
        return out
    stream = soxr.ResampleStream(A["LIVE_SAMPLE_RATE"], A["RAW_SAMPLE_RATE"], 1,
                                 dtype="float32", quality=RESAMPLE["QUALITY"])
    pos = 0
    n = len(x)
    for s in range(0, n, _STREAM_BLOCK):
        e = min(n, s + _STREAM_BLOCK)
        blk = x[s:e].astype(np.float32) * np.float32(1.0 / 32768.0)
        y = stream.resample_chunk(blk, last=(e == n))
        k = min(len(y), len(out) - pos)
        if k > 0:
            out[pos:pos + k] = to_int16(y[:k])
            pos += k
    return out


def to_int16(x: np.ndarray) -> np.ndarray:
    """float [-1,1) → int16（四舍五入 + 饱和）。

    与输入侧 int16 / 32768 对称：int16 → float → int16 往返无增益损失。
    """
    y = np.round(np.asarray(x, dtype=np.float64) * 32768.0)
    np.clip(y, -32768, 32767, out=y)
    return y.astype(np.int16)


def clipped_samples(x16: np.ndarray) -> int:
    """int16 轨上处于满幅（饱和）的采样数（输入削波统计）。"""
    a = np.asarray(x16)
    return int(np.count_nonzero((a >= 32767) | (a <= -32768)))


__all__ = ["upsample_live_to_raw", "to_int16", "clipped_samples"]

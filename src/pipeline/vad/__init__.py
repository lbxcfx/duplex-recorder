"""M18 vad：VAD 引擎接口 + 能量门限默认实现 + 交互统计。

方案 v3.0 §4.3 / §2.2（N1 修正）：
  - VadEngine 可替换（默认 EnergyVad，生产可换 Silero）；
  - est_network_bias_ms 绑定 anchor_mode：
      arrival          → rtt_B（回应方）
      abs_capture_time → (rtt_A + rtt_B) / 2
    两式不可混用；mixed 时逐事件按回应方实际锚定计算。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol

import numpy as np

from contracts import A, BIAS, SESSION, SPEAKER

# 能量 VAD 的默认参数（工程默认值，非方案阈值；Silero 替换后不再使用）
_ENERGY_FRAME_MS = 20
_ENERGY_THRESHOLD_DBFS = -45.0
_ENERGY_HANGOVER_MS = 150


class VadEngine(Protocol):
    def speech_mask(self, x: np.ndarray, sr: int) -> np.ndarray:
        """逐采样 bool 语音掩码。"""
        ...


class EnergyVad:
    """能量门限 VAD（默认实现，可替换 Silero）。

    20ms 帧 RMS → dBFS 门限 + hangover 平滑。
    仅用于统计与窗口筛选，不作为交付质量硬门禁的唯一依据。
    """

    def __init__(self, threshold_dbfs: float = _ENERGY_THRESHOLD_DBFS,
                 hangover_ms: int = _ENERGY_HANGOVER_MS):
        self.threshold_dbfs = threshold_dbfs
        self.hangover_ms = hangover_ms

    def speech_mask(self, x: np.ndarray, sr: int) -> np.ndarray:
        x = np.asarray(x)
        n = len(x)
        if n == 0:
            return np.zeros(0, dtype=bool)
        f = max(1, sr * _ENERGY_FRAME_MS // 1000)
        nf = (n + f - 1) // f
        # 分块计算帧 RMS（不物化整场 float64 副本，峰值内存 O(块长)）
        scale = 32768.0 if x.dtype == np.int16 else 1.0
        db = np.empty(nf, dtype=np.float64)
        blk_frames = 1 << 14
        for fs in range(0, nf, blk_frames):
            fe = min(nf, fs + blk_frames)
            seg = x[fs * f:fe * f].astype(np.float64) / scale
            if len(seg) < (fe - fs) * f:   # 末帧零填充
                seg = np.concatenate([seg, np.zeros((fe - fs) * f - len(seg))])
            frames = seg.reshape(fe - fs, f)
            rms = np.sqrt(np.mean(frames * frames, axis=1))
            db[fs:fe] = 20.0 * np.log10(np.maximum(rms, 1e-12))
        active = db >= self.threshold_dbfs
        # hangover：语音结束后延续 hang 帧（向量化：前向滑动最大值）
        hang = max(0, self.hangover_ms // _ENERGY_FRAME_MS)
        if hang > 0 and np.any(active):
            active = _extend_forward(active, hang)
        return np.repeat(active, f)[:n]


def _extend_forward(active: np.ndarray, hang: int) -> np.ndarray:
    """active[j] = any(active[j−hang .. j])（向前延续 hang 帧）。"""
    c = np.concatenate([[0], np.cumsum(active.astype(np.int64))])
    j = np.arange(len(active))
    lo = np.maximum(0, j - hang)
    return (c[j + 1] - c[lo]) > 0


def speech_seconds(mask: np.ndarray, sr: int) -> float:
    return float(np.count_nonzero(mask)) / sr


def valid_speaker(mask: np.ndarray, sr: int) -> bool:
    """§1.2 Q6：VAD 净语音 ≥ 60s 记为有效说话人（不足者仍全量保留）。"""
    return speech_seconds(mask, sr) >= SPEAKER["VALID_MIN_SEC"]


def is_valid_session(duration_ms: int, tracks_vad_sec: list[float],
                     speaker_count: int) -> tuple[bool, str | None]:
    """§3.4.3 ①（L-c 修正）：相对判据 + 过短作废。

    有效语音占比 = 全房间 VAD 净语音总时长 ÷ (在场人数 × D)。
    D < 5min 直接作废；D ≥ 15min 且占比 < 25% 拦截。
    """
    d_sec = duration_ms / 1000
    if d_sec < SESSION["MIN_SEC"]:
        return False, f"session 过短（{d_sec:.1f}s < {SESSION['MIN_SEC']}s），直接作废"
    if d_sec >= SESSION["MIN_VALID_SPEECH_RATIO_APPLIES_FROM_SEC"] and speaker_count > 0:
        ratio = sum(tracks_vad_sec) / (speaker_count * d_sec)
        if ratio < SESSION["MIN_VALID_SPEECH_RATIO"]:
            return False, (f"有效语音占比 {ratio:.3f} < "
                           f"{SESSION['MIN_VALID_SPEECH_RATIO']}（D={d_sec:.0f}s）")
    return True, None


@dataclass
class InteractionStats:
    overlap_ratio: float = 0.0
    interruption_count: int = 0
    response_delays: list[dict] = field(default_factory=list)
    overlaps: list[dict] = field(default_factory=list)
    interruptions: list[dict] = field(default_factory=list)


def est_network_bias_ms(anchor_mode: str, rtt_responder_ms: float,
                        rtt_initiator_ms: float) -> float:
    """N1 修正的核心公式。两式不可混用（§2.2）。"""
    if anchor_mode == "arrival":
        assert BIAS["ARRIVAL_FORMULA"] == "rtt_responder"
        return float(rtt_responder_ms)
    if anchor_mode == "abs_capture_time":
        assert BIAS["ABS_CAPTURE_TIME_FORMULA"] == "rtt_pair_mean"
        return (float(rtt_initiator_ms) + float(rtt_responder_ms)) / 2.0
    raise ValueError(f"未知 anchor_mode：{anchor_mode}（mixed 须逐事件解析后传入）")


def _runs(mask: np.ndarray) -> list[tuple[int, int]]:
    """bool 序列 → [(start, end)] 连续 True 区间（采样索引，end 不含）。"""
    m = np.asarray(mask, dtype=bool)
    if len(m) == 0:
        return []
    d = np.diff(m.astype(np.int8))
    starts = (np.flatnonzero(d == 1) + 1).tolist()
    ends = (np.flatnonzero(d == -1) + 1).tolist()
    if m[0]:
        starts.insert(0, 0)
    if m[-1]:
        ends.append(len(m))
    return list(zip(starts, ends))


# 交付标注中每类交互事件的上限（防止长会/高重叠场景标注体积失控）；
# 超出部分只计数不展开，annotation 中以 *_truncated 标明。
MAX_EVENTS_PER_TYPE = 20000


def _merge_intervals(iv: list[tuple[int, int]]) -> tuple[list[int], list[int]]:
    """合并区间 → (starts, ends) 升序，供 bisect 判定点是否落在禁区内。"""
    if not iv:
        return [], []
    iv = sorted(iv)
    starts, ends = [iv[0][0]], [iv[0][1]]
    for a, b in iv[1:]:
        if a <= ends[-1]:
            ends[-1] = max(ends[-1], b)
        else:
            starts.append(a)
            ends.append(b)
    return starts, ends


def interaction_stats(tracks: dict[str, np.ndarray], vad: VadEngine, sr: int,
                      rtt: dict[str, float], anchor_mode: str,
                      anchor_per_speaker: dict[str, str] | None = None,
                      excluded_boundaries: dict[str, list[tuple[int, int]]] | None = None,
                      masks: dict[str, np.ndarray] | None = None,
                      max_events: int = MAX_EVENTS_PER_TYPE,
                      ) -> InteractionStats:
    """重叠率 / 打断 / 回应延迟分布（Q9：自动产出，不作硬卡点）。

    - excluded_boundaries：每轨禁用区间（低置信轨整轨、开关麦/拼接边界 ±200ms），
      这些区间内的事件不计入打断/回应延迟（§4.2）。
    - anchor_mode == 'mixed' 时用 anchor_per_speaker 逐事件解析。
    - masks：可选，调用方已算好的逐采样 VAD（避免重复计算）。

    复杂度：每对说话人 O((Ra + Rb)·log R)（双指针 / 二分），不再是 O(Ra·Rb)。
    每类事件最多展开 max_events 条（计数仍为全量）。
    """
    import bisect
    ids = sorted(tracks)
    if masks is None:
        masks = {sid: vad.speech_mask(tracks[sid], sr) for sid in ids}
    runs = {sid: _runs(masks[sid]) for sid in ids}
    n = len(next(iter(tracks.values()))) if tracks else 0
    stats = InteractionStats()
    if n == 0 or len(ids) < 2:
        return stats

    excl = {sid: _merge_intervals(list((excluded_boundaries or {}).get(sid, [])))
            for sid in ids}

    def _allowed(sid: str, pos: int) -> bool:
        starts, ends = excl[sid]
        i = bisect.bisect_right(starts, pos) - 1
        return not (i >= 0 and pos < ends[i])

    # 重叠率：≥2 人同时说话的时间 / 任一人说话的时间（分块计数，uint8 足够 17 人）
    any_speech = 0
    overlap = 0
    blk = 1 << 22
    for s in range(0, n, blk):
        e = min(n, s + blk)
        cnt = np.zeros(e - s, dtype=np.uint8)
        for sid in ids:
            cnt += masks[sid][s:e]
        any_speech += int(np.count_nonzero(cnt >= 1))
        overlap += int(np.count_nonzero(cnt >= 2))
    stats.overlap_ratio = float(overlap) / float(any_speech) if any_speech else 0.0

    # 重叠事件（两人区间求交：双指针归并）
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            ra, rb = runs[a], runs[b]
            p = q = 0
            while p < len(ra) and q < len(rb):
                s, e = max(ra[p][0], rb[q][0]), min(ra[p][1], rb[q][1])
                if e > s and len(stats.overlaps) < max_events:
                    stats.overlaps.append({
                        "type": "overlap", "start": s / sr, "end": e / sr,
                        "speakers": [a, b],
                    })
                if ra[p][1] <= rb[q][1]:
                    p += 1
                else:
                    q += 1

    # 打断：B 起说时刻落在 A 的语音区间内部（非边界），且 A 在 500ms 内停说
    interrupt_max_lag = int(0.5 * sr)
    starts_of = {sid: [r[0] for r in runs[sid]] for sid in ids}
    count = 0
    for a in ids:
        for b in ids:
            if a == b:
                continue
            sb_list = starts_of[b]
            for sa, ea in runs[a]:
                lo = max(sa, ea - interrupt_max_lag)
                # 满足 sa < sb < ea 且 ea − sb ≤ lag ⇔ sb ∈ (max(sa, ea−lag−1), ea)
                j = bisect.bisect_left(sb_list, lo)
                while j < len(sb_list) and sb_list[j] < ea:
                    sb = sb_list[j]
                    if sb > sa and ea - sb <= interrupt_max_lag \
                            and _allowed(a, sb) and _allowed(b, sb):
                        count += 1
                        if len(stats.interruptions) < max_events:
                            stats.interruptions.append({
                                "type": "interruption", "start": sb / sr,
                                "interrupter": b, "interrupted": a,
                            })
                    j += 1
    stats.interruption_count = count

    # 回应延迟：A 语音结束后 B 的首个起说（间隔 0–5s）
    response_max_gap = int(5.0 * sr)
    for a in ids:
        for b in ids:
            if a == b:
                continue
            sb_list = starts_of[b]
            for _sa, ea in runs[a]:
                if not _allowed(a, ea - 1) or not _allowed(b, ea):
                    continue
                j = bisect.bisect_left(sb_list, ea)
                if j >= len(sb_list):
                    continue
                sb = sb_list[j]
                if sb - ea > response_max_gap:
                    continue
                if len(stats.response_delays) >= max_events:
                    break
                mode = anchor_mode
                if mode == "mixed":
                    mode = (anchor_per_speaker or {}).get(b, "arrival")
                stats.response_delays.append({
                    "type": "response_delay", "speaker_id": b,
                    "start": ea / sr, "end": sb / sr,
                    "delay_ms": (sb - ea) * 1000.0 / sr,
                    "anchor_mode": mode,
                    "est_network_bias_ms": est_network_bias_ms(
                        mode, rtt.get(b, 0.0), rtt.get(a, 0.0)),
                })
    return stats


__all__ = [
    "VadEngine", "EnergyVad", "speech_seconds", "valid_speaker",
    "is_valid_session", "InteractionStats", "interaction_stats",
    "est_network_bias_ms", "MAX_EVENTS_PER_TYPE", "SileroVad",
    "SileroUnavailable", "silero_available",
]


class SileroUnavailable(RuntimeError):
    """Silero VAD 依赖缺失（onnxruntime 未安装或模型文件不存在）。"""


def silero_available() -> bool:
    try:
        import onnxruntime  # noqa: F401
    except ImportError:
        return False
    from pathlib import Path
    return (Path(__file__).resolve().parents[3] / "models" / "silero_vad.onnx").exists()


class SileroVad:
    """Silero VAD（ONNX，生产推荐；方案 §4.3 指定，接口与 EnergyVad 一致）。

    模型：models/silero_vad.onnx（snakers4/silero-vad，MIT）。
    16k 域每 512 采样（32ms）一窗，逐窗概率 → 阈值 + hangover → 逐采样掩码。
    48k 输入先按 3:1 抽取到 16k（VAD 仅用于统计/筛窗，不做抗混叠交付）。

    参数为 Silero 官方推荐默认值（threshold=0.5, min_silence=100ms），
    非方案阈值；如需按场景调优在构造时传入。
    """

    WINDOW_16K = 512

    def __init__(self, model_path: str | None = None,
                 threshold: float = 0.5, hangover_ms: int = 100):
        try:
            import onnxruntime as ort
        except ImportError as e:   # 生产推荐 silero，但不能以 traceback 形式失败
            raise SileroUnavailable(
                "Silero VAD 需要 onnxruntime：pip install onnxruntime（或改用 --vad energy）"
            ) from e
        from pathlib import Path
        if model_path is None:
            model_path = str(Path(__file__).resolve().parents[3]
                             / "models" / "silero_vad.onnx")
        if not Path(model_path).exists():
            raise SileroUnavailable(f"Silero 模型不存在：{model_path}")
        self._sess = ort.InferenceSession(
            model_path, providers=["CPUExecutionProvider"])
        self.threshold = float(threshold)
        self.hangover_ms = int(hangover_ms)

    def speech_mask(self, x: np.ndarray, sr: int) -> np.ndarray:
        x = np.asarray(x)
        n = len(x)
        if n == 0:
            return np.zeros(0, dtype=bool)
        if sr == 48000:
            x16 = x[::3].astype(np.float32) / 32768.0
            scale = 3
        elif sr == 16000:
            x16 = x.astype(np.float32) / 32768.0
            scale = 1
        else:
            raise ValueError(f"SileroVad 仅支持 48000/16000Hz：{sr}")
        w = self.WINDOW_16K
        # 官方协议：16k 每窗 512 采样 + 64 采样上下文（共 576），
        # 步长 512；首窗前置 64 个零。最后一窗可零填充补齐。
        ctx = 64
        nw = (len(x16) + w - 1) // w
        if nw == 0:
            return np.zeros(n, dtype=bool)
        padded = np.zeros(ctx + nw * w + ctx, dtype=np.float32)
        padded[ctx:ctx + len(x16)] = x16
        state = np.zeros((2, 1, 128), dtype=np.float32)
        sr_t = np.array(16000, dtype=np.int64)
        probs = np.empty(nw, dtype=np.float32)
        for i in range(nw):
            s = i * w
            out, state = self._sess.run(
                None,
                {"input": padded[s:s + w + ctx][None, :],
                 "state": state, "sr": sr_t},
            )
            probs[i] = out[0, 0]
        active = probs >= self.threshold
        hang = max(0, self.hangover_ms * 16000 // 1000 // w)
        if hang > 0:
            for i in np.flatnonzero(active):
                active[i:min(nw, i + hang + 1)] = True
        mask16 = np.repeat(active, w)[:len(x16)]
        # 回到原始采样域
        return np.repeat(mask16, scale)[:n]

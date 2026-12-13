"""M21 cli：离线流水线编排（严格单向，方案 v3.0 §6.1）。

① 质检 → ② Δ2 对齐 → ③ 热备拼接 → ④ 贴回 → ⑥ 钉死
→ ⑦ 混音 → 第一层 → 第二层 → 第三层 → ⑧ 命名/交付。

方案 v3.1：交付轨与采集同为 **48kHz**，不再有"⑤ 重采样"（漂移仍在 ④ 贴回时补偿）。
参考轨按 16k 保存，读入时升到 48k 原始域（见 io.load_ref_track）。
内存：每条 48k 分轨算完即写入临时目录，混音逐轨累加，串音检测用 16k 分析副本，
峰值内存与说话人数近似无关。
任一硬门禁失败即终止，不产出交付物。

本流水线**不跑 VAD**：净语音时长、有效说话人数、重叠/打断等统计不在交付环节
产出，需要时对交付轨另行统计（`src.pipeline.vad` 保留为独立工具，统计结果可经
`PUT /api/session/:id/qa` 回传报表）。对齐只按参考轨无丢包选窗，频谱质检用整条
开麦数据。依赖 VAD 的"疑似被处理"检测（未标定、仅告警）与"有效语音占比 < 25%"
作废判据随之停用；"时长 < 5 分钟作废"与 VAD 无关，保留。

用法：
    python -m src.pipeline.cli --manifest <session-manifest.json> \
        --store <对象存储根目录> --out <交付目录>

manifest 是唯一输入；本模块不接触任何服务端运行时状态。
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import sys
import tempfile
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from contracts import A, HEAL, RECORDER, SESSION  # noqa: E402
from src.pipeline.align import AlignResult, estimate_segment  # noqa: E402
from src.pipeline.heal import HealStats, plan_heal_span  # noqa: E402
from src.pipeline.io import (  # noqa: E402
    FileSystemObjectStore, load_local_segments, load_ref_track,
    md5_hex, read_manifest, validate_manifest, write_wav16,
)
from src.pipeline.mix import clipping_samples, mix_tracks  # noqa: E402
from src.pipeline.naming import (  # noqa: E402
    annotation_path, meta_path, mix_path, path_mapping, path_mapping_path, track_path,
)
from src.pipeline.qc import SpectralReport, crosstalk_db, spectral_qc  # noqa: E402
from src.pipeline.resample import clipped_samples, to_int16  # noqa: E402
from src.pipeline.timeline import paste_back, pin_length, room_position  # noqa: E402
from src.pipeline.verify import (  # noqa: E402
    layer1_equal_length, layer2_alignment, layer3_quality,
)

SR = A["RAW_SAMPLE_RATE"]
OUT = A["OUT_SAMPLE_RATE"]
FRAME = A["FRAME_SAMPLES_RAW"]


class PipelineBlocked(RuntimeError):
    """硬门禁失败：整场阻断，不产出交付物。"""

    def __init__(self, stage: str, problems: list[str]):
        super().__init__(f"[{stage}] " + "; ".join(problems))
        self.stage = stage
        self.problems = problems


def _device_switch_sec(sp: dict) -> list[float]:
    """会中更换麦克风的时刻（秒，本地原始域）。非法条目忽略。"""
    out = []
    for ev in sp.get("device_switch_events") or []:
        idx = ev.get("audio_sample_index") if isinstance(ev, dict) else None
        if isinstance(idx, (int, float)) and not isinstance(idx, bool) and idx >= 0:
            out.append(round(float(idx) / SR, 3))
    return sorted(out)


def _wav_view(path: Path, n: int) -> np.ndarray:
    """读回已写入的 16bit WAV 数据区（一次一条轨，由 mix_tracks 逐轨消费后释放）。

    不用 np.memmap：部分共享/网络文件系统不支持 mmap（ENODEV），交付目录常在其上。
    """
    x = np.fromfile(path, dtype="<i2", count=n, offset=44)
    if len(x) != n:
        raise ValueError(f"{path.name}：数据区 {len(x)} 采样，期望 {n}")
    return x


def _analysis_copy(track48: np.ndarray) -> np.ndarray:
    """串音检测用 16k 分析副本（int16，流式抗混叠降采样）。

    串音判据是两轨归一化互相关的峰值占比，主要由话音带决定；在 16k 上计算与
    此前（交付 16k 时）口径一致，且 N 人两两比较的计算量与内存只有 48k 的 1/3。
    """
    import soxr
    stream = soxr.ResampleStream(SR, A["LIVE_SAMPLE_RATE"], 1, dtype="int16", quality="HQ")
    pieces = []
    n = len(track48)
    block = 1 << 20
    for s in range(0, n, block):
        e = min(n, s + block)
        y = stream.resample_chunk(np.ascontiguousarray(track48[s:e]), last=(e == n))
        if len(y):
            pieces.append(np.asarray(y, dtype=np.int16))
    return np.concatenate(pieces) if pieces else np.zeros(0, dtype=np.int16)


def _room_seconds(pos: float, al) -> float:
    """原始域采样位置 → 房间时间轴秒。

    有可用对齐时按 §3.5 ② 的逆映射换算：t = (pos + offset) / (1 − drift)
    （与 timeline.paste_back 同一公式）；不可用（低置信/无对齐）时按到达锚定
    （pos 原样，§4.2 M5）。
    """
    return room_position(pos, al) / SR


def _source_segments(seg_items: list[dict], healable: list, al,
                     total_raw: int, unhealable: list | None = None) -> list[dict]:
    """附录 A `source_segments`：local / ref / missing / mute 覆盖 [0, total_raw]。

    local = 实际有本地分片覆盖的区间（按对齐换算到房间时间）；
    ref = 由参考轨热备补齐的区间（参考轨本就在房间时间轴上，不做对齐换算）；
    missing = 期望开麦但本地与参考轨都没有数据（无法自愈空洞，轨内为数字静音，
              整场在 unusable_intervals 中标为不可用）；
    其余（闭麦 / 未进房 / 离场）= mute（数字静音）。
    """
    covered: list[tuple[float, float, str, int | None]] = []
    for it in seg_items:
        s0 = it["segment"]["audio_sample_index_start"]
        for a, b in it["coverage"]:
            covered.append((room_position(s0 + a, al), room_position(s0 + b, al),
                            "local", it["segment"]["segment_id"]))
    for a, b in healable:
        covered.append((float(a), float(b), "ref", None))
    for a, b in unhealable or []:
        covered.append((float(a), float(b), "missing", None))
    # 只按 (start, end, source) 排序：segment_id 混有 None 与 int，参与比较会 TypeError
    covered.sort(key=lambda c: (c[0], c[1], c[2]))

    out: list[dict] = []
    cursor = 0.0
    for a, b, src, seg_id in covered:
        a, b = max(0.0, min(a, total_raw)), max(0.0, min(b, total_raw))
        if b <= max(a, cursor):
            continue
        a = max(a, cursor)
        if a > cursor:
            out.append({"start": round(cursor / SR, 3), "end": round(a / SR, 3),
                        "source": "mute"})
        entry = {"start": round(a / SR, 3), "end": round(b / SR, 3), "source": src}
        if seg_id is not None:
            entry["segment_id"] = seg_id
        out.append(entry)
        cursor = b
    if cursor < total_raw:
        out.append({"start": round(cursor / SR, 3), "end": round(total_raw / SR, 3),
                    "source": "mute"})
    return out


def _mute_events(events: list[dict], al) -> list[dict]:
    """把采集期 mute_events 换算到房间时间轴（附录 A：start/end + 三套时间基）。

    audio_sample_index_* 为采集期权威边界（L-a），click_mono_ms_* 仅诊断用；
    start/end 由离线对齐结果换算（§3.5 ②），不是简单的 index ÷ 48000。
    """
    out = []
    for e in events:
        item = dict(e)
        a = item.get("audio_sample_index_start")
        b = item.get("audio_sample_index_end")
        if a is not None and b is not None:
            item["start"] = round(_room_seconds(a, al), 3)
            item["end"] = round(_room_seconds(b, al), 3)
        item.setdefault("fill", "digital_silence")
        out.append(item)
    return out


def _median_or_none(values: list) -> float | None:
    vals = sorted(v for v in values if isinstance(v, (int, float)))
    if not vals:
        return None
    n = len(vals)
    return float(vals[n // 2]) if n % 2 else float(vals[n // 2 - 1] + vals[n // 2]) / 2.0


def _raw_local(segs: list[dict], total_raw: int) -> tuple[np.ndarray, bool]:
    """原始 48k 本地轨（按声明索引落位，未对齐），用于 §4.3 频谱/处理检测。"""
    raw_local = np.zeros(total_raw, dtype=np.int16)
    has_local = False
    for item in segs:
        s0 = item["segment"]["audio_sample_index_start"]
        n0 = min(len(item["samples"]), total_raw - s0)
        if n0 > 0:
            raw_local[s0:s0 + n0] = item["samples"][:n0]
            has_local = True
    return raw_local, has_local


def _heal_segments(plan, ref: np.ndarray) -> list[dict]:
    """可补区间 → 修复段（样本取自参考轨，边界交叉淡化，已在房间时间轴上）。

    等价于 apply_heal 作用在零轨上（dst=0 → out = ref·w），但只分配区间长度，
    不再为每名说话人分配整场零轨。
    """
    fade = int(HEAL["CROSSFADE_MS"] * SR / 1000)
    extra = []
    for s, e in plan.healable:
        n = e - s
        src = ref[s:e].astype(np.float64)
        f = min(fade, n // 2)
        if f > 0:
            ramp = np.linspace(0.0, 1.0, f, endpoint=False)
            src[:f] *= ramp
            src[-f:] *= ramp[::-1]
        extra.append({
            "segment": {"segment_id": 1000 + len(extra),
                        "audio_sample_index_start": s,
                        "audio_sample_index_end": e},
            "samples": np.round(src).astype(np.int16),
            "coverage": [(0, n)],
        })
    return extra


def _heal_verdict(healed_total: int, unhealable_total: int, seg_len_total: int) -> HealStats:
    agg = HealStats()
    agg.healed_by_ref_ratio = healed_total / seg_len_total if seg_len_total else 0.0
    agg.healed_by_ref_sec = healed_total / SR
    agg.unhealable_gap_sec = unhealable_total / SR
    if ((agg.healed_by_ref_ratio > HEAL["BLOCK_RATIO"]
         and agg.healed_by_ref_sec > HEAL["BLOCK_SEC"])
            or agg.healed_by_ref_sec > HEAL["BLOCK_ABS_SEC"]):
        agg.verdict, agg.reason = "block", (
            f"热备替换超硬门槛 ratio={agg.healed_by_ref_ratio:.3f} "
            f"sec={agg.healed_by_ref_sec:.1f}")
    elif (agg.healed_by_ref_ratio > HEAL["WARN_RATIO"]
          and agg.healed_by_ref_sec > HEAL["WARN_SEC"]):
        agg.verdict, agg.reason = "warn", "热备替换超告警门槛，需人工复核"
    if agg.unhealable_gap_sec > HEAL["UNHEALABLE_BLOCK_SEC"]:
        agg.unhealable_verdict = "block"
    elif agg.unhealable_gap_sec > HEAL["UNHEALABLE_WARN_SEC"]:
        agg.unhealable_verdict = "warn"
    return agg


def _capture_gaps(sp: dict) -> list[tuple[int, int]]:
    """采集中断区间（会话原始域绝对位置）：浏览器 AudioContext 挂起 / 设备无输入。

    本地轨在这些区间是补零而非真实静音，必须当作"本地缺失"处理：从覆盖区间中
    扣除，交由参考轨热备补齐并计入 healed ratio，不得计为说话人的静音。
    """
    out = []
    for ev in sp.get("capture_gap_events") or []:
        try:
            a = int(ev["audio_sample_index"])
            n = int(round(float(ev.get("duration_ms", 0)) * SR / 1000))
        except (KeyError, TypeError, ValueError):
            continue
        if n > 0 and a >= 0:
            out.append((a, a + n))
    return sorted(out)


def _subtract_gaps(segs: list[dict], gaps: list[tuple[int, int]]) -> None:
    """就地从各段 coverage（段内相对区间）扣除采集中断区间，并把样本清零。"""
    if not gaps:
        return
    for it in segs:
        s0 = it["segment"]["audio_sample_index_start"]
        n = len(it["samples"])
        rel = [(max(0, a - s0), min(n, b - s0)) for a, b in gaps if b > s0 and a < s0 + n]
        rel = [(a, b) for a, b in rel if b > a]
        if not rel:
            continue
        cov = []
        for cs, ce in it["coverage"]:
            pieces = [(cs, ce)]
            for ga, gb in rel:
                nxt = []
                for ps, pe in pieces:
                    if gb <= ps or ga >= pe:
                        nxt.append((ps, pe))
                        continue
                    if ga > ps:
                        nxt.append((ps, ga))
                    if gb < pe:
                        nxt.append((gb, pe))
                pieces = nxt
            cov.extend(pieces)
        it["coverage"] = cov
        samples = it["samples"]
        if not samples.flags.writeable:
            samples = samples.copy()
            it["samples"] = samples
        for ga, gb in rel:
            samples[ga:gb] = 0


def _trim_open_tail(a: int, b: int, mask: np.ndarray) -> tuple[int, int] | None:
    """推定段尾（open_tail）裁到参考轨最后一帧有效数据处。

    服务端只知道参会者何时离场，不知道离场前是否已闭麦；闭麦期间不上行，参考轨
    该区间为 MASK_LOSS。若不裁剪，离场前的闭麦时段会被误判为"无法自愈空洞"
    而把整场对应区间标为不可用。区间内部的丢包空洞（其后仍有有效帧）保留。
    """
    f0 = a // FRAME
    f1 = min(len(mask), -(-b // FRAME))
    if f1 <= f0:
        return None
    ok = np.flatnonzero(np.asarray(mask[f0:f1]) == RECORDER["MASK_OK"])
    if len(ok) == 0:
        return None
    end = min(b, (f0 + int(ok[-1]) + 1) * FRAME)
    return (a, end) if end > a else None


def _expected_spans(sp: dict, mask: np.ndarray) -> list[tuple[int, int]]:
    """期望开麦区间（原始域）：到账段 + 超时截断的缺失后缀 + 整段/段首/段间缺块。

    超时收尾路径：服务端截断段时写入 expected_audio_sample_index_end（缺失后缀 =
    [实际段尾, 期望段尾)），整段未到账或段内缺块的期望区间写入 missing_segments。
    标 open_tail 的区间终点是服务端按离场时刻推定的，先裁到参考轨最后有效帧。
    """
    spans = [(s["audio_sample_index_start"], s["audio_sample_index_end"])
             for s in sp.get("recording_segments", [])]
    extra = []
    for s in sp.get("recording_segments", []):
        exp_end = s.get("expected_audio_sample_index_end")
        if exp_end is not None and exp_end > s["audio_sample_index_end"]:
            extra.append((s["audio_sample_index_end"], exp_end, bool(s.get("open_tail"))))
    for m in sp.get("missing_segments") or []:
        a, b = int(m["audio_sample_index_start"]), int(m["audio_sample_index_end"])
        if b > a:
            extra.append((a, b, bool(m.get("open_tail"))))
    for a, b, open_tail in extra:
        if open_tail:
            t = _trim_open_tail(a, b, mask)
            if t is None:
                continue
            a, b = t
        spans.append((a, b))
    return spans


def _merge_unusable(items: list[tuple[float, float, str]]) -> list[dict]:
    """各说话人无法自愈区间（房间秒）→ 整场不可用区间（并集，附涉及的说话人）。"""
    out: list[dict] = []
    for a, b, sid in sorted(items):
        if b <= a:
            continue
        if out and a <= out[-1]["end"]:
            out[-1]["end"] = round(max(out[-1]["end"], b), 3)
            if sid not in out[-1]["speakers"]:
                out[-1]["speakers"].append(sid)
        else:
            out.append({"start": round(a, 3), "end": round(b, 3), "speakers": [sid],
                        "reason": "speaker_track_missing"})
    return out


def _person_key(sp: dict) -> str:
    """同一个人可能因多次入会出现多个 speaker_id（时间上不重叠）：按 person_id /
    identity 归并到"人"，用于有效说话人与会话有效性判定；缺省退化为 speaker_id。"""
    return str(sp.get("person_id") or sp.get("identity") or sp["speaker_id"])


def _capture_rate(sp: dict) -> int:
    try:
        r = int(sp.get("capture_sample_rate_hz") or SR)
    except (TypeError, ValueError):
        r = SR
    return r if r > 0 else SR


@dataclass
class PipelineResult:
    ok: bool = False
    blocked_stage: str | None = None
    problems: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)
    annotation: dict | None = None
    meta: dict | None = None
    mapping: list[dict] = field(default_factory=list)
    files: dict[str, str] = field(default_factory=dict)


def run(manifest: dict, store, out_dir: Path,
        allow_missing_chunks: bool = False,
        extra_warnings: list[str] | None = None) -> PipelineResult:
    """流水线主入口（便于单测与替换）。

    交付原子性：所有文件先写入 out_dir 下的临时目录，全部门禁通过后才逐个
    os.replace 到最终位置（映射表最后落盘，作为"本场交付完整"的提交标记）。
    任何阶段失败（硬门禁或意外异常）都会删除临时目录，不留半套交付物。
    """
    validate_manifest(manifest)
    out_dir = Path(out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix=".staging_", dir=out_dir))
    try:
        result = _run(manifest, store, staging, allow_missing_chunks,
                      list(extra_warnings or []))
        _commit(staging, out_dir, result)
        return result
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def _commit(staging: Path, out_dir: Path, result: PipelineResult) -> None:
    """把临时目录中的交付物移入最终位置；映射表最后移动（提交标记）。"""
    mapping_rel = result.files.get("path_mapping")
    rels = [r for k, r in result.files.items() if k != "path_mapping"]
    if mapping_rel:
        rels.append(mapping_rel)
    for rel in rels:
        src = staging / rel
        dst = out_dir / rel
        dst.parent.mkdir(parents=True, exist_ok=True)
        os.replace(src, dst)


def _run(manifest: dict, store, out_dir: Path,
         allow_missing_chunks: bool, warnings: list[str]) -> PipelineResult:
    n_target = manifest["target_samples"]
    total_raw = round(manifest["duration_ms"] * SR / 1000)
    speakers = manifest["speakers"]
    result = PipelineResult()
    sp_by_sid = {sp["speaker_id"]: sp for sp in speakers}
    ids = sorted(sp_by_sid)
    if not ids:
        # 全员未开麦：服务端不录制任何人（manifest.skipped_speakers 留名），无可交付音频
        raise PipelineBlocked("input", ["本场无开麦说话人，没有可交付的音频"])

    # ── 第 1 遍（逐人，用完即释放）：原始 48k 频谱质检 ──
    # §4.3：频谱质检必须跑在原始本地 PCM 上。参考轨（方案 v3.1）是 16k 实时链路，
    # 8kHz 以上本就为零，拿它判 R1/R2 必然误报——无本地轨的说话人跳过频谱质检并告警。
    # 内存：每次只持有一名说话人的 48k 数据。
    spectral: dict = {}
    for sid in ids:
        sp = sp_by_sid[sid]
        segs = load_local_segments(sp, store, allow_missing=allow_missing_chunks)
        raw_local, has_local = _raw_local(segs, total_raw)
        del segs
        if has_local:
            spectral[sid] = spectral_qc(raw_local, None, device_tier="unknown",
                                        capture_rate=_capture_rate(sp))
        else:
            spectral[sid] = SpectralReport()
            warnings.append(f"{sid}: 无本地 48k 分片，频谱质检跳过（参考轨为 16k，无法判断高频）")
        switches = _device_switch_sec(sp)
        if switches:
            warnings.append(f"{sid}: 会中更换麦克风 {len(switches)} 次（{', '.join(f'{t:.1f}s' for t in switches)}），"
                            "该处前后音色/频谱可能变化")
        del raw_local
    hard = [f"{sid}: {r.reason}" for sid, r in spectral.items() if r.narrowband_hard_block]
    if hard:
        raise PipelineBlocked("qc", hard)

    # ── 第 2 遍（逐人）：② Δ2 对齐 → ③ 热备 → ④ 贴回 → ⑤⑥ 重采样钉死 ──
    aligns: dict[str, AlignResult] = {}
    heal_stats: dict[str, HealStats] = {}
    spans_by_sid: dict[str, list] = {}
    healable_by_sid: dict[str, list] = {}
    unhealable_by_sid: dict[str, list] = {}
    unusable_items: list[tuple[float, float, str]] = []
    seg_meta_by_sid: dict[str, list] = {}
    # 串音检测用的 16k 分析副本（交付轨本身 48k，写盘后即释放）
    xt_copies: dict[str, np.ndarray] = {}
    files: dict[str, Path] = {}
    md5s: dict[str, str] = {}
    sid_session = manifest["session_id"]
    topic, rt = manifest["topic"], manifest["record_time"]
    drift_flags: dict[str, bool] = {}
    track_clipping: dict[str, int] = {}
    raw_buf = np.zeros(total_raw, dtype=np.int16)   # 贴回缓冲，逐人复用
    for sid in ids:
        sp = sp_by_sid[sid]
        ref, mask = load_ref_track(sp, store, manifest["duration_ms"])
        segs = load_local_segments(sp, store, allow_missing=allow_missing_chunks)
        # 采集中断区间：本地轨为补零，扣出覆盖 → 下方热备从参考轨补齐
        _subtract_gaps(segs, _capture_gaps(sp))

        # ② Δ2 对齐（逐开麦段；参考轨 mask==0 窗口，静音窗由 PSR 门限剔除）
        als = [estimate_segment(item["samples"], item["segment"]["audio_sample_index_start"],
                                ref, mask, None, SR)
               for item in segs]
        # 轨级对齐结果：取可用段中窗数最多者（代表该轨的对齐质量）
        usable = [a for a in als if a.usable]
        if usable:
            track_al = max(usable, key=lambda a: a.valid_windows)
        elif als:
            track_al = als[0]
        else:
            track_al = AlignResult()
        aligns[sid] = track_al
        # §4.2 中置信："短段复用同人高置信 drift 且残差 < 5ms"——段自身无可靠
        # 对齐但该轨有可用对齐时复用轨级 offset/drift，避免段间 offset 级跳变。
        if track_al.usable:
            for i, al in enumerate(als):
                if not al.usable:
                    als[i] = AlignResult(
                        offset_samples=track_al.offset_samples,
                        drift_ppm=track_al.drift_ppm,
                        residual_ms=track_al.residual_ms,
                        valid_windows=al.valid_windows,
                        confidence="medium",
                        align_method="xcorr_medium",
                        window_offsets=al.window_offsets,
                    )

        # ③ 热备拼接（期望开麦区间 vs 实际覆盖；跳过 mask∈{1,2,3}）
        spans = _expected_spans(sp, mask)
        coverage = [(it["segment"]["audio_sample_index_start"] + a,
                     it["segment"]["audio_sample_index_start"] + b)
                    for it in segs for a, b in it["coverage"]]
        plan = plan_heal_span(spans, coverage, mask, FRAME, total_samples=total_raw)
        extra = _heal_segments(plan, ref)
        del ref, mask
        healed_total = sum(e - s for s, e in plan.healable)
        unhealable_total = sum(e - s for s, e in plan.unhealable)
        heal_stats[sid] = _heal_verdict(healed_total, unhealable_total,
                                        sum(e - s for s, e in spans))
        # 无法自愈 = 参考轨也没有：不再整场阻断，而是把该区间整场标为不可用
        if heal_stats[sid].unhealable_verdict == "block":
            heal_stats[sid].unhealable_verdict = "warn"
        spans_by_sid[sid] = spans
        healable_by_sid[sid] = list(plan.healable)
        unhealable_by_sid[sid] = list(plan.unhealable)
        # 缺口按参考轨掩码判定，本就在房间时间轴上（与热备区间同口径，不做对齐换算）
        unusable_items += [(a / SR, b / SR, sid) for a, b in plan.unhealable]

        # ④ 贴回：本地段按各自对齐结果（drift 在此唯一一次补偿）；修复段取自
        # 参考轨、本就在房间时间轴上 → offset=0、drift=0（None = 到达锚定）
        raw_buf.fill(0)
        paste_back(segs + extra, als + [None] * len(extra), total_raw, SR, out=raw_buf)
        seg_meta_by_sid[sid] = [{"segment": it["segment"], "coverage": it["coverage"]}
                                for it in segs]
        del segs, extra

        # ⑥ 钉死到 N（48k 交付，不重采样；drift 已在贴回补偿）
        drift_flags[sid] = bool(track_al.usable and track_al.drift_ppm != 0.0)
        track = pin_length(raw_buf, n_target)
        track_clipping[sid] = clipped_samples(track)
        # 落盘（脱敏命名；写入临时目录，提交前不可见）——算完即写，不常驻 N 条 48k 轨
        p_track = out_dir / track_path(sid_session, topic, sid, rt)
        write_wav16(p_track, track, OUT)
        files[sid] = p_track
        md5s[sid] = md5_hex(p_track.read_bytes())
        xt_copies[sid] = _analysis_copy(track)
        del track
    del raw_buf

    heal_blocks = [f"{sid}: {hs.reason}" for sid, hs in heal_stats.items()
                   if hs.verdict == "block"]
    # 某人某段本地与参考轨都缺失：该区间整场不可用（他在说话、别人麦克风里有他，
    # 他自己的轨却是空的），其余时间照常交付；不可用区间过多才整场阻断。
    unusable = _merge_unusable(unusable_items)
    d_room = manifest["duration_ms"] / 1000
    unusable_sec = sum(u["end"] - u["start"] for u in unusable)
    unusable_ratio = unusable_sec / d_room if d_room > 0 else 0.0
    if unusable_ratio > HEAL["UNUSABLE_BLOCK_RATIO"]:
        heal_blocks.append(
            f"不可用区间（有人缺轨且参考轨也无数据）共 {unusable_sec:.1f}s，"
            f"占整场 {unusable_ratio:.0%} > {HEAL['UNUSABLE_BLOCK_RATIO']:.0%}")
    if heal_blocks:
        raise PipelineBlocked("heal", heal_blocks)
    if unusable:
        warnings.append(
            f"整场有 {len(unusable)} 个不可用区间共 {unusable_sec:.1f}s（见 annotation.unusable_intervals）")

    # ── ⑦ 归一化混音（先于 L1，使混音文件一并接受等长门禁；逐轨从已写文件累加） ──
    mix_f32, mix_gain_db = mix_tracks((_wav_view(files[s], n_target) for s in ids),
                                      scale_in=1.0 / 32768.0)
    mix_i16 = pin_length(to_int16(mix_f32), n_target)
    del mix_f32
    rel_mix = mix_path(sid_session, topic, rt)
    p_mix = out_dir / rel_mix
    write_wav16(p_mix, mix_i16, OUT)
    files["mix"] = p_mix
    md5s["mix"] = md5_hex(p_mix.read_bytes())

    # ── 第一层：等长/头/MD5（任一失败整条阻断） ──
    l1 = layer1_equal_length(files, n_target, md5s)
    if not l1.ok:
        raise PipelineBlocked("layer1", l1.problems)

    # ── 第二层：Δ2 验收 ──
    # manifest 只含开过麦的说话人（全程闭麦者服务端不录制），不再按 VAD 区分
    # "有效说话人"：任何一条开麦轨对齐不可用都计入告警。
    person_of = {sid: _person_key(sp_by_sid[sid]) for sid in ids}
    persons = set(person_of.values())
    l2 = layer2_alignment(aligns, valid_speakers=set(ids))
    if not l2.ok:
        raise PipelineBlocked("layer2", l2.problems)

    # ── 第三层：质量门禁 ──
    xt = -120.0
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            xt = max(xt, crosstalk_db(xt_copies[a], xt_copies[b], sr=A["LIVE_SAMPLE_RATE"]))
    del xt_copies
    overflow_sec = {
        sid: sum(e.get("duration_sec", 0.0)
                 for e in sp_by_sid[sid].get("buffer_overflow_events", []))
        for sid in ids}
    # §3.4.3 ①（L-c）：D < 5min 过短直接作废——只看时长，与 VAD 无关，保留。
    # "有效语音占比 < 25%"一半依赖 VAD 净语音时长，随 VAD 一并停用。
    d_sec = manifest["duration_ms"] / 1000
    session_valid = ((False, f"session 过短（{d_sec:.1f}s < {SESSION['MIN_SEC']}s），直接作废")
                     if d_sec < SESSION["MIN_SEC"] else (True, None))
    # 闭麦占比（§4.3 防刷监控）：非开麦时长 ÷ 房间时长
    mute_ratio_by_sid = {
        sid: max(0.0, 1.0 - sum(e - s for s, e in spans_by_sid[sid]) / total_raw)
        if total_raw else 0.0
        for sid in ids}
    # 房间闭麦占比按"人"计：同一人多次入会的各 speaker_id 开麦时长合并
    open_by_person: dict[str, int] = {}
    for sid in ids:
        open_by_person[person_of[sid]] = (open_by_person.get(person_of[sid], 0)
                                          + sum(e - s for s, e in spans_by_sid[sid]))
    room_mute_ratio = (
        sum(max(0.0, 1.0 - v / total_raw) for v in open_by_person.values())
        / len(open_by_person)) if (open_by_person and total_raw) else 0.0
    l3 = layer3_quality(
        crosstalk=xt, mix_clipping=clipping_samples(mix_i16),
        heal_stats=heal_stats, spectral_reports=spectral,
        processing_reports={}, buffer_overflow_sec=overflow_sec,
        session_valid=session_valid,
        aligned_unaligned_valid_count=l2.valid_speaker_unaligned_count,
        online_below_floor_sec=manifest.get("online_below_floor_ms", 0) / 1000.0,
        online_below_floor_streak_sec=(
            manifest["online_below_floor_max_streak_ms"] / 1000.0
            if "online_below_floor_max_streak_ms" in manifest else None),
        room_mute_ratio=room_mute_ratio,
        speaker_count=len(persons))
    if not l3.ok:
        raise PipelineBlocked("layer3", l3.problems)

    clip_warn = [f"{sid}: 分轨满幅采样 {n} 个（重采样过冲/输入削波）"
                 for sid, n in track_clipping.items() if n > 0]

    # ── ⑧ 标注 / meta / 映射表 ──
    ann_speakers = []
    for sid in ids:
        al = aligns[sid]
        sp = sp_by_sid[sid]
        alignment = None
        if al.align_method != "arrival_only":
            alignment = {
                "align_method": al.align_method,
                "delta2_residual_ms": round(al.residual_ms, 3),
                "drift_ppm": round(al.drift_ppm, 3),
                "drift_compensated": drift_flags[sid],
                "valid_windows": al.valid_windows,
                "confidence": al.confidence,
            }
        ann_speakers.append({
            "speaker_id": sid,
            "role": sp.get("role", "speaker"),
            "gender": sp.get("gender"),
            "age_group": sp.get("age_group"),
            "environment": sp.get("environment"),
            "device": sp.get("device"),
            "os_version": sp.get("os_version"),
            "browser_version": sp.get("browser_version"),
            "consent_id": sp.get("consent_id"),
            # 参会者离会后未提交元数据：服务端按到账分片推定分段，标签缺省
            "meta_synthesized": bool(sp.get("meta_synthesized", False)),
            "rtt_median_ms": sp.get("rtt_median_ms"),
            "rtt_p95_ms": sp.get("rtt_p95_ms"),
            "clock_jump_detected": sp.get("clock_jump_detected", False),
            "selfcheck_agc_linearity_ok": sp.get("selfcheck_agc_linearity_ok"),
            "track_file": track_path(sid_session, topic, sid, rt),
            "track_md5": md5s[sid],
            "track_samples": n_target,
            "track_clipping_samples": track_clipping[sid],
            "capture_sample_rate_hz": _capture_rate(sp),
            "capture_resampled": _capture_rate(sp) != SR,
            "capture_gap_events": sp.get("capture_gap_events") or [],
            # 会中更换麦克风的时刻（秒，本地轨时间轴）；设备名不进交付物（可能含个人信息）
            "device_switch_sec": _device_switch_sec(sp),
            "capture_gap_sec": round(sum(b - a for a, b in _capture_gaps(sp)) / SR, 3),
            "alignment": alignment,
            "healed_by_ref_ratio": round(heal_stats[sid].healed_by_ref_ratio, 4),
            "healed_by_ref_sec": round(heal_stats[sid].healed_by_ref_sec, 3),
            # 附录 A：source_segments（local / ref / mute 覆盖整场时间轴）
            "source_segments": _source_segments(
                seg_meta_by_sid[sid], healable_by_sid[sid], al, total_raw,
                unhealable_by_sid[sid]),
            "mute_ratio": round(mute_ratio_by_sid[sid], 4),
            "mute_events": _mute_events(sp.get("mute_events", []), al),
            "buffer_overflow_events": sp.get("buffer_overflow_events", []),
        })
    annotation = {
        "session_id": sid_session,
        "topic": topic,
        "topic_prompt": manifest.get("topic_prompt"),
        "ai_topic_cards": manifest.get("ai_topic_cards", []),
        "language": manifest.get("language"),
        "record_time": rt,
        "sample_rate": OUT,
        # 参考轨（补洞来源，source_segments 中 source=ref 的区间）只含 8kHz 以下内容
        "ref_sample_rate": manifest.get("ref_sample_rate", A["LIVE_SAMPLE_RATE"]),
        "duration_sec": manifest["duration_ms"] / 1000,
        "anchor_mode": manifest.get("anchor_mode", "arrival"),
        "speakers": ann_speakers,
        # 整场不可用区间（房间秒）：某说话人本地轨与参考轨都缺失，标注/训练应跳过
        "unusable_intervals": unusable,
        "mix_file": rel_mix,
        "mix_gain_db": round(mix_gain_db, 3),
        # 全程未开麦、未录制的参会人（只留名，无轨道）
        "skipped_speakers": manifest.get("skipped_speakers", []),
        "qa": {
            "equal_length": True,
            "target_samples": n_target,
            "wav_header_ok": True,
            "alignment_delta2_p95_ms": round(l2.p95_residual_ms, 3),
            "unavailable_alignment_count": l2.unavailable_alignment_count,
            "valid_speaker_unaligned_count": l2.valid_speaker_unaligned_count,
            "unhealable_gap_sec": round(l3.unhealable_gap_sec, 3),
            "unusable_sec": round(unusable_sec, 3),
            "unusable_ratio": round(unusable_ratio, 4),
            "crosstalk_db": round(l3.crosstalk_db, 2),
            "raw_48k_r1_r2_ok": not any(r.over_threshold_warn for r in spectral.values()),
            "mix_clipping_samples": l3.mix_clipping_samples,
            "track_clipping_samples": int(sum(track_clipping.values())),
            "max_healed_by_ref_ratio": round(l3.max_healed_by_ref_ratio, 4),
            "max_healed_by_ref_sec": round(l3.max_healed_by_ref_sec, 3),
            "buffer_overflow_events": sum(
                len(sp_by_sid[s].get("buffer_overflow_events", [])) for s in ids),
            "speaker_count": len(ids),
            "person_count": len(persons),
            "skipped_speaker_count": len(manifest.get("skipped_speakers", [])),
            "capture_resampled": any(_capture_rate(sp_by_sid[s]) != SR for s in ids),
            "capture_resampled_speakers": sorted(
                s for s in ids if _capture_rate(sp_by_sid[s]) != SR),
            "device_switched_speakers": sorted(
                s for s in ids if _device_switch_sec(sp_by_sid[s])),
            "capture_gap_sec": round(sum(
                b - a for s in ids for a, b in _capture_gaps(sp_by_sid[s])) / SR, 3),
            # 附录 A 补齐字段（§4.3：RTT 分级监控 / 闭麦防刷）
            "room_median_rtt_ms": _median_or_none(
                [sp_by_sid[s].get("rtt_median_ms") for s in ids]),
            "mute_ratio": round(room_mute_ratio, 4),
            "online_below_floor_sec": round(
                manifest.get("online_below_floor_ms", 0) / 1000.0, 3),
            "online_below_floor_max_streak_sec": round(
                manifest.get("online_below_floor_max_streak_ms", 0) / 1000.0, 3),
        },
    }
    meta = {
        "session_id": sid_session,
        "topic": topic,
        "record_time": rt,
        "anchor_mode": annotation["anchor_mode"],
        "duration_sec": annotation["duration_sec"],
        "speaker_count": len(ids),
        "mix_gain_db": annotation["mix_gain_db"],
        "warnings": warnings + l3.warnings + l2.problems + clip_warn,
    }
    ann_rel = annotation_path(sid_session, topic, rt)
    meta_rel = meta_path(sid_session, topic, rt)
    (out_dir / ann_rel).parent.mkdir(parents=True, exist_ok=True)
    (out_dir / ann_rel).write_text(json.dumps(annotation, ensure_ascii=False, indent=2),
                                   encoding="utf-8")
    (out_dir / meta_rel).parent.mkdir(parents=True, exist_ok=True)
    (out_dir / meta_rel).write_text(json.dumps(meta, ensure_ascii=False, indent=2),
                                    encoding="utf-8")
    mapping_files = [
        {"type": "track", "path": track_path(sid_session, topic, s, rt),
         "speaker_id": s, "samples": n_target, "md5": md5s[s]} for s in ids]
    mapping_files.append({"type": "mix", "path": rel_mix, "samples": n_target,
                          "md5": md5s["mix"]})
    mapping_files.append({"type": "annotation", "path": ann_rel,
                          "md5": md5_hex((out_dir / ann_rel).read_bytes())})
    mapping_files.append({"type": "meta", "path": meta_rel,
                          "md5": md5_hex((out_dir / meta_rel).read_bytes())})
    mapping = path_mapping(manifest, mapping_files)
    mapping_rel = path_mapping_path(sid_session)
    (out_dir / mapping_rel).parent.mkdir(parents=True, exist_ok=True)
    (out_dir / mapping_rel).write_text(
        json.dumps(mapping, ensure_ascii=False, indent=2), encoding="utf-8")

    result.ok = True
    result.annotation = annotation
    result.meta = meta
    result.mapping = mapping
    result.warnings = meta["warnings"]
    result.files = {k: str(v.relative_to(out_dir).as_posix()) for k, v in files.items()}
    result.files["annotation"] = ann_rel
    result.files["meta"] = meta_rel
    result.files["path_mapping"] = mapping_rel
    return result


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="duplex-recorder 离线流水线（方案 v3.0 §6.1）")
    ap.add_argument("--manifest", required=True, help="session-manifest.json 路径")
    ap.add_argument("--store", required=True, help="对象存储根目录（raw/ 与 ref/）")
    ap.add_argument("--out", required=True, help="交付输出目录")
    ap.add_argument("--allow-missing-chunks", action="store_true",
                    help="UPLOADING 超时收尾：允许段内缺块，由热备兜底")
    args = ap.parse_args(argv)
    extra_warnings: list[str] = []
    try:
        manifest = read_manifest(args.manifest)
    except (OSError, ValueError) as e:
        print(json.dumps({"ok": False, "error": f"manifest 读取失败：{e}"},
                         ensure_ascii=False, indent=2))
        return 1
    store = FileSystemObjectStore(args.store)
    try:
        result = run(manifest, store, Path(args.out),
                     allow_missing_chunks=args.allow_missing_chunks,
                     extra_warnings=extra_warnings)
    except PipelineBlocked as e:
        print(json.dumps({"ok": False, "blocked_stage": e.stage,
                          "problems": e.problems}, ensure_ascii=False, indent=2))
        return 2
    except (ValueError, OSError, KeyError) as e:
        # 输入数据损坏（MD5 不符 / 分片缺失 / 落位非法）等：结构化报错，不留交付物
        print(json.dumps({"ok": False, "error": f"{type(e).__name__}: {e}"},
                         ensure_ascii=False, indent=2))
        return 1
    print(json.dumps({"ok": True, "files": result.files,
                      "warnings": result.warnings}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

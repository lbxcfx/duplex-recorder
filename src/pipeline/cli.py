"""M21 cli：离线流水线编排（严格单向，方案 v3.0 §6.1）。

① 质检 → ② Δ2 对齐 → ③ 热备拼接 → ④ 贴回 → ⑤ 重采样 → ⑥ 钉死
→ 第一层 → 第二层 → VAD → 第三层 → ⑦ 混音 → ⑧ 命名/交付。
任一硬门禁失败即终止，不产出交付物。

用法：
    python -m src.pipeline.cli --manifest <session-manifest.json> \
        --store <对象存储根目录> --out <交付目录>

manifest 是唯一输入；本模块不接触任何服务端运行时状态。
"""
from __future__ import annotations

import argparse
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from contracts import A, SESSION, target_samples_16k  # noqa: E402
from src.pipeline.align import AlignResult, estimate_segment  # noqa: E402
from src.pipeline.heal import (  # noqa: E402
    HealStats, apply_heal, boundary_exclusions, plan_heal_span,
)
from src.pipeline.io import (  # noqa: E402
    FileSystemObjectStore, expand_mask, load_local_segments, load_ref_track,
    md5_hex, read_manifest, validate_manifest, write_wav16,
)
from src.pipeline.mix import clipping_samples, mix_tracks  # noqa: E402
from src.pipeline.naming import (  # noqa: E402
    annotation_path, meta_path, mix_path, path_mapping, track_path,
)
from src.pipeline.qc import (  # noqa: E402
    crosstalk_db, spectral_qc, suspected_processing,
)
from src.pipeline.resample import resample_to_16k, to_int16  # noqa: E402
from src.pipeline.timeline import (  # noqa: E402
    mute_boundary_exclusions, paste_back, pin_length,
)
from src.pipeline.vad import (  # noqa: E402
    EnergyVad, interaction_stats, is_valid_session, speech_seconds, valid_speaker,
)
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


def _room_seconds(pos: float, al) -> float:
    """原始域采样位置 → 房间时间轴秒。

    有可用对齐时按 §3.5 ② 的逆映射换算：t = (pos + offset) / (1 + drift)；
    不可用（低置信/无对齐）时按到达锚定（pos 原样，§4.2 M5）。
    """
    if al is not None and al.usable:
        return (pos + al.offset_samples) / (1.0 + al.drift_ppm * 1e-6) / SR
    return float(pos) / SR


def _source_segments(seg_items: list[dict], healable: list, al,
                     total_raw: int) -> list[dict]:
    """附录 A `source_segments`：local / ref / mute 三类覆盖 [0, total_raw]。

    local = 实际有本地分片覆盖的区间；ref = 由参考轨热备补齐的区间；
    其余（闭麦 / 未进房 / 离场 / 无法自愈空洞）= mute（数字静音）。
    """
    covered: list[tuple[int, int, str, int | None]] = []
    for it in seg_items:
        s0 = it["segment"]["audio_sample_index_start"]
        for a, b in it["coverage"]:
            covered.append((s0 + a, s0 + b, "local", it["segment"]["segment_id"]))
    for a, b in healable:
        covered.append((a, b, "ref", None))
    covered.sort()

    out: list[dict] = []
    cursor = 0
    for a, b, src, seg_id in covered:
        if a > cursor:
            out.append({"start": round(_room_seconds(cursor, al), 3),
                        "end": round(_room_seconds(a, al), 3),
                        "source": "mute"})
        entry = {"start": round(_room_seconds(a, al), 3),
                 "end": round(_room_seconds(b, al), 3),
                 "source": src}
        if seg_id is not None:
            entry["segment_id"] = seg_id
        out.append(entry)
        cursor = max(cursor, b)
    if cursor < total_raw:
        out.append({"start": round(_room_seconds(cursor, al), 3),
                    "end": round(_room_seconds(total_raw, al), 3),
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
        vad_engine=None, allow_missing_chunks: bool = False) -> PipelineResult:
    """流水线主入口（便于单测与替换）。"""
    validate_manifest(manifest)
    vad = vad_engine or EnergyVad()
    out_dir = Path(out_dir)
    n_target = manifest["target_samples_16k"]
    total_raw = round(manifest["duration_ms"] * SR / 1000)
    speakers = manifest["speakers"]
    result = PipelineResult()

    # ── 装载（逐对象 MD5 校验） ──
    loaded = {}
    for sp in speakers:
        sid = sp["speaker_id"]
        ref, mask = load_ref_track(sp, store, manifest["duration_ms"])
        segs = load_local_segments(sp, store, allow_missing=allow_missing_chunks)
        ref_vad = vad.speech_mask(ref, SR)
        # 原始 48k **本地**轨（按声明索引落位，未对齐）：§4.3 的分层频谱质检与
        # "疑似被处理"检测必须跑在原始本地 PCM 上——参考轨在生产环境是 Opus 二次
        # 编码（§3.4.2 明确其音质劣化），高频被削会系统性压低 R1/R2，误判 8k 蓝牙。
        raw_local = np.zeros(total_raw, dtype=np.int16)
        has_local = False
        for item in segs:
            s0 = item["segment"]["audio_sample_index_start"]
            n0 = min(len(item["samples"]), total_raw - s0)
            if n0 > 0:
                raw_local[s0:s0 + n0] = item["samples"][:n0]
                has_local = True
        qc_src = raw_local if has_local else ref
        qc_vad = vad.speech_mask(qc_src, SR) if has_local else ref_vad
        loaded[sid] = {"sp": sp, "ref": ref, "mask": mask,
                       "segs": segs, "ref_vad": ref_vad,
                       "raw_local": raw_local, "has_local": has_local,
                       "qc_src": qc_src, "qc_vad": qc_vad}

    # ── ① 原始 48k 频谱质检 + 疑似被处理 ──
    spectral: dict = {}
    processing: dict = {}
    for sid, d in loaded.items():
        tier = "unknown"
        spectral[sid] = spectral_qc(d["qc_src"], d["qc_vad"], device_tier=tier)
    hard = [f"{sid}: {r.reason}" for sid, r in spectral.items() if r.narrowband_hard_block]
    if hard:
        raise PipelineBlocked("qc", hard)
    for sid, d in loaded.items():
        other_vads = [o["qc_vad"] for k, o in loaded.items() if k != sid]
        processing[sid] = suspected_processing(
            d["qc_src"], SR, [], own_vad=d["qc_vad"], other_vads=other_vads)

    # ── ② Δ2 对齐（逐开麦段；仅 VAD=1 且 mask==0 窗口） ──
    aligns: dict[str, AlignResult] = {}
    seg_aligns: dict[str, list[AlignResult]] = {}
    for sid, d in loaded.items():
        als = []
        for item in d["segs"]:
            seg = item["segment"]
            al = estimate_segment(item["samples"], seg["audio_sample_index_start"],
                                  d["ref"], d["mask"], d["ref_vad"], SR)
            als.append(al)
        seg_aligns[sid] = als
        # 轨级对齐结果：取可用段中窗数最多者（代表该轨的对齐质量）
        usable = [a for a in als if a.usable]
        if usable:
            aligns[sid] = max(usable, key=lambda a: a.valid_windows)
        elif als:
            aligns[sid] = als[0]
        else:
            aligns[sid] = AlignResult()

    # §4.2 中置信定义："短段复用同人高置信 drift 且残差 < 5ms"。
    # 段自身无可靠对齐（干净窗=0 或残差超阈）但该轨有可用对齐时，复用轨级
    # offset/drift——否则该段按到达锚定贴回，会与同轨其他段产生 offset 级跳变
    # （段边界处音频不连续 + 跨段时间错位）。
    for sid, als in seg_aligns.items():
        track_al = aligns[sid]
        if not track_al.usable:
            continue
        for i, al in enumerate(als):
            if al.usable:
                continue
            als[i] = AlignResult(
                offset_samples=track_al.offset_samples,
                drift_ppm=track_al.drift_ppm,
                residual_ms=track_al.residual_ms,
                valid_windows=al.valid_windows,
                confidence="medium",
                align_method="xcorr_medium",
                window_offsets=al.window_offsets,
            )

    # ── ③ 热备拼接（期望开麦区间 vs 实际覆盖；跳过 mask∈{1,2,3}） ──
    # 期望区间 = manifest 段 ∪ mute_events 间隙（超时收尾截断的段由 mute_events
    # 还原真实开麦全集；正常会话两者一致）。
    heal_stats: dict[str, HealStats] = {}
    heal_excl: dict[str, list] = {}
    healed_segments: dict[str, list] = {}
    spans_by_sid: dict[str, list] = {}
    healable_by_sid: dict[str, list] = {}
    for sid, d in loaded.items():
        sp = d["sp"]
        spans = [(s["audio_sample_index_start"], s["audio_sample_index_end"])
                 for s in sp.get("recording_segments", [])]
        # 超时收尾路径：服务端截断段时写入 expected_audio_sample_index_end
        # （截断前的真实段尾）。缺失后缀 = [实际段尾, 期望段尾)，
        # 与 mute_events 无歧义（闭麦起点 == 期望段尾，而非实际段尾）。
        for s in sp.get("recording_segments", []):
            exp_end = s.get("expected_audio_sample_index_end")
            if exp_end is not None and exp_end > s["audio_sample_index_end"]:
                spans.append((s["audio_sample_index_end"], exp_end))
        coverage = [(it["segment"]["audio_sample_index_start"] + a,
                     it["segment"]["audio_sample_index_start"] + b)
                    for it in d["segs"] for a, b in it["coverage"]]
        plan = plan_heal_span(spans, coverage, d["mask"], FRAME)
        heal_excl[sid] = boundary_exclusions(plan, SR)
        agg = HealStats()
        healed_total = sum(e - s for s, e in plan.healable)
        unhealable_total = sum(e - s for s, e in plan.unhealable)
        # 把可补区间从 ref 拷入整场零轨，再按段切出追加为"修复段"
        extra = []
        if plan.healable:
            heal_track = np.zeros(total_raw, dtype=np.int16)
            healed_full, _ = apply_heal(heal_track, plan, d["ref"], SR)
            for s, e in plan.healable:
                extra.append({
                    "segment": {"segment_id": 1000 + len(extra),
                                "audio_sample_index_start": s,
                                "audio_sample_index_end": e},
                    "samples": healed_full[s:e].copy(),
                    "coverage": [(0, e - s)],
                })
        healed_segments[sid] = extra
        spans_by_sid[sid] = spans
        healable_by_sid[sid] = list(plan.healable)
        seg_len_total = sum(e - s for s, e in spans)
        agg.healed_by_ref_ratio = healed_total / seg_len_total if seg_len_total else 0.0
        agg.healed_by_ref_sec = healed_total / SR
        agg.unhealable_gap_sec = unhealable_total / SR
        from contracts import HEAL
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
        heal_stats[sid] = agg

    heal_blocks = [f"{sid}: {hs.reason}" for sid, hs in heal_stats.items()
                   if hs.verdict == "block"]
    heal_blocks += [f"{sid}: 无法自愈空洞 {hs.unhealable_gap_sec:.1f}s"
                    for sid, hs in heal_stats.items() if hs.unhealable_verdict == "block"]
    if heal_blocks:
        raise PipelineBlocked("heal", heal_blocks)

    # ── ④ 原始域贴回（闭麦/离场补数字静音；修复段按同一对齐参数贴回） ──
    tracks_raw: dict[str, np.ndarray] = {}
    for sid, d in loaded.items():
        extra = healed_segments[sid]
        segs_all = d["segs"] + extra
        # 修复段复用该轨对齐结果（同一段连续音频，偏移/漂移一致）；
        # 无可用对齐时按到达锚定（offset=0）
        base_al = aligns[sid] if aligns[sid].usable else AlignResult()
        als_all = seg_aligns[sid] + [base_al] * len(extra)
        tracks_raw[sid] = paste_back(segs_all, als_all, total_raw, SR)

    # ── ⑤ 单次抗混叠去漂移重采样 → ⑥ 钉死到 N ──
    tracks_16k: dict[str, np.ndarray] = {}
    drift_flags: dict[str, bool] = {}
    for sid in loaded:
        al = aligns[sid]
        y, comp = resample_to_16k(tracks_raw[sid], SR, al.drift_ppm,
                                  compensate=al.usable)
        drift_flags[sid] = comp
        tracks_16k[sid] = pin_length(to_int16(y), n_target)

    # ── ⑦ 归一化混音（先于 L1，使混音文件一并接受等长门禁） ──
    ids = sorted(tracks_16k)
    mix_f32, mix_gain_db = mix_tracks(
        [tracks_16k[s].astype(np.float32) / 32768.0 for s in ids])
    mix_i16 = pin_length(to_int16(mix_f32), n_target)

    # ── 落盘（脱敏命名） ──
    sid_session = manifest["session_id"]
    topic, rt = manifest["topic"], manifest["record_time"]
    files: dict[str, Path] = {}
    md5s: dict[str, str] = {}
    for sid in ids:
        rel = track_path(sid_session, topic, sid, rt)
        p = out_dir / rel
        write_wav16(p, tracks_16k[sid], OUT)
        files[sid] = p
        md5s[sid] = md5_hex(p.read_bytes())
    rel_mix = mix_path(sid_session, topic, rt)
    p_mix = out_dir / rel_mix
    write_wav16(p_mix, mix_i16, OUT)
    files["mix"] = p_mix
    md5s["mix"] = md5_hex(p_mix.read_bytes())

    # ── 第一层：等长/头/MD5（任一失败整条阻断） ──
    l1 = layer1_equal_length(files, n_target, md5s)
    if not l1.ok:
        _cleanup(files, out_dir)
        raise PipelineBlocked("layer1", l1.problems)

    # ── 第二层：Δ2 验收 ──
    vad_16k = {sid: vad.speech_mask(tracks_16k[sid], OUT) for sid in ids}
    valid_set = {sid for sid in ids if valid_speaker(vad_16k[sid], OUT)}
    l2 = layer2_alignment(aligns, valid_speakers=valid_set)
    if not l2.ok:
        _cleanup(files, out_dir)
        raise PipelineBlocked("layer2", l2.problems)

    # ── VAD 统计 + 交互统计（禁区：开关麦/拼接边界 ±200ms、不可用轨整轨） ──
    rtt = {sid: loaded[sid]["sp"].get("rtt_median_ms") or 0.0 for sid in ids}
    excluded: dict[str, list] = {}
    for sid in ids:
        ex = mute_boundary_exclusions(loaded[sid]["sp"], SR) + heal_excl[sid]
        # 换算到 16k 域
        ex16 = [(int(a / 3), int(b / 3)) for a, b in ex]
        if not aligns[sid].usable:
            ex16 = [(0, n_target)]
        excluded[sid] = ex16
    stats = interaction_stats(tracks_16k, vad, OUT, rtt,
                              manifest.get("anchor_mode", "arrival"),
                              excluded_boundaries=excluded)

    # ── 第三层：质量门禁 ──
    xt = -120.0
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            xt = max(xt, crosstalk_db(tracks_16k[a].astype(np.float64),
                                      tracks_16k[b].astype(np.float64)))
    overflow_sec = {
        sid: sum(e.get("duration_sec", 0.0)
                 for e in loaded[sid]["sp"].get("buffer_overflow_events", []))
        for sid in ids}
    session_valid = is_valid_session(
        manifest["duration_ms"],
        [speech_seconds(vad_16k[s], OUT) for s in ids], len(ids))
    # 闭麦占比（§4.3 防刷监控）：非开麦时长 ÷ 房间时长
    mute_ratio_by_sid = {
        sid: max(0.0, 1.0 - sum(e - s for s, e in spans_by_sid[sid]) / total_raw)
        if total_raw else 0.0
        for sid in ids}
    room_mute_ratio = (sum(mute_ratio_by_sid.values()) / len(ids)) if ids else 0.0
    l3 = layer3_quality(
        crosstalk=xt, mix_clipping=clipping_samples(mix_i16),
        heal_stats=heal_stats, spectral_reports=spectral,
        processing_reports=processing, buffer_overflow_sec=overflow_sec,
        session_valid=session_valid,
        aligned_unaligned_valid_count=l2.valid_speaker_unaligned_count,
        online_below_floor_sec=manifest.get("online_below_floor_ms", 0) / 1000.0,
        online_below_floor_streak_sec=(
            manifest["online_below_floor_max_streak_ms"] / 1000.0
            if "online_below_floor_max_streak_ms" in manifest else None),
        room_mute_ratio=room_mute_ratio,
        speaker_count=len(ids))
    if not l3.ok:
        _cleanup(files, out_dir)
        raise PipelineBlocked("layer3", l3.problems)

    # ── ⑧ 标注 / meta / 映射表 ──
    ann_speakers = []
    for sid in ids:
        al = aligns[sid]
        sp = loaded[sid]["sp"]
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
            "speech_duration_sec": round(speech_seconds(vad_16k[sid], OUT), 3),
            "is_valid_speaker": sid in valid_set,
            "rtt_median_ms": sp.get("rtt_median_ms"),
            "rtt_p95_ms": sp.get("rtt_p95_ms"),
            "clock_jump_detected": sp.get("clock_jump_detected", False),
            "selfcheck_agc_linearity_ok": sp.get("selfcheck_agc_linearity_ok"),
            "track_file": track_path(sid_session, topic, sid, rt),
            "track_md5": md5s[sid],
            "track_samples": n_target,
            "alignment": alignment,
            "healed_by_ref_ratio": round(heal_stats[sid].healed_by_ref_ratio, 4),
            "healed_by_ref_sec": round(heal_stats[sid].healed_by_ref_sec, 3),
            # 附录 A：source_segments（local / ref / mute 覆盖整场时间轴）
            "source_segments": _source_segments(
                loaded[sid]["segs"], healable_by_sid[sid], al, total_raw),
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
        "duration_sec": manifest["duration_ms"] / 1000,
        "anchor_mode": manifest.get("anchor_mode", "arrival"),
        "speakers": ann_speakers,
        "mix_file": rel_mix,
        "mix_gain_db": round(mix_gain_db, 3),
        "interactions": stats.overlaps + stats.interruptions + stats.response_delays,
        "qa": {
            "equal_length": True,
            "target_samples": n_target,
            "wav_header_ok": True,
            "alignment_delta2_p95_ms": round(l2.p95_residual_ms, 3),
            "unavailable_alignment_count": l2.unavailable_alignment_count,
            "valid_speaker_unaligned_count": l2.valid_speaker_unaligned_count,
            "unhealable_gap_sec": round(l3.unhealable_gap_sec, 3),
            "crosstalk_db": round(l3.crosstalk_db, 2),
            "raw_48k_r1_r2_ok": not any(r.over_threshold_warn for r in spectral.values()),
            "suspected_processing_detected": l3.suspected_processing_detected,
            "mix_clipping_samples": l3.mix_clipping_samples,
            "max_healed_by_ref_ratio": round(l3.max_healed_by_ref_ratio, 4),
            "max_healed_by_ref_sec": round(l3.max_healed_by_ref_sec, 3),
            "buffer_overflow_events": sum(
                len(loaded[s]["sp"].get("buffer_overflow_events", [])) for s in ids),
            "overlap_ratio": round(stats.overlap_ratio, 4),
            "interruption_count": stats.interruption_count,
            "speaker_count": len(ids),
            "valid_speaker_count": len(valid_set),
            # 附录 A 补齐字段（§4.3：RTT 分级监控 / 闭麦防刷）
            "room_median_rtt_ms": _median_or_none(
                [loaded[s]["sp"].get("rtt_median_ms") for s in ids]),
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
        "valid_speaker_count": len(valid_set),
        "mix_gain_db": annotation["mix_gain_db"],
        "warnings": l3.warnings + l2.problems,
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
    (out_dir / "path_mapping.json").write_text(
        json.dumps(mapping, ensure_ascii=False, indent=2), encoding="utf-8")

    result.ok = True
    result.annotation = annotation
    result.meta = meta
    result.mapping = mapping
    result.warnings = meta["warnings"]
    result.files = {k: str(v.relative_to(out_dir)) for k, v in files.items()}
    result.files["annotation"] = ann_rel
    result.files["meta"] = meta_rel
    return result


def _cleanup(files: dict, out_dir: Path) -> None:
    """硬门禁失败：删除本次已写的交付文件（不留残次品）。"""
    for p in files.values():
        try:
            Path(p).unlink(missing_ok=True)
        except OSError:
            pass


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="duplex-recorder 离线流水线（方案 v3.0 §6.1）")
    ap.add_argument("--manifest", required=True, help="session-manifest.json 路径")
    ap.add_argument("--store", required=True, help="对象存储根目录（raw/ 与 ref/）")
    ap.add_argument("--out", required=True, help="交付输出目录")
    ap.add_argument("--allow-missing-chunks", action="store_true",
                    help="UPLOADING 超时收尾：允许段内缺块，由热备兜底")
    ap.add_argument("--vad", choices=["energy", "silero"], default="energy",
                    help="VAD 引擎（方案 §4.3：默认能量门限，生产推荐 silero）")
    ap.add_argument("--vad-model", default=None,
                    help="Silero ONNX 模型路径（默认 models/silero_vad.onnx）")
    args = ap.parse_args(argv)
    manifest = read_manifest(args.manifest)
    store = FileSystemObjectStore(args.store)
    vad_engine = None
    if args.vad == "silero":
        from src.pipeline.vad import SileroVad
        vad_engine = SileroVad(model_path=args.vad_model)
    try:
        result = run(manifest, store, Path(args.out),
                     vad_engine=vad_engine,
                     allow_missing_chunks=args.allow_missing_chunks)
    except PipelineBlocked as e:
        print(json.dumps({"ok": False, "blocked_stage": e.stage,
                          "problems": e.problems}, ensure_ascii=False, indent=2))
        return 2
    print(json.dumps({"ok": True, "files": result.files,
                      "warnings": result.warnings}, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

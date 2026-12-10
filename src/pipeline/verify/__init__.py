"""M19 verify：三层验收。

方案 v3.0 §4.1–§4.3：
  第一层（硬性 100%）：采样点数 == N、PCM 字节 == 2N、WAV 头匹配、MD5；
                      任一失败整条阻断。
  第二层（精度门禁）：Δ2 残差 < 5ms、95 分位 < 10ms、置信度分级统计。
  第三层（质量门禁）：串音 / R1R2 / 疑似被处理 / 削波 / 热备门禁 /
                      对齐可用性 / 无法自愈空洞 / 有效语音占比 / 溢出。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

import numpy as np

from contracts import A, ALIGN, BUFFER, HEAL, QC, SESSION
from src.pipeline.io import md5_hex, read_wav16, wav_header


@dataclass
class Layer1Report:
    ok: bool = True
    problems: list[str] = field(default_factory=list)
    checked: int = 0


def layer1_equal_length(files: dict[str, Path], n: int,
                        expected_md5: dict[str, str] | None = None) -> Layer1Report:
    """逐 WAV 文件校验：采样点数 / 字节数 / 头字段 / MD5。

    files: {label: path}，必须包含全部分轨 + 混音（成分一致由 M21 保证）。
    """
    rep = Layer1Report()
    sr = A["OUT_SAMPLE_RATE"]
    for label, p in files.items():
        rep.checked += 1
        raw = Path(p).read_bytes()
        if len(raw) != 44 + 2 * n:
            rep.problems.append(f"{label}: 文件字节数 {len(raw)} 应为 {44 + 2 * n}")
        if raw[:44] != wav_header(n, sr):
            rep.problems.append(f"{label}: WAV 头字段不匹配（16000/1ch/16bit/dataSize=2N）")
        try:
            x, got_sr = read_wav16(p)
            if len(x) != n:
                rep.problems.append(f"{label}: 采样点数 {len(x)} 应为 {n}")
            if got_sr != sr:
                rep.problems.append(f"{label}: 采样率 {got_sr} 应为 {sr}")
        except ValueError as e:
            rep.problems.append(f"{label}: {e}")
        if expected_md5 and label in expected_md5:
            got = md5_hex(raw)
            if got != expected_md5[label]:
                rep.problems.append(f"{label}: MD5 不符")
    rep.ok = not rep.problems
    return rep


@dataclass
class Layer2Report:
    ok: bool = True
    p95_residual_ms: float = 0.0
    unavailable_alignment_count: int = 0
    valid_speaker_unaligned_count: int = 0
    problems: list[str] = field(default_factory=list)


def layer2_alignment(aligns: dict, valid_speakers: set[str] | None = None) -> Layer2Report:
    """Δ2 验收：可用轨残差 < 5ms，全 session 95 分位 < 10ms。

    aligns: {speaker_id: AlignResult}。
    低置信/无对齐轨不参与残差统计（其本身按到达锚定，已被排除在边界判定外），
    但计入可用性统计；valid_speaker_unaligned_count > 0 → 告警（§4.3 M5）。
    """
    rep = Layer2Report()
    residuals = []
    valid = valid_speakers or set()
    for sid, al in aligns.items():
        if al.align_method == "arrival_only":
            rep.unavailable_alignment_count += 1
        if not al.usable:
            if sid in valid:
                rep.valid_speaker_unaligned_count += 1
            continue
        if al.residual_ms >= ALIGN["RESIDUAL_MS"]:
            rep.problems.append(f"{sid}: 残差 {al.residual_ms:.2f}ms ≥ {ALIGN['RESIDUAL_MS']}ms")
        residuals.append(al.residual_ms)
    if residuals:
        rep.p95_residual_ms = float(np.percentile(residuals, 95))
        if rep.p95_residual_ms >= ALIGN["P95_MS"]:
            rep.problems.append(f"95 分位残差 {rep.p95_residual_ms:.2f}ms ≥ {ALIGN['P95_MS']}ms")
    rep.ok = not rep.problems
    return rep


@dataclass
class Layer3Report:
    ok: bool = True
    warnings: list[str] = field(default_factory=list)
    problems: list[str] = field(default_factory=list)
    crosstalk_db: float = -120.0
    mix_clipping_samples: int = 0
    max_healed_by_ref_ratio: float = 0.0
    max_healed_by_ref_sec: float = 0.0
    unhealable_gap_sec: float = 0.0
    suspected_processing_detected: bool = False


def layer3_quality(*, crosstalk: float, mix_clipping: int,
                   heal_stats: dict, spectral_reports: dict,
                   processing_reports: dict,
                   buffer_overflow_sec: dict[str, float] | None = None,
                   session_valid: tuple[bool, str | None] = (True, None),
                   aligned_unaligned_valid_count: int = 0,
                   online_below_floor_sec: float = 0.0,
                   online_below_floor_streak_sec: float | None = None,
                   room_mute_ratio: float | None = None,
                   speaker_count: int = 0) -> Layer3Report:
    """第三层门禁汇总。任一硬问题 → ok=False（整场阻断重录）。

    `online_below_floor_streak_sec`：最长**连续**跌破 2 人的时长（方案 §3.4.3 ⑥
    原文为"持续 > 30s"，判据取连续值）；缺省时回退到累计值 `online_below_floor_sec`
    （兼容旧 manifest）。
    """
    rep = Layer3Report()
    rep.crosstalk_db = crosstalk
    if crosstalk > QC["CROSSTALK_LIMIT_DB"]:
        rep.problems.append(f"串音 {crosstalk:.1f}dB > {QC['CROSSTALK_LIMIT_DB']}dB")
    rep.mix_clipping_samples = mix_clipping
    if mix_clipping > 0:
        rep.problems.append(f"混音削波点数 {mix_clipping} > 0")

    # §3.4.3 ⑥：在线未失联人数跌破 2 人持续 > 30s → 内部重录
    floor_sec = SESSION["ONLINE_FLOOR_DURATION_MS"] / 1000.0
    streak_sec = (online_below_floor_sec if online_below_floor_streak_sec is None
                  else online_below_floor_streak_sec)
    if streak_sec > floor_sec:
        rep.problems.append(
            f"在线人数跌破 {SESSION['ONLINE_FLOOR']} 人持续 {streak_sec:.1f}s "
            f"> {floor_sec:.0f}s（§3.4.3 ⑥）")

    for sid, hs in heal_stats.items():
        rep.max_healed_by_ref_ratio = max(rep.max_healed_by_ref_ratio, hs.healed_by_ref_ratio)
        rep.max_healed_by_ref_sec = max(rep.max_healed_by_ref_sec, hs.healed_by_ref_sec)
        rep.unhealable_gap_sec = max(rep.unhealable_gap_sec, hs.unhealable_gap_sec)
        if hs.verdict == "block":
            rep.problems.append(f"{sid}: {hs.reason}")
        elif hs.verdict == "warn":
            rep.warnings.append(f"{sid}: {hs.reason}")
        if hs.unhealable_verdict == "block":
            rep.problems.append(f"{sid}: 无法自愈空洞 {hs.unhealable_gap_sec:.1f}s > "
                                f"{HEAL['UNHEALABLE_BLOCK_SEC']}s")
        elif hs.unhealable_verdict == "warn":
            rep.warnings.append(f"{sid}: 无法自愈空洞 {hs.unhealable_gap_sec:.1f}s 需复核")

    for sid, sr_rep in spectral_reports.items():
        if sr_rep.narrowband_hard_block:
            rep.problems.append(f"{sid}: {sr_rep.reason}")
        elif sr_rep.over_threshold_warn:
            rep.warnings.append(f"{sid}: {sr_rep.reason}")

    for sid, pr in processing_reports.items():
        if pr.verdict == "block":
            rep.suspected_processing_detected = True
            rep.problems.append(f"{sid}: 疑似被处理（已标定）：{'; '.join(pr.reasons)}")
        elif pr.verdict == "warn":
            rep.suspected_processing_detected = True
            rep.warnings.append(f"{sid}: 疑似被处理（未标定，仅告警）：{'; '.join(pr.reasons)}")

    for sid, sec in (buffer_overflow_sec or {}).items():
        if sec > BUFFER["OVERFLOW_BLOCK_SEC"]:
            rep.problems.append(f"{sid}: 缓冲溢出 {sec:.1f}s > {BUFFER['OVERFLOW_BLOCK_SEC']}s")

    ok, reason = session_valid
    if not ok:
        rep.problems.append(f"有效对话不足：{reason}")

    if aligned_unaligned_valid_count > 0:
        rep.warnings.append(
            f"valid_speaker_unaligned_count={aligned_unaligned_valid_count} > 0，需排查")

    # §4.3 闭麦防刷：2 人场 mute_ratio > 30% 告警（不作硬卡点）
    if (room_mute_ratio is not None and speaker_count == 2
            and room_mute_ratio > 0.30):
        rep.warnings.append(
            f"2 人场 mute_ratio={room_mute_ratio:.2f} > 30%，需复核（§4.3）")

    rep.ok = not rep.problems
    return rep


__all__ = ["Layer1Report", "Layer2Report", "Layer3Report",
           "layer1_equal_length", "layer2_alignment", "layer3_quality"]

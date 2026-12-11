"""M14 heal：双轨热备拼接 + 防失真双门槛。

方案 v3.0 §3.4.2：
  - 本地缺块由参考轨补齐，块边界 10–20ms 交叉淡入淡出（取中 15ms）；
  - 拼接**必须跳过 loss_mask ∈ {1,2,3}**（补零/PLC/空窗均不可用）；
  - 统计 healed_by_ref_ratio / healed_by_ref_sec / unhealable_gap_sec；
  - 硬阻断：ratio > 30% 且 sec > 60s，或 sec > 300s；
  - 告警复核：ratio > 15% 且 sec > 30s；
  - unhealable_gap_sec > 30s 告警、> 60s 重录（§4.3）。

坐标约定：所有区间均为**会话原始域采样位置**（@48k，半开区间）。
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np

from contracts import A, HEAL, RECORDER

Interval = tuple[int, int]


@dataclass
class HealPlan:
    """缺块处置计划。"""
    gaps: list[Interval] = field(default_factory=list)          # 全部本地缺块
    healable: list[Interval] = field(default_factory=list)      # 参考轨可补（mask==0）
    unhealable: list[Interval] = field(default_factory=list)    # 无参考音频可补


@dataclass
class HealStats:
    healed_by_ref_ratio: float = 0.0
    healed_by_ref_sec: float = 0.0
    unhealable_gap_sec: float = 0.0
    verdict: str = "ok"          # ok | warn | block
    unhealable_verdict: str = "ok"
    reason: str | None = None


def _mask_ok_runs(mask: np.ndarray, frame: int, total: int) -> list[Interval]:
    """mask==0 的连续采样区间。"""
    ok = np.asarray(mask) == RECORDER["MASK_OK"]
    if len(ok) == 0:
        return []
    d = np.diff(ok.astype(np.int8))
    starts = (np.flatnonzero(d == 1) + 1).tolist()
    ends = (np.flatnonzero(d == -1) + 1).tolist()
    if ok[0]:
        starts.insert(0, 0)
    if ok[-1]:
        ends.append(len(ok))
    return [(s * frame, min(e * frame, total)) for s, e in zip(starts, ends)]


def _intersect(gap: Interval, runs: list[Interval]) -> list[Interval]:
    out = []
    for s, e in runs:
        a, b = max(gap[0], s), min(gap[1], e)
        if b > a:
            out.append((a, b))
    return out


def _subtract(gap: Interval, covered: list[Interval]) -> list[Interval]:
    """gap 减去 covered（均为不相交升序区间）。"""
    out = []
    cursor = gap[0]
    for s, e in sorted(covered):
        if s > cursor:
            out.append((cursor, min(s, gap[1])))
        cursor = max(cursor, e)
        if cursor >= gap[1]:
            break
    if cursor < gap[1]:
        out.append((cursor, gap[1]))
    return [(a, b) for a, b in out if b > a]


def plan_heal_span(spans: list[Interval], coverage: list[Interval],
                   ref_mask: np.ndarray, frame_samples: int,
                   total_samples: int | None = None) -> HealPlan:
    """按**期望开麦区间**（spans）与实际覆盖（coverage）求缺块。

    与 plan_heal_segment 的区别：期望区间来自原始 recording_segments
    （或 mute_events 推得的开麦全集），而非超时收尾后截断的 manifest 段。
    闭麦区间不在 spans 内，不会被误判为缺块。区间均为会话原始域绝对位置。
    """
    coverage = sorted(coverage)
    gaps: list[Interval] = []
    for s, e in sorted(spans):
        cursor = s
        for cs, ce in coverage:
            if ce <= cursor or cs >= e:
                continue
            if cs > cursor:
                gaps.append((cursor, min(cs, e)))
            cursor = max(cursor, ce)
            if cursor >= e:
                break
        if cursor < e:
            gaps.append((cursor, e))
    # 末帧可能不满 960 采样：可补区间必须钳到参考轨真实长度，否则
    # healable 越过轨尾 → 拷贝被静默截短、heal ratio 虚高
    total = (int(total_samples) if total_samples is not None
             else len(ref_mask) * frame_samples)
    if total_samples is not None:
        gaps = [(a, min(b, total)) for a, b in gaps if a < total]
    ok_runs = _mask_ok_runs(ref_mask, frame_samples, total)
    plan = HealPlan(gaps=gaps)
    for g in gaps:
        covered = _intersect(g, ok_runs)
        plan.healable.extend(covered)
        plan.unhealable.extend(_subtract(g, covered))
    return plan


def plan_heal_segment(coverage: list[Interval], seg_start: int, seg_len: int,
                      ref_mask: np.ndarray, frame_samples: int) -> HealPlan:
    """段内缺块计划（M21 主路径）。

    coverage：段内相对覆盖区间；输出区间为**会话原始域绝对位置**。
    参考轨掩码按绝对位置裁剪判定。闭麦区间不在段内，天然不产生缺块。
    """
    coverage = sorted(coverage)
    gaps: list[Interval] = []
    cursor = 0
    for s, e in coverage:
        if s > cursor:
            gaps.append((cursor, s))
        cursor = max(cursor, e)
    if cursor < seg_len:
        gaps.append((cursor, seg_len))
    abs_gaps = [(seg_start + s, seg_start + e) for s, e in gaps]

    f0 = seg_start // frame_samples
    f1 = (seg_start + seg_len + frame_samples - 1) // frame_samples
    sub = np.asarray(ref_mask)[f0:f1]
    # 子掩码的第 0 帧对应绝对位置 f0×frame（而非 seg_start）：seg_start 不是
    # 960 的整数倍时，按 seg_start 还原会让可补区间整体错位最多 959 采样
    base = f0 * frame_samples
    seg_end = seg_start + seg_len
    ok_runs = _mask_ok_runs(sub, frame_samples, len(sub) * frame_samples)
    ok_abs = [(max(seg_start, base + s), min(seg_end, base + e)) for s, e in ok_runs]
    ok_abs = [(a, b) for a, b in ok_abs if b > a]
    plan = HealPlan(gaps=abs_gaps)
    for g in abs_gaps:
        covered = _intersect(g, ok_abs)
        plan.healable.extend(covered)
        plan.unhealable.extend(_subtract(g, covered))
    return plan


def plan_heal(local_coverage: list[Interval], ref_mask: np.ndarray,
              frame_samples: int, total_samples: int) -> HealPlan:
    """按本地覆盖区间求缺块，并按参考轨掩码分类可补/不可补。"""
    coverage = sorted(local_coverage)
    gaps: list[Interval] = []
    cursor = 0
    for s, e in coverage:
        if s > cursor:
            gaps.append((cursor, s))
        cursor = max(cursor, e)
    if cursor < total_samples:
        gaps.append((cursor, total_samples))

    ok_runs = _mask_ok_runs(ref_mask, frame_samples, total_samples)
    plan = HealPlan(gaps=gaps)
    for g in gaps:
        covered = _intersect(g, ok_runs)
        plan.healable.extend(covered)
        plan.unhealable.extend(_subtract(g, covered))
    return plan


def apply_heal(track: np.ndarray, plan: HealPlan, ref: np.ndarray,
               sr: int, coverage: list[Interval] | None = None) -> tuple[np.ndarray, HealStats]:
    """把可补区间从 ref 拷入 track，边界做 HEAL.CROSSFADE_MS 交叉淡化。

    track：会话原始域等长轨（缺块处为 0）；ref：整场参考轨。
    coverage：本地真实覆盖区间（用于 ratio 分母 = 开麦段总长；缺省用轨长）。
    """
    if len(track) != len(ref):
        raise ValueError("track 与 ref 必须等长（会话原始域）")
    out = track.astype(np.int16, copy=True)
    fade = int(HEAL["CROSSFADE_MS"] * sr / 1000)
    healed = 0
    for s, e in plan.healable:
        n = e - s
        src = ref[s:e].astype(np.float64)
        dst = out[s:e].astype(np.float64)
        w = np.ones(n)
        f = min(fade, n // 2)
        if f > 0:
            ramp = np.linspace(0.0, 1.0, f, endpoint=False)
            w[:f] = ramp
            w[-f:] = ramp[::-1]
        out[s:e] = np.round(dst * (1 - w) + src * w).astype(np.int16)
        healed += n
    unhealable = sum(e - s for s, e in plan.unhealable)

    denom = (sum(e - s for s, e in coverage) if coverage is not None else len(track))
    stats = HealStats(
        healed_by_ref_ratio=(healed / denom) if denom > 0 else 0.0,
        healed_by_ref_sec=healed / sr,
        unhealable_gap_sec=unhealable / sr,
    )
    # 双门槛（§3.4.2）：>30% 且 >60s，或绝对 >300s → 阻断
    if ((stats.healed_by_ref_ratio > HEAL["BLOCK_RATIO"]
         and stats.healed_by_ref_sec > HEAL["BLOCK_SEC"])
            or stats.healed_by_ref_sec > HEAL["BLOCK_ABS_SEC"]):
        stats.verdict = "block"
        stats.reason = (f"热备替换超硬门槛：ratio={stats.healed_by_ref_ratio:.3f}, "
                        f"sec={stats.healed_by_ref_sec:.1f}")
    elif (stats.healed_by_ref_ratio > HEAL["WARN_RATIO"]
          and stats.healed_by_ref_sec > HEAL["WARN_SEC"]):
        stats.verdict = "warn"
        stats.reason = "热备替换超告警门槛，需人工听验复核"
    # 无法自愈空洞（§4.3）
    if stats.unhealable_gap_sec > HEAL["UNHEALABLE_BLOCK_SEC"]:
        stats.unhealable_verdict = "block"
    elif stats.unhealable_gap_sec > HEAL["UNHEALABLE_WARN_SEC"]:
        stats.unhealable_verdict = "warn"
    return out, stats


def boundary_exclusions(plan: HealPlan, sr: int) -> list[Interval]:
    """拼接边界 ±BOUNDARY_EXCLUSION_MS 禁区（§4.2：不得用于交互边界判定）。"""
    from contracts import MUTE
    pad = int(MUTE["BOUNDARY_EXCLUSION_MS"] * sr / 1000)
    out: list[Interval] = []
    for s, e in plan.healable:
        out.append((max(0, s - pad), s + pad))
        out.append((max(0, e - pad), e + pad))
    return out


__all__ = ["HealPlan", "HealStats", "Interval", "plan_heal", "apply_heal",
           "boundary_exclusions"]

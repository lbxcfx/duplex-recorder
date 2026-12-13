/**
 * manifest 汇总与不变量校验。
 *
 * manifest 是离线流水线的**唯一输入**（方案 v3.0 §2.2）。
 * 本模块负责：汇总服务端状态 + 断言六条不变量。任一不变量违反即抛错，
 * 拒绝产出 manifest——宁可不产出，也不让流水线在错误前提下运行。
 */
import { createHash } from 'node:crypto';
import {
  A, SESSION, refSamples, targetSamples, maskLength, MANIFEST_SCHEMA_VERSION,
} from '../../../contracts/index.js';

export class ManifestInvariantError extends Error {
  /**
   * @param {string} msg
   * @param {string} [invariant]
   */
  constructor(msg, invariant) {
    super(msg);
    this.name = 'ManifestInvariantError';
    this.invariant = invariant ?? 'unknown';
  }
}

/**
 * 超时收尾：把期望分段按**实际到账分片**重建为连续前缀子段。
 *
 * 方案 §3.1：UPLOADING 24h 超时 → 按实际到账数据产出 manifest。
 * 缺块不得静默当作"没说过"：每个被截断的子段携带
 * `expected_audio_sample_index_end`（截断前的真实段尾），
 * 离线流水线据此把缺失后缀交给热备拼接兜底（M14）。
 *
 * 规则：
 *   - 段内到账分片按 chunk_index 排序，切成极大连续 run
 *     （chunk_index 连续 且 first_sample_index 首尾相接）；
 *   - 每个 run 成为一个子段，segment_id 重新编号（1 起）；
 *   - 首个 run 之前有缺块、或 run 之间有缺块、或末 run 未到段尾 →
 *     该子段写 expected_audio_sample_index_end = 原期望段尾；
 *   - 完全无到账分片的段整体丢弃（其期望区间由相邻子段的 expected 字段
 *     无法表达时，流水线按闭麦处理——该情形属全员未上传，数据本就不可用）。
 *
 * @param {Array<object>} expectedSegs 客户端上报的 recording_segments
 * @param {Array<object>} chunks 实际到账分片（getStatus 输出）
 * @returns {{segments: Array<object>, chunks: Array<object>, truncated: boolean}}
 */
export function rebuildSegmentsForTimeout(expectedSegs, chunks) {
  const segments = [];
  const outChunks = [];
  /** 完全没有到账分片的期望段（交给流水线热备兜底，不能静默当作闭麦） */
  const missing = [];
  let truncated = false;
  let nextId = 1;
  for (const seg of [...expectedSegs].sort(
    (a, b) => a.audio_sample_index_start - b.audio_sample_index_start,
  )) {
    const cs = chunks
      .filter((c) => c.segment_id === seg.segment_id)
      .sort((a, b) => a.chunk_index - b.chunk_index);
    if (cs.length === 0) {
      truncated = true;
      missing.push({
        audio_sample_index_start: seg.audio_sample_index_start,
        audio_sample_index_end: seg.audio_sample_index_end,
        ...(seg.open_tail ? { open_tail: true } : {}),
      });
      continue;
    }
    // 切成极大连续 run
    /** @type {Array<Array<object>>} */
    const runs = [];
    let cur = [cs[0]];
    for (let i = 1; i < cs.length; i += 1) {
      const prev = cur[cur.length - 1];
      const c = cs[i];
      const contiguous = c.chunk_index === prev.chunk_index + 1
        && c.first_sample_index === prev.first_sample_index + prev.sample_count;
      if (contiguous) cur.push(c);
      else { runs.push(cur); cur = [c]; }
    }
    runs.push(cur);

    const segStart = seg.audio_sample_index_start;
    const segEnd = seg.audio_sample_index_end;
    for (const [ri, run] of runs.entries()) {
      const runStart = run[0].first_sample_index;
      const runEnd = run[run.length - 1].first_sample_index + run[run.length - 1].sample_count;
      const isLast = ri === runs.length - 1;
      const sub = {
        ...seg,
        segment_id: nextId,
        audio_sample_index_start: runStart,
        audio_sample_index_end: runEnd,
      };
      // 末 run 未到期望段尾 → 记录期望尾段（缺失后缀供热备兜底）
      if (isLast && runEnd < segEnd) {
        sub.expected_audio_sample_index_end = segEnd;
        truncated = true;
      }
      if (ri > 0 || runStart > segStart) truncated = true;
      // 段首缺块 / run 之间缺块：同样是期望开麦区间，交给流水线热备兜底
      const holeStart = ri === 0 ? segStart : (() => {
        const p = runs[ri - 1][runs[ri - 1].length - 1];
        return p.first_sample_index + p.sample_count;
      })();
      if (runStart > holeStart) {
        missing.push({ audio_sample_index_start: holeStart, audio_sample_index_end: runStart });
      }
      segments.push(sub);
      for (const [ci, c] of run.entries()) {
        outChunks.push({ ...c, segment_id: nextId, chunk_index: ci });
      }
      nextId += 1;
    }
  }
  return { segments, chunks: outChunks, missing, truncated };
}

/**
 * 某参会者在 [T0, T_end] 内最后离场的采样位置（会话原始域，48k）。
 * 会中原点已对齐到房间时间轴，故位置 ≈ (离场时刻 − T0) × 48。
 * @param {import('../orchestrator/session.js').Session} session
 * @param {string} identity
 * @returns {number}
 */
export function leftSampleIndex(session, identity) {
  const { t0MonoMs, tEndMonoMs } = session.timeline();
  let leftAt = tEndMonoMs;
  let present = false;
  for (const e of session.presenceLog ?? []) {
    if (e.identity !== identity) continue;
    if (e.type === 'join') present = true;
    else if (e.type === 'leave') { present = false; leftAt = Math.min(e.atMonoMs, tEndMonoMs); }
  }
  if (present) leftAt = tEndMonoMs;
  const total = targetSamples(tEndMonoMs - t0MonoMs);
  return Math.max(0, Math.min(total, Math.round((leftAt - t0MonoMs) * A.RAW_SAMPLE_RATE / 1000)));
}

/**
 * 超时收尾前整理说话人元数据（参会者离会后直接关页面的兜底）。
 *
 *   - 临时元数据（provisional）：未封口分段补上终点 = 该人离场位置，标 open_tail；
 *     已声明段若比离场位置短也不延长（只有未封口段的终点是未知的）。
 *   - 完全没有元数据、但有到账分片的参会者：按分片重建分段（标签缺省为 null），
 *     最后一段同样延到离场位置并标 open_tail。保证"已上传的录音不因缺元数据被整人丢弃"。
 *
 * open_tail 的含义：段尾是推定值。离场前可能已闭麦，流水线须把推定尾段裁到
 * 参考轨最后一帧有效数据处，裁掉的部分按闭麦处理，不计为缺失。
 *
 * @param {import('../orchestrator/session.js').Session} session
 * @param {Array<object>} metas speakerMeta.list()
 * @param {Map<string, Array<object>>} chunkIndex speakerId → 到账分片
 * @returns {Array<object>} 按 speaker_id 升序
 */
export function resolveMetasForTimeout(session, metas, chunkIndex) {
  const out = [];
  const known = new Set();
  for (const meta of metas) {
    known.add(meta.speaker_id);
    if (!meta.provisional || !meta.open_segment) {
      out.push(meta);
      continue;
    }
    const leftIdx = leftSampleIndex(session, meta.identity);
    const open = meta.open_segment;
    const segs = (meta.recording_segments ?? []).map((s) => ({ ...s }));
    const hit = segs.find((s) => s.segment_id === open.segment_id);
    if (hit) {
      if (leftIdx > hit.audio_sample_index_end) {
        hit.audio_sample_index_end = leftIdx;
        hit.open_tail = true;
      }
    } else if (leftIdx > open.audio_sample_index_start) {
      segs.push({
        segment_id: open.segment_id,
        audio_sample_index_start: open.audio_sample_index_start,
        audio_sample_index_end: leftIdx,
        open_tail: true,
      });
    }
    out.push({ ...meta, recording_segments: segs });
  }
  for (const p of session.participants.values()) {
    if (p.kind !== 'standard') continue;
    const speakerId = p.meta?.speakerId;
    if (!speakerId || known.has(speakerId)) continue;
    const chunks = chunkIndex.get(speakerId) ?? [];
    if (chunks.length === 0) continue;
    known.add(speakerId);
    /** @type {Map<number, {start:number, end:number}>} */
    const bySeg = new Map();
    for (const c of chunks) {
      const end = c.first_sample_index + c.sample_count;
      const cur = bySeg.get(c.segment_id);
      if (!cur) bySeg.set(c.segment_id, { start: c.first_sample_index, end });
      else {
        cur.start = Math.min(cur.start, c.first_sample_index);
        cur.end = Math.max(cur.end, end);
      }
    }
    const ids = [...bySeg.keys()].sort((a, b) => a - b);
    const leftIdx = leftSampleIndex(session, p.identity);
    const segs = ids.map((id) => ({
      segment_id: id,
      audio_sample_index_start: bySeg.get(id).start,
      audio_sample_index_end: bySeg.get(id).end,
    }));
    const last = segs[segs.length - 1];
    if (leftIdx > last.audio_sample_index_end) {
      last.audio_sample_index_end = leftIdx;
      last.open_tail = true;
    }
    out.push({
      speaker_id: speakerId,
      identity: p.identity,
      synthesized: true,
      provisional: false,
      joined_at_mono_ms: Math.max(0, Math.round(p.joinedAtMonoMs ?? 0)),
      left_at_mono_ms: p.leftAtMonoMs == null ? null : Math.round(p.leftAtMonoMs),
      recording_segments: segs,
      mute_events: [],
      buffer_overflow_events: [],
      device_switch_events: [],
    });
  }
  return out.sort((a, b) => (a.speaker_id < b.speaker_id ? -1 : a.speaker_id > b.speaker_id ? 1 : 0));
}

/**
 * @param {string} sessionId
 * @param {string|undefined} identity
 * @returns {string|null}
 */
export function personIdOf(sessionId, identity) {
  if (typeof identity !== 'string' || identity.length === 0) return null;
  const m = /^u_(usr_\d+)(?:_|$)/.exec(identity);
  const key = m ? m[1] : identity;
  return `p_${createHash('sha256').update(`${sessionId}:${key}`).digest('hex').slice(0, 12)}`;
}

/**
 * 该说话人是否开过麦（声明过开麦分段或有到账分片）。
 *
 * 全程未开麦的参会人**不录制**：客户端闭麦不上行媒体帧、不产出本地分片，
 * 服务端不为其落参考轨，manifest 与交付物也不包含其轨道（只在
 * `skipped_speakers` 里留名备查）。有分片却无分段属于数据不一致，
 * 仍按"开过麦"纳入，交给不变量 I5 拦截，绝不静默丢数据。
 * @param {object} meta speakerMeta 条目
 * @param {Array<object>} [chunks] 该说话人已到账分片
 * @returns {boolean}
 */
export function hasOpenedMic(meta, chunks = []) {
  return (meta?.recording_segments ?? []).length > 0 || chunks.length > 0;
}

/**
 * 断言 manifest 六条不变量（方案 v3.0 §2.2）。
 * @param {object} m
 */
export function assertManifestInvariants(m) {
  const problems = [];

  // 1. durationMs === t_end − t0，且 0 < durationMs ≤ MAX_SEC×1000
  if (m.t0_mono_ms == null || m.t_end_mono_ms == null) {
    problems.push(['I1', 't0_mono_ms / t_end_mono_ms 缺失']);
  } else {
    const d = m.t_end_mono_ms - m.t0_mono_ms;
    if (d !== m.duration_ms) {
      problems.push(['I1', `duration_ms=${m.duration_ms} 与 t_end−t0=${d} 不一致`]);
    }
    if (d <= 0) problems.push(['I1', `duration_ms 必须为正：${d}`]);
    if (d > SESSION.MAX_SEC * 1000) {
      problems.push(['I1', `duration_ms=${d} 超过硬上限 ${SESSION.MAX_SEC * 1000}`]);
    }
  }

  // 2. target_samples === round(D × 48000 / 1000)（交付轨，方案 v3.1）
  const expectN = targetSamples(m.duration_ms);
  if (m.target_samples !== expectN) {
    problems.push(['I2', `target_samples=${m.target_samples} 应为 ${expectN}`]);
  }

  const expectRef = refSamples(m.duration_ms);   // 参考轨 16k
  for (const sp of m.speakers ?? []) {
    // 3. 每名说话人 ref_parts 采样点数之和 === round(D × 16000 / 1000)，且均为 16k
    for (const p of sp.ref_parts ?? []) {
      if (p.sample_rate !== A.LIVE_SAMPLE_RATE) {
        problems.push(['I3', `${sp.speaker_id} part${p.part} sample_rate=${p.sample_rate} 应为 ${A.LIVE_SAMPLE_RATE}`]);
      }
    }
    const refSum = (sp.ref_parts ?? []).reduce((a, p) => a + p.sample_count, 0);
    if (refSum !== expectRef) {
      problems.push(['I3', `${sp.speaker_id} 参考轨采样点数之和 ${refSum} 应为 ${expectRef}`]);
    }

    // 3b. 每个 ref_part 的 mask 长度必须匹配
    for (const p of sp.ref_parts ?? []) {
      if (p.mask_length !== maskLength(p.sample_count)) {
        problems.push(['I3', `${sp.speaker_id} part${p.part} mask_length=${p.mask_length} 应为 ${maskLength(p.sample_count)}`]);
      }
    }

    // 4. local_chunks 采样点数之和 === 各 recording_segments 长度之和
    const segLen = (sp.recording_segments ?? []).reduce(
      (a, s) => a + (s.audio_sample_index_end - s.audio_sample_index_start), 0,
    );
    const chunkSum = (sp.local_chunks ?? []).reduce((a, c) => a + c.sample_count, 0);
    if (segLen !== chunkSum) {
      problems.push(['I4', `${sp.speaker_id} 分段总长 ${segLen} 与分片总长 ${chunkSum} 不一致`]);
    }

    // 5. local_chunks 按 (segment_id, chunk_index) 连续无空洞、无重叠
    const bySeg = new Map();
    for (const c of sp.local_chunks ?? []) {
      if (!bySeg.has(c.segment_id)) bySeg.set(c.segment_id, []);
      bySeg.get(c.segment_id).push(c);
    }
    for (const [segId, chunks] of bySeg.entries()) {
      chunks.sort((a, b) => a.chunk_index - b.chunk_index);
      for (let i = 0; i < chunks.length; i += 1) {
        if (chunks[i].chunk_index !== i) {
          problems.push(['I5', `${sp.speaker_id} seg${segId} chunk_index 不连续：期望 ${i}，实际 ${chunks[i].chunk_index}`]);
          break;
        }
      }
      // 原始域连续性：first_sample_index 必须首尾相接
      const seg = (sp.recording_segments ?? []).find((s) => s.segment_id === segId);
      if (seg) {
        let cursor = seg.audio_sample_index_start;
        for (const c of chunks) {
          if (c.first_sample_index !== cursor) {
            problems.push(['I5', `${sp.speaker_id} seg${segId} chunk${c.chunk_index} first_sample_index=${c.first_sample_index} 应为 ${cursor}`]);
            break;
          }
          cursor += c.sample_count;
        }
        if (cursor !== seg.audio_sample_index_end) {
          problems.push(['I5', `${sp.speaker_id} seg${segId} 分片末尾 ${cursor} 应等于分段末尾 ${seg.audio_sample_index_end}`]);
        }
      } else {
        problems.push(['I5', `${sp.speaker_id} 分片引用了不存在的 segment_id=${segId}`]);
      }
    }

    // 6. recording_segments 之间互不重叠（闭麦区间不录）
    const segs = [...(sp.recording_segments ?? [])].sort(
      (a, b) => a.audio_sample_index_start - b.audio_sample_index_start,
    );
    for (let i = 1; i < segs.length; i += 1) {
      if (segs[i].audio_sample_index_start < segs[i - 1].audio_sample_index_end) {
        problems.push(['I6', `${sp.speaker_id} 分段 ${segs[i - 1].segment_id} 与 ${segs[i].segment_id} 重叠`]);
      }
    }
    for (const s of segs) {
      if (s.audio_sample_index_end <= s.audio_sample_index_start) {
        problems.push(['I6', `${sp.speaker_id} 分段 ${s.segment_id} 长度非正`]);
      }
    }
  }

  if (problems.length > 0) {
    const detail = problems.map(([inv, msg]) => `  [${inv}] ${msg}`).join('\n');
    throw new ManifestInvariantError(
      `manifest 不变量违反（${problems.length} 项）：\n${detail}`,
      problems[0][0],
    );
  }
  return true;
}

/**
 * manifest 汇总器。
 */
export class ManifestBuilder {
  /**
   * @param {Object} deps
   * @param {import('../upload/chunks.js').ChunkUploadService} deps.uploads
   * @param {import('./recorder-registry.js').RecorderRegistry} [deps.recorders]
   */
  constructor({ uploads, recorders }) {
    this._uploads = uploads;
    this._recorders = recorders ?? null;
  }

  /**
   * 汇总并校验。
   *
   * @param {import('../orchestrator/session.js').Session} session
   * @param {Array<object>} speakerMeta 每名说话人的元数据（speaker_id / 标签 / RTT 等）
   * @param {Object} [opts]
   * @param {boolean} [opts.truncateToReceived] 超时收尾：按实际到账分片重建连续前缀段
   *   （方案 §3.1 UPLOADING 24h 超时路径）。缺块后缀写 expected_audio_sample_index_end，
   *   由离线流水线热备兜底；正常路径（尾块齐备）不得启用。
   * @returns {object} session-manifest
   */
  build(session, speakerMeta, { truncateToReceived = false } = {}) {
    const tl = session.timeline();
    if (tl.t0MonoMs === null || tl.tEndMonoMs === null) {
      throw new ManifestInvariantError('session 尚未冻结 T_end，不能产出 manifest', 'I1');
    }

    const chunkIndex = this._uploads.listBySession(session.sessionId);
    const floorStats = typeof session.onlineFloorStats === 'function'
      ? session.onlineFloorStats()
      : { totalMs: 0, maxStreakMs: 0 };

    /** @type {Array<object>} */
    const speakers = [];
    /** @type {Array<{speaker_id: string, person_id: string|null, reason: string}>} */
    const skipped = [];
    for (const meta of speakerMeta) {
      if (!hasOpenedMic(meta, chunkIndex.get(meta.speaker_id) ?? [])) {
        skipped.push({
          speaker_id: meta.speaker_id,
          person_id: personIdOf(session.sessionId, meta.identity),
          reason: 'never_unmuted',
        });
        continue;
      }
      let localChunks = (chunkIndex.get(meta.speaker_id) ?? []).map((c) => ({
        segment_id: c.segment_id,
        chunk_index: c.chunk_index,
        object_key: c.object_key,
        sample_rate: c.sample_rate,
        sample_count: c.sample_count,
        first_sample_index: c.first_sample_index,
        md5: c.md5,
      }));
      let recordingSegments = meta.recording_segments ?? [];
      let missingSegments = [];
      if (truncateToReceived) {
        const rebuilt = rebuildSegmentsForTimeout(recordingSegments, localChunks);
        recordingSegments = rebuilt.segments;
        localChunks = rebuilt.chunks;
        missingSegments = rebuilt.missing;
      }
      const refParts = this._recorders
        ? this._recorders.partsFor(session.sessionId, meta.speaker_id)
        : [];

      speakers.push({
        speaker_id: meta.speaker_id,
        identity: meta.identity,
        // 同一账号多次入会（刷新/断线重进）产生多条 speaker_id；person_id 把它们归为同一人。
        // 取会话内假名（session + 账号的哈希），交付物不暴露账号 ID，跨会话不可关联。
        person_id: personIdOf(session.sessionId, meta.identity),
        role: meta.role ?? 'speaker',
        gender: meta.gender ?? null,
        age_group: meta.age_group ?? null,
        environment: meta.environment ?? null,
        device: meta.device ?? null,
        os_version: meta.os_version ?? null,
        browser_version: meta.browser_version ?? null,
        consent_id: meta.consent_id ?? null,
        joined_at_mono_ms: meta.joined_at_mono_ms,
        left_at_mono_ms: meta.left_at_mono_ms ?? null,
        rtt_median_ms: meta.rtt_median_ms ?? null,
        rtt_p95_ms: meta.rtt_p95_ms ?? null,
        clock_jump_detected: meta.clock_jump_detected ?? false,
        selfcheck_agc_linearity_ok: meta.selfcheck_agc_linearity_ok ?? null,
        recording_segments: recordingSegments,
        mute_events: meta.mute_events ?? [],
        buffer_overflow_events: meta.buffer_overflow_events ?? [],
        // 采集中断（AudioContext 挂起 / 设备无输入）区间：本地轨在此为补零，由参考轨热备兜底
        capture_gap_events: Array.isArray(meta.capture_gap_events) ? meta.capture_gap_events : [],
        // 设备实际采样率（≠48000 表示客户端做过重采样，质检须标注）
        capture_sample_rate_hz: Number.isFinite(meta.capture_sample_rate_hz) ? meta.capture_sample_rate_hz : 48000,
        // 会中更换麦克风（话筒菜单切换）：入会时的设备名 + 每次切换的采样位置与新旧设备名。
        // 设备名可能含个人信息（如"张三的 AirPods"），只留在 manifest（内部），不进交付标注。
        mic_device_label: typeof meta.mic_device_label === 'string' ? meta.mic_device_label : null,
        device_switch_events: Array.isArray(meta.device_switch_events) ? meta.device_switch_events : [],
        local_chunks: localChunks,
        ref_parts: refParts,
        // 超时收尾：整段未到账的期望开麦区间（流水线热备兜底）；元数据由服务端推定时标 synthesized
        ...(missingSegments.length ? { missing_segments: missingSegments } : {}),
        ...(meta.synthesized ? { meta_synthesized: true } : {}),
      });
    }

    /** @type {object} */
    const manifest = {
      schema_version: MANIFEST_SCHEMA_VERSION,
      session_id: session.sessionId,
      topic: session.topic,
      topic_prompt: session.topicPrompt,
      ai_topic_cards: session.aiTopicCards,
      language: session.language,
      record_time: session.recordTime,
      t0_mono_ms: tl.t0MonoMs,
      t_end_mono_ms: tl.tEndMonoMs,
      duration_ms: tl.durationMs,
      target_samples: tl.targetSamples,
      sample_rate: A.OUT_SAMPLE_RATE,
      ref_sample_rate: A.LIVE_SAMPLE_RATE,
      anchor_mode: 'arrival',
      /**
       * 方案 §3.4.3 ⑥：录制期在线未失联真人跌破 2 人的时长（毫秒）。
       * `online_below_floor_max_streak_ms` 为最长**连续**跌破时长——判据取连续值
       * （方案原文"持续 > 30s"）；`online_below_floor_ms` 为累计值，仅诊断。
       * 两者均由进离房时间线精确计算，与 tick 轮询频率无关。
       */
      online_below_floor_ms: Math.round(floorStats.totalMs),
      online_below_floor_max_streak_ms: Math.round(floorStats.maxStreakMs),
      speakers,
      // 全程未开麦、未录制的参会人（不进交付物；仅供运维核对人数）
      skipped_speakers: skipped,
      recorder: this._recorders
        ? this._recorders.recorderInfo(session.sessionId)
        : { leader_identity: null, parts: [], switchovers: [] },
    };

    assertManifestInvariants(manifest);
    return manifest;
  }
}

export { A };

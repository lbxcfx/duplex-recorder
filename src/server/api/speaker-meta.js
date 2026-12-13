/**
 * 说话人元数据登记（客户端上报的录制分段 / 闭麦 / 溢出事件 / 标签 / RTT）。
 *
 * 这些字段只能由客户端提供（方案 §3.2：闭麦边界以 worklet 回报的
 * `audio_sample_index` 为权威），服务端无法自行推导，因此单独存放，
 * 由 manifest 汇总时按 speaker_id 合并。
 *
 * 本模块只做**结构校验**；分段连续性、重叠等深层约束由 manifest 六条不变量负责。
 */
import { HttpError, requireId, requireStr } from './http.js';

/**
 * @param {unknown} v
 * @param {string} name
 * @returns {number}
 */
function requireInt(v, name) {
  if (!Number.isInteger(v) || v < 0) {
    throw new HttpError(400, `${name} 必须为非负整数：${String(v)}`);
  }
  return v;
}

/**
 * 毫秒时间戳：接受非负有限数（服务端单调钟为浮点毫秒，保留亚毫秒精度），
 * 归一化为四舍五入整数入库（manifest 示例与下游消费均为整数毫秒）。
 * @param {unknown} v
 * @param {string} name
 * @returns {number}
 */
function requireMsTimestamp(v, name) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new HttpError(400, `${name} 必须为非负毫秒时间戳：${String(v)}`);
  }
  return Math.round(v);
}

/**
 * 校验开麦分段数组。
 * @param {unknown} v
 * @returns {Array<{segment_id:number, audio_sample_index_start:number, audio_sample_index_end:number, [k:string]:any}>}
 */
function validateSegments(v) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, 'recording_segments 必须是数组');
  return v.map((s, i) => {
    if (s === null || typeof s !== 'object') {
      throw new HttpError(400, `recording_segments[${i}] 必须是对象`);
    }
    const segId = requireInt(s.segment_id, `recording_segments[${i}].segment_id`);
    if (segId < 1) throw new HttpError(400, `recording_segments[${i}].segment_id 必须 ≥ 1`);
    return {
      ...s,
      segment_id: segId,
      audio_sample_index_start: requireInt(
        s.audio_sample_index_start, `recording_segments[${i}].audio_sample_index_start`,
      ),
      audio_sample_index_end: requireInt(
        s.audio_sample_index_end, `recording_segments[${i}].audio_sample_index_end`,
      ),
    };
  });
}

/**
 * 校验闭麦 / 溢出事件数组（结构宽松：只要求是对象数组，字段由下游解释）。
 * @param {unknown} v
 * @param {string} name
 * @returns {Array<object>}
 */
function validateEventArray(v, name) {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new HttpError(400, `${name} 必须是数组`);
  for (const [i, e] of v.entries()) {
    if (e === null || typeof e !== 'object' || Array.isArray(e)) {
      throw new HttpError(400, `${name}[${i}] 必须是对象`);
    }
  }
  return v;
}

export class SpeakerMetaStore {
  constructor() {
    /** @type {Map<string, Map<string, object>>} sessionId → speakerId → meta */
    this._bySession = new Map();
  }

  /**
   * 登记（或覆盖）一名说话人的元数据。
   *
   * @param {string} sessionId
   * @param {string} speakerId
   * @param {any} raw
   * @returns {object} 归一化后的元数据
   */
  put(sessionId, speakerId, raw) {
    requireId(sessionId, 'sessionId');
    requireId(speakerId, 'speakerId');
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new HttpError(400, '说话人元数据必须是对象');
    }
    if (raw.speaker_id !== undefined && raw.speaker_id !== speakerId) {
      throw new HttpError(400, `speaker_id 与路径不一致：${raw.speaker_id} ≠ ${speakerId}`);
    }

    // 会中临时元数据（provisional）：入会即提交、会中随上传进度更新，保证参会者离会后
    // 直接关页面时服务端仍有标签与分段信息。终稿一经到达，迟到的临时版一律忽略。
    const provisional = raw.provisional === true;
    const existing = this.get(sessionId, speakerId);
    if (provisional && existing && !existing.provisional) {
      return { ...existing, ignored: true };
    }
    // 未封口（仍在录）的分段：只有起点，终点由服务端在超时收尾时按离场时刻推定
    let openSegment = null;
    if (provisional && raw.open_segment != null) {
      if (typeof raw.open_segment !== 'object' || Array.isArray(raw.open_segment)) {
        throw new HttpError(400, 'open_segment 必须是对象');
      }
      const segId = requireInt(raw.open_segment.segment_id, 'open_segment.segment_id');
      if (segId < 1) throw new HttpError(400, 'open_segment.segment_id 必须 ≥ 1');
      openSegment = {
        segment_id: segId,
        audio_sample_index_start: requireInt(
          raw.open_segment.audio_sample_index_start, 'open_segment.audio_sample_index_start',
        ),
      };
    }

    const meta = {
      ...raw,
      provisional,
      open_segment: openSegment,
      speaker_id: speakerId,
      identity: requireStr(raw.identity, 'identity'),
      joined_at_mono_ms: requireMsTimestamp(raw.joined_at_mono_ms, 'joined_at_mono_ms'),
      left_at_mono_ms: raw.left_at_mono_ms == null
        ? null
        : requireMsTimestamp(raw.left_at_mono_ms, 'left_at_mono_ms'),
      recording_segments: validateSegments(raw.recording_segments),
      mute_events: validateEventArray(raw.mute_events, 'mute_events'),
      buffer_overflow_events: validateEventArray(raw.buffer_overflow_events, 'buffer_overflow_events'),
      device_switch_events: validateEventArray(raw.device_switch_events, 'device_switch_events'),
      mic_device_label: raw.mic_device_label == null ? null : String(raw.mic_device_label).slice(0, 200),
    };

    if (!this._bySession.has(sessionId)) this._bySession.set(sessionId, new Map());
    this._bySession.get(sessionId).set(speakerId, meta);
    return meta;
  }

  /**
   * @param {string} sessionId
   * @param {string} speakerId
   * @returns {object|null}
   */
  get(sessionId, speakerId) {
    return this._bySession.get(sessionId)?.get(speakerId) ?? null;
  }

  /**
   * 按 speaker_id 升序列出（保证 manifest 输出确定）。
   * @param {string} sessionId
   * @returns {object[]}
   */
  list(sessionId) {
    const m = this._bySession.get(sessionId);
    if (!m) return [];
    return [...m.keys()].sort().map((k) => m.get(k));
  }
}

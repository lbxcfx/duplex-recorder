/**
 * 会议预定服务：会议号 ↔ 采集会话（session）的映射层。
 *
 * 对标腾讯会议"预定会议 → 拿到会议号 → 凭号入会"的交互：
 *   - 预定时即创建底层 session（CREATED），生成 9 位数字会议号；
 *   - 入会 = 按会议号查 session → 走既有 join / WS 流程；
 *   - 录制契约（T0/T_end、状态机、manifest）完全复用 M1，本层不改动。
 *
 * 隐私：预定的 owner_user_id 只存在于门户存储，**不进 manifest**。
 * session 元信息（topic/language）仍按方案 §2.2 进入交付物。
 */
import { randomInt } from 'node:crypto';
import { PORTAL, SESSION } from '../../../contracts/index.js';
import { HttpError } from '../common/input.js';

/** 允许预定的时长档位（分钟）。上限 = SESSION.MAX_SEC（v3.2 起 90 分钟）。 */
export const DURATION_CHOICES_MIN = Object.freeze([...SESSION.DURATION_CHOICES_MIN]);

export class MeetingService {
  /**
   * @param {Object} deps
   * @param {import('../orchestrator/session.js').SessionOrchestrator} deps.orchestrator
   * @param {() => void} [deps.onChange] WAL 落盘回调
   * @param {() => number} [deps.now] 墙钟毫秒（预定时间展示用）
   * @param {(min: number, max: number) => number} [deps.randomInt] 测试注入
   */
  constructor({ orchestrator, onChange = () => {}, now = () => Date.now(), randomInt: rnd = randomInt }) {
    this._orchestrator = orchestrator;
    this._onChange = onChange;
    this._now = now;
    this._randomInt = rnd;
    /** @type {Map<string, object>} code → meeting */
    this._meetings = new Map();
    /** @type {Map<string, string>} sessionId → code */
    this._bySession = new Map();
    this._seq = 0;
  }

  /** @returns {string} 9 位数字会议号（首位非 0，形如腾讯会议 xxx-xxx-xxx） */
  _allocCode() {
    const digits = PORTAL.MEETING_CODE_DIGITS;
    const lo = 10 ** (digits - 1);
    const hi = 10 ** digits;
    for (let i = 0; i < PORTAL.MEETING_CODE_RETRY; i += 1) {
      const code = String(this._randomInt(lo, hi));
      if (!this._meetings.has(code)) return code;
    }
    throw new HttpError(503, '会议号分配失败（重试次数用尽），请稍后再试');
  }

  /**
   * 预定会议：创建底层 session（CREATED）并分配会议号。
   *
   * @param {object} input
   * @param {string} input.ownerUserId 预定人（门户账号）
   * @param {string} input.topic 会议主题（= 采集话题，进 manifest）
   * @param {string} input.language 语种
   * @param {number} [input.durationMin] 时长档位（展示/提醒用；硬上限仍由 §3.1 tick 强制）
   * @param {string} [input.description] 会议描述（仅门户展示，不进交付物）
   * @param {number} [input.startAt] 计划开始时间（墙钟 ms；仅展示）
   * @returns {object} meeting 视图
   */
  schedule(input) {
    const topic = typeof input.topic === 'string' ? input.topic.trim() : '';
    if (!topic || topic.length > 64) {
      throw new HttpError(400, '会议主题不能为空且不超过 64 字符');
    }
    const language = typeof input.language === 'string' ? input.language : '';
    if (!language) throw new HttpError(400, 'language 必填');
    const durationMin = input.durationMin ?? 30;
    if (!DURATION_CHOICES_MIN.includes(durationMin)
        || durationMin * 60 > SESSION.MAX_SEC) {
      throw new HttpError(400,
        `时长须为 ${DURATION_CHOICES_MIN.join('/')} 分钟（方案 §3.1 硬上限 ${SESSION.MAX_SEC / 60} 分钟）`);
    }
    // 只统计**未结束**的会议：历史会议不应永久占用名额（否则老用户最终无法再预定）
    const active = [...this._meetings.values()].filter((m) => {
      if (m.ownerUserId !== input.ownerUserId) return false;
      if (!this._orchestrator.has(m.sessionId)) return false;
      const st = this._orchestrator.get(m.sessionId).state;
      return st === 'CREATED' || st === 'RECORDING';
    });
    if (active.length >= PORTAL.MAX_MEETINGS_PER_USER) {
      throw new HttpError(409, `每人最多同时保有 ${PORTAL.MAX_MEETINGS_PER_USER} 场未结束的会议`);
    }
    const code = this._allocCode();
    this._seq += 1;
    const createdAt = this._now();
    // sessionId 沿用采集侧命名习惯（de_ 前缀 + 时间 + 序号），满足 ID_RE
    const stamp = new Date(createdAt).toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
    const sessionId = `de_${stamp}_${String(this._seq).padStart(4, '0')}`;
    const recordTime = stamp;
    this._orchestrator.createSession({
      sessionId,
      topic,
      topicPrompt: '',
      aiTopicCards: [],
      language,
      recordTime,
    });
    const meeting = {
      code,
      sessionId,
      ownerUserId: input.ownerUserId,
      topic,
      language,
      durationMin,
      description: typeof input.description === 'string' ? input.description.slice(0, 500) : '',
      startAt: Number.isFinite(input.startAt) ? input.startAt : null,
      createdAt,
      recordTime,
    };
    this._meetings.set(code, meeting);
    this._bySession.set(sessionId, code);
    this._onChange();
    return this.view(meeting);
  }

  /**
   * 按会议号查会议。支持 "123-456-789" / "123 456 789" 输入形态。
   * @param {string} rawCode
   * @returns {object} meeting 视图（含底层 session 状态）
   */
  byCode(rawCode) {
    const code = String(rawCode ?? '').replace(/[\s-]/g, '');
    if (!new RegExp(`^\\d{${PORTAL.MEETING_CODE_DIGITS}}$`).test(code)) {
      throw new HttpError(400, `会议号须为 ${PORTAL.MEETING_CODE_DIGITS} 位数字`);
    }
    const m = this._meetings.get(code);
    if (!m) throw new HttpError(404, `会议号不存在：${code}`);
    return this.view(m);
  }

  /**
   * @param {string} sessionId
   * @returns {string|null} 预定人 user_id；非会议号创建的 session 返回 null
   */
  ownerOfSession(sessionId) {
    const code = this._bySession.get(sessionId);
    return code ? (this._meetings.get(code)?.ownerUserId ?? null) : null;
  }

  /**
   * 会议视图：门户字段 + 底层 session 实时状态。
   * @param {object} m
   */
  view(m) {
    const s = this._orchestrator.has(m.sessionId) ? this._orchestrator.get(m.sessionId) : null;
    return {
      meeting_code: m.code,
      session_id: m.sessionId,
      topic: m.topic,
      language: m.language,
      duration_min: m.durationMin,
      description: m.description,
      start_at: m.startAt,
      created_at: m.createdAt,
      record_time: m.recordTime,
      state: s?.state ?? 'GONE',
      online_speaker_count: s?.onlineSpeakerCount ?? 0,
      is_owner_view: undefined,   // 由路由层按请求者填充
    };
  }

  /**
   * 列出与某用户相关的会议：本人预定 + 本人参加过（按 session participants 判定）。
   * @param {string} userId
   * @param {string} [identityPrefix] 门户身份前缀（usr_xxx → 会议内 identity）
   * @returns {object[]}
   */
  listForUser(userId, identityPrefix = 'u_') {
    const out = [];
    for (const m of this._meetings.values()) {
      const mine = m.ownerUserId === userId;
      let joined = false;
      if (!mine && this._orchestrator.has(m.sessionId)) {
        const s = this._orchestrator.get(m.sessionId);
        const base = `${identityPrefix}${userId}`;
        joined = [...s.participants.values()].some(
          (p) => p.kind === 'standard'
            && (p.identity === base || p.identity.startsWith(`${base}_`)),
        );
      }
      if (mine || joined) {
        out.push({ ...this.view(m), is_owner: mine });
      }
    }
    // 最新预定在前
    return out.sort((a, b) => b.created_at - a.created_at);
  }

  /** 导出（WAL）。 */
  exportState() {
    return { seq: this._seq, meetings: [...this._meetings.values()].map((m) => ({ ...m })) };
  }

  /**
   * 恢复：只恢复映射；底层 session 由 sessions WAL 自行恢复。
   * 若映射指向的 session 丢失（旧数据目录），该会议标记不可入会但不删记录。
   * @param {object} state
   * @returns {number}
   */
  importState(state) {
    if (!state || !Array.isArray(state.meetings)) return 0;
    let n = 0;
    for (const m of state.meetings) {
      if (!m?.code || this._meetings.has(m.code)) continue;
      this._meetings.set(m.code, { ...m });
      this._bySession.set(m.sessionId, m.code);
      n += 1;
    }
    this._seq = Math.max(Number(state.seq) || 0, this._seq);
    return n;
  }
}
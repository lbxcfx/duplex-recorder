/**
 * 会话（session）状态机与房间时间轴。
 *
 * 方案 v3.0 §3.1：
 *   CREATED → RECORDING（置 T0）→ CLOSING（T_end 冻结不可延长）
 *           → UPLOADING（尾块宽限）→ CLOSED
 *
 * 关键约束：
 *   - T0 / T_end 取自单调时钟；D = T_end − T0；N = round(D × 48000 / 1000)（v3.1 交付 48k）
 *   - CLOSING 触发：手动 / 全员离开（排除 kind != standard 的录制 Bot）+ 10s 宽限 / 达 45min 硬上限
 *   - T_end 一旦冻结不得延长——延长须新建 session
 *   - T_end 用预写日志（先落 CLOSING 再收尾），避免服务崩溃导致 T_end 丢失
 */
import { SESSION, RECORDER, targetSamples } from '../../../contracts/index.js';

/** @typedef {'CREATED'|'RECORDING'|'CLOSING'|'UPLOADING'|'CLOSED'} SessionState */

export const State = Object.freeze({
  CREATED: 'CREATED',
  RECORDING: 'RECORDING',
  CLOSING: 'CLOSING',
  UPLOADING: 'UPLOADING',
  CLOSED: 'CLOSED',
});

/** 合法状态迁移表。 */
const TRANSITIONS = Object.freeze({
  [State.CREATED]: [State.RECORDING, State.CLOSING],
  [State.RECORDING]: [State.CLOSING],
  [State.CLOSING]: [State.UPLOADING],
  [State.UPLOADING]: [State.CLOSED],
  [State.CLOSED]: [],
});

export class SessionStateError extends Error {
  /** @param {string} msg */
  constructor(msg) {
    super(msg);
    this.name = 'SessionStateError';
  }
}

/**
 * @typedef {Object} Participant
 * @property {string} identity
 * @property {'standard'|'recorder'} kind
 * @property {number} joinedAtMonoMs
 * @property {number|null} leftAtMonoMs
 * @property {Record<string, any>} meta
 */

export class Session {
  /**
   * @param {Object} input
   * @param {string} input.sessionId
   * @param {string} input.topic
   * @param {string} input.topicPrompt
   * @param {string[]} input.aiTopicCards
   * @param {string} input.language
   * @param {string} input.recordTime
   * @param {import('./clock.js').MonotonicClock} clock
   */
  constructor(input, clock) {
    this.sessionId = input.sessionId;
    this.topic = input.topic;
    this.topicPrompt = input.topicPrompt ?? '';
    this.aiTopicCards = input.aiTopicCards ?? [];
    this.language = input.language;
    this.recordTime = input.recordTime;
    this._clock = clock;

    /** @type {SessionState} */
    this.state = State.CREATED;
    /** @type {number|null} */
    this.t0MonoMs = null;
    /** @type {number|null} */
    this.tEndMonoMs = null;
    /** @type {string|null} */
    this.closeReason = null;
    /** @type {Map<string, Participant>} */
    this.participants = new Map();
    /** @type {Array<{atMonoMs:number, from:string, to:string, reason:string}>} */
    this.transitions = [];
    /** @type {number|null} 最后一名真人离开的单调时刻（用于 10s 宽限判定） */
    this.allLeftAtMonoMs = null;
    /**
     * @type {number|null} 进入 UPLOADING 的单调时刻（24h 尾块超时的计时起点）。
     * 与 tEndMonoMs 分开保存：进程重启后单调钟归零，已冻结的 T0/T_end 为保持
     * manifest 原值不平移，但超时计时必须平移到新时钟，否则超时被推迟"旧进程运行时长"。
     */
    this.uploadingSinceMonoMs = null;
    /**
     * @type {number|null} 最近一次上传活动（分片 / 元数据到账）的单调时刻。
     * UPLOADING 期间无任何上传活动超过 SESSION.UPLOAD_IDLE_CLOSE_MIN → 提前超时收尾
     * （参会者离会后直接关页面，不必空等 24h）。重启时与 uploadingSinceMonoMs 同样平移。
     */
    this.lastUploadActivityMonoMs = null;
    /**
     * 进离房事件时间线（方案 §3.4.3 ⑥ 判据的数据源）。
     *
     * 只记 `standard` 真人（录制 Bot 不计入人数）。之所以单独留日志而不从
     * `participants` 反推：同一 identity 离房后再进场会覆盖 Map 中的旧记录，
     * 丢失第一段在场区间；且"跌破 2 人持续多久"必须与 tick 轮询频率无关
     * （进程重启、tick 稀疏、时钟跳变都不能改变结论）。
     * @type {Array<{identity:string, kind:string, type:'join'|'leave', atMonoMs:number}>}
     */
    this.presenceLog = [];
  }

  /** @returns {boolean} */
  get isRecorderBot() {
    return false;
  }

  /**
   * 房间时长 D（毫秒）。仅在 T_end 冻结后有意义。
   * @returns {number}
   */
  get durationMs() {
    if (this.t0MonoMs === null || this.tEndMonoMs === null) return 0;
    return this.tEndMonoMs - this.t0MonoMs;
  }

  /**
   * 成品唯一目标采样点数 N。方案 §3.1。
   * @returns {number}
   */
  get targetSamples() {
    return targetSamples(this.durationMs);
  }

  /**
   * 在场真人说话人数（排除录制 Bot）。方案 §3.1。
   * @returns {number}
   */
  get onlineSpeakerCount() {
    let n = 0;
    for (const p of this.participants.values()) {
      if (p.kind === 'standard' && p.leftAtMonoMs === null) n += 1;
    }
    return n;
  }

  /** @returns {boolean} 是否所有真人均已离开 */
  get allSpeakersLeft() {
    return this.onlineSpeakerCount === 0;
  }

  /**
   * 方案 §3.4.3 ⑥：录制期"在线未失联真人 < ONLINE_FLOOR（2 人）"的时长统计。
   *
   * 由进离房事件时间线在 [T0, T_end] 上精确扫描得出，**不依赖 tick 轮询频率**：
   * tick 稀疏、进程重启、时钟重定基都不会改变结论（T_end 冻结后区间定格）。
   *
   * - `totalMs`：跌破下限的累计时长（诊断用）；
   * - `maxStreakMs`：最长**连续**跌破时长——方案原文为"持续 > 30s"，
   *   判据取连续值而非累计值（多次短跌破不应叠加成重录）。
   *
   * 人数统计排除 `kind != 'standard'` 的录制 Bot（方案 §3.4.3 ⑥）。
   *
   * @returns {{totalMs:number, maxStreakMs:number}}
   */
  onlineFloorStats() {
    const zero = { totalMs: 0, maxStreakMs: 0 };
    if (this.t0MonoMs === null) return zero;
    const end = this.tEndMonoMs ?? this._clock.nowMs();
    if (!(end > this.t0MonoMs)) return zero;

    const events = (this.presenceLog.length > 0
      ? this.presenceLog
      : synthesizePresenceLog(this.participants))
      .filter((e) => e.kind === 'standard')
      .map((e) => ({
        at: Math.min(Math.max(e.atMonoMs, this.t0MonoMs), end),
        delta: e.type === 'join' ? 1 : -1,
      }))
      .sort((a, b) => a.at - b.at);

    let count = 0;
    let cursor = this.t0MonoMs;
    let total = 0;
    let streak = 0;
    let maxStreak = 0;
    const span = (until) => {
      const d = until - cursor;
      if (d <= 0) return;
      if (count < SESSION.ONLINE_FLOOR) {
        total += d;
        streak += d;
        if (streak > maxStreak) maxStreak = streak;
      } else {
        streak = 0;
      }
      cursor = until;
    };
    for (const e of events) {
      span(e.at);
      count += e.delta;
    }
    span(end);
    return { totalMs: total, maxStreakMs: maxStreak };
  }

  /**
   * 断言状态迁移合法。
   * @param {SessionState} to
   */
  _assertTransition(to) {
    const allowed = TRANSITIONS[this.state] ?? [];
    if (!allowed.includes(to)) {
      throw new SessionStateError(`非法状态迁移 ${this.state} → ${to}（session=${this.sessionId}）`);
    }
  }

  /**
   * @param {SessionState} to
   * @param {string} reason
   */
  _transition(to, reason) {
    this._assertTransition(to);
    const from = this.state;
    this.state = to;
    this.transitions.push({ atMonoMs: this._clock.nowMs(), from, to, reason });
  }

  /**
   * 参与者进房。
   * @param {string} identity
   * @param {'standard'|'recorder'} kind
   * @param {Record<string, any>} [meta]
   * @returns {Participant}
   */
  addParticipant(identity, kind, meta = {}) {
    if (this.state === State.CLOSED) {
      throw new SessionStateError(`session 已关闭，拒绝加入：${identity}`);
    }
    const existing = this.participants.get(identity);
    if (existing && existing.leftAtMonoMs === null) {
      throw new SessionStateError(`参与者已在房间内：${identity}`);
    }
    const p = {
      identity,
      kind,
      joinedAtMonoMs: this._clock.nowMs(),
      leftAtMonoMs: null,
      meta,
    };
    this.participants.set(identity, p);
    this.presenceLog.push({
      identity, kind, type: 'join', atMonoMs: p.joinedAtMonoMs,
    });
    // 有人重新进场，取消全员离开宽限计时
    if (kind === 'standard') this.allLeftAtMonoMs = null;
    return p;
  }

  /**
   * 参与者离房。
   * @param {string} identity
   * @returns {boolean} 是否为最后一名真人离开（开始 10s 宽限计时）
   */
  removeParticipant(identity) {
    const p = this.participants.get(identity);
    if (!p || p.leftAtMonoMs !== null) return false;
    p.leftAtMonoMs = this._clock.nowMs();
    this.presenceLog.push({
      identity, kind: p.kind, type: 'leave', atMonoMs: p.leftAtMonoMs,
    });
    // 录制 Bot 离开不影响"全员离开"判定（方案 §3.1）
    if (p.kind !== 'standard') return false;
    if (this.allSpeakersLeft) {
      this.allLeftAtMonoMs = p.leftAtMonoMs;
      return true;
    }
    return false;
  }

  /**
   * CREATED → RECORDING，置 T0。
   * @returns {number} T0
   */
  startRecording() {
    this._assertTransition(State.RECORDING);
    this.t0MonoMs = this._clock.nowMs();
    this._transition(State.RECORDING, 'start');
    return this.t0MonoMs;
  }

  /**
   * RECORDING → CLOSING，冻结 T_end（不可延长）。
   *
   * `reason === 'timeout'` 时 T_end 被**精确钉在** `T0 + MAX_SEC × 1000`，
   * 使时长硬上限（SESSION.MAX_SEC）成为确定值（不随 tick 轮询抖动）。其余原因取当前时刻。
   *
   * @param {string} reason 'manual' | 'all-left' | 'timeout'
   * @returns {number} T_end
   */
  closeRecording(reason) {
    this._assertTransition(State.CLOSING);
    if (this.t0MonoMs === null) {
      throw new SessionStateError('未开始录制，无法冻结 T_end');
    }
    const maxMs = SESSION.MAX_SEC * 1000;
    const now = this._clock.nowMs();
    let tEnd = now;
    if (reason === 'timeout') {
      tEnd = this.t0MonoMs + maxMs;
    } else if (now - this.t0MonoMs > maxMs + SESSION.CLOSE_TOLERANCE_MS) {
      // 防御：tick 未及时运行导致超时未触发。此时拒绝手动关闭，避免产出超上限数据。
      throw new SessionStateError(
        `房间时长 ${now - this.t0MonoMs}ms 已超过硬上限 ${maxMs}ms + 容差，`
        + '说明 tick 未及时运行；请改用 reason=timeout 以精确钉住上限（方案 §3.1 Q11）',
      );
    }
    const durationMs = tEnd - this.t0MonoMs;
    if (durationMs <= 0) {
      throw new SessionStateError(`T_end 必须晚于 T0（durationMs=${durationMs}）`);
    }
    // 预写日志：先落 CLOSING 与 T_end，再做后续收尾（方案 §3.1）
    this.tEndMonoMs = tEnd;
    this.closeReason = reason;
    this._transition(State.CLOSING, reason);
    return tEnd;
  }

  /** CLOSING → UPLOADING（尾块宽限）。 */
  beginUploading() {
    this._transition(State.UPLOADING, 't_end_persisted');
    this.uploadingSinceMonoMs = this._clock.nowMs();
  }

  /** 登记一次上传活动（分片 / 元数据到账），用于 UPLOADING 空闲收尾计时。 */
  touchUpload() {
    this.lastUploadActivityMonoMs = this._clock.nowMs();
  }

  /**
   * UPLOADING → CLOSED。
   * @param {string} reason 'all-chunks-confirmed' | 'timeout'
   */
  finish(reason) {
    this._transition(State.CLOSED, reason);
  }

  _clearTimers() {
    // 兼容旧字段（已改为纯时钟驱动，无真实定时器）
  }

  /** 释放资源（无定时器，保留接口以便测试清理）。 */
  dispose() {
    this._clearTimers();
  }

  /**
   * 导出时间轴快照（供 manifest 使用）。
   * @returns {{t0MonoMs:number|null, tEndMonoMs:number|null, durationMs:number, targetSamples:number}}
   */
  timeline() {
    return {
      t0MonoMs: this.t0MonoMs,
      tEndMonoMs: this.tEndMonoMs,
      durationMs: this.durationMs,
      targetSamples: this.targetSamples,
    };
  }
}

/**
 * 编排服务：管理多个 session 的生命周期。
 *
 * **时间推进完全由注入的 MonotonicClock 驱动**（`tick()`），不使用 setTimeout。
 * 原因：宽限期与硬上限若用真实定时器，会与"T_end 取自单调时钟"不同源，
 * 在测试（FakeClock）与生产（SystemMonotonicClock）下行为不一致，
 * 且真实定时器有轮询抖动，会让时长硬上限变成"约 MAX_SEC"。
 * API 层负责以 `SESSION.TICK_INTERVAL_MS` 为周期调用 `tick()`。
 */
export class SessionOrchestrator {
  /**
   * @param {Object} deps
   * @param {import('./clock.js').MonotonicClock} deps.clock
   * @param {(session: Session, reason: string) => void} [deps.onClose] CLOSING 回调（预写日志落盘）
   * @param {(session: Session) => void} [deps.onClosed] CLOSED 回调（触发流水线）
   */
  constructor({ clock, onClose, onClosed }) {
    this._clock = clock;
    this._onClose = onClose ?? (() => {});
    this._onClosed = onClosed ?? (() => {});
    /** @type {Map<string, Session>} */
    this._sessions = new Map();
  }

  /**
   * @param {Object} input 见 Session 构造参数
   * @returns {Session}
   */
  createSession(input) {
    if (this._sessions.has(input.sessionId)) {
      throw new SessionStateError(`session 已存在：${input.sessionId}`);
    }
    const s = new Session(input, this._clock);
    this._sessions.set(input.sessionId, s);
    return s;
  }

  /**
   * 进程重启恢复：注入一个已持久化的 session（不触发迁移/回调）。
   * 仅供恢复路径使用；正常建房必须走 createSession。
   * @param {Session} session
   */
  restore(session) {
    if (this._sessions.has(session.sessionId)) {
      throw new SessionStateError(`session 已存在，拒绝恢复覆盖：${session.sessionId}`);
    }
    this._sessions.set(session.sessionId, session);
    return session;
  }

  /**
   * 导出全部 session 的持久化快照（预写日志 / 重启恢复用，方案 §3.1）。
   * @returns {Array<object>}
   */
  exportSnapshots() {
    const snapshots = [...this._sessions.values()].map((s) => ({
      sessionId: s.sessionId,
      topic: s.topic,
      topicPrompt: s.topicPrompt,
      aiTopicCards: s.aiTopicCards,
      language: s.language,
      recordTime: s.recordTime,
      state: s.state,
      t0MonoMs: s.t0MonoMs,
      tEndMonoMs: s.tEndMonoMs,
      closeReason: s.closeReason,
      allLeftAtMonoMs: s.allLeftAtMonoMs,
      uploadingSinceMonoMs: s.uploadingSinceMonoMs,
      presenceLog: s.presenceLog.map((e) => ({ ...e })),
      participants: [...s.participants.values()].map((p) => ({ ...p })),
      transitions: s.transitions.map((t) => ({ ...t })),
    }));
    // 记录导出时刻的时钟读数：进程内单调钟（hrtime）跨进程重启会归零，
    // 恢复时须据此重定基，否则新进程的 now < 旧 t0，T_end 冻结将被 409 拒绝。
    return { clockAtPersistMs: this._clock.nowMs(), snapshots };
  }

  /**
   * 从持久化快照恢复（进程重启，方案 §3.1）。
   *
   * 时钟重定基：SystemMonotonicClock 基于进程内 hrtime，重启后从 0 重新计数。
   * 对仍处于活跃状态（未冻结 T_end）的会话，把 t0 / 参与者进房 / 全员离开等
   * 时间戳整体平移 delta = now − clockAtPersistMs，保持"已录制时长"不变，
   * 使 T_end 冻结 / 超时判定在新进程时钟下继续正确。
   * 已冻结 T_end 的会话时间轴已定格（t_end − t0 即真实时长），原样保留；
   * 其后续 close 等迁移打新时钟读数，仅作日志顺序，不参与时长计算。
   *
   * @param {{clockAtPersistMs:number, snapshots:Array<object>}|Array<object>} payload
   *   exportSnapshots() 的输出；兼容裸数组（同源时钟场景，delta 视为 0）
   * @returns {number} 恢复的 session 数
   */
  restoreSnapshots(payload) {
    const snapshots = Array.isArray(payload) ? payload : (payload?.snapshots ?? []);
    const now = this._clock.nowMs();
    const atPersist = Array.isArray(payload) ? now : Number(payload?.clockAtPersistMs ?? now);
    // 新进程时钟从 0 重计 → delta 通常为负（把旧时间戳平移进新时间轴）；
    // 同源时钟恢复时 delta = 0。活跃会话 t0 平移后可能为负值，属正常：
    // 时间轴只关心差值（T_end − T0），客户端亦只用相对量。
    const delta = now - atPersist;
    const shift = (v) => (v == null ? v : v + delta);
    let n = 0;
    for (const snap of snapshots) {
      if (this._sessions.has(snap.sessionId)) continue;
      const s = new Session(snap, this._clock);
      const active = snap.tEndMonoMs == null;   // 未冻结 T_end → 时间轴仍须走
      s.state = snap.state;
      s.t0MonoMs = active ? shift(snap.t0MonoMs) : snap.t0MonoMs;
      s.tEndMonoMs = snap.tEndMonoMs;
      s.closeReason = snap.closeReason;
      // 尾块超时计时一律平移到新时钟（不论 T_end 是否冻结）；旧快照无此字段时以 T_end 为起点
      const upSince = snap.uploadingSinceMonoMs ?? (snap.state === State.UPLOADING ? snap.tEndMonoMs : null);
      s.uploadingSinceMonoMs = upSince == null ? null : upSince + delta;
      // 上传活动不逐次落盘：重启视同一次活动（宁可晚收尾，不因丢失的活动记录提前收尾）
      s.lastUploadActivityMonoMs = snap.state === State.UPLOADING ? now : null;
      s.allLeftAtMonoMs = active ? shift(snap.allLeftAtMonoMs ?? null) : (snap.allLeftAtMonoMs ?? null);
      s.presenceLog = (snap.presenceLog ?? []).map((e) => ({
        ...e,
        // 未冻结 T_end 的会话时间轴须整体平移；已冻结会话的事件时间只用于
        // 计算 [T0, T_end] 内的在场区间，区间已定格，原样保留。
        atMonoMs: active ? shift(e.atMonoMs) : e.atMonoMs,
      }));
      s.transitions = (snap.transitions ?? []).map((t) => ({ ...t }));
      for (const p of snap.participants ?? []) {
        const q = { ...p };
        if (active) {
          q.joinedAtMonoMs = shift(q.joinedAtMonoMs);
          if (q.leftAtMonoMs != null) q.leftAtMonoMs = shift(q.leftAtMonoMs);
        }
        s.participants.set(q.identity, q);
      }
      this._sessions.set(s.sessionId, s);
      n += 1;
    }
    return n;
  }

  /**
   * @param {string} sessionId
   * @returns {boolean}
   */
  has(sessionId) {
    return this._sessions.has(sessionId);
  }

  /**
   * @param {string} sessionId
   * @returns {Session}
   */
  get(sessionId) {
    const s = this._sessions.get(sessionId);
    if (!s) throw new SessionStateError(`session 不存在：${sessionId}`);
    return s;
  }

  /** @returns {Session[]} */
  list() {
    return [...this._sessions.values()];
  }

  /**
   * 参与者进房。
   * @param {string} sessionId
   * @param {string} identity
   * @param {'standard'|'recorder'} kind
   * @param {Record<string, any>} [meta]
   */
  join(sessionId, identity, kind, meta) {
    const s = this.get(sessionId);
    // 已冻结 T_end 的会议不再接纳新成员：其音频不会进入任何交付物，
    // 却会被计入"全员元数据到齐"判定，使会议永远无法自动关房。
    if (s.state !== State.CREATED && s.state !== State.RECORDING) {
      throw new SessionStateError(`会议已结束（${s.state}），不能再加入`);
    }
    if (s.onlineSpeakerCount >= SESSION.MAX_SPEAKERS && kind === 'standard') {
      throw new SessionStateError(
        `真人说话人已达上限 ${SESSION.MAX_SPEAKERS}（方案 §1.2 需求 2–15 人）`,
      );
    }
    const total = [...s.participants.values()].filter((p) => p.leftAtMonoMs === null).length;
    if (total >= SESSION.MAX_PARTICIPANTS) {
      throw new SessionStateError(`房间人数已达上限 ${SESSION.MAX_PARTICIPANTS}（15 真人 + 1 Leader + 1 Standby）`);
    }
    return s.addParticipant(identity, kind, meta);
  }

  /**
   * 参与者离房。若为最后一名真人，记录宽限起点（由 tick() 判定到期）。
   * @param {string} sessionId
   * @param {string} identity
   */
  leave(sessionId, identity) {
    this.get(sessionId).removeParticipant(identity);
  }

  /**
   * 开始录制：置 T0。时长硬上限（SESSION.MAX_SEC）由 tick() 判定。
   * @param {string} sessionId
   * @returns {number} T0
   */
  startRecording(sessionId) {
    return this.get(sessionId).startRecording();
  }

  /**
   * 结束录制：冻结 T_end，进入 CLOSING → UPLOADING。
   * @param {string} sessionId
   * @param {'manual'|'all-left'|'timeout'} reason
   * @returns {number} T_end
   */
  endRecording(sessionId, reason) {
    const s = this.get(sessionId);
    const tEnd = s.closeRecording(reason);
    this._onClose(s, reason);          // 预写日志落盘
    s.beginUploading();
    return tEnd;
  }

  /**
   * 时钟驱动的周期检查（由 API 层每 TICK_INTERVAL_MS 调用一次）。
   *
   * 对每个 RECORDING 状态的 session 检查：
   *   1. 全员离开 + 10s 宽限期满 → CLOSING('all-left')
   *   2. 达到时长硬上限 → CLOSING('timeout')，T_end 精确钉在 T0 + MAX_SEC×1000
   *
   * @returns {Array<{sessionId: string, reason: string}>} 本次触发关闭的 session
   */
  tick() {
    const now = this._clock.nowMs();
    const maxMs = SESSION.MAX_SEC * 1000;
    /** @type {Array<{sessionId:string, reason:string}>} */
    const closed = [];
    const uploadTimeoutMs = SESSION.UPLOAD_TIMEOUT_HOURS * 3_600_000;
    const idleCloseMs = SESSION.UPLOAD_IDLE_CLOSE_MIN * 60_000;
    for (const s of this._sessions.values()) {
      // UPLOADING 24h 超时 → 自动 CLOSED('timeout')，按实际到账数据收尾（方案 §3.1）
      const uploadingSince = s.uploadingSinceMonoMs ?? s.tEndMonoMs;
      if (s.state === State.UPLOADING && uploadingSince !== null
          && now - uploadingSince >= uploadTimeoutMs) {
        this.close(s.sessionId, 'timeout');
        closed.push({ sessionId: s.sessionId, reason: 'upload-timeout' });
        continue;
      }
      // 空闲收尾：会议已结束、且 UPLOAD_IDLE_CLOSE_MIN 内没有任何分片/元数据到账
      // （常见于参会者离会后直接关页面）→ 同样按超时路径收尾：已上传的保存交付，
      // 缺失部分由参考轨热备补齐，补不了的区间在交付物中标为不可用。
      if (s.state === State.UPLOADING && uploadingSince !== null) {
        const lastActive = Math.max(uploadingSince, s.lastUploadActivityMonoMs ?? -Infinity);
        if (now - lastActive >= idleCloseMs) {
          this.close(s.sessionId, 'timeout');
          closed.push({ sessionId: s.sessionId, reason: 'upload-idle' });
          continue;
        }
      }
      if (s.state !== State.RECORDING) continue;
      if (s.t0MonoMs === null) continue;

      // 注：§3.4.3 ⑥「在线人数跌破 2 人持续 > 30s」不在此处按 tick 累加——
      // 轮询频率会改变结论（稀疏 tick 会把一次长间隔全额计入）。该判据改由
      // Session.onlineFloorStats() 按进离房时间线精确计算，见 manifest/builder.js。

      if (now - s.t0MonoMs >= maxMs) {
        this.endRecording(s.sessionId, 'timeout');
        closed.push({ sessionId: s.sessionId, reason: 'timeout' });
        continue;
      }
      if (s.allLeftAtMonoMs !== null
          && now - s.allLeftAtMonoMs >= SESSION.ALL_LEFT_GRACE_MS
          && s.allSpeakersLeft) {
        this.endRecording(s.sessionId, 'all-left');
        closed.push({ sessionId: s.sessionId, reason: 'all-left' });
      }
    }
    return closed;
  }

  /**
   * 确认尾块齐备或超时，关闭 session。
   * @param {string} sessionId
   * @param {'all-chunks-confirmed'|'timeout'} reason
   */
  close(sessionId, reason) {
    const s = this.get(sessionId);
    s.finish(reason);
    this._onClosed(s);
  }

  /** 释放资源（保留接口以便测试清理）。 */
  dispose() {
    for (const s of this._sessions.values()) s.dispose();
  }
}

/**
 * 由 participants 反推进离房事件（仅用于兼容无 presenceLog 的旧快照）。
 * 同一 identity 的多次进离房在旧快照中已不可考，此处按最后一段处理。
 * @param {Map<string, Participant>} participants
 * @returns {Array<{identity:string, kind:string, type:'join'|'leave', atMonoMs:number}>}
 */
function synthesizePresenceLog(participants) {
  const out = [];
  for (const p of participants.values()) {
    out.push({ identity: p.identity, kind: p.kind, type: 'join', atMonoMs: p.joinedAtMonoMs });
    if (p.leftAtMonoMs != null) {
      out.push({ identity: p.identity, kind: p.kind, type: 'leave', atMonoMs: p.leftAtMonoMs });
    }
  }
  return out;
}

/**
 * 判断一个 identity 是否为录制 Bot（方案 §3.3.1：identity 前缀 + kind 双判定）。
 * @param {string} identity
 * @param {string} kind
 * @returns {boolean}
 */
export function isRecorderBot(identity, kind) {
  return kind === RECORDER.KIND || identity.startsWith(RECORDER.IDENTITY_PREFIX);
}

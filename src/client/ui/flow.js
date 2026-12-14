/**
 * M10 房间界面状态机（不含 DOM，可在 Node 单测）。
 *
 * 流程：登录 → 进房自检 → 房间 → 上传结算 → 完成。
 *
 * **隐私约束**：`nickname` 仅房间内显示，**不得**进入交付物 / manifest
 * （方案 §5.1 L-d、§6.3）。本模块把 `displayNickname` 与 `buildSpeakerMeta()`
 * 严格分离，测试对此做断言。
 */
import { SESSION, NAMING, LANGUAGES as CONTRACT_LANGUAGES } from '../../../contracts/index.js';

/** @typedef {'LOGIN'|'SELFCHECK'|'ROOM'|'UPLOADING'|'DONE'|'FAILED'} UiStage */

/** §2.2 manifest 要求的标签字段：非身份信息，不得从身份校验中误判。 */
const LABEL_FIELDS = new Set(['gender', 'age', 'age_group']);

/**
 * 交付物中禁止出现的**身份**字段。
 *
 * `NAMING.FORBIDDEN_FIELDS` 针对的是交付文件名与路径映射（方案 §6.3），
 * 其中 `gender` / `age` / `age_group` 是 §2.2 manifest 明确要求的**标签**字段，
 * 不属于身份信息，故从此处的身份校验中排除。
 */
export const IDENTITY_FORBIDDEN_FIELDS = Object.freeze(
  NAMING.FORBIDDEN_FIELDS.filter((f) => !LABEL_FIELDS.has(f)),
);

export const Stage = Object.freeze({
  LOGIN: 'LOGIN',
  SELFCHECK: 'SELFCHECK',
  ROOM: 'ROOM',
  UPLOADING: 'UPLOADING',
  DONE: 'DONE',
  FAILED: 'FAILED',
});

const TRANSITIONS = Object.freeze({
  [Stage.LOGIN]: [Stage.SELFCHECK],
  [Stage.SELFCHECK]: [Stage.ROOM, Stage.FAILED, Stage.LOGIN],
  [Stage.ROOM]: [Stage.UPLOADING, Stage.FAILED],
  [Stage.UPLOADING]: [Stage.DONE, Stage.FAILED],
  [Stage.DONE]: [],
  [Stage.FAILED]: [Stage.LOGIN],
});

export class UiFlowError extends Error {
  /** @param {string} msg */
  constructor(msg) {
    super(msg);
    this.name = 'UiFlowError';
  }
}

/** 录音语种白名单（contracts/constants.json LANGUAGES；界面语言同一列表）。 */
export const LANGUAGES = CONTRACT_LANGUAGES;
export const GENDERS = Object.freeze(['female', 'male', 'other']);
export const AGE_GROUPS = Object.freeze(['18-30', '31-45', '46-60', '60+']);
export const ENVIRONMENTS = Object.freeze(['indoor', 'outdoor', 'vehicle', 'other']);

export class UiFlow {
  /**
   * @param {Object} [opts]
   * @param {{nowMs: () => number}} [opts.clock]
   */
  constructor({ clock = { nowMs: () => 0 } } = {}) {
    this._clock = clock;
    /** @type {UiStage} */
    this.stage = Stage.LOGIN;
    /** @type {object|null} */
    this.profile = null;
    /** @type {object|null} */
    this.selfCheck = null;
    /** @type {object|null} */
    this.room = null;
    /** @type {object|null} */
    this.settlement = null;
    /** @type {string|null} */
    this.failureReason = null;
    /** @type {Array<{atMonoMs:number, from:string, to:string}>} */
    this.history = [];
  }

  /** @param {UiStage} to */
  _go(to) {
    const allowed = TRANSITIONS[this.stage] ?? [];
    if (!allowed.includes(to)) {
      throw new UiFlowError(`非法界面迁移 ${this.stage} → ${to}`);
    }
    this.history.push({ atMonoMs: this._clock.nowMs(), from: this.stage, to });
    this.stage = to;
  }

  /**
   * 登录：代号 + 语种 + 标签。
   *
   * @param {Object} input
   * @param {string} input.nickname 房间内显示用，**不进交付物**
   * @param {string} input.language
   * @param {string} input.gender
   * @param {string} input.ageGroup
   * @param {string} input.environment
   * @param {string} [input.environmentDetail]
   * @param {string} [input.consentId]
   */
  login(input) {
    if (this.stage !== Stage.LOGIN) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可登录`);
    }
    const nickname = typeof input.nickname === 'string' ? input.nickname.trim() : '';
    if (nickname.length === 0) throw new UiFlowError('代号不能为空');
    if (nickname.length > 32) throw new UiFlowError('代号不得超过 32 字符');
    if (!LANGUAGES.includes(input.language)) {
      throw new UiFlowError(`语种必须为 ${LANGUAGES.join('/')}：${String(input.language)}`);
    }
    if (!GENDERS.includes(input.gender)) {
      throw new UiFlowError(`性别必须为 ${GENDERS.join('/')}：${String(input.gender)}`);
    }
    if (!AGE_GROUPS.includes(input.ageGroup)) {
      throw new UiFlowError(`年龄段必须为 ${AGE_GROUPS.join('/')}：${String(input.ageGroup)}`);
    }
    if (!ENVIRONMENTS.includes(input.environment)) {
      throw new UiFlowError(`环境必须为 ${ENVIRONMENTS.join('/')}：${String(input.environment)}`);
    }

    this.profile = {
      displayNickname: nickname,
      language: input.language,
      gender: input.gender,
      ageGroup: input.ageGroup,
      environment: { type: input.environment, detail: input.environmentDetail ?? null },
      consentId: input.consentId ?? null,
    };
    this._go(Stage.SELFCHECK);
    return { ...this.profile };
  }

  /**
   * 记录自检结果并进入房间。
   * @param {{passed: boolean, blockers: string[], warnings: string[], detail: object}} result
   */
  applySelfCheck(result) {
    if (this.stage !== Stage.SELFCHECK) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可应用自检结果`);
    }
    this.selfCheck = result;
    if (result.passed) {
      this._go(Stage.ROOM);
      return { entered: true, blockers: [], warnings: result.warnings ?? [] };
    }
    // 蓝牙窄带等属硬拦截，直接失败（方案 §6.3）
    this.failureReason = (result.blockers ?? []).join('；') || '自检未通过';
    this._go(Stage.FAILED);
    return { entered: false, blockers: result.blockers ?? [], warnings: result.warnings ?? [] };
  }

  /** 自检不通过后回到登录重新开始。 */
  retry() {
    if (this.stage !== Stage.FAILED) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可重试`);
    }
    this.profile = null;
    this.selfCheck = null;
    this.room = null;
    this.failureReason = null;
    this._go(Stage.LOGIN);
  }

  /**
   * 进入房间，登记会话与本人信息。
   * @param {Object} info
   * @param {string} info.sessionId
   * @param {string} info.speakerId
   * @param {string} info.identity
   * @param {string} info.topic
   * @param {string[]} info.aiTopicCards
   * @param {number} info.joinedAtMonoMs
   */
  enterRoom(info) {
    if (this.stage !== Stage.ROOM) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可进房`);
    }
    if (!info.sessionId || !info.speakerId || !info.identity) {
      throw new UiFlowError('sessionId / speakerId / identity 缺失');
    }
    this.room = {
      sessionId: info.sessionId,
      speakerId: info.speakerId,
      identity: info.identity,
      topic: info.topic ?? '',
      aiTopicCards: info.aiTopicCards ?? [],
      joinedAtMonoMs: info.joinedAtMonoMs ?? this._clock.nowMs(),
      muted: false,
      state: 'RECORDING',
      rttMs: null,
    };
    return { ...this.room };
  }

  /**
   * 房间内切换麦克风（仅更新界面态，实际采集由 CaptureEngine.setMuted 执行）。
   * @param {boolean} muted
   */
  setMuted(muted) {
    if (this.stage !== Stage.ROOM || !this.room) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可切换麦克风`);
    }
    this.room.muted = muted === true;
    return this.room.muted;
  }

  /** @param {number} rttMs */
  setRtt(rttMs) {
    if (!this.room) throw new UiFlowError('尚未进房');
    this.room.rttMs = rttMs;
    return rttMs;
  }

  /** @param {string} state */
  setRoomState(state) {
    if (!this.room) throw new UiFlowError('尚未进房');
    this.room.state = state;
  }

  /** 进入上传结算。 */
  startSettlement() {
    if (this.stage !== Stage.ROOM) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可进入结算`);
    }
    this._go(Stage.UPLOADING);
    this.settlement = { startedAtMonoMs: this._clock.nowMs(), uploaded: 0, total: 0 };
    return { ...this.settlement };
  }

  /** @param {number} uploaded @param {number} total */
  reportProgress(uploaded, total) {
    if (this.stage !== Stage.UPLOADING || !this.settlement) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可上报进度`);
    }
    this.settlement.uploaded = uploaded;
    this.settlement.total = total;
    return { ...this.settlement };
  }

  /**
   * 上传完成。
   * @param {{failed: Array<object>}} result
   */
  finishUpload(result) {
    if (this.stage !== Stage.UPLOADING) {
      throw new UiFlowError(`当前阶段 ${this.stage} 不可完成上传`);
    }
    const failed = result?.failed ?? [];
    if (failed.length > 0) {
      this.failureReason = `${failed.length} 个分片上传失败`;
      this._go(Stage.FAILED);
      return { done: false, failed };
    }
    this._go(Stage.DONE);
    return { done: true, failed: [] };
  }

  /**
   * 构造上报给服务端的说话人元数据。
   *
   * **不含 nickname / 真实姓名**（方案 §5.1 L-d）。
   *
   * @param {Object} extra
   * @param {number} extra.joinedAtMonoMs
   * @param {number|null} [extra.leftAtMonoMs]
   * @param {Array<object>} extra.recordingSegments
   * @param {Array<object>} [extra.muteEvents]
   * @param {Array<object>} [extra.bufferOverflowEvents]
   * @param {number|null} [extra.rttMedianMs]
   * @param {number|null} [extra.rttP95Ms]
   * @param {boolean} [extra.clockJumpDetected]
   * @param {string} [extra.device]
   * @param {string} [extra.osVersion]
   * @param {string} [extra.browserVersion]
   * @returns {object}
   */
  buildSpeakerMeta(extra) {
    if (!this.profile || !this.room) {
      throw new UiFlowError('尚未登录或进房，无法构造说话人元数据');
    }
    return {
      speaker_id: this.room.speakerId,
      identity: this.room.identity,
      gender: this.profile.gender,
      age_group: this.profile.ageGroup,
      environment: this.profile.environment,
      consent_id: this.profile.consentId,
      device: extra.device ?? null,
      os_version: extra.osVersion ?? null,
      browser_version: extra.browserVersion ?? null,
      joined_at_mono_ms: extra.joinedAtMonoMs,
      left_at_mono_ms: extra.leftAtMonoMs ?? null,
      rtt_median_ms: extra.rttMedianMs ?? null,
      rtt_p95_ms: extra.rttP95Ms ?? null,
      clock_jump_detected: extra.clockJumpDetected ?? false,
      selfcheck_agc_linearity_ok: this.selfCheck?.detail?.agcLinearity?.ok ?? null,
      recording_segments: extra.recordingSegments ?? [],
      mute_events: extra.muteEvents ?? [],
      buffer_overflow_events: extra.bufferOverflowEvents ?? [],
    };
  }

  /** @returns {boolean} 上报元数据是否含身份被禁字段（自检用，应恒为 false） */
  static containsForbiddenFields(meta) {
    return IDENTITY_FORBIDDEN_FIELDS.some((f) => f in meta);
  }
}

export { SESSION };

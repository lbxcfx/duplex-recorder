/**
 * M5 运营分布报表。
 *
 * 方案 v3.0 §6.5（M7 修正：三口径二维敏感性）：
 *   - 语种 × 性别 × 年龄：8 × 2 × 4 = 64 格（other 性别并入 male/female 之外单列）；
 *   - 语种 × 环境；
 *   - 环境占比**三套口径并列**：按 session / 按说话人 / 按轨时长，
 *     不得只报单一口径（不同口径下占比可差数倍，需求方按口径验收）。
 *
 * 有效说话人（VAD ≥ 60s）与全量分轨分别统计；净语音时长取 QA 的
 * speech_duration_sec（流水线产出），无 QA 时按 0 计（不虚构）。
 */
import { SPEAKER, LANGUAGES } from '../../../contracts/index.js';

/** 报表语种 = 客户端白名单（contracts LANGUAGES）；历史数据里的其他语种另行追加，不丢数。 */
export const REPORT_LANGUAGES = LANGUAGES;
export const REPORT_GENDERS = Object.freeze(['female', 'male', 'other']);
export const REPORT_AGE_GROUPS = Object.freeze(['18-30', '31-45', '46-60', '60+']);
export const REPORT_ENVIRONMENTS = Object.freeze(['indoor', 'outdoor', 'vehicle', 'other']);

/**
 * @typedef {Object} CellStats
 * @property {number} validSpeakers
 * @property {number} trackHours       全量分轨时长（小时）
 * @property {number} netSpeechHours   VAD 净语音时长（小时）
 * @property {number} ratio            净语音 / 分轨时长
 */

/** @returns {CellStats} */
function emptyCell() {
  return { validSpeakers: 0, trackHours: 0, netSpeechHours: 0, ratio: 0 };
}

/**
 * @param {CellStats} cell
 */
function finalizeCell(cell) {
  cell.ratio = cell.trackHours > 0 ? cell.netSpeechHours / cell.trackHours : 0;
  return cell;
}

export class DistributionReport {
  constructor() {
    /** @type {Map<string, CellStats>} `${lang}|${gender}|${age}` → cell */
    this._byLGA = new Map();
    /** @type {Map<string, CellStats>} `${lang}|${env}` → cell */
    this._byLE = new Map();
    /** @type {Map<string, {sessions:number, speakers:number, trackHours:number}>} env → 三口径 */
    this._envShare = new Map();
    /** @type {Set<string>} 已计入的 session（防重复 add） */
    this._sessions = new Set();
    this._totals = { sessions: 0, speakers: 0, trackHours: 0 };
  }

  /**
   * 计入一条 session。
   *
   * @param {object} manifest session-manifest（§2.2）
   * @param {object|null} qa 流水线 annotation.qa + speakers 的 QA 摘要；
   *   形如 { speakers: { [speaker_id]: { speech_duration_sec, is_valid_speaker } } }。
   *   缺省时净语音按 0、有效说话人按 SPEAKER.VALID_MIN_SEC 不可判定 → 全量计 0。
   */
  add(manifest, qa = null) {
    if (this._sessions.has(manifest.session_id)) {
      throw new Error(`session 已计入报表：${manifest.session_id}`);
    }
    this._sessions.add(manifest.session_id);
    this._totals.sessions += 1;
    const durationHours = manifest.duration_ms / 3_600_000;
    const lang = manifest.language;

    /** @type {Map<string, number>} 本 session 的环境 → 轨时长（session 口径去重用） */
    const envSeen = new Set();
    for (const sp of manifest.speakers ?? []) {
      const gender = REPORT_GENDERS.includes(sp.gender) ? sp.gender : 'other';
      const age = REPORT_AGE_GROUPS.includes(sp.age_group) ? sp.age_group : '60+';
      const envType = REPORT_ENVIRONMENTS.includes(sp.environment?.type)
        ? sp.environment.type : 'other';
      const spQa = qa?.speakers?.[sp.speaker_id];
      const netHours = (spQa?.speech_duration_sec ?? 0) / 3600;
      const isValid = spQa?.is_valid_speaker === true;

      const lgaKey = `${lang}|${gender}|${age}`;
      if (!this._byLGA.has(lgaKey)) this._byLGA.set(lgaKey, emptyCell());
      const cell = this._byLGA.get(lgaKey);
      cell.trackHours += durationHours;
      cell.netSpeechHours += netHours;
      if (isValid) cell.validSpeakers += 1;

      const leKey = `${lang}|${envType}`;
      if (!this._byLE.has(leKey)) this._byLE.set(leKey, emptyCell());
      const leCell = this._byLE.get(leKey);
      leCell.trackHours += durationHours;
      leCell.netSpeechHours += netHours;
      if (isValid) leCell.validSpeakers += 1;

      if (!this._envShare.has(envType)) {
        this._envShare.set(envType, { sessions: 0, speakers: 0, trackHours: 0 });
      }
      const share = this._envShare.get(envType);
      share.speakers += 1;
      share.trackHours += durationHours;
      envSeen.add(envType);

      this._totals.speakers += 1;
      this._totals.trackHours += durationHours;
    }
    // session 口径：一条 session 含某环境即计 1（不按人数加权）
    for (const env of envSeen) this._envShare.get(env).sessions += 1;
  }

  /**
   * 导出报表。64 格全量输出（空格补 0，保证需求方按格验收不缺行）。
   * @returns {object}
   */
  export() {
    const seen = [...this._byLGA.keys(), ...this._byLE.keys()].map((k) => k.split('|')[0]);
    const langs = [...REPORT_LANGUAGES, ...[...new Set(seen)].filter((l) => !REPORT_LANGUAGES.includes(l)).sort()];
    /** @type {Record<string, CellStats>} */
    const byLanguageGenderAge = {};
    for (const lang of langs) {
      for (const gender of REPORT_GENDERS) {
        for (const age of REPORT_AGE_GROUPS) {
          const key = `${lang}|${gender}|${age}`;
          byLanguageGenderAge[key] = finalizeCell(
            this._byLGA.get(key) ? { ...this._byLGA.get(key) } : emptyCell(),
          );
        }
      }
    }
    /** @type {Record<string, CellStats>} */
    const byLanguageEnvironment = {};
    for (const lang of langs) {
      for (const env of REPORT_ENVIRONMENTS) {
        const key = `${lang}|${env}`;
        byLanguageEnvironment[key] = finalizeCell(
          this._byLE.get(key) ? { ...this._byLE.get(key) } : emptyCell(),
        );
      }
    }
    const t = this._totals;
    /** @type {Record<string, {bySession:number, bySpeaker:number, byTrackHours:number}>} */
    const environmentShare = {};
    for (const env of REPORT_ENVIRONMENTS) {
      const s = this._envShare.get(env) ?? { sessions: 0, speakers: 0, trackHours: 0 };
      environmentShare[env] = {
        bySession: t.sessions > 0 ? s.sessions / t.sessions : 0,
        bySpeaker: t.speakers > 0 ? s.speakers / t.speakers : 0,
        byTrackHours: t.trackHours > 0 ? s.trackHours / t.trackHours : 0,
      };
    }
    return {
      totals: { ...t },
      byLanguageGenderAge,
      byLanguageEnvironment,
      environmentShare,
      validSpeakerMinSec: SPEAKER.VALID_MIN_SEC,
    };
  }
}

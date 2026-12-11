/**
 * 会中麦克风图标（仿主流会议软件）：
 *   - 竖直话筒（矢量，不用 emoji——🎤 自带 45° 斜角，且无 emoji 字体时显示为方框）；
 *   - 开麦：话筒胶囊内的绿色随**实时人声电平**由下往上涨落，一眼可见"麦克风在收音"；
 *   - 闭麦：整个图标变红并加一道斜杠。
 *
 * 纯函数 + 字符串模板，无 DOM 依赖，可在 Node 单测。
 */

/** 电平映射区间（dBFS，人声频带口径，与 voiceLikeLevelDb 一致） */
export const MIC_LEVEL_FLOOR_DB = -55;
export const MIC_LEVEL_TOP_DB = -18;
/** 回落速度（满格 / 秒）：起音瞬时，回落平滑，避免绿色"闪" */
export const MIC_LEVEL_DECAY_PER_SEC = 2.2;
/** 判定"正在说话"（成员卡片绿圈）的显示电平门限 */
export const MIC_SPEAKING_LEVEL = 0.12;

/**
 * dBFS → 显示电平 [0,1]。低于底限为 0；按 dB 线性映射（感知上更均匀）。
 * @param {number} db
 * @returns {number}
 */
export function micLevelFromDb(db) {
  if (!Number.isFinite(db) || db <= MIC_LEVEL_FLOOR_DB) return 0;
  const x = (db - MIC_LEVEL_FLOOR_DB) / (MIC_LEVEL_TOP_DB - MIC_LEVEL_FLOOR_DB);
  return Math.min(1, Math.max(0, x));
}

/**
 * 电平平滑器：瞬时起音、线性回落。
 */
export class MicLevelSmoother {
  constructor(decayPerSec = MIC_LEVEL_DECAY_PER_SEC) {
    this.decay = decayPerSec;
    this.value = 0;
    this._lastMs = null;
  }

  /**
   * @param {number} target 当前目标电平 [0,1]
   * @param {number} nowMs
   * @returns {number} 显示电平
   */
  step(target, nowMs) {
    const dt = this._lastMs === null ? 0 : Math.max(0, nowMs - this._lastMs) / 1000;
    this._lastMs = nowMs;
    const t = Math.min(1, Math.max(0, Number.isFinite(target) ? target : 0));
    this.value = t >= this.value ? t : Math.max(t, this.value - this.decay * dt);
    return this.value;
  }

  reset() {
    this.value = 0;
    this._lastMs = null;
  }
}

let seq = 0;

/**
 * 话筒 SVG（24×24）。电平由 CSS 变量 --mic-level（0–1）驱动 .mic-fill 的 scaleY，
 * 闭麦由祖先元素的 .muted 类切换（红色 + 斜杠），JS 只需改变量与类名。
 * @param {string} [extraClass]
 * @returns {string}
 */
export function micIconSvg(extraClass = '') {
  seq += 1;
  const clip = `mic-clip-${seq}`;
  return `<svg class="mic-svg${extraClass ? ` ${extraClass}` : ''}" viewBox="0 0 24 24" aria-hidden="true">`
    + `<defs><clipPath id="${clip}"><rect x="8.5" y="2.5" width="7" height="11.6" rx="3.5"/></clipPath></defs>`
    + `<g clip-path="url(#${clip})"><rect class="mic-fill" x="8.5" y="2.5" width="7" height="11.6"/></g>`
    + '<rect class="mic-body" x="8.5" y="2.5" width="7" height="11.6" rx="3.5"/>'
    + '<path class="mic-stand" d="M5.4 11.2a6.6 6.6 0 0 0 13.2 0M12 17.8v3.2M8.6 21h6.8"/>'
    + '<path class="mic-slash-gap" d="M4.2 3.4 19.8 20.6"/>'
    + '<path class="mic-slash" d="M4.2 3.4 19.8 20.6"/>'
    + '</svg>';
}

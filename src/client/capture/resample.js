/**
 * 流式重采样器（纯逻辑，worklet 与 Node 单测共用）。
 *
 * 用途：
 *   - 采集侧：浏览器不按请求给出 48kHz（Safari / Firefox 设备采样率不一致）时，
 *     在 worklet 内把输入统一换算到 48kHz，保证分片/时间轴口径不变（方案 §5.2 B1）。
 *     正常（48k 上下文）路径**不经过**本模块，采集数据保持逐位原样。
 *   - 播放侧：16kHz 下行语音 → 播放上下文采样率（仅用于监听，不进任何交付物）。
 *
 * 算法：4 点三次 Hermite（Catmull-Rom）插值。相对线性插值在语音带宽内
 * 幅频更平坦；计算量固定，适合音频渲染线程。
 */

export class StreamResampler {
  /**
   * @param {number} inRate
   * @param {number} outRate
   */
  constructor(inRate, outRate) {
    if (!(inRate > 0) || !(outRate > 0)) {
      throw new Error(`采样率必须为正：${inRate} → ${outRate}`);
    }
    this.inRate = inRate;
    this.outRate = outRate;
    /** 每个输出采样推进的输入采样数 */
    this._step = inRate / outRate;
    /** 历史 4 点：x[-1], x[0], x[1], x[2]（相对当前整数位置） */
    this._h = new Float32Array(4);
    /** 当前分数位置（相对 _h[1]） */
    this._frac = 0;
    /** 已吸收的输入采样数（前 2 个用于预热） */
    this._primed = 0;
  }

  /** @returns {boolean} 是否直通（同采样率） */
  get passthrough() {
    return this.inRate === this.outRate;
  }

  /**
   * 推入一段输入，返回本次可产出的输出。
   * @param {Float32Array} input
   * @returns {Float32Array}
   */
  process(input) {
    if (this.passthrough) return Float32Array.from(input);
    const out = [];
    const h = this._h;
    for (let i = 0; i < input.length; i += 1) {
      // 滑入新采样
      h[0] = h[1]; h[1] = h[2]; h[2] = h[3]; h[3] = input[i];
      if (this._primed < 3) {
        this._primed += 1;
        continue;
      }
      // 在 [h1, h2) 区间内产出所有落点
      while (this._frac < 1) {
        out.push(hermite(h[0], h[1], h[2], h[3], this._frac));
        this._frac += this._step;
      }
      this._frac -= 1;
    }
    return Float32Array.from(out);
  }
}

/**
 * Catmull-Rom 三次插值。
 * @returns {number}
 */
export function hermite(xm1, x0, x1, x2, t) {
  const c0 = x0;
  const c1 = 0.5 * (x1 - xm1);
  const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
  const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
  return ((c3 * t + c2) * t + c1) * t + c0;
}

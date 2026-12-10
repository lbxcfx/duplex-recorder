/**
 * Float32 → Int16 PCM16LE 转换。
 *
 * 采集链路要求**不做任何音频处理**（方案 §5.3：四项全关），因此这里只做
 * 量化与限幅，不做归一化、降噪、增益。
 */

/** Int16 上限（+1.0 对应值）。 */
export const INT16_MAX = 32767;
/** Int16 下限（−1.0 对应值）。 */
export const INT16_MIN = -32768;

/**
 * 把 Float32 采样量化为 Int16。
 *
 * 缩放系数取 32768（而非 32767），使 −1.0 恰好映射到 −32768；
 * 超出 [−1, 1] 的输入按饱和处理（削波），不做回绕。
 *
 * @param {Float32Array} input
 * @returns {Int16Array} 等长
 */
export function float32ToInt16(input) {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    const v = input[i];
    if (v >= 1) {
      out[i] = INT16_MAX;
    } else if (v <= -1) {
      out[i] = INT16_MIN;
    } else {
      const q = Math.round(v * 32768);
      out[i] = q > INT16_MAX ? INT16_MAX : q < INT16_MIN ? INT16_MIN : q;
    }
  }
  return out;
}

/**
 * 计算 PCM16LE 的峰值绝对值（诊断用，Int16 域）。
 * @param {Int16Array} samples
 * @returns {number}
 */
export function peakAbs(samples) {
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const a = samples[i] < 0 ? -samples[i] : samples[i];
    if (a > peak) peak = a;
  }
  return peak;
}

/**
 * 计算 RMS（Int16 域，浮点返回）。
 * @param {Int16Array} samples
 * @returns {number}
 */
export function rms(samples) {
  if (samples.length === 0) return 0;
  let acc = 0;
  for (let i = 0; i < samples.length; i += 1) acc += samples[i] * samples[i];
  return Math.sqrt(acc / samples.length);
}

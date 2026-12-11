/**
 * 48k → 16k 有状态抽取器（实时语音链路，方案 v3.1）。
 *
 * 会中实时语音上下行统一 16kHz 以节省流量：客户端在发送前把 48k 媒体帧
 * （960 采样 / 20ms）抽取为 16k（320 采样 / 20ms）；服务端直接转发、
 * 并以 16k 原样录制参考轨。本地分片与交付轨仍为 48k，不经过本模块。
 *
 * 纯 JS、无 Node 依赖：浏览器（capture）与服务端（测试/工具）共用同一实现。
 */

const DECIM = 3;
/**
 * 95 抽头：参考轨（16k）在流水线里用于补洞，频带边缘的混叠会进入交付轨，
 * 故比纯监听所需更长（过渡带 ≈ 2.8kHz，8kHz 以上衰减到阻带）。
 * 线性相位，群时延 (TAPS−1)/2 = 47 采样 ≈ 1ms @48k，由 Δ2 对齐吸收。
 */
const TAPS = 95;

/** 窗函数 sinc 低通（截止 7kHz @48k，Blackman 窗），归一化为单位直流增益。 */
function designLowpass() {
  const fc = 7000 / 48000;
  const h = new Float64Array(TAPS);
  const mid = (TAPS - 1) / 2;
  let sum = 0;
  for (let i = 0; i < TAPS; i += 1) {
    const n = i - mid;
    const sinc = n === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * n) / (Math.PI * n);
    const w = 0.42 - 0.5 * Math.cos((2 * Math.PI * i) / (TAPS - 1))
      + 0.08 * Math.cos((4 * Math.PI * i) / (TAPS - 1));
    h[i] = sinc * w;
    sum += h[i];
  }
  for (let i = 0; i < TAPS; i += 1) h[i] /= sum;
  return h;
}
const H = designLowpass();

/**
 * 有状态 48k→16k 抽取器（每个来源一个实例，跨帧保持滤波器历史）。
 */
export class Decimator3 {
  constructor() {
    this._hist = new Float64Array(TAPS - 1);
  }

  /**
   * @param {Int16Array} input 长度须为 3 的倍数
   * @returns {Int16Array}
   */
  process(input) {
    if (input.length % DECIM !== 0) {
      throw new Error(`输入长度须为 ${DECIM} 的倍数：${input.length}`);
    }
    const histLen = this._hist.length;
    const buf = new Float64Array(histLen + input.length);
    buf.set(this._hist, 0);
    for (let i = 0; i < input.length; i += 1) buf[histLen + i] = input[i];
    const out = new Int16Array(input.length / DECIM);
    for (let k = 0; k < out.length; k += 1) {
      const end = histLen + k * DECIM;   // 卷积窗口末端（含）
      let acc = 0;
      for (let t = 0; t < TAPS; t += 1) acc += H[t] * buf[end - t];
      out[k] = acc > 32767 ? 32767 : (acc < -32768 ? -32768 : Math.round(acc));
    }
    this._hist.set(buf.subarray(buf.length - histLen));
    return out;
  }

  /** 来源中断（闭麦 / 重连）后清空历史，避免旧尾音拼接。 */
  reset() {
    this._hist.fill(0);
  }
}

export const DECIMATION_FACTOR = DECIM;

/**
 * M10 进房自检的信号分析部分（纯函数，可在 Node 单测）。
 *
 * 方案 §6.3 / 架构 M10：进房自检含三项
 *   ① 蓝牙拦截 —— 确凿的 3.4kHz 一刀切（8k 蓝牙）必须硬拦截
 *   ② 数字测试音 —— 校验采集链路电平与 AGC 是否关闭
 *   ③ 试音句高频检测 —— 确认宽带采集（排除窄带设备）
 *
 * 频段常量取自契约层；判定阈值**尚未标定**（`QC.SUSPECTED_PROCESSING_CALIBRATED`
 * 为 false），故定义在本模块并在命名上标明为待标定值。
 */
import { QC } from '../../../contracts/index.js';
import { t } from '../i18n/index.js';

/**
 * 自检判定阈值。
 *
 * 注意：方案未规定这三项的具体数值，需 M1 标定后回填（当前为保守初值）。
 * 与方案阈值（采样率、块大小、门禁）不同，这里不放入 `contracts/constants.json`。
 */
export const SELFCHECK_THRESHOLDS = Object.freeze({
  /**
   * 3.4kHz 以上能量占比低于此值 → 判为窄带（8k 蓝牙），硬拦截。
   *
   * 标定依据（合成频谱探针，待 M1 实采复核）：
   *   正常人声谐波每倍频程自然滚降 12–18dB，3.4kHz 以上占比仍有 2e-4 量级；
   *   8k 蓝牙 HFP 是编解码砖墙，即使 −30dB 泄漏也只有 ~5e-8。
   *   取 1e-5：与最暗人声留 20 倍裕量，与 −30dB 泄漏蓝牙留 200 倍间隔。
   *   （旧值 1e-3 会把正常有线耳机人声误拦——人声不是白噪声。）
   */
  NARROWBAND_MAX_HIGHPASS_RATIO: 0.00001,
  /**
   * R1 频段（4–8kHz）相对参考频段（0.3–3.4kHz）能量比的下限。
   * 同上：正常人声 R1 ≈ 1e-3 量级，砖墙蓝牙 ≤ 4e-5（−30dB 泄漏）。
   * 取 1e-4 兼顾两侧裕量。（旧值 5e-3 误拦正常嗓音。）
   */
  MIN_R1_RATIO: 0.0001,
  /** 数字测试音：录制电平相对期望电平的允许偏离（AGC 未关闭时会偏离） */
  AGC_LINEARITY_TOLERANCE: 0.25,
  /** 判定"有信号"的最小时长（毫秒），过短视为未采集到有效试音 */
  MIN_ANALYSIS_MS: 500,
  /**
   * 有声片段提取的窗长（ms）：把长录音切成小窗，只取**能量最高**的
   * 连续片段做频谱判定。2.5s 采集里真正说话可能只有 0.5–1s，其余是
   * 底噪/静音——整段分析会让底噪稀释高频占比，把正常麦克风误报窄带。
   */
  VOICE_SEGMENT_MS: 250,
  /**
   * 有声片段相对全段峰值窗的最低能量比（幅度比 0.25 ≈ −12dB）：
   * 低于峰值窗 −12dB 的窗视为安静窗，不参与频谱判定。
   */
  VOICE_SEGMENT_REL_AMP: 0.25,
  /**
   * 窄带/高频判定的**最低有效电平**（dBFS）。
   *
   * 频谱占比是相对量：近乎静音的底噪（如虚拟声卡 −40dBFS 恒定嗡声）
   * 高频占比天然趋零，会被误判"疑似 8k 蓝牙"。电平低于此值时不做
   * 窄带结论，改为"未检测到足够人声，无法判定"——既不误拦真实有线
   * 耳机，也不放过真正的蓝牙（蓝牙通话电平通常 > −30dBFS）。
   */
  MIN_VOICE_LEVEL_DBFS: -45,
  /**
   * 判定"确凿 8k 一刀切"的陡崖下限（dB）：3.4kHz 上下的**频谱密度比**
   * （2.3–3.3kHz vs 3.5–5.0kHz，按带宽归一）。
   *
   * 标定依据：真实嗓音（含廉价有线麦、16k 设备）在该处只有 3.6–5.6dB
   * 自然滚降；8k HFP 砖墙即使 −30dB 泄漏也对应 ≥30dB。取 20dB：
   * 距真实嗓音留 3.5 倍、距最宽松的砖墙留 1.5 倍。方案 §4.3/风险表 P1
   * 亦明确"仅确凿 3.4kHz 一刀切自动回炉，其余超阈先告警"。
   */
  BRICKWALL_MIN_CLIFF_DB: 20,
});

/** 陡崖判据的下侧参考带（Hz）：紧贴 3.4kHz 之下。 */
export const CLIFF_BELOW_HZ = Object.freeze([2300, 3300]);

/** 陡崖判据的上侧参考带（Hz）：紧贴 3.4kHz 之上。 */
export const CLIFF_ABOVE_HZ = Object.freeze([3500, 5000]);

/**
 * 频谱分析的高通截止频率（Hz）。
 *
 * 根因（回归：真实录音实测）：本机麦克风在四项处理全关时输出的信号里，
 * 有一个**巨大的 100Hz 以下成分**（直流偏置叠加缓慢漂移，实测占全谱能量
 * 99.99%、整体电平 −18dBFS）。它不是人声，却把"全频段能量"抬到极大，
 * 使 3.4kHz 以上占比被稀释到 1e-7 量级 → 正常麦克风被误判"疑似 8k 蓝牙"，
 * 且两次不同设备得到几乎相同的 1.1–1.5e-7（同构假象）。
 *
 * 因此：任何频谱/占比分析前必须先做**高通**（不是"减均值"——均值只能
 * 去掉常数，去不掉漂移），且占比的**分母只统计语音相关频段**。
 * 与 hark 等开源 VAD"跳过最低几个频点"的做法同一思路。
 */
export const ANALYSIS_FLOOR_HZ = 100;

/** 高通截止频率（Hz）：取 80Hz —— 压住直流/50–60Hz 工频/桌面震动，
 * 又不明显削弱男声基频（100–150Hz，4 阶 80Hz 高通在其处衰减 < 2dB）。 */
export const HP_CUTOFF_HZ = 80;

/**
 * 高通滤波的**启动稳定期**（ms）：从零状态起滤一个直流阶跃，输出端会出现
 * 一个约 1/(2π·fc) 时间常数的衰减脉冲。恒定直流（纯 DC/虚拟声卡）经此会
 * "看起来有声"，故把开头这段置零丢弃（回归：纯直流用例被判窄带）。
 */
export const HP_SETTLE_MS = 20;

/**
 * 二阶 Butterworth 高通（双二次 biquad，RBJ cookbook）。
 *
 * 用途：检测/分析口径去直流与极低频漂移。**只作用于分析**——落盘采集
 * 链路四项处理全关的约束不变（§5.3）。
 *
 * @param {Int16Array|Float32Array|Float64Array} samples
 * @param {number} sampleRate
 * @param {number} [fcHz=HP_CUTOFF_HZ] 截止频率
 * @param {boolean} [isFloat=false] 输入是否已是 ±1 浮点
 * @returns {Float64Array} ±1 域高通后信号
 */
export function highpass(samples, sampleRate, fcHz = HP_CUTOFF_HZ, isFloat = false) {
  const n = samples?.length ?? 0;
  const out = new Float64Array(n);
  if (n === 0 || !(sampleRate > 0)) return out;
  const fc = Math.min(Math.max(fcHz, 1), sampleRate * 0.45);
  const w0 = (2 * Math.PI * fc) / sampleRate;
  const cosW = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * Math.SQRT1_2);
  const a0 = 1 + alpha;
  const b0 = ((1 + cosW) / 2) / a0;
  const b1 = (-(1 + cosW)) / a0;
  const b2 = ((1 + cosW) / 2) / a0;
  const a1 = (-2 * cosW) / a0;
  const a2 = (1 - alpha) / a0;
  const scale = isFloat ? 1 : 1 / 32768;
  // 两个 biquad 级联 = 4 阶：30Hz 处衰减约 −34dB（单级仅 −22dB），
  // 足以压住实测设备那种"低频当大头"的信号；150Hz 处仍 < 2dB。
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = samples[i] * scale;
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x;
    y2 = y1; y1 = y;
    out[i] = y;
  }
  // 第二级用独立状态重跑（状态不共享，避免与第一级互相污染）
  let u1 = 0;
  let u2 = 0;
  let v1 = 0;
  let v2 = 0;
  for (let i = 0; i < n; i += 1) {
    const x = out[i];
    const y = b0 * x + b1 * u1 + b2 * u2 - a1 * v1 - a2 * v2;
    u2 = u1; u1 = x;
    v2 = v1; v1 = y;
    out[i] = y;
  }
  const settle = Math.min(n, Math.round((HP_SETTLE_MS * sampleRate) / 1000));
  if (settle > 0) out.fill(0, 0, settle);
  return out;
}

/**
 * 去直流后的 AC RMS。
 *
 * 与 devicetest.acRmsLevel 同一口径（此处独立实现以避免循环依赖：
 * devicetest 依赖本模块的 FFT）。直流偏置不是声音：四项处理全关时
 * 浏览器通话链路的直流阻断高通一并关闭，数字麦克风阵列的直流会原样
 * 进入采样，把 RMS 抬到 −20dBFS 量级并让高频占比趋零（误报蓝牙）。
 * 自检电平门与频谱分析一律用去直流后的信号。
 *
 * @param {Int16Array|Float32Array} samples
 * @param {boolean} [isFloat=false]
 * @returns {number} 0–1
 */
export function acRmsLevel(samples, isFloat = false) {
  if (!samples || samples.length === 0) return 0;
  const scale = isFloat ? 1 : 1 / 32768;
  let mean = 0;
  for (let i = 0; i < samples.length; i += 1) mean += samples[i] * scale;
  mean /= samples.length;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] * scale - mean;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * 去直流（帧内减均值）后的 Int16 副本，供频谱分析使用。
 * @param {Int16Array} samples
 * @returns {Int16Array}
 */
export function removeDc(samples) {
  if (!samples || samples.length === 0) return new Int16Array(0);
  let mean = 0;
  for (let i = 0; i < samples.length; i += 1) mean += samples[i];
  mean /= samples.length;
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, Math.round(samples[i] - mean)));
  }
  return out;
}

/**
 * @param {number} n
 * @returns {number} 不小于 n 的最小 2 的幂
 */
export function nextPow2(n) {
  let p = 1;
  while (p < n) p *= 2;
  return p;
}

/**
 * 原位基 2 FFT。
 * @param {Float64Array} re
 * @param {Float64Array} im
 */
export function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i += 1) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k += 1) {
        const a = i + k;
        const b = a + half;
        const vr = re[b] * cr - im[b] * ci;
        const vi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - vr;
        im[b] = im[a] - vi;
        re[a] += vr;
        im[a] += vi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/**
 * 计算功率谱（Hann 窗，仅取正频率）。
 *
 * @param {Int16Array|Float32Array|Float64Array} samples
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false] 输入是否已是 ±1 浮点（高通后信号）
 * @returns {{power: Float64Array, binHz: number}}
 */
export function powerSpectrum(samples, sampleRate, isFloat = false) {
  const n = nextPow2(samples.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const len = samples.length;
  const scale = isFloat ? 1 : 1 / 32768;
  for (let i = 0; i < len; i += 1) {
    const w = len > 1 ? 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (len - 1)) : 1;
    re[i] = samples[i] * scale * w;
  }
  fft(re, im);
  const half = n >> 1;
  const power = new Float64Array(half);
  for (let i = 0; i < half; i += 1) power[i] = re[i] * re[i] + im[i] * im[i];
  return { power, binHz: sampleRate / n };
}

/**
 * 某频段的能量。
 * @param {{power: Float64Array, binHz: number}} spec
 * @param {number} loHz 含
 * @param {number} hiHz 不含
 * @returns {number}
 */
export function bandEnergy(spec, loHz, hiHz) {
  const { power, binHz } = spec;
  let sum = 0;
  for (let i = 0; i < power.length; i += 1) {
    const f = i * binHz;
    if (f >= loHz && f < hiHz) sum += power[i];
  }
  return sum;
}

/**
 * 某频段相对全频段的能量占比。
 * @param {Int16Array|Float64Array} samples
 * @param {number} sampleRate
 * @param {number} loHz
 * @param {number} hiHz
 * @param {number} [totalLoHz=0] 分母起始频率：只统计该频率以上的能量作为基准
 * @param {boolean} [isFloat=false]
 * @returns {number} 0–1
 */
export function bandShare(samples, sampleRate, loHz, hiHz, totalLoHz = 0, isFloat = false) {
  const spec = powerSpectrum(samples, sampleRate, isFloat);
  const total = bandEnergy(spec, totalLoHz, sampleRate / 2);
  if (total <= 0) return 0;
  return bandEnergy(spec, loHz, hiHz) / total;
}

/**
 * ① 蓝牙/窄带检测：3.4kHz 以上能量占比。
 *
 * @param {Int16Array} samples
 * @param {number} sampleRate
 * @returns {{narrowband: boolean, highpassShare: number, reason: string|null}}
 */
export function detectNarrowband(samples, sampleRate, isFloat = false) {
  // 判据不是"高频占比多小"，而是**3.4kHz 处有没有一刀切陡崖**：
  //   · 真实嗓音（含廉价有线麦）在该处只有 3–6dB 的自然滚降；
  //   · 8k 蓝牙 HFP 是编解码砖墙，−30dB 泄漏也对应 ≥30dB 的陡崖。
  // 用"占比小"作判据会把两件事混为一谈：低频污染（本次误报根因）与
  // 声源本身高频弱，都会让占比变小，却都不是窄带。
  const hp = isFloat ? samples : highpass(samples, sampleRate);
  const spec = powerSpectrum(hp, sampleRate, true);
  const below = bandEnergy(spec, CLIFF_BELOW_HZ[0], CLIFF_BELOW_HZ[1])
    / (CLIFF_BELOW_HZ[1] - CLIFF_BELOW_HZ[0]);
  const above = bandEnergy(spec, CLIFF_ABOVE_HZ[0], CLIFF_ABOVE_HZ[1])
    / (CLIFF_ABOVE_HZ[1] - CLIFF_ABOVE_HZ[0]);
  const total = bandEnergy(spec, ANALYSIS_FLOOR_HZ, sampleRate / 2);
  const share = total > 0 ? bandEnergy(spec, QC.NARROWBAND_CUTOFF_HZ, sampleRate / 2) / total : 0;
  const cliffDb = above > 0 ? 10 * Math.log10(below / above) : (below > 0 ? 120 : 0);
  // 两条任一成立即判"确凿窄带"：
  //   ① 3.4kHz 处有 ≥20dB 一刀切陡崖（编解码砖墙的直接证据，−30dB 泄漏也成立）；
  //   ② 语音频段内 3.4kHz 以上能量占比低于 1e-5（高频几乎没有）。
  // ② 之所以现在可信：分母已限定在 100Hz 以上且信号先过高通，低频污染不再
  // 稀释占比（修复前正是它把正常麦克风压到 1e-7）。
  const shareMissing = share < SELFCHECK_THRESHOLDS.NARROWBAND_MAX_HIGHPASS_RATIO;
  const steep = below > 0 && cliffDb >= SELFCHECK_THRESHOLDS.BRICKWALL_MIN_CLIFF_DB;
  const narrowband = steep || shareMissing;
  return {
    narrowband,
    highpassShare: share,
    cliffDb,
    reason: narrowband
      ? (steep
        ? `${QC.NARROWBAND_CUTOFF_HZ}Hz 处呈 ${cliffDb.toFixed(0)}dB 陡崖`
          + `（高频能量占比 ${share.toExponential(2)}），确认是 8k 蓝牙窄带`
        : `语音频段内 ${QC.NARROWBAND_CUTOFF_HZ}Hz 以上能量占比仅 ${share.toExponential(2)}，`
          + '基本没有高频成分，确认是 8k 蓝牙窄带')
      : null,
  };
}

/**
 * ③ 试音句高频检测：R1 频段相对参考频段的能量比。
 *
 * @param {Int16Array|Float64Array} samples
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false]
 * @returns {{broadband: boolean, r1Ratio: number, reason: string|null}}
 */
export function detectHighFrequency(samples, sampleRate, isFloat = false) {
  const spec = powerSpectrum(isFloat ? samples : removeDc(samples), sampleRate, isFloat);
  const ref = bandEnergy(spec, QC.REF_BAND_HZ[0], QC.REF_BAND_HZ[1]);
  const r1 = bandEnergy(spec, QC.R1_BAND_HZ[0], QC.R1_BAND_HZ[1]);
  const ratio = ref > 0 ? r1 / ref : 0;
  const broadband = ratio >= SELFCHECK_THRESHOLDS.MIN_R1_RATIO;
  return {
    broadband,
    r1Ratio: ratio,
    reason: broadband
      ? null
      : `R1 频段比 ${ratio.toExponential(2)} 低于下限 ${SELFCHECK_THRESHOLDS.MIN_R1_RATIO}，疑似窄带采集`,
  };
}

/**
 * ② 数字测试音 / AGC 线性度：录制电平是否与期望电平一致。
 *
 * AGC 未关闭时，采集端会把不同电平的输入拉向同一目标电平，
 * 因此用"录制/期望"的比值偏离 1 的程度判定。
 *
 * @param {Int16Array} recorded 实际录到的测试音
 * @param {number} expectedPeakAbs 期望峰值（Int16 域）
 * @param {number} sampleRate
 * @returns {{ok: boolean, ratio: number, reason: string|null}}
 */
export function checkAgcLinearity(recorded, expectedPeakAbs, sampleRate) {
  if (expectedPeakAbs <= 0) {
    return { ok: false, ratio: 0, reason: 'expectedPeakAbs 必须为正' };
  }
  let peak = 0;
  for (let i = 0; i < recorded.length; i += 1) {
    const a = Math.abs(recorded[i]);
    if (a > peak) peak = a;
  }
  const ratio = peak / expectedPeakAbs;
  const ok = Math.abs(ratio - 1) <= SELFCHECK_THRESHOLDS.AGC_LINEARITY_TOLERANCE;
  return {
    ok,
    ratio,
    reason: ok
      ? null
      : `录制电平/期望电平 = ${ratio.toFixed(3)}，偏离超过 ${SELFCHECK_THRESHOLDS.AGC_LINEARITY_TOLERANCE}，疑似 AGC 未关闭`,
  };
}

/**
 * 提取录音中**能量最高的连续有声片段**（去直流后按窗 AC RMS 选段）。
 *
 * 背景（回归：Intel SST 数字阵列 + 未说话）：整段录音里底噪/静音占大头时，
 * 整段频谱的高频占比被稀释到 1e-7 量级 → 正常麦克风被误报"疑似蓝牙"。
 * 正确做法与开源 VAD/麦克风测试一致：只分析"真正有声音"的片段。
 *
 * 规则：
 *   - 窗长 VOICE_SEGMENT_MS，步长半窗（50% 重叠）；
 *   - 取 AC RMS 最大的窗为锚点，向两侧扩展**幅度 ≥ 峰值×VOICE_SEGMENT_REL_AMP**
 *     的相邻窗（−12dB 相对门），得到连续有声区间；
 *   - 全段近静音（峰值窗 RMS ≈ 0）时返回整段（由电平门给出"未检测到人声"）。
 *
 * @param {Int16Array} samples
 * @param {number} sampleRate
 * @returns {{segment: Int16Array, startSample: number, peakDb: number, windowCount: number}}
 */
export function extractVoiceSegment(samples, sampleRate, isFloat = false) {
  const winN = Math.max(1, Math.round((SELFCHECK_THRESHOLDS.VOICE_SEGMENT_MS * sampleRate) / 1000));
  const hop = Math.max(1, winN >> 1);
  if (!samples || samples.length < winN) {
    return {
      segment: samples ?? new Int16Array(0),
      startSample: 0,
      peakDb: -Infinity,
      windowCount: samples && samples.length ? 1 : 0,
    };
  }
  // 选段同样先高通：否则巨大的 100Hz 以下成分会让"最响的窗"永远是低频噪声段
  // （回归：真实录音 99.99% 能量在 100Hz 以下，整段都被选为人声）。
  const work = isFloat ? samples : highpass(samples, sampleRate);
  /** @type {number[]} 每窗 AC RMS（0–1） */
  const rms = [];
  for (let s = 0; s + winN <= work.length; s += hop) {
    let sum = 0;
    for (let i = s; i < s + winN; i += 1) {
      const v = work[i];
      sum += v * v;
    }
    rms.push(Math.sqrt(sum / winN));
  }
  let peakIdx = 0;
  for (let i = 1; i < rms.length; i += 1) if (rms[i] > rms[peakIdx]) peakIdx = i;
  const peak = rms[peakIdx];
  const peakDb = peak > 0 ? Math.max(-60, 20 * Math.log10(peak)) : -60;
  if (!(peak > 0)) {
    return { segment: samples, startSample: 0, peakDb, windowCount: rms.length };
  }
  const gate = peak * SELFCHECK_THRESHOLDS.VOICE_SEGMENT_REL_AMP;
  let lo = peakIdx;
  let hi = peakIdx;
  while (lo > 0 && rms[lo - 1] >= gate) lo -= 1;
  while (hi < rms.length - 1 && rms[hi + 1] >= gate) hi += 1;
  const startSample = lo * hop;
  const endSample = Math.min(work.length, hi * hop + winN);
  return {
    segment: (isFloat ? work : samples).subarray(startSample, endSample),
    startSample,
    peakDb,
    windowCount: rms.length,
  };
}

/**
 * 语音频段（100–4000Hz）电平，dBFS。
 *
 * 电平门必须用**这个口径**，而不是高通后的全带 RMS：
 *   - 高通只把 100Hz 以下压掉约 12dB，50Hz 嗡声仍能留下 −35dBFS 的"电平"，
 *     会被误判为"有充足人声"，进而在纯噪声上得出窄带结论（回归用例）；
 *   - 检测页等级条用的也是同一频带口径（devicetest.voiceBandRms），
 *     两处一致，用户看到的读数与自检结论不会互相矛盾。
 *
 * @param {Int16Array|Float64Array} samples
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false]
 * @returns {number} dBFS（钳到 −60 以上）
 */
export function voiceBandLevelDb(samples, sampleRate, isFloat = false) {
  if (!samples || samples.length === 0 || !(sampleRate > 0)) return -60;
  const spec = powerSpectrum(samples, sampleRate, isFloat);
  const band = bandEnergy(spec, ANALYSIS_FLOOR_HZ, Math.min(4000, sampleRate / 2));
  const rms = Math.sqrt((2 * band) / (samples.length ** 2) / 0.375);
  return Math.max(-60, 20 * Math.log10(rms || 1e-30));
}

/**
 * 汇总自检结论。
 *
 * @param {Object} input
 * @param {Int16Array} input.sentence 试音句录音
 * @param {number} input.sampleRate
 * @param {Int16Array} [input.tone] 数字测试音录音
 * @param {number} [input.expectedTonePeakAbs]
 * @returns {{passed: boolean, blockers: string[], warnings: string[], detail: object}}
 */
export function runSelfCheck({
  sentence, sampleRate, tone = null, expectedTonePeakAbs = 0, minLevelDb = null,
}) {
  /** @type {string[]} */
  const blockers = [];
  /** @type {string[]} */
  const warnings = [];

  const minSamples = Math.round((SELFCHECK_THRESHOLDS.MIN_ANALYSIS_MS * sampleRate) / 1000);
  if (sentence.length < minSamples) {
    blockers.push(
      `试音句时长 ${((sentence.length / sampleRate) * 1000).toFixed(0)}ms 不足 `
      + `${SELFCHECK_THRESHOLDS.MIN_ANALYSIS_MS}ms，无法判定`,
    );
    return { passed: false, blockers, warnings, detail: {} };
  }

  // 只分析能量最高的连续有声片段：底噪/静音不参与频谱判定，
  // 避免"没说话/信号弱"被误报成"疑似蓝牙窄带"。
  // 高通一次、后续全部沿用（避免重复滤波与 Int16 反复量化）。
  const hp = highpass(sentence, sampleRate);
  const picked = extractVoiceSegment(hp, sampleRate, true);
  const analysis = picked.segment;

  // 电平门（语音频段口径）：近乎静音/纯直流/只有低频嗡声时不做窄带结论。
  // 此时结论是"没采到人声"，不是"设备窄带"。
  // 注意：必须用语音频段而不是原始全带——原始信号里 100Hz 以下的直流漂移
  // 可到 −18dBFS，用它会误判"有充足人声"，进而在假信号上得出窄带结论。
  const levelDb = voiceBandLevelDb(analysis, sampleRate, true);
  // 电平门：默认绝对 −45dBFS；会前检测已用"相对底噪"确认过有声时，
  // 调用方可传入更贴合的阈值（小声麦克风的合理电平本就低于 −45）。
  const levelGate = Number.isFinite(minLevelDb)
    ? Math.min(SELFCHECK_THRESHOLDS.MIN_VOICE_LEVEL_DBFS, minLevelDb)
    : SELFCHECK_THRESHOLDS.MIN_VOICE_LEVEL_DBFS;
  if (levelDb < levelGate) {
    blockers.push(
      t('未检测到足够人声（电平 {0}dBFS 低于 {1}dBFS），无法判定设备带宽：请对着麦克风正常说话后重新检测；若使用虚拟声卡（ToDesk 等）请改选真实麦克风', levelDb.toFixed(0), levelGate.toFixed(0)),
    );
    return {
      passed: false, blockers, warnings,
      detail: { levelDb, voiceSegmentMs: (analysis.length / sampleRate) * 1000 },
    };
  }

  const nb = detectNarrowband(analysis, sampleRate, true);
  if (nb.narrowband) blockers.push(nb.reason);

  // R1 高频比按方案 §4.3 / 风险表 P1 处理：**只有确凿的 3.4kHz 一刀切
  // （8k 蓝牙 HFP）才硬回炉**，其余"高频偏弱"只告警、交人工频谱复核，
  // 不得把廉价有线麦/16k 设备误杀在门外（方案原文："其余超阈先告警"）。
  const hf = detectHighFrequency(analysis, sampleRate, true);
  if (!hf.broadband) warnings.push(hf.reason);

  /** @type {object|null} */
  let agc = null;
  if (tone && expectedTonePeakAbs > 0) {
    agc = checkAgcLinearity(tone, expectedTonePeakAbs, sampleRate);
    if (!agc.ok) blockers.push(agc.reason);
  } else {
    warnings.push('未提供数字测试音，AGC 线性度未校验');
  }

  return {
    passed: blockers.length === 0,
    blockers,
    warnings,
    detail: {
      levelDb,
      voiceSegmentMs: (analysis.length / sampleRate) * 1000,
      narrowband: nb,
      highFrequency: hf,
      agcLinearity: agc,
    },
  };
}

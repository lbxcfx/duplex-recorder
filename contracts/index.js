/**
 * 契约层 JS 加载器。
 *
 * 唯一真相源：constants.json。所有模块必须通过本模块读取常量，
 * 禁止在业务代码中硬编码任何阈值（方案 v3.0 §2.1）。
 */
// 环境自适应加载：Node 走文件系统；浏览器走 fetch（同源静态服务）。
// 两条路径读的都是同一份 constants.json —— 单一真相源不变（方案 §2.1）。
// 使用动态 import：浏览器分支不会触碰 node:fs，原生 ESM 下按需执行。
/** @type {Record<string, any>} */
let raw;
if (typeof process !== 'undefined' && process.versions?.node) {
  const { readFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');
  const { dirname, join } = await import('node:path');
  const HERE = dirname(fileURLToPath(import.meta.url));
  raw = JSON.parse(readFileSync(join(HERE, 'constants.json'), 'utf8'));
} else {
  const res = await fetch(new URL('./constants.json', import.meta.url));
  if (!res.ok) throw new Error(`加载 contracts/constants.json 失败：HTTP ${res.status}`);
  raw = await res.json();
}

export const CONSTANTS = Object.freeze(raw);

/** 便捷访问器：CONSTANTS.AUDIO.RAW_SAMPLE_RATE */
export const A = CONSTANTS.AUDIO;
export const CHUNK = CONSTANTS.CHUNK;
export const SESSION = CONSTANTS.SESSION;
export const SPEAKER = CONSTANTS.SPEAKER;
export const MUTE = CONSTANTS.MUTE;
export const CAPTURE = CONSTANTS.CAPTURE;
export const BUFFER = CONSTANTS.BUFFER;
export const RECORDER = CONSTANTS.RECORDER;
export const ALIGN = CONSTANTS.ALIGN;
export const HEAL = CONSTANTS.HEAL;
/** 录音语种 = 界面语言（ISO 639-1；tl = 他加禄语） */
export const LANGUAGES = Object.freeze([...CONSTANTS.LANGUAGES]);
export const RESAMPLE = CONSTANTS.RESAMPLE;
export const MIX = CONSTANTS.MIX;
export const QC = CONSTANTS.QC;
export const BIAS = CONSTANTS.BIAS;
export const NAMING = CONSTANTS.NAMING;
export const RTT = CONSTANTS.RTT;
export const PORTAL = CONSTANTS.PORTAL;
export const CONSENT = CONSTANTS.CONSENT;

/** manifest 结构版本（v3.1：交付 48k、参考轨 16k；字段 target_samples 取代 target_samples_16k） */
export const MANIFEST_SCHEMA_VERSION = '2.0';

/**
 * 交付轨目标采样点数 N = round(D_ms × OUT_SAMPLE_RATE / 1000)（48k）。方案 v3.1 §3.1。
 * @param {number} durationMs
 * @returns {number}
 */
export function targetSamples(durationMs) {
  return Math.round((durationMs * A.OUT_SAMPLE_RATE) / 1000);
}

/**
 * 参考轨整场采样点数 = round(D_ms × LIVE_SAMPLE_RATE / 1000)（16k）。不变量 I3。
 * @param {number} durationMs
 * @returns {number}
 */
export function refSamples(durationMs) {
  return Math.round((durationMs * A.LIVE_SAMPLE_RATE) / 1000);
}

/**
 * 参考轨 loss_mask 字节数 = ceil(sampleCount / LIVE_FRAME_SAMPLES)（每 20ms 帧一字节）。§2.3。
 * @param {number} sampleCount 参考轨（16k）采样点数
 * @returns {number}
 */
export function maskLength(sampleCount) {
  return Math.ceil(sampleCount / A.LIVE_FRAME_SAMPLES);
}

/**
 * 校验常量自身的一致性。启动时调用，违反即抛错（防止契约被误改）。
 */
export function assertConstantsConsistent() {
  const problems = [];
  if (A.FRAME_SAMPLES_RAW !== (A.RAW_SAMPLE_RATE * A.FRAME_MS) / 1000) {
    problems.push('FRAME_SAMPLES_RAW 与 RAW_SAMPLE_RATE×FRAME_MS 不一致');
  }
  if (A.LIVE_FRAME_SAMPLES !== (A.LIVE_SAMPLE_RATE * A.FRAME_MS) / 1000) {
    problems.push('LIVE_FRAME_SAMPLES 与 LIVE_SAMPLE_RATE×FRAME_MS 不一致');
  }
  if (A.RAW_SAMPLE_RATE % A.LIVE_SAMPLE_RATE !== 0) {
    problems.push('RAW_SAMPLE_RATE 必须是 LIVE_SAMPLE_RATE 的整数倍（客户端整数倍抽取）');
  }
  if (A.OUT_SAMPLE_RATE !== A.RAW_SAMPLE_RATE) {
    problems.push('OUT_SAMPLE_RATE 必须等于 RAW_SAMPLE_RATE（方案 v3.1：交付 48k，不重采样）');
  }
  if (CHUNK.SAMPLES_RAW !== A.RAW_SAMPLE_RATE * CHUNK.SEC) {
    problems.push('CHUNK.SAMPLES_RAW 与 RAW_SAMPLE_RATE×CHUNK.SEC 不一致');
  }
  if (CHUNK.BYTES !== CHUNK.SAMPLES_RAW * A.BYTES_PER_SAMPLE) {
    problems.push('CHUNK.BYTES 与 SAMPLES_RAW×BYTES_PER_SAMPLE 不一致');
  }
  if (A.OUT_BYTES_PER_HOUR !== A.OUT_SAMPLE_RATE * A.OUT_BITS / 8 * 3600) {
    problems.push('OUT_BYTES_PER_HOUR 计算不一致');
  }
  if (RESAMPLE.CUTOFF_HZ >= A.LIVE_SAMPLE_RATE / 2) {
    problems.push('RESAMPLE.CUTOFF_HZ 必须小于实时链路奈奎斯特频率 8000Hz');
  }
  if (RECORDER.MAX_SAMPLES_PER_PART % A.LIVE_FRAME_SAMPLES !== 0) {
    problems.push('RECORDER.MAX_SAMPLES_PER_PART 必须是 LIVE_FRAME_SAMPLES 的整数倍（掩码按帧切 part）');
  }
  if (MUTE.STOP_MIC_TRACK_ON_MUTE !== false) {
    problems.push('STOP_MIC_TRACK_ON_MUTE 必须为 false（方案 v3.0 §3.2 / H1）');
  }
  // 回声消除开启（外放/耳机均可入会）；降噪/自动增益/语音隔离保持关闭（尽量保留原始音质）
  if (CAPTURE.ECHO_CANCELLATION !== true) {
    problems.push('ECHO_CANCELLATION 必须为 true（支持外放入会）');
  }
  if (CAPTURE.VOICE_ISOLATION !== false
      || CAPTURE.NOISE_SUPPRESSION !== false || CAPTURE.AUTO_GAIN_CONTROL !== false) {
    problems.push('降噪/自动增益/语音隔离必须关闭（方案 §5.3）');
  }
  if (HEAL.BLOCK_RATIO <= HEAL.WARN_RATIO || HEAL.BLOCK_SEC <= HEAL.WARN_SEC) {
    problems.push('HEAL 阻断门槛必须严格大于告警门槛');
  }
  if (SESSION.MAX_PARTICIPANTS !== SESSION.MAX_SPEAKERS + 2) {
    problems.push('MAX_PARTICIPANTS 必须等于 MAX_SPEAKERS + 2（1 Leader + 1 Standby）');
  }
  if (SESSION.MIN_SEC >= SESSION.MIN_VALID_SPEECH_RATIO_APPLIES_FROM_SEC) {
    problems.push('MIN_SEC 必须小于语音占比判据的起始时长');
  }
  if (problems.length) {
    throw new Error('contracts/constants.json 自检失败:\n  - ' + problems.join('\n  - '));
  }
  return true;
}

export default CONSTANTS;

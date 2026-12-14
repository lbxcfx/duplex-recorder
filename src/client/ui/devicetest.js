/**
 * M10 设备自测（仿腾讯会议"音频设置"）：扬声器测试 + 麦克风检测。
 *
 * 两个独立功能，均为**用户主动触发**、不阻断进房（进房硬拦截仍由
 * selfcheck.js 的窄带检测负责，方案 §6.3）：
 *   ① 扬声器测试：选择输出设备 → 循环播放数字测试音（输出等级条实时跳动）
 *      → 输出音量滑杆；停止即静音并释放。
 *   ② 麦克风检测：选择输入设备 → 实时采集显示输入等级条 → 输入音量滑杆
 *      （GainNode 增益，**仅作用于等级显示与测试监听，不改变落盘数据**——
 *      正式采集链路的音频处理约束不变：回声消除开、其余三项关）。
 *
 * 纯逻辑部分（电平计算 / 测试音合成 / 设备表整理 / 音量钳制）不依赖 DOM
 * 与 WebAudio，可在 Node 单测；浏览器接线在 public/app.js。
 */
import { A } from '../../../contracts/index.js';
import { powerSpectrum, bandEnergy } from './selfcheck.js';
import { t } from '../i18n/index.js';

/** 等级条段数（界面渲染用，与腾讯会议一致的 10 段）。 */
export const METER_SEGMENTS = 10;

/** 电平表量程：−60dBFS（底）～ 0dBFS（顶）。 */
export const METER_MIN_DB = -60;

/**
 * RMS → dBFS。静音（RMS=0）钳到量程底，避免 −Infinity。
 * @param {number} rms 0–1（Int16 域需先 /32768）
 * @returns {number} dBFS，≤0
 */
export function rmsToDbfs(rms) {
  if (!(rms > 0)) return METER_MIN_DB;
  return Math.max(METER_MIN_DB, 20 * Math.log10(rms));
}

/**
 * 计算一段采样的 RMS 电平（Int16 域）。
 * @param {Int16Array|Float32Array} samples Int16（±32768）或 Float32（±1）
 * @param {boolean} [isFloat=false]
 * @returns {number} 0–1
 */
export function rmsLevel(samples, isFloat = false) {
  if (!samples || samples.length === 0) return 0;
  const scale = isFloat ? 1 : 1 / 32768;
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const v = samples[i] * scale;
    sum += v * v;
  }
  return Math.sqrt(sum / samples.length);
}

// 去直流 AC RMS 的实现放在 selfcheck.js（本模块依赖其 FFT，反向 import
// 会形成循环依赖）；此处统一转出口，保持"电平计算都在 devicetest"的 API 面。
export { acRmsLevel } from './selfcheck.js';

/**
 * dBFS → 点亮段数（0–METER_SEGMENTS）。线性映射量程。
 * @param {number} db
 * @returns {number} 整数段数
 */
export function dbToSegments(db) {
  const clamped = Math.min(0, Math.max(METER_MIN_DB, db));
  const frac = (clamped - METER_MIN_DB) / (0 - METER_MIN_DB);
  return Math.round(frac * METER_SEGMENTS);
}

/**
 * 合成扬声器测试音：两声短促哔声 + 停顿，循环播放。
 *
 * 用 880Hz 正弦 + 5ms 淡入淡出（避免爆音），峰值 −6dBFS。
 * 返回 Float32 单声道，可直接灌入 AudioBuffer。
 *
 * @param {number} sampleRate 采样率（契约 RAW_SAMPLE_RATE 或设备实际值）
 * @param {Object} [opts]
 * @param {number} [opts.freqHz=880]
 * @param {number} [opts.beepMs=350] 单声哔时长
 * @param {number} [opts.gapMs=250] 两声之间与循环尾部停顿
 * @param {number} [opts.peak=0.5] 峰值幅度（0–1）
 * @returns {Float32Array} 一个完整循环（哔-停-哔-停）
 */
export function makeSpeakerTestTone(sampleRate, {
  freqHz = 880, beepMs = 350, gapMs = 250, peak = 0.5,
} = {}) {
  if (!(sampleRate > 0)) throw new Error('sampleRate 必须为正');
  if (!(peak > 0 && peak <= 1)) throw new Error('peak 必须在 (0,1]');
  const beepN = Math.round((beepMs * sampleRate) / 1000);
  const gapN = Math.round((gapMs * sampleRate) / 1000);
  const fadeN = Math.max(1, Math.round(0.005 * sampleRate));
  const out = new Float32Array(2 * (beepN + gapN));
  for (let b = 0; b < 2; b += 1) {
    const base = b * (beepN + gapN);
    for (let i = 0; i < beepN; i += 1) {
      let env = 1;
      if (i < fadeN) env = i / fadeN;
      else if (i >= beepN - fadeN) env = (beepN - i) / fadeN;
      out[base + i] = peak * env * Math.sin((2 * Math.PI * freqHz * i) / sampleRate);
    }
  }
  return out;
}

/**
 * 整理 enumerateDevices() 结果为界面设备表。
 *
 * - 过滤空 deviceId（未授权时浏览器返回空 id 占位项）
 * - label 缺失时给"麦克风 N / 扬声器 N"兜底
 * - kind 只保留 audioinput / audiooutput
 *
 * @param {Array<{deviceId:string, kind:string, label:string, groupId?:string}>} devices
 * @returns {{inputs: Array<object>, outputs: Array<object>}}
 */
export function organizeDevices(devices) {
  const inputs = [];
  const outputs = [];
  for (const d of devices ?? []) {
    if (!d || !d.deviceId) continue;
    const rawLabel = d.label || (d.kind === 'audioinput' ? t('麦克风 {0}', inputs.length + 1) : t('扬声器 {0}', outputs.length + 1));
    const item = {
      deviceId: d.deviceId,
      label: rawLabel,
      groupId: d.groupId ?? '',
      virtual: d.kind === 'audioinput' && isVirtualAudioDevice(rawLabel),
    };
    if (d.kind === 'audioinput') inputs.push(item);
    else if (d.kind === 'audiooutput') outputs.push(item);
  }
  return { inputs, outputs };
}

/**
 * 音量滑杆值钳制到 [0,1]，非法输入回退默认值。
 * @param {number} v
 * @param {number} [fallback=1]
 * @returns {number}
 */
export function clampVolume(v, fallback = 1) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
}

/**
 * 麦克风实时检测的**有声判定绝对阈值**（dBFS，人声频带能量口径）。
 *
 * 工程取值（方案未规定）：正常说话频带 RMS 约 −30 ~ −12dBFS。
 * 取 −35 作粗闸，真正的判定靠"动态底噪 + 裕量"与"持续时长"两道闸，
 * 以及电平口径本身（去直流 + 人声频带，见 acRmsLevel / voiceBandRms）。
 */
/**
 * 麦克风"收到声音"的判定门限（dBFS，人声频带能量口径）。
 *
 * 门控已简化为"收到声音就通过"，故门限只需高于安静房间的带内底噪
 * （实测 ≤ −65dBFS），又要覆盖低增益/小声的耳机麦（实测可到 −53dBFS）。
 * 取 −58：比典型底噪高 ≥7dB，对低声说话仍放行。
 */
export const MIC_VOICE_THRESHOLD_DB = -58;

/**
 * 有声判定的**相对底噪裕量**（dB）：当前电平须比动态跟踪的环境底噪
 * 高出该值才算"人声"。恒定底噪/虚拟设备嗡声永远高不出自身底噪，
 * 从根上杜绝"没说话也常亮"。
 */
export const MIC_VOICE_MARGIN_DB = 10;

/**
 * 有声判定的**最短持续时长**（ms）：超过阈值的电平须连续保持该时长
 * 才记为一次真实发声，滤掉咔哒声/瞬态脉冲。
 */
export const MIC_VOICE_HOLD_MS = 150;

/** 开局底噪标定时长（ms）：取该窗口内帧电平的低分位作环境底噪。 */
export const MIC_NOISE_CALIB_MS = 600;

/**
 * 底噪估计的滑动窗口（ms）：取窗口内帧电平的 10 分位作底噪。
 *
 * 为什么用滑窗低分位而不是"指数跟踪"：说话声一旦落进跟踪器就会被吸收，
 * 底噪逐步爬升到话音电平 → 小声说话的人永远触发不了（回归：耳机麦
 * 检测不通过）。滑窗 10 分位只看"窗口里最安静的那部分"，人声不会
 * 长期占据低分位，环境变吵也能在 3s 内自适应。
 */
export const MIC_NOISE_WINDOW_MS = 3000;

/**
 * 人声频带（Hz）：等级表与有声判定只统计该频带能量。
 * 100Hz 以下（直流/工频嗡声/桌面震动）与 4kHz 以上（嘶声/超声干扰）
 * 都不是"用户在说话"的证据。人声基频 85–255Hz、主要谐波与共振峰
 * 落在 100–4000Hz，该频带 RMS 与全带 RMS 在正常说话时几乎一致。
 */
export const MIC_VOICE_BAND_HZ = Object.freeze([100, 4000]);

/**
 * 判定"像人声"所需的最低过零率（次/秒）。
 *
 * 为什么带内能量口径不够：12 Hz 的低频大摆动（无输入设备实测 −18 dBFS）
 * 经 1024 点 Hann 窗泄漏进 100–4000 Hz 后仍有 −53 dBFS，越过
 * MIC_VOICE_THRESHOLD_DB 就把等级条点亮一格 → 用户误以为该设备能收音。
 *
 * 过零率对**信号形态**敏感、对增益不敏感，是这里最省事的判别器：
 *   直流 / 极低频摆动（10–20 Hz）/ 工频嗡声（50 Hz） → ≤ 100 次/秒
 *   正常说话（含辅音与宽带成分，实测）             → 2000–6000 次/秒
 * 取 300：比低频类信号高 3 倍、比人声低近 7 倍，两侧都有充足余量。
 */
export const MIC_VOICE_ZCR_MIN = 300;

/**
 * 会中"正在说话"指示的点亮门限（dBFS，人声频带口径）。
 *
 * 比会前检测的 −58 高一档：指示器是"你此刻在说话"的即时反馈，
 * 环境底噪不该点亮；实测正常说话 −45 ~ −25，取 −50 兼顾小声。
 */
export const SPEECH_INDICATOR_DB = -50;

/**
 * 说话指示的保持时长（ms）：音节之间的谷不该让标记闪烁。
 * 600ms 覆盖正常换气的停顿；再长会让"已经说完"的反馈变迟钝。
 */
export const SPEECH_INDICATOR_RELEASE_MS = 600;

/**
 * 麦克风检测状态（实时，非一次性假状态）：
 *   live    —— 当前帧同时满足 绝对阈值 + 相对底噪裕量（正在说话）
 *   silent  —— 正在检测但当前无声（含底噪/虚拟设备恒定信号）
 *   idle    —— 未开始检测
 * @param {number} db 当前帧**人声频带**电平 dBFS（voiceBandRms → rmsToDbfs）
 * @param {boolean} testing 是否正在检测
 * @param {number|null} [noiseFloorDb] 动态跟踪的环境底噪；null 表示标定未完成，
 *        此期间一律 silent（宁可不亮，不可假亮）
 * @returns {'live'|'silent'|'idle'}
 */
export function micSignalState(db, testing, noiseFloorDb = null) {
  if (!testing) return 'idle';
  if (!Number.isFinite(db)) return 'silent';
  if (db <= MIC_VOICE_THRESHOLD_DB) return 'silent';
  if (noiseFloorDb === null || !Number.isFinite(noiseFloorDb)) return 'silent';
  return db > noiseFloorDb + MIC_VOICE_MARGIN_DB ? 'live' : 'silent';
}

/**
 * 从开局若干帧电平中估计环境底噪：取 10 分位（对偶发说话/瞬态稳健，
 * 与开源麦克风测试工具"取安静时刻低分位"的做法一致）。
 * @param {number[]} levels 帧电平 dBFS 列表
 * @returns {number|null} 底噪 dBFS；样本不足返回 null
 */
export function estimateNoiseFloor(levels) {
  const valid = (levels ?? []).filter((v) => Number.isFinite(v));
  if (valid.length < 5) return null;
  const sorted = [...valid].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length * 0.1)];
}

/**
 * 包络跟随的释放速率（dB/s）：瞬时电平快速上升、缓慢回落。
 *
 * 说话的音节之间有 30–80ms 的谷，纯瞬时判定会让"持续 150ms"这道闸
 * 频繁被打断（小声/语速慢的用户尤其明显）。包络把谷填平，判定更稳，
 * 又不会让底噪被抬高（底噪本身就是平稳的）。
 */
export const MIC_ENVELOPE_RELEASE_DB_PER_S = 40;

/**
 * 电平包络（纯函数）：快攻（立即跟上）、慢放（按 release 速率回落）。
 * @param {number} prevDb 上一帧包络 dBFS（null/非有限 → 直接用当前值）
 * @param {number} db 当前帧电平 dBFS
 * @param {number} dtMs 距上一帧时长
 * @param {number} [releaseDbPerSec=MIC_ENVELOPE_RELEASE_DB_PER_S]
 * @returns {number} 包络 dBFS
 */
export function envelopeDb(prevDb, db, dtMs, releaseDbPerSec = MIC_ENVELOPE_RELEASE_DB_PER_S) {
  if (!Number.isFinite(db)) return prevDb;
  if (!Number.isFinite(prevDb)) return db;
  if (!(dtMs > 0)) return Math.max(prevDb, db);
  return Math.max(db, prevDb - (releaseDbPerSec * dtMs) / 1000);
}

/**
 * 滑动窗口底噪（纯函数，便于单测）：取最近 windowMs 内帧电平的 10 分位。
 *
 * 比"指数跟踪"更适合检测页：话音不会长期占据低分位，所以小声说话
 * 也不会把底噪顶上去（跟踪式会把话音吸收进底噪，导致永远不触发）。
 * 恒定信号（直流嗡声/虚拟声卡）的 10 分位 = 自身 → 永远 silent。
 *
 * @param {Array<{t: number, db: number}>} history 帧历史（含时间戳）
 * @param {number} nowMs 当前单调时刻
 * @param {number} [windowMs=MIC_NOISE_WINDOW_MS]
 * @returns {number|null} 底噪 dBFS；窗口内有效样本不足返回 null
 */
export function rollingNoiseFloor(history, nowMs, windowMs = MIC_NOISE_WINDOW_MS) {
  if (!Array.isArray(history) || !Number.isFinite(nowMs)) return null;
  const lo = nowMs - windowMs;
  const vals = [];
  for (const h of history) {
    if (h && h.t >= lo && h.t <= nowMs && Number.isFinite(h.db)) vals.push(h.db);
  }
  return estimateNoiseFloor(vals);
}

/**
 * 丢弃滑窗之外的旧帧（避免历史数组无限增长）。
 * @param {Array<{t: number, db: number}>} history
 * @param {number} nowMs
 * @param {number} [windowMs=MIC_NOISE_WINDOW_MS]
 * @returns {Array<{t: number, db: number}>} 原地裁剪后的数组
 */
export function trimLevelHistory(history, nowMs, windowMs = MIC_NOISE_WINDOW_MS) {
  if (!Array.isArray(history)) return [];
  const lo = nowMs - windowMs;
  let drop = 0;
  while (drop < history.length && history[drop].t < lo) drop += 1;
  if (drop > 0) history.splice(0, drop);
  return history;
}

/**
 * 人声频带 RMS（去直流 + 带通能量口径）。
 *
 * 用 1024 点 Hann 窗功率谱统计 MIC_VOICE_BAND_HZ 内能量，按 Parseval
 * 折算回时域 RMS。直流（0Hz）与工频/超声都不计入 → 等级条只反映
 * "像人声的声音"。频谱实现复用 selfcheck 的 powerSpectrum（同一 FFT）。
 *
 * @param {Float32Array|Int16Array} samples 一帧时域采样（建议 1024 点）
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false]
 * @returns {number} 0–1
 */
export function voiceBandRms(samples, sampleRate, isFloat = false) {
  if (!samples || samples.length === 0 || !(sampleRate > 0)) return 0;
  // powerSpectrum 以 Int16 域为输入口径（内部 /32768）；Float32 先换算
  const int16 = isFloat
    ? Int16Array.from(samples, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768))))
    : samples;
  const spec = powerSpectrum(int16, sampleRate);
  const [lo, hi] = MIC_VOICE_BAND_HZ;
  const band = bandEnergy(spec, lo, Math.min(hi, sampleRate / 2));
  // Parseval：Σ|X[k]|²(全谱) = n·Σx[i]²；powerSpectrum 只取正频率且未除 n，
  // 故带内均方 = 2·band / n²（×2 补负频率镜像）。再除以 Hann 窗均方 3/8
  // 补偿窗能量损失，使结果与无窗时域 RMS 同口径（白噪声/正弦均可对齐）。
  const n = int16.length;
  return Math.sqrt((2 * band) / (n * n) / 0.375);
}

/**
 * 过零率（次/秒，去直流后统计）。
 *
 * 用来区分"像人声的宽带信号"与"直流/极低频摆动"——后者能量可能很大
 * （无输入设备实测 −18 dBFS），但每秒只过零几十次。实现要点：
 *   1. 先减均值，否则直流偏置会让信号永远不过零（恒正 → 0 次）；
 *   2. 用峰值的 2% 作死区，避免零点附近的量化噪声反复翻转造成虚高。
 *
 * @param {Int16Array|Float32Array} samples 一帧时域采样
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false]
 * @returns {number} 每秒过零次数（0 表示无信号或纯直流）
 */
export function zeroCrossRate(samples, sampleRate, isFloat = false) {
  const n = samples?.length ?? 0;
  if (!n || !(sampleRate > 0)) return 0;
  const scale = isFloat ? 1 : 1 / 32768;

  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += samples[i] * scale;
  const mean = sum / n;

  let peak = 0;
  for (let i = 0; i < n; i += 1) {
    const a = Math.abs(samples[i] * scale - mean);
    if (a > peak) peak = a;
  }
  if (!(peak > 0)) return 0;

  const dead = peak * 0.02;
  let cross = 0;
  let prev = 0;
  for (let i = 0; i < n; i += 1) {
    const d = samples[i] * scale - mean;
    if (d > dead) {
      if (prev < 0) cross += 1;
      prev = 1;
    } else if (d < -dead) {
      if (prev > 0) cross += 1;
      prev = -1;
    }
  }
  return cross / (n / sampleRate);
}

/**
 * 麦克风检测的**统一电平口径**（会前等级条与会中指示共用）。
 *
 * 先判"像不像人声"（过零率），再算带内电平；不像人声的一律回落到量程底
 * （0 格）。两条判据合起来把"没有输入信号的设备"彻底排除：它的能量再大，
 * 过零率也不够，等级条一格都不会亮。
 *
 * @param {Int16Array|Float32Array} samples
 * @param {number} sampleRate
 * @param {boolean} [isFloat=false]
 * @returns {number} dBFS（非人声类信号返回 METER_MIN_DB）
 */
export function voiceLikeLevelDb(samples, sampleRate, isFloat = false) {
  if (zeroCrossRate(samples, sampleRate, isFloat) < MIC_VOICE_ZCR_MIN) return METER_MIN_DB;
  return rmsToDbfs(voiceBandRms(samples, sampleRate, isFloat));
}

/**
 * 虚拟音频设备识别（ToDesk / VB-Cable / VoiceMeeter 等远端/回环声卡）。
 * 这类设备不是物理麦克风：无人说话时也输出恒定信号，且频谱多为窄带，
 * 会被 §6.3 自检误报"疑似蓝牙"。界面须明确提示改选真实麦克风。
 * @param {string} label 设备 label
 * @returns {boolean}
 */
export function isVirtualAudioDevice(label) {
  return /virtual|todesk|vb-?audio|voicemeeter|cable\s*(input|output)|blackhole|soundflower|loopback|stereo\s*mix|立体声混音|what\s*u\s*hear/i
    .test(String(label ?? ''));
}

/**
 * 入会门控（会前设备检测页）——**只看两件事**：
 *   ① 麦克风：检测期间**收到过声音**（heardVoice）。收到就通过，不判蓝牙/
 *      不判窄带/不看频谱（用户决策：能收音即可，设备形态由采集侧另行保证）；
 *   ② 扬声器：用户亲耳确认听到测试音（等级条只能证明信号在送，不能证明听得到）。
 *
 * 为什么去掉此前的"窄带自检"：频谱判据在真实设备上反复误杀（低频漂移把
 * 占比稀释到 1e-7），而它对"能不能收到声音"这件事没有帮助；产品上只要求
 * 收得到声音就能入会。
 *
 * @param {Object} s
 * @param {boolean} s.heardVoice 检测期间收到过高于门限的电平
 * @param {boolean} s.speakerConfirmed 用户确认听到了扬声器测试音
 * @returns {{ok: boolean, reasons: string[]}}
 */
export function prejoinGate({ heardVoice, speakerConfirmed }) {
  const reasons = [];
  if (!heardVoice) reasons.push(t('麦克风未检测到声音：请对着麦克风说话，或更换麦克风后重新检测'));
  if (!speakerConfirmed) reasons.push(t('扬声器未确认：请点击"测试扬声器"，听到哔音后勾选确认；听不到请更换扬声器'));
  return { ok: reasons.length === 0, reasons };
}

/**
 * 构造 getUserMedia 音频约束：在契约约束（回声消除开、其余处理关）基础上叠加所选设备。
 *
 * deviceId 用 exact：ideal 会被浏览器与其余 ideal 约束一起打分，可能打开
 * 用户没选的设备（见 capture.js openMicStream）。设备拔出时的回退由
 * openMicStream 负责。
 *
 * @param {object} baseConstraints CAPTURE_CONSTRAINTS
 * @param {string|null} [deviceId]
 * @returns {object}
 */
export function micConstraintsWithDevice(baseConstraints, deviceId = null) {
  const audio = { ...baseConstraints };
  if (deviceId) audio.deviceId = { exact: deviceId };
  return { audio };
}

export { A };

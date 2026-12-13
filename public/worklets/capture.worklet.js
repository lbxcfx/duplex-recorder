// 由 scripts/gen-worklets.mjs 生成，勿手改；源码见各段标注的文件。
// ── src/client/capture/worklet-protocol.js ──
/**
 * AudioWorklet 与主线程之间的消息协议常量。
 *
 * 单独成文件的原因：`worklet.js` 跑在音频渲染线程，**不能**被 Node 单测导入；
 * 把协议常量抽出来后，主线程侧（`CaptureEngine`）与测试都能引用同一份定义，
 * 避免两端各写一份字符串而漂移。
 */

/** 主线程 → worklet。 */
const WORKLET_MSG = Object.freeze({
  SET_MUTED: 'set-muted',
  /** 硬上限模式：闭麦时仍推送数据（仅供媒体帧发布，本地不写；方案 §3.4.1） */
  SET_FORCE_CAPTURE: 'set-force-capture',
  RESET: 'reset',
  /**
   * 主线程 → worklet：把本地采样索引原点设为会话域位置（`sampleIndex`）。
   * 入会成功后才知道"本地第 0 个采样"在房间时间轴上的位置；worklet 在下一个
   * 量子起生效，并以 ORIGIN 回报生效索引（权威）。设定前产出的帧一律丢弃。
   */
  SET_ORIGIN: 'set-origin',
  /** worklet → 主线程：原点已生效（权威 sampleIndex） */
  ORIGIN: 'origin',
  /**
   * worklet → 主线程：输入有/无切换（设备拔出、轨道结束、蓝牙断开）。
   * 无输入期间 worklet 补零帧，保证 sampleIndex 与已产出采样严格一致。
   */
  INPUT_STATE: 'input-state',
  /**
   * 主线程 → worklet：音频时钟前跳 `samples`（上下文被挂起/中断期间渲染停止，
   * 本地索引落后于墙钟；恢复后跳过等长区间，使本地索引继续对齐房间时间轴）。
   */
  SKIP: 'skip',
  /** worklet → 主线程：前跳已生效（权威新索引） */
  SKIPPED: 'skipped',
  /** worklet → 主线程：音频量子已量化为 PCM16 */
  FRAME: 'frame',
  /** worklet → 主线程：闭麦/开麦边界（权威 audio_sample_index） */
  BOUNDARY: 'boundary',
});

/**
 * AudioWorklet 渲染量子长度（Web Audio 规范固定 128 帧）。
 * 采集链路不做重采样，故与采样率无关。
 */
const WORKLET_QUANTUM_SAMPLES = 128;

// ── src/client/capture/pcm.js ──
/**
 * Float32 → Int16 PCM16LE 转换。
 *
 * 采集链路要求**不做任何音频处理**（方案 §5.3：四项全关），因此这里只做
 * 量化与限幅，不做归一化、降噪、增益。
 */

/** Int16 上限（+1.0 对应值）。 */
const INT16_MAX = 32767;
/** Int16 下限（−1.0 对应值）。 */
const INT16_MIN = -32768;

/**
 * 把 Float32 采样量化为 Int16。
 *
 * 缩放系数取 32768（而非 32767），使 −1.0 恰好映射到 −32768；
 * 超出 [−1, 1] 的输入按饱和处理（削波），不做回绕。
 *
 * @param {Float32Array} input
 * @returns {Int16Array} 等长
 */
function float32ToInt16(input) {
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
function peakAbs(samples) {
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
function rms(samples) {
  if (samples.length === 0) return 0;
  let acc = 0;
  for (let i = 0; i < samples.length; i += 1) acc += samples[i] * samples[i];
  return Math.sqrt(acc / samples.length);
}

// ── src/client/capture/resample.js ──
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

class StreamResampler {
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
function hermite(xm1, x0, x1, x2, t) {
  const c0 = x0;
  const c1 = 0.5 * (x1 - xm1);
  const c2 = xm1 - 2.5 * x0 + 2 * x1 - 0.5 * x2;
  const c3 = 0.5 * (x2 - xm1) + 1.5 * (x0 - x1);
  return ((c3 * t + c2) * t + c1) * t + c0;
}

// ── src/client/capture/worklet.js ──
/**
 * AudioWorklet 采集处理器（跑在音频渲染线程）。
 *
 * 本文件在浏览器 `AudioWorkletGlobalScope` 中执行，**不能**被 Node 单测导入；
 * 其行为由 `tests/unit/test_client.mjs` 通过 `CaptureEngine` 的消息协议间接覆盖，
 * 并由 `worklet-protocol.js` 中的常量约束（两端共用）。
 *
 * 关键约束（方案 §3.2）：
 *   - `stopMicTrackOnMute: false`：闭麦不释放底层轨道，采样率恒定、开麦零延迟
 *   - `audio_sample_index` 是闭麦边界的**权威**来源；`click_mono_ms` 仅诊断用
 *   - 闭麦期间**只停止写数据**，音频时钟索引仍持续累加（分段索引必须连续）
 *
 * 稳健性：
 *   - **sampleIndex 只按实际产出的采样累加**：无输入（设备拔出/轨道结束）时补零帧
 *     并回报 INPUT_STATE，绝不出现"索引前进但没有数据"（否则分片拼接错位）。
 *   - 上下文采样率 ≠ 48k（Safari/Firefox 不按请求取值）时在此换算到 48k，
 *     下游分片/时间轴口径不变；48k 上下文直通，数据逐位原样。
 *   - `deferOrigin`：入会前即可启动采集验证设备，原点（会话域位置）由主线程
 *     在入会成功后经 SET_ORIGIN 指定；之前的数据丢弃。
 */



const TARGET_RATE = 48000;

class DuplexCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const po = options?.processorOptions ?? {};
    this.muted = false;
    /** 硬上限模式：闭麦时仍推送数据（仅供媒体帧，本地不写） */
    this.forceCapture = false;
    /** 本地原始域采样索引：仅按已产出的 48k 采样累加，闭麦期间也累加 */
    this.sampleIndex = 0;
    /** 原点是否已设定（deferOrigin=false 时从 0 开始） */
    this.originSet = po.deferOrigin !== true;
    /** 上一量子是否有输入 */
    this.inputPresent = true;
    // globalThis.sampleRate = 上下文实际采样率
    this.resampler = sampleRate === TARGET_RATE ? null : new StreamResampler(sampleRate, TARGET_RATE);

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === WORKLET_MSG.SET_MUTED) {
        const next = msg.muted === true;
        if (next === this.muted) return;
        this.muted = next;
        // 边界以 worklet 回报的 audio_sample_index 为权威
        this.port.postMessage({
          type: WORKLET_MSG.BOUNDARY,
          muted: next,
          sampleIndex: this.sampleIndex,
        });
      } else if (msg.type === WORKLET_MSG.SET_FORCE_CAPTURE) {
        this.forceCapture = msg.force === true;
      } else if (msg.type === WORKLET_MSG.RESET) {
        this.sampleIndex = 0;
      } else if (msg.type === WORKLET_MSG.SKIP) {
        if (!this.originSet) return;
        const n = Number(msg.samples);
        if (Number.isInteger(n) && n > 0) this.sampleIndex += n;
        this.port.postMessage({
          type: WORKLET_MSG.SKIPPED, sampleIndex: this.sampleIndex, muted: this.muted,
        });
      } else if (msg.type === WORKLET_MSG.SET_ORIGIN) {
        if (this.originSet) return;   // 原点只设一次
        const idx = Number(msg.sampleIndex);
        this.sampleIndex = Number.isInteger(idx) && idx >= 0 ? idx : 0;
        this.originSet = true;
        this.port.postMessage({
          type: WORKLET_MSG.ORIGIN, sampleIndex: this.sampleIndex, muted: this.muted,
        });
      }
    };
  }

  /**
   * @param {Float32Array[][]} inputs
   * @returns {boolean} 返回 true 以保持处理器存活
   */
  process(inputs) {
    const channel = inputs[0]?.[0];
    const present = !!channel && channel.length > 0;
    if (present !== this.inputPresent) {
      this.inputPresent = present;
      if (this.originSet) {
        this.port.postMessage({
          type: WORKLET_MSG.INPUT_STATE, present, sampleIndex: this.sampleIndex,
        });
      }
    }
    if (!this.originSet) return true;   // 原点未定：数据丢弃，索引不动

    // 无输入 → 补零（保持音频时钟与采样一一对应）
    let input = present ? channel : new Float32Array(WORKLET_QUANTUM_SAMPLES);
    if (this.resampler) input = this.resampler.process(input);
    if (input.length === 0) return true;

    // 三种状态（方案 §3.2 / §3.4.1）：
    //   开麦            → 推送真实音频
    //   闭麦            → 推送全零量子并标 silent（主线程据此不上行整帧闭麦的媒体帧）
    //   硬上限 forceCapture → 本地停写但实时通话继续，推送真实音频（参考轨热备兜底）
    const pcm = (!this.muted || this.forceCapture)
      ? float32ToInt16(input)
      : new Int16Array(input.length);
    // 长度必须在 postMessage 之前取：转移（transfer）后 pcm.buffer 被分离，pcm.length 变为 0，
    // 采样索引将永远停在原点（真浏览器 E2E 发现；单测的 postMessage 桩不分离缓冲）
    const n = pcm.length;
    // silent：本量子是闭麦静音（全零且非硬上限兜底）。主线程据此**不上行**整帧闭麦
    // 的媒体帧（节约带宽与参考轨存储），服务端按 muted_frames 把该区间记为数字静音。
    const silent = this.muted && !this.forceCapture;
    this.port.postMessage(
      { type: WORKLET_MSG.FRAME, samples: pcm, startSampleIndex: this.sampleIndex, silent },
      [pcm.buffer],
    );
    this.sampleIndex += n;
    return true;
  }
}

registerProcessor('duplex-capture', DuplexCaptureProcessor);

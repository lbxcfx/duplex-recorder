// 由 scripts/gen-worklets.mjs 生成，勿手改；源码见各段标注的文件。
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

// ── src/client/playback/jitter.js ──
/**
 * 会中实时收听：下行帧解析 + 每源抖动缓冲 + 混音（纯逻辑，worklet 与单测共用）。
 *
 * 下行线协议（服务端 → 真人成员，WS 二进制消息）：
 *   [u8 version=1][u8 idLen][idLen 字节 源 identity UTF-8][u32 LE seq][Int16 LE PCM × 320]
 *   = 20ms @16kHz 单声道。
 *
 * 播放链路与采集链路**完全隔离**（独立 AudioContext），不影响 48k 采集契约；
 * 采集开启了浏览器回声消除：外放可用，佩戴耳机效果最佳（界面推荐提示）。
 * 本模块是 WebRTC 收听不可用时的**备用通道**（见 src/client/net/rtc-listen.js）。
 */

const DOWNLINK = Object.freeze({
  VERSION: 1,
  RATE: 16000,
  FRAME_SAMPLES: 320,
  FRAME_MS: 20,
});

const JITTER = Object.freeze({
  /** 起播/重缓冲的最小目标深度：3 帧 = 60ms（网络平稳时的延迟下限） */
  TARGET_FRAMES: 3,
  /** 自适应目标深度上限：25 帧 = 500ms（跨境 TCP 重传抖动可达数百毫秒） */
  MAX_TARGET_FRAMES: 25,
  /** 积压硬上限：超过 目标 + 此值 才丢最旧帧（原 200ms 硬丢 → 卡顿后的整段话被扔掉） */
  MAX_FRAMES: 50,
  /** 抖动统计窗口（帧）：最近 3s 的到达延迟 */
  JITTER_WINDOW_FRAMES: 150,
  /** 积压超过 目标 + 此值 时开始追赶（跳过静音帧 / 略微加速） */
  CATCHUP_SLACK_FRAMES: 3,
  /** 追赶时的播放速率（+5%：人耳几乎察觉不到） */
  CATCHUP_RATE: 1.05,
  /** 低于此 RMS 视为静音帧，积压时可直接跳过（无可闻代价） */
  SILENCE_RMS: 0.003,
  /** 丢包隐藏：最多重复上一帧的次数（每次衰减一半），之后输出静音 */
  PLC_MAX_REPEAT: 3,
  /** seq 跳变超过此帧数视为发送端重启，重置缓冲 */
  RESET_GAP_FRAMES: 250,
  /** 源静默超过此时长移除 */
  IDLE_MS: 3000,
});

/**
 * 解析下行二进制帧。
 * @param {ArrayBuffer} buf
 * @returns {{sourceId: string, seq: number, pcm: Int16Array}|null} 格式非法返回 null
 */
function parseDownlinkFrame(buf) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength < 2) return null;
  const view = new DataView(buf);
  if (view.getUint8(0) !== DOWNLINK.VERSION) return null;
  const idLen = view.getUint8(1);
  const headerLen = 2 + idLen + 4;
  if (idLen === 0 || buf.byteLength !== headerLen + DOWNLINK.FRAME_SAMPLES * 2) return null;
  const sourceId = new TextDecoder().decode(new Uint8Array(buf, 2, idLen));
  const seq = view.getUint32(2 + idLen, true);
  const pcm = new Int16Array(DOWNLINK.FRAME_SAMPLES);
  for (let i = 0; i < pcm.length; i += 1) pcm[i] = view.getInt16(headerLen + i * 2, true);
  return { sourceId, seq, pcm };
}

/**
 * 构造下行帧（单测与服务端对拍用）。
 * @param {string} sourceId
 * @param {number} seq
 * @param {Int16Array} pcm
 * @returns {ArrayBuffer}
 */
function encodeDownlinkFrame(sourceId, seq, pcm) {
  const id = new TextEncoder().encode(sourceId);
  const buf = new ArrayBuffer(2 + id.length + 4 + pcm.length * 2);
  const view = new DataView(buf);
  view.setUint8(0, DOWNLINK.VERSION);
  view.setUint8(1, id.length);
  new Uint8Array(buf, 2, id.length).set(id);
  view.setUint32(2 + id.length, seq >>> 0, true);
  for (let i = 0; i < pcm.length; i += 1) view.setInt16(2 + id.length + 4 + i * 2, pcm[i], true);
  return buf;
}

/**
 * 单源自适应抖动缓冲（16k 域，按 seq 排序出帧）。
 *
 * WS 走 TCP：跨境链路丢包会触发重传，帧以"停顿数百毫秒 → 一次涌入"的形态到达。
 * 旧实现固定 60ms 起播 + 积压 200ms 即丢帧，表现为"断断续续 + 丢字"。本实现：
 *   1. 目标深度按最近 3s 的到达抖动自适应（p95 − 最小延迟），60–500ms；欠载时立即加深；
 *   2. 缺帧/欠载用上一帧衰减重复做丢包隐藏，不再硬切静音；
 *   3. 积压时优先跳过静音帧，其次 +5% 速率追赶；只有超过硬上限才丢最旧帧。
 */
class JitterBuffer {
  constructor({
    frameSamples = DOWNLINK.FRAME_SAMPLES,
    targetFrames = JITTER.TARGET_FRAMES,
    maxTargetFrames = JITTER.MAX_TARGET_FRAMES,
    maxFrames = JITTER.MAX_FRAMES,
    frameMs = DOWNLINK.FRAME_MS,
  } = {}) {
    this._n = frameSamples;
    this._minTarget = targetFrames;
    this._maxTarget = Math.max(targetFrames, maxTargetFrames);
    this._target = targetFrames;
    this._max = maxFrames;
    this._frameMs = frameMs;
    /** @type {Map<number, Float32Array>} */
    this._frames = new Map();
    /** @type {number|null} 下一个要播放的 seq */
    this._nextSeq = null;
    this._playing = false;
    /** @type {Float32Array|null} */
    this._cur = null;
    this._pos = 0;
    /** 丢包隐藏：上一帧与已连续重复次数 */
    this._last = null;
    this._plcRun = 0;
    /** 到达延迟样本（ms，arrival − seq×帧长），环形窗口 */
    this._delays = [];
    this._pushesSinceAdapt = 0;
    this.stats = {
      late: 0, dup: 0, dropped: 0, concealed: 0, underruns: 0, resets: 0, skippedSilence: 0,
    };
  }

  /** @returns {number} 缓冲中的帧数 */
  get bufferedFrames() {
    return this._frames.size;
  }

  /** @returns {boolean} */
  get playing() {
    return this._playing;
  }

  /** @returns {number} 当前目标深度（帧） */
  get targetFrames() {
    return this._target;
  }

  /** @returns {number} 播放速率系数：积压时 >1 追赶，否则 1 */
  get rate() {
    return this._playing && this._frames.size > this._target + JITTER.CATCHUP_SLACK_FRAMES
      ? JITTER.CATCHUP_RATE : 1;
  }

  /**
   * @param {number} seq
   * @param {Int16Array} pcm
   * @param {number|null} [nowMs] 到达时刻（用于抖动统计；省略则不自适应）
   */
  push(seq, pcm, nowMs = null) {
    if (this._nextSeq !== null) {
      const d = seq - this._nextSeq;
      if (d < -JITTER.RESET_GAP_FRAMES || d > JITTER.RESET_GAP_FRAMES) {
        this._reset();
        this.stats.resets += 1;
      } else if (d < 0 && (this._playing || this._cur)) {
        this.stats.late += 1;   // 已播过的位置：迟到帧丢弃
        return;
      }
    }
    if (this._frames.has(seq)) {
      this.stats.dup += 1;
      return;
    }
    if (nowMs !== null && Number.isFinite(nowMs)) this._observe(seq, nowMs);
    const f = new Float32Array(this._n);
    for (let i = 0; i < this._n; i += 1) f[i] = (pcm[i] ?? 0) / 32768;
    this._frames.set(seq, f);
    if (this._nextSeq === null || (!this._playing && !this._cur && seq < this._nextSeq)) {
      this._nextSeq = seq;
    }
    // 硬上限：积压远超目标（长时间断流后一次涌入）→ 丢最旧帧，追回到目标深度
    if (this._frames.size > this._target + this._max) {
      const keys = [...this._frames.keys()].sort((a, b) => a - b);
      const excess = this._frames.size - this._target;
      for (let i = 0; i < excess; i += 1) {
        this._frames.delete(keys[i]);
        this.stats.dropped += 1;
      }
      this._nextSeq = keys[excess];
      this._cur = null;
      this._pos = 0;
    }
  }

  /** 记录到达延迟，并每 25 帧重算一次目标深度。 */
  _observe(seq, nowMs) {
    this._delays.push(nowMs - seq * this._frameMs);
    if (this._delays.length > JITTER.JITTER_WINDOW_FRAMES) this._delays.shift();
    this._pushesSinceAdapt += 1;
    if (this._pushesSinceAdapt < 25 || this._delays.length < 25) return;
    this._pushesSinceAdapt = 0;
    const sorted = [...this._delays].sort((a, b) => a - b);
    const jitterMs = sorted[Math.floor(sorted.length * 0.95)] - sorted[0];
    const want = Math.ceil((jitterMs + this._frameMs) / this._frameMs);
    // 加深立即生效；变浅每次最多 1 帧（慢释放，避免来回抖）
    const next = want > this._target ? want : Math.max(want, this._target - 1);
    this._target = Math.min(this._maxTarget, Math.max(this._minTarget, next));
  }

  _reset() {
    this._frames.clear();
    this._nextSeq = null;
    this._playing = false;
    this._cur = null;
    this._pos = 0;
    this._last = null;
    this._plcRun = 0;
  }

  /** 丢包隐藏帧：上一帧按 0.5^k 衰减重复，超过上限输出静音。 */
  _concealFrame() {
    this._plcRun += 1;
    if (!this._last || this._plcRun > JITTER.PLC_MAX_REPEAT) return new Float32Array(this._n);
    const g = 0.5 ** this._plcRun;
    const f = new Float32Array(this._n);
    for (let i = 0; i < this._n; i += 1) f[i] = this._last[i] * g;
    return f;
  }

  /** @param {Float32Array} f */
  static _rms(f) {
    let acc = 0;
    for (let i = 0; i < f.length; i += 1) acc += f[i] * f[i];
    return Math.sqrt(acc / f.length);
  }

  /** @returns {number} 下一个 16k 采样（[-1,1]；无数据时 0） */
  nextSample() {
    if (!this._cur) {
      if (!this._playing) {
        if (this._frames.size < this._target) return 0;
        this._playing = true;
      }
      if (this._frames.size === 0) {
        // 欠载：说明目标深度不够 → 立即加深 2 帧；先用隐藏帧平滑过渡，再重新缓冲
        this.stats.underruns += 1;
        this._target = Math.min(this._maxTarget, this._target + 2);
        this._playing = false;
        if (this._last && this._plcRun < JITTER.PLC_MAX_REPEAT) {
          this._cur = this._concealFrame();
          this._pos = 0;
        } else {
          return 0;
        }
      } else {
        let f = this._frames.get(this._nextSeq);
        // 积压时跳过静音帧追赶（无可闻代价）
        while (f && this._frames.size > this._target + JITTER.CATCHUP_SLACK_FRAMES
          && JitterBuffer._rms(f) < JITTER.SILENCE_RMS && this._frames.has(this._nextSeq + 1)) {
          this._frames.delete(this._nextSeq);
          this.stats.skippedSilence += 1;
          this._nextSeq += 1;
          f = this._frames.get(this._nextSeq);
        }
        if (f) {
          this._frames.delete(this._nextSeq);
          this._cur = f;
          this._last = f;
          this._plcRun = 0;
        } else {
          // 中间丢帧但后续帧已到：丢包隐藏补一帧，不卡住后续
          this._cur = this._concealFrame();
          this.stats.concealed += 1;
        }
        this._nextSeq += 1;
        this._pos = 0;
      }
    }
    const v = this._cur[this._pos];
    this._pos += 1;
    if (this._pos >= this._n) this._cur = null;
    return v;
  }
}

/**
 * 多源混音 + 16k → 输出采样率（Hermite 插值，仅用于监听）。
 */
class PlaybackMixer {
  /**
   * @param {{outRate: number, inRate?: number, idleMs?: number}} o
   */
  constructor({ outRate, inRate = DOWNLINK.RATE, idleMs = JITTER.IDLE_MS }) {
    this._step = inRate / outRate;
    this._idleMs = idleMs;
    /** @type {Map<string, {jb: JitterBuffer, h: Float32Array, frac: number, lastMs: number}>} */
    this._sources = new Map();
  }

  /** @returns {string[]} */
  get sources() {
    return [...this._sources.keys()];
  }

  /** @param {string} id */
  source(id) {
    return this._sources.get(id)?.jb ?? null;
  }

  /**
   * @param {string} sourceId
   * @param {number} seq
   * @param {Int16Array} pcm
   * @param {number} nowMs
   */
  push(sourceId, seq, pcm, nowMs) {
    let s = this._sources.get(sourceId);
    if (!s) {
      s = { jb: new JitterBuffer(), h: new Float32Array(4), frac: 0, lastMs: nowMs };
      this._sources.set(sourceId, s);
    }
    s.lastMs = nowMs;
    s.jb.push(seq, pcm, nowMs);
  }

  /**
   * 渲染一段输出（累加所有源并限幅）。
   * @param {Float32Array} out
   * @param {number} nowMs
   */
  render(out, nowMs) {
    out.fill(0);
    for (const [id, s] of this._sources) {
      if (nowMs - s.lastMs > this._idleMs && s.jb.bufferedFrames === 0) {
        this._sources.delete(id);
        continue;
      }
      const h = s.h;
      const step = this._step * s.jb.rate;   // 积压时略微加速追赶
      for (let i = 0; i < out.length; i += 1) {
        while (s.frac >= 1) {
          h[0] = h[1]; h[1] = h[2]; h[2] = h[3]; h[3] = s.jb.nextSample();
          s.frac -= 1;
        }
        out[i] += hermite(h[0], h[1], h[2], h[3], s.frac);
        s.frac += step;
      }
    }
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] > 1) out[i] = 1;
      else if (out[i] < -1) out[i] = -1;
    }
  }
}

// ── src/client/playback/playback-worklet.js ──
/**
 * 会中收听播放处理器（AudioWorkletGlobalScope）。
 *
 * 主线程把已解析的下行帧 {sourceId, seq, pcm} 投递进来；本处理器按源做抖动缓冲、
 * 混音并换算到上下文采样率输出。只用于监听，与采集链路（独立上下文）完全隔离。
 */

class DuplexPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mixer = new PlaybackMixer({ outRate: sampleRate });
    this.enabled = true;
    /** 诊断统计：收到帧数、非静音输出量子数（E2E 据此断言"确实听到了对方"） */
    this.framesIn = 0;
    this.audibleQuanta = 0;
    this.port.onmessage = (event) => {
      const m = event.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'frame' && this.enabled) {
        this.framesIn += 1;
        this.mixer.push(m.sourceId, m.seq, m.pcm, currentTime * 1000);
      } else if (m.type === 'stats') {
        const jitter = {};
        for (const id of this.mixer.sources) jitter[id] = { ...this.mixer.source(id).stats };
        this.port.postMessage({
          type: 'stats', framesIn: this.framesIn, audibleQuanta: this.audibleQuanta, sources: jitter,
        });
      } else if (m.type === 'enable') {
        this.enabled = m.enabled === true;
        if (!this.enabled) this.mixer = new PlaybackMixer({ outRate: sampleRate });
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    this.mixer.render(out, currentTime * 1000);
    let peak = 0;
    for (let i = 0; i < out.length; i += 1) peak = Math.max(peak, Math.abs(out[i]));
    if (peak > 1e-3) this.audibleQuanta += 1;
    for (let c = 1; c < outputs[0].length; c += 1) outputs[0][c].set(out);
    return true;
  }
}

registerProcessor('duplex-playback', DuplexPlaybackProcessor);

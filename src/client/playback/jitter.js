/**
 * 会中实时收听：下行帧解析 + 每源抖动缓冲 + 混音（纯逻辑，worklet 与单测共用）。
 *
 * 下行线协议（服务端 → 真人成员，WS 二进制消息）：
 *   [u8 version=1][u8 idLen][idLen 字节 源 identity UTF-8][u32 LE seq][Int16 LE PCM × 320]
 *   = 20ms @16kHz 单声道。
 *
 * 播放链路与采集链路**完全隔离**（独立 AudioContext），不影响 48k 采集契约；
 * 由于采集关闭了回声消除，收听必须佩戴耳机（界面强提示）。
 */
import { hermite } from '../capture/resample.js';

export const DOWNLINK = Object.freeze({
  VERSION: 1,
  RATE: 16000,
  FRAME_SAMPLES: 320,
  FRAME_MS: 20,
});

export const JITTER = Object.freeze({
  /** 起播/重缓冲目标：3 帧 = 60ms */
  TARGET_FRAMES: 3,
  /** 积压超过 10 帧（200ms）→ 丢最旧帧追回到目标延迟 */
  MAX_FRAMES: 10,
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
export function parseDownlinkFrame(buf) {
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
export function encodeDownlinkFrame(sourceId, seq, pcm) {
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
 * 单源抖动缓冲（16k 域，按 seq 排序出帧）。
 */
export class JitterBuffer {
  constructor({
    frameSamples = DOWNLINK.FRAME_SAMPLES,
    targetFrames = JITTER.TARGET_FRAMES,
    maxFrames = JITTER.MAX_FRAMES,
  } = {}) {
    this._n = frameSamples;
    this._target = targetFrames;
    this._max = maxFrames;
    /** @type {Map<number, Float32Array>} */
    this._frames = new Map();
    /** @type {number|null} 下一个要播放的 seq */
    this._nextSeq = null;
    this._playing = false;
    /** @type {Float32Array|null} */
    this._cur = null;
    this._pos = 0;
    this.stats = { late: 0, dup: 0, dropped: 0, concealed: 0, underruns: 0, resets: 0 };
  }

  /** @returns {number} 缓冲中的帧数 */
  get bufferedFrames() {
    return this._frames.size;
  }

  /** @returns {boolean} */
  get playing() {
    return this._playing;
  }

  /**
   * @param {number} seq
   * @param {Int16Array} pcm
   */
  push(seq, pcm) {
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
    const f = new Float32Array(this._n);
    for (let i = 0; i < this._n; i += 1) f[i] = (pcm[i] ?? 0) / 32768;
    this._frames.set(seq, f);
    if (this._nextSeq === null || (!this._playing && !this._cur && seq < this._nextSeq)) {
      this._nextSeq = seq;
    }
    // 积压过多（网络突发/时钟漂移）→ 丢最旧帧，追回到目标延迟
    if (this._frames.size > this._max) {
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

  _reset() {
    this._frames.clear();
    this._nextSeq = null;
    this._playing = false;
    this._cur = null;
    this._pos = 0;
  }

  /** @returns {number} 下一个 16k 采样（[-1,1]；无数据时 0） */
  nextSample() {
    if (!this._cur) {
      if (!this._playing) {
        if (this._frames.size < this._target) return 0;
        this._playing = true;
      }
      if (this._frames.size === 0) {
        // 欠载：停播并重新缓冲到目标深度
        this._playing = false;
        this.stats.underruns += 1;
        return 0;
      }
      const f = this._frames.get(this._nextSeq);
      if (f) {
        this._frames.delete(this._nextSeq);
        this._cur = f;
      } else {
        // 中间丢帧但后续帧已到：以静音补一帧，不卡住后续
        this._cur = new Float32Array(this._n);
        this.stats.concealed += 1;
      }
      this._nextSeq += 1;
      this._pos = 0;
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
export class PlaybackMixer {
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
    s.jb.push(seq, pcm);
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
      for (let i = 0; i < out.length; i += 1) {
        while (s.frac >= 1) {
          h[0] = h[1]; h[1] = h[2]; h[2] = h[3]; h[3] = s.jb.nextSample();
          s.frac -= 1;
        }
        out[i] += hermite(h[0], h[1], h[2], h[3], s.frac);
        s.frac += this._step;
      }
    }
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] > 1) out[i] = 1;
      else if (out[i] < -1) out[i] = -1;
    }
  }
}

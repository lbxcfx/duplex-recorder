/**
 * M9 分块组装与缓冲。
 *
 * 方案 §3.4.1：
 *   - 30s/块 = CHUNK.SAMPLES_RAW（1,440,000 采样 @48k = 2.88MB）
 *   - 上传确认即删 → 正常网络常驻 < IDB_SOFT_CAP_MB
 *   - 硬上限 IDB_HARD_CAP_MB：超过即停止本地录制并触发 onOverflow
 *
 * 职责划分：
 *   - `ChunkAssembler`：把采集量子拼成 30s 块（纯内存，无 IO，可单测）
 *   - `ChunkBuffer`：把已封口的块持久化，并统计占用字节（依赖 ChunkStore）
 */
import { A, BUFFER, CHUNK } from '../../../contracts/index.js';
import { md5Hex } from './md5.js';
import { chunkKey } from './store.js';

/**
 * @typedef {Object} SealedChunk
 * @property {number} segmentId
 * @property {number} chunkIndex
 * @property {number} firstSampleIndex 本地原始域采样索引
 * @property {number} sampleRate
 * @property {Int16Array} samples
 * @property {string} md5
 * @property {number} byteLength
 */

export class ChunkAssembler {
  /**
   * @param {Object} [opts]
   * @param {number} [opts.chunkSamples] 单块采样点数，默认取契约值
   * @param {number} [opts.sampleRate] 实际采集采样率（方案 §5.2 B1：上报实测值，
   *   Safari 可能忽略 AudioContext 指定采样率；默认契约值 48k）
   */
  constructor({ chunkSamples = CHUNK.SAMPLES_RAW, sampleRate = A.RAW_SAMPLE_RATE } = {}) {
    if (!Number.isInteger(chunkSamples) || chunkSamples <= 0) {
      throw new Error(`chunkSamples 必须为正整数：${chunkSamples}`);
    }
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
      throw new Error(`sampleRate 必须为正整数：${sampleRate}`);
    }
    this._chunkSamples = chunkSamples;
    this._sampleRate = sampleRate;
    /** @type {Map<number, {buf: Int16Array, len: number, firstSampleIndex: number, chunkIndex: number}>} */
    this._open = new Map();
  }

  /** @returns {number} 尚未封口的采样点数合计 */
  get bufferedSamples() {
    let n = 0;
    for (const s of this._open.values()) n += s.len;
    return n;
  }

  /**
   * 追加一段开麦数据。
   *
   * @param {number} segmentId
   * @param {Int16Array} samples
   * @param {number} startSampleIndex 该段首采样在本地原始域的索引
   * @returns {SealedChunk[]} 本次调用中新封口的块
   */
  push(segmentId, samples, startSampleIndex) {
    if (!Number.isInteger(segmentId) || segmentId < 1) {
      throw new Error(`segmentId 必须为正整数：${segmentId}`);
    }
    if (!(samples instanceof Int16Array) || samples.length === 0) {
      throw new Error('samples 必须为非空 Int16Array');
    }
    if (!Number.isInteger(startSampleIndex) || startSampleIndex < 0) {
      throw new Error(`startSampleIndex 必须为非负整数：${startSampleIndex}`);
    }

    let st = this._open.get(segmentId);
    if (!st) {
      st = {
        buf: new Int16Array(this._chunkSamples),
        len: 0,
        firstSampleIndex: startSampleIndex,
        chunkIndex: 0,
      };
      this._open.set(segmentId, st);
    }

    /** @type {SealedChunk[]} */
    const sealed = [];
    let offset = 0;
    while (offset < samples.length) {
      const n = Math.min(this._chunkSamples - st.len, samples.length - offset);
      st.buf.set(samples.subarray(offset, offset + n), st.len);
      st.len += n;
      offset += n;
      if (st.len === this._chunkSamples) {
        sealed.push(this._seal(segmentId, st));
        st.chunkIndex += 1;
        st.len = 0;
        st.firstSampleIndex = startSampleIndex + offset;
      }
    }
    return sealed;
  }

  /**
   * 分段结束（闭麦/离场/停止）：封口未满的尾块。
   * @param {number} segmentId
   * @returns {SealedChunk|null}
   */
  flush(segmentId) {
    const st = this._open.get(segmentId);
    if (!st) return null;
    this._open.delete(segmentId);
    if (st.len === 0) return null;
    const out = this._seal(segmentId, st);
    st.chunkIndex += 1;
    return out;
  }

  /**
   * 封口全部未完结分段。
   * @returns {SealedChunk[]}
   */
  flushAll() {
    /** @type {SealedChunk[]} */
    const out = [];
    for (const segmentId of [...this._open.keys()]) {
      const c = this.flush(segmentId);
      if (c) out.push(c);
    }
    return out;
  }

  /**
   * @param {number} segmentId
   * @param {{buf: Int16Array, len: number, firstSampleIndex: number, chunkIndex: number}} st
   * @returns {SealedChunk}
   */
  _seal(segmentId, st) {
    const samples = st.buf.slice(0, st.len);
    return {
      segmentId,
      chunkIndex: st.chunkIndex,
      firstSampleIndex: st.firstSampleIndex,
      sampleRate: this._sampleRate,
      samples,
      md5: md5Hex(samples),
      byteLength: samples.byteLength,
    };
  }
}

export class ChunkBuffer {
  /**
   * @param {Object} deps
   * @param {import('./store.js').ChunkStore} deps.store
   * @param {(reason: string, bytes: number) => void} [deps.onOverflow]
   */
  constructor({ store, onOverflow = () => {} }) {
    this._store = store;
    this._onOverflow = onOverflow;
    this._overflowed = false;
  }

  /** @returns {boolean} 是否已触发硬上限 */
  get overflowed() {
    return this._overflowed;
  }

  /**
   * 持久化一个已封口的块。
   *
   * @param {SealedChunk} chunk
   * @returns {Promise<{stored: boolean, sizeBytes: number}>}
   * @throws {Error} 超过硬上限时抛错（调用方须停止本地录制）
   */
  async put(chunk) {
    await this._store.put(chunkKey(chunk.segmentId, chunk.chunkIndex), {
      segmentId: chunk.segmentId,
      chunkIndex: chunk.chunkIndex,
      firstSampleIndex: chunk.firstSampleIndex,
      sampleRate: chunk.sampleRate,
      samples: chunk.samples,
      md5: chunk.md5,
    });
    const sizeBytes = await this._store.sizeBytes();
    const hardCap = BUFFER.IDB_HARD_CAP_MB * 1024 * 1024;
    if (sizeBytes > hardCap && !this._overflowed) {
      this._overflowed = true;
      this._onOverflow('idb_hard_cap', sizeBytes);
      throw new Error(
        `本地缓冲 ${sizeBytes} 字节超过硬上限 ${hardCap}（方案 §3.4.1），停止本地录制`,
      );
    }
    return { stored: true, sizeBytes };
  }

  /**
   * 待上传的块（按 segmentId、chunkIndex 升序）。
   * @returns {Promise<SealedChunk[]>}
   */
  async pending() {
    const keys = await this._store.keys();
    /** @type {SealedChunk[]} */
    const out = [];
    for (const k of keys) {
      const v = await this._store.get(k);
      if (!v) continue;
      out.push({
        segmentId: v.segmentId,
        chunkIndex: v.chunkIndex,
        firstSampleIndex: v.firstSampleIndex,
        sampleRate: v.sampleRate,
        samples: v.samples,
        md5: v.md5,
        byteLength: v.samples.byteLength,
      });
    }
    out.sort((a, b) => (a.segmentId - b.segmentId) || (a.chunkIndex - b.chunkIndex));
    return out;
  }

  /**
   * 上传确认后删除。
   * @param {number} segmentId
   * @param {number} chunkIndex
   */
  async ack(segmentId, chunkIndex) {
    await this._store.delete(chunkKey(segmentId, chunkIndex));
  }

  /** @returns {Promise<number>} */
  async sizeBytes() {
    return this._store.sizeBytes();
  }

  /**
   * 是否已超过软上限（诊断/告警用，不阻断）。
   * @returns {Promise<boolean>}
   */
  async overSoftCap() {
    return (await this._store.sizeBytes()) > BUFFER.IDB_SOFT_CAP_MB * 1024 * 1024;
  }
}

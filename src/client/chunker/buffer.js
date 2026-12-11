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
   * 在录分片的检查点副本（不改变组装状态）。崩溃/刷新时内存里未满 30s 的数据会丢，
   * 定期把它作为"部分分片"落盘，续传时当作该段的尾块上传，丢失窗口降到检查点间隔。
   * @returns {Array<SealedChunk & {partial: true}>}
   */
  peekOpen() {
    const out = [];
    for (const [segmentId, st] of this._open) {
      if (st.len === 0) continue;
      out.push({ ...this._seal(segmentId, st), partial: true });
    }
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

/** 超过本地缓冲硬上限（方案 §3.4.1）：调用方须停止本地录制。 */
export class BufferOverflowError extends Error {
  /** @param {string} message @param {number} bytes */
  constructor(message, bytes) {
    super(message);
    this.name = 'BufferOverflowError';
    this.bytes = bytes;
  }
}

/**
 * 分片缓冲：持久化 + 占用统计 + 写入失败兜底。
 *
 * 稳健性设计（审查 M5/M6）：
 *   - **占用 O(1) 计数**：只在首次使用时读一次描述符（不含 PCM），之后增量维护；
 *     不再每次 put 都 getAll 全量 PCM。
 *   - **枚举不读 PCM**：`pendingDescriptors()` 只返回描述符，上传时 `load()` 按需读取。
 *   - **写入失败 ≠ 溢出**：IndexedDB 写失败（配额、隐私模式、瞬时错误）时分片暂存内存
 *     并定时重试持久化；内存中的分片同样可被上传。只有总占用超过硬上限才触发溢出。
 *   - **可持久性账本**：记录每个分段从首块起连续"已落盘或已上传"的末端，
 *     供元数据快照只声明崩溃后仍可恢复的数据（`durableEnd`）。
 */
export class ChunkBuffer {
  /**
   * @param {Object} deps
   * @param {import('./store.js').ChunkStore} deps.store
   * @param {(reason: string, bytes: number) => void} [deps.onOverflow]
   * @param {(err: Error, chunk: object) => void} [deps.onStoreError] 持久化失败（已转内存暂存）
   * @param {number} [deps.retryDelayMs] 内存暂存分片的重试落盘间隔
   * @param {(fn: Function, ms: number) => any} [deps.setTimer]
   */
  constructor({
    store, onOverflow = () => {}, onStoreError = () => {},
    retryDelayMs = 3000, setTimer = (fn, ms) => setTimeout(fn, ms),
    includePartial = false,
  }) {
    /** 续传模式：检查点（部分分片）也作为待传分片 */
    this._includePartial = includePartial;
    /** @type {Set<string>} 已交付过正式（封口）分片的 key：检查点不得再覆盖 */
    this._sealed = new Set();
    this._store = store;
    this._onOverflow = onOverflow;
    this._onStoreError = onStoreError;
    this._retryDelayMs = retryDelayMs;
    this._setTimer = setTimer;
    this._overflowed = false;
    /** @type {Map<string, number>|null} key → 字节数（含内存暂存） */
    this._sizes = null;
    this._total = 0;
    /** @type {Map<string, object>} 持久化失败、暂存内存的分片 */
    this._mem = new Map();
    this._retryTimer = null;
    /** @type {Map<number, Map<number, {first: number, count: number}>>} 可恢复账本 */
    this._durable = new Map();
  }

  /** @returns {boolean} 是否已触发硬上限 */
  get overflowed() {
    return this._overflowed;
  }

  /** @returns {number} 暂存内存（未落盘）的分片数 */
  get memoryOnlyCount() {
    return this._mem.size;
  }

  async _ensureSizes() {
    if (this._sizes) return;
    const sizes = new Map();
    try {
      for (const d of await this._listStore()) sizes.set(d.key, d.byteLength ?? 0);
    } catch {
      // 存储不可读：从空账开始（写入失败会走内存暂存）
    }
    if (this._sizes) return;   // 并发调用已初始化
    this._sizes = sizes;
    this._total = 0;
    for (const n of sizes.values()) this._total += n;
  }

  /** @returns {Promise<Array<object>>} 存储中的描述符（兼容无 list() 的旧实现） */
  async _listStore() {
    if (typeof this._store.list === 'function') return this._store.list();
    const out = [];
    for (const k of await this._store.keys()) {
      const v = await this._store.get(k);
      if (v) out.push({ key: k, ...describe(v) });
    }
    return out;
  }

  _markDurable(chunk) {
    if (!this._durable.has(chunk.segmentId)) this._durable.set(chunk.segmentId, new Map());
    this._durable.get(chunk.segmentId).set(chunk.chunkIndex, {
      first: chunk.firstSampleIndex,
      count: chunk.sampleCount ?? chunk.samples?.length ?? 0,
    });
  }

  /**
   * 某分段从首块（chunk 0）起连续可恢复（已落盘或已上传）的末端采样索引。
   * @param {number} segmentId
   * @param {number} segStart 分段起点
   * @returns {number} 无可恢复数据时返回 segStart
   */
  durableEnd(segmentId, segStart) {
    const m = this._durable.get(segmentId);
    let cursor = segStart;
    if (!m) return cursor;
    for (let i = 0; m.has(i); i += 1) {
      const c = m.get(i);
      if (c.first !== cursor) break;
      cursor += c.count;
    }
    return cursor;
  }

  /**
   * 持久化一个已封口的块。
   *
   * @param {SealedChunk} chunk
   * @returns {Promise<{stored: boolean, sizeBytes: number}>} stored=false 表示暂存内存
   * @throws {BufferOverflowError} 超过硬上限（块本身已保存，调用方须停止本地录制）
   */
  async put(chunk) {
    const key = chunkKey(chunk.segmentId, chunk.chunkIndex);
    this._sealed.add(key);   // 同步登记：此后到达的同 key 检查点一律作废
    await this._ensureSizes();
    const record = {
      segmentId: chunk.segmentId,
      chunkIndex: chunk.chunkIndex,
      firstSampleIndex: chunk.firstSampleIndex,
      sampleRate: chunk.sampleRate,
      samples: chunk.samples,
      md5: chunk.md5,
    };
    let stored = true;
    try {
      await this._store.put(key, record);
      this._markDurable(record);
      this._mem.delete(key);
    } catch (e) {
      stored = false;
      this._mem.set(key, record);
      this._onStoreError(e, record);
      this._scheduleRetry();
    }
    const bytes = chunk.samples.byteLength;
    this._total += bytes - (this._sizes.get(key) ?? 0);
    this._sizes.set(key, bytes);

    const hardCap = BUFFER.IDB_HARD_CAP_MB * 1024 * 1024;
    if (this._total > hardCap && !this._overflowed) {
      this._overflowed = true;
      this._onOverflow('idb_hard_cap', this._total);
      throw new BufferOverflowError(
        `本地缓冲 ${this._total} 字节超过硬上限 ${hardCap}（方案 §3.4.1），停止本地录制`,
        this._total,
      );
    }
    return { stored, sizeBytes: this._total };
  }

  /**
   * 写检查点（部分分片）。尽力而为：失败不进内存暂存、不触发溢出；
   * 同 key 的正式分片一旦开始写入，检查点即作废（IndexedDB 事务按创建顺序执行，
   * 正式分片晚于检查点发起则必然覆盖它）。
   * @param {object} chunk peekOpen() 的元素
   * @returns {Promise<{stored: boolean}>}
   */
  async putPartial(chunk) {
    const key = chunkKey(chunk.segmentId, chunk.chunkIndex);
    if (this._sealed.has(key)) return { stored: false };
    await this._ensureSizes();
    if (this._sealed.has(key)) return { stored: false };
    const record = {
      segmentId: chunk.segmentId,
      chunkIndex: chunk.chunkIndex,
      firstSampleIndex: chunk.firstSampleIndex,
      sampleRate: chunk.sampleRate,
      samples: chunk.samples,
      md5: chunk.md5,
      partial: true,
    };
    try {
      await this._store.put(key, record);
    } catch {
      return { stored: false };
    }
    if (this._sealed.has(key)) return { stored: false };   // 正式分片已后发先至：以其为准
    this._markDurable(record);
    const bytes = chunk.samples.byteLength;
    this._total += bytes - (this._sizes.get(key) ?? 0);
    this._sizes.set(key, bytes);
    return { stored: true };
  }

  _scheduleRetry() {
    if (this._retryTimer) return;
    this._retryTimer = this._setTimer(() => {
      this._retryTimer = null;
      this.flushMemory().catch(() => {});
    }, this._retryDelayMs);
  }

  /**
   * 把内存暂存分片重新写入存储。
   * @returns {Promise<number>} 仍未落盘的数量
   */
  async flushMemory() {
    for (const [key, record] of [...this._mem]) {
      try {
        await this._store.put(key, record);
        this._mem.delete(key);
        this._markDurable(record);
      } catch {
        break;   // 存储仍不可用：保留，稍后再试
      }
    }
    if (this._mem.size > 0) this._scheduleRetry();
    return this._mem.size;
  }

  /**
   * 待上传分片的描述符（不含 PCM；内存暂存分片附带 samples），按 (segmentId, chunkIndex) 升序。
   * @returns {Promise<Array<object>>}
   */
  async pendingDescriptors() {
    /** @type {Map<string, object>} */
    const byKey = new Map();
    try {
      for (const d of await this._listStore()) byKey.set(d.key, d);
    } catch {
      // 存储不可读：只返回内存部分
    }
    for (const [key, v] of this._mem) byKey.set(key, { key, ...describe(v), samples: v.samples });
    return [...byKey.values()]
      // 实时上传不传检查点：其 key 稍后会被正式分片（不同 md5）占用，提前上传会 409
      .filter((d) => this._includePartial || !d.partial)
      .sort((a, b) => (a.segmentId - b.segmentId) || (a.chunkIndex - b.chunkIndex));
  }

  /**
   * 读取分片 PCM（上传时按需）。
   * @param {{segmentId: number, chunkIndex: number}} d
   * @returns {Promise<SealedChunk|null>} 已被确认删除时返回 null
   */
  async load(d) {
    const key = chunkKey(d.segmentId, d.chunkIndex);
    const v = this._mem.get(key) ?? await this._store.get(key);
    if (!v) return null;
    return { ...describe(v), samples: v.samples };
  }

  /**
   * 待上传的块（含 PCM，按 segmentId、chunkIndex 升序）。
   * 兼容接口：大积压时请用 `pendingDescriptors()` + `load()`。
   * @returns {Promise<SealedChunk[]>}
   */
  async pending() {
    const out = [];
    for (const d of await this.pendingDescriptors()) {
      const c = d.samples ? d : await this.load(d);
      if (c) out.push(c);
    }
    return out;
  }

  /**
   * 上传确认后删除（已上传的数据同样计入可恢复账本）。
   * @param {number} segmentId
   * @param {number} chunkIndex
   */
  async ack(segmentId, chunkIndex) {
    await this._ensureSizes();
    const key = chunkKey(segmentId, chunkIndex);
    const memRec = this._mem.get(key);
    if (memRec) this._markDurable(memRec);
    else if (!this._durable.get(segmentId)?.has(chunkIndex)) {
      // 续传场景：本进程没写过该块，从存储补记账本
      try {
        const v = await this._store.get(key);
        if (v) this._markDurable(v);
      } catch { /* 忽略 */ }
    }
    this._mem.delete(key);
    try {
      await this._store.delete(key);
    } catch {
      // 删除失败：块残留，下一轮会被服务端幂等确认（200 duplicate）后再删
    }
    this._total -= this._sizes.get(key) ?? 0;
    this._sizes.delete(key);
  }

  /** @returns {Promise<number>} */
  async sizeBytes() {
    await this._ensureSizes();
    return this._total;
  }

  /**
   * 是否已超过软上限（诊断/告警用，不阻断）。
   * @returns {Promise<boolean>}
   */
  async overSoftCap() {
    return (await this.sizeBytes()) > BUFFER.IDB_SOFT_CAP_MB * 1024 * 1024;
  }
}

/** @param {object} v */
function describe(v) {
  return {
    segmentId: v.segmentId,
    chunkIndex: v.chunkIndex,
    firstSampleIndex: v.firstSampleIndex,
    sampleRate: v.sampleRate,
    sampleCount: v.samples?.length ?? v.sampleCount ?? 0,
    md5: v.md5,
    byteLength: v.samples?.byteLength ?? v.byteLength ?? 0,
    partial: v.partial === true,
  };
}

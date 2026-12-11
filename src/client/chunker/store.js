/**
 * 分片持久化抽象。
 *
 * 浏览器端用 IndexedDB（方案 §3.4.1：上传确认即删，正常网络常驻 < IDB_SOFT_CAP_MB）；
 * Node 单测用内存实现。两者实现同一接口，业务代码不感知差异。
 *
 * @typedef {Object} ChunkStore
 * @property {(key: string, value: object) => Promise<void>} put
 * @property {(key: string) => Promise<object|null>} get
 * @property {(key: string) => Promise<void>} delete
 * @property {() => Promise<string[]>} keys 升序
 * @property {() => Promise<number>} sizeBytes 仅计 PCM 字节数
 * @property {() => Promise<Array<object>>} list 全部分片描述符（**不含 PCM**，升序）
 * @property {(record: object) => Promise<void>} putMeta 元数据快照（断点续传用）
 * @property {() => Promise<object|null>} getMeta
 */

/**
 * 分片描述符：不含 PCM，用于 O(1) 内存地枚举待传分片与统计占用。
 * @param {object} value
 * @returns {object}
 */
export function describeChunk(value) {
  return {
    segmentId: value.segmentId,
    chunkIndex: value.chunkIndex,
    firstSampleIndex: value.firstSampleIndex,
    sampleRate: value.sampleRate,
    sampleCount: value.samples?.length ?? value.sampleCount ?? 0,
    md5: value.md5,
    byteLength: value.samples?.byteLength ?? value.byteLength ?? 0,
    // 检查点（未满 30s 的在录分片快照）：仅供崩溃续传，实时上传跳过
    partial: value.partial === true,
  };
}

/**
 * 分片对象 key。
 * @param {number} segmentId
 * @param {number} chunkIndex
 * @returns {string}
 */
export function chunkKey(segmentId, chunkIndex) {
  return `${String(segmentId).padStart(4, '0')}:${String(chunkIndex).padStart(6, '0')}`;
}

/**
 * 内存实现（单测与无 IndexedDB 环境）。
 * @implements {ChunkStore}
 */
export class InMemoryChunkStore {
  constructor() {
    /** @type {Map<string, {meta: object, samples: Int16Array}>} */
    this._data = new Map();
    /** @type {object|null} */
    this._metaRecord = null;
  }

  async put(key, value) {
    this._data.set(key, {
      meta: { ...value, samples: undefined },
      samples: value.samples,
    });
  }

  async get(key) {
    const e = this._data.get(key);
    if (!e) return null;
    return { ...e.meta, samples: e.samples };
  }

  async delete(key) {
    this._data.delete(key);
  }

  async keys() {
    return [...this._data.keys()].sort();
  }

  async list() {
    return [...this._data.keys()].sort()
      .map((k) => ({ key: k, ...describeChunk({ ...this._data.get(k).meta, samples: this._data.get(k).samples }) }));
  }

  async sizeBytes() {
    let n = 0;
    for (const e of this._data.values()) n += e.samples.byteLength;
    return n;
  }

  async putMeta(record) {
    this._metaRecord = structuredClone(record);
  }

  async getMeta() {
    return this._metaRecord ? structuredClone(this._metaRecord) : null;
  }

  async destroy() {
    this._data.clear();
    this._metaRecord = null;
  }
}

/** IndexedDB 库版本：v2 新增 index（分片描述符）与 meta（元数据快照）两个存储。 */
export const IDB_VERSION = 2;
const CHUNKS = 'chunks';
const INDEX = 'index';
const META = 'meta';
const META_KEY = 'snapshot';

/**
 * IndexedDB 实现（浏览器）。
 *
 * 布局：
 *   - `chunks`：key → 完整分片（含 PCM）
 *   - `index` ：key → 分片描述符（不含 PCM）——枚举/占用统计只读这里，
 *     长时间断网积压上百 MB 时也不会把 PCM 全部读进内存（审查 M5）
 *   - `meta`  ：'snapshot' → 说话人元数据快照（刷新/崩溃后断点续传）
 * 分片与描述符在**同一事务**写入/删除，二者不会不一致。
 *
 * @implements {ChunkStore}
 */
export class IndexedDbChunkStore {
  /**
   * @param {Object} [opts]
   * @param {string} [opts.dbName]
   * @param {IDBFactory} [opts.indexedDB]
   */
  constructor({ dbName = 'duplex-recorder', indexedDB = globalThis.indexedDB } = {}) {
    if (!indexedDB) throw new Error('当前环境没有 IndexedDB');
    this._dbName = dbName;
    this._idb = indexedDB;
    /** @type {Promise<IDBDatabase>|null} */
    this._dbPromise = null;
  }

  /** @returns {string} */
  get dbName() {
    return this._dbName;
  }

  /** @returns {Promise<IDBDatabase>} */
  _open() {
    if (this._destroyed) return Promise.reject(new Error('本地库已删除'));
    if (!this._dbPromise) {
      this._dbPromise = new Promise((resolve, reject) => {
        const req = this._idb.open(this._dbName, IDB_VERSION);
        req.onupgradeneeded = (ev) => {
          const db = req.result;
          const tx = req.transaction;
          if (!db.objectStoreNames.contains(CHUNKS)) db.createObjectStore(CHUNKS);
          if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
          if (!db.objectStoreNames.contains(INDEX)) {
            const index = db.createObjectStore(INDEX);
            // v1 → v2：为已有分片补建描述符（旧版残留数据仍可续传）
            if ((ev.oldVersion ?? 0) >= 1 && tx) {
              const cur = tx.objectStore(CHUNKS).openCursor();
              cur.onsuccess = () => {
                const c = cur.result;
                if (!c) return;
                index.put(describeChunk(c.value), c.key);
                c.continue();
              };
            }
          }
        };
        req.onsuccess = () => {
          const db = req.result;
          // 其他标签页升级/删除本库时主动让出，避免阻塞
          db.onversionchange = () => db.close();
          resolve(db);
        };
        req.onerror = () => {
          this._dbPromise = null;
          reject(req.error ?? new Error('打开 IndexedDB 失败'));
        };
        req.onblocked = () => {
          this._dbPromise = null;
          reject(new Error('IndexedDB 被其他标签页占用'));
        };
      });
    }
    return this._dbPromise;
  }

  /**
   * 在一个事务内执行若干请求，等事务提交后返回 fn 的结果。
   * @param {string[]} stores
   * @param {'readonly'|'readwrite'} mode
   * @param {(tx: IDBTransaction) => IDBRequest<any>|void} fn
   */
  async _tx(stores, mode, fn) {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      let tx;
      try {
        tx = db.transaction(stores, mode);
      } catch (e) {
        reject(e);
        return;
      }
      let result;
      const req = fn(tx);
      if (req) req.onsuccess = () => { result = req.result; };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
    });
  }

  async put(key, value) {
    await this._tx([CHUNKS, INDEX], 'readwrite', (tx) => {
      tx.objectStore(CHUNKS).put(value, key);
      tx.objectStore(INDEX).put(describeChunk(value), key);
    });
  }

  async get(key) {
    const v = await this._tx([CHUNKS], 'readonly', (tx) => tx.objectStore(CHUNKS).get(key));
    return v ?? null;
  }

  async delete(key) {
    await this._tx([CHUNKS, INDEX], 'readwrite', (tx) => {
      tx.objectStore(CHUNKS).delete(key);
      tx.objectStore(INDEX).delete(key);
    });
  }

  async keys() {
    const ks = await this._tx([INDEX], 'readonly', (tx) => tx.objectStore(INDEX).getAllKeys());
    return (ks ?? []).map(String).sort();
  }

  async list() {
    const db = await this._open();
    return new Promise((resolve, reject) => {
      const out = [];
      const tx = db.transaction([INDEX], 'readonly');
      const cur = tx.objectStore(INDEX).openCursor();
      cur.onsuccess = () => {
        const c = cur.result;
        if (!c) return;
        out.push({ key: String(c.key), ...c.value });
        c.continue();
      };
      tx.oncomplete = () => resolve(out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)));
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 读取失败'));
    });
  }

  async sizeBytes() {
    let n = 0;
    for (const d of await this.list()) n += d.byteLength ?? 0;
    return n;
  }

  async putMeta(record) {
    await this._tx([META], 'readwrite', (tx) => { tx.objectStore(META).put(record, META_KEY); });
  }

  async getMeta() {
    const v = await this._tx([META], 'readonly', (tx) => tx.objectStore(META).get(META_KEY));
    return v ?? null;
  }

  /** 关闭并删除整个库（续传完成后清理）。 */
  async destroy() {
    this._destroyed = true;
    try {
      (await this._dbPromise)?.close();
    } catch { /* 未打开 */ }
    this._dbPromise = null;
    await new Promise((resolve, reject) => {
      const req = this._idb.deleteDatabase(this._dbName);
      req.onsuccess = () => resolve(undefined);
      req.onerror = () => reject(req.error ?? new Error('删除 IndexedDB 失败'));
      req.onblocked = () => resolve(undefined);   // 其他连接关闭后浏览器会完成删除
    });
  }
}

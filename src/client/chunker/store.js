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
 */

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

  async sizeBytes() {
    let n = 0;
    for (const e of this._data.values()) n += e.samples.byteLength;
    return n;
  }
}

/**
 * IndexedDB 实现（浏览器）。
 * @implements {ChunkStore}
 */
export class IndexedDbChunkStore {
  /**
   * @param {Object} [opts]
   * @param {string} [opts.dbName]
   * @param {string} [opts.storeName]
   * @param {IDBFactory} [opts.indexedDB]
   */
  constructor({ dbName = 'duplex-recorder', storeName = 'chunks', indexedDB = globalThis.indexedDB } = {}) {
    if (!indexedDB) throw new Error('当前环境没有 IndexedDB');
    this._dbName = dbName;
    this._storeName = storeName;
    this._idb = indexedDB;
    /** @type {Promise<IDBDatabase>|null} */
    this._dbPromise = null;
  }

  /** @returns {Promise<IDBDatabase>} */
  _open() {
    if (!this._dbPromise) {
      this._dbPromise = new Promise((resolve, reject) => {
        const req = this._idb.open(this._dbName, 1);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(this._storeName)) {
            db.createObjectStore(this._storeName);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error ?? new Error('打开 IndexedDB 失败'));
      });
    }
    return this._dbPromise;
  }

  /**
   * @template T
   * @param {IDBRequest<T>} req
   * @returns {Promise<T>}
   */
  static _wrap(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB 操作失败'));
    });
  }

  /**
   * @param {'readonly'|'readwrite'} mode
   * @param {(store: IDBObjectStore) => IDBRequest<any>} fn
   */
  async _tx(mode, fn) {
    const db = await this._open();
    const tx = db.transaction(this._storeName, mode);
    const store = tx.objectStore(this._storeName);
    const result = await IndexedDbChunkStore._wrap(fn(store));
    if (mode === 'readwrite') {
      await new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve(undefined);
        tx.onerror = () => reject(tx.error ?? new Error('IndexedDB 事务失败'));
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB 事务中止'));
      });
    }
    return result;
  }

  async put(key, value) {
    await this._tx('readwrite', (s) => s.put(value, key));
  }

  async get(key) {
    const v = await this._tx('readonly', (s) => s.get(key));
    return v ?? null;
  }

  async delete(key) {
    await this._tx('readwrite', (s) => s.delete(key));
  }

  async keys() {
    const ks = await this._tx('readonly', (s) => s.getAllKeys());
    return ks.map(String).sort();
  }

  async sizeBytes() {
    const values = await this._tx('readonly', (s) => s.getAll());
    let n = 0;
    for (const v of values) {
      if (v?.samples) n += v.samples.byteLength;
    }
    return n;
  }
}

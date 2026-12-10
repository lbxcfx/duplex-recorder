/**
 * 对象存储抽象与本地实现。
 *
 * 生产环境对接 OSS/S3；本地开发与测试用 FileSystem / InMemory 实现。
 * 接口只暴露 put/get/has/list，不泄漏厂商语义。
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, access, readdir } from 'node:fs/promises';
import { dirname, join, normalize, sep } from 'node:path';

/**
 * @typedef {Object} ObjectStore
 * @property {(key: string, body: Buffer, meta?: Record<string,string>) => Promise<void>} put
 * @property {(key: string) => Promise<Buffer>} get
 * @property {(key: string) => Promise<boolean>} has
 * @property {(prefix: string) => Promise<string[]>} list
 */

/** 计算内容的 MD5（hex）。 */
export function md5Hex(buf) {
  return createHash('md5').update(buf).digest('hex');
}

/**
 * 内存实现（测试用）。
 * @implements {ObjectStore}
 */
export class InMemoryObjectStore {
  constructor() {
    /** @type {Map<string, {body: Buffer, meta: Record<string,string>}>} */
    this._data = new Map();
  }

  async put(key, body, meta = {}) {
    this._data.set(key, { body: Buffer.from(body), meta: { ...meta } });
  }

  async get(key) {
    const e = this._data.get(key);
    if (!e) throw new Error(`对象不存在：${key}`);
    return Buffer.from(e.body);
  }

  async has(key) {
    return this._data.has(key);
  }

  async list(prefix) {
    return [...this._data.keys()].filter((k) => k.startsWith(prefix)).sort();
  }

  /** @returns {number} 对象总数 */
  get size() {
    return this._data.size;
  }

  /** @param {string} key */
  meta(key) {
    return this._data.get(key)?.meta ?? null;
  }
}

/**
 * 本地文件系统实现（开发与联调用）。
 * key 中的 `/` 映射为目录分隔；拒绝任何越界路径。
 * @implements {ObjectStore}
 */
export class FileSystemObjectStore {
  /** @param {string} root */
  constructor(root) {
    this._root = normalize(root);
  }

  /** @param {string} key */
  _resolve(key) {
    if (typeof key !== 'string' || key.length === 0) throw new Error('对象 key 不能为空');
    if (key.includes('\\')) throw new Error(`对象 key 不允许反斜杠：${key}`);
    if (key.split('/').some((p) => p === '..' || p === '.' || p === '')) {
      throw new Error(`对象 key 含非法路径段：${key}`);
    }
    const full = normalize(join(this._root, key));
    if (!full.startsWith(this._root + sep) && full !== this._root) {
      throw new Error(`对象 key 越界：${key}`);
    }
    return full;
  }

  async put(key, body, meta = {}) {
    const full = this._resolve(key);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, body);
    if (Object.keys(meta).length > 0) {
      await writeFile(full + '.meta.json', JSON.stringify(meta, null, 2), 'utf8');
    }
  }

  async get(key) {
    const full = this._resolve(key);
    return readFile(full);
  }

  async has(key) {
    try {
      await access(this._resolve(key));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 异步读取边车元数据（put 时写入的 `.meta.json`）。
   * @param {string} key
   * @returns {Promise<Record<string,string>|null>}
   */
  async readMeta(key) {
    try {
      return JSON.parse(await readFile(this._resolve(key) + '.meta.json', 'utf8'));
    } catch {
      return null;
    }
  }

  async list(prefix) {
    const out = [];
    /** @param {string} dir @param {string} rel */
    const walk = async (dir, rel) => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        const relPath = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          await walk(join(dir, e.name), relPath);
        } else if (!e.name.endsWith('.meta.json')) {
          out.push(relPath);
        }
      }
    };
    await walk(this._root, '');
    return out.filter((k) => k.startsWith(prefix)).sort();
  }
}

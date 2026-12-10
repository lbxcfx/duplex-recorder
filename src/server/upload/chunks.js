/**
 * 分片上传服务（幂等 + 校验）。
 *
 * 方案 v3.0 §2.4 线协议：
 *   PUT /api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex
 *     → 201 首次写入 / 200 幂等重放（同 key 同 md5）/ 409 同 key 异 md5 / 400 头缺失或长度不符
 *   GET /api/upload/:sessionId/:speakerId/status → 断点续传用
 *
 * 关键约束：
 *   - 写入前校验 body.length === sampleCount × 2 与 MD5（方案 §2.4）
 *   - 幂等：网络重试不得产生重复或损坏数据
 */
import { A, CHUNK } from '../../../contracts/index.js';
import { md5Hex } from './store.js';

export class ChunkUploadError extends Error {
  /**
   * @param {string} msg
   * @param {number} status
   */
  constructor(msg, status) {
    super(msg);
    this.name = 'ChunkUploadError';
    this.status = status;
  }
}

/**
 * 构造分片对象 key（方案 §2.2）。
 * @param {string} sessionId
 * @param {string} speakerId
 * @param {number} segmentId
 * @param {number} chunkIndex
 * @returns {string}
 */
export function chunkObjectKey(sessionId, speakerId, segmentId, chunkIndex) {
  const seg = String(segmentId).padStart(1, '0');
  const idx = String(chunkIndex).padStart(4, '0');
  return `raw/${sessionId}/${speakerId}/seg_${seg}_chunk_${idx}.pcm`;
}

export class ChunkUploadService {
  /**
   * @param {Object} deps
   * @param {import('./store.js').ObjectStore} deps.store
   */
  constructor({ store }) {
    this._store = store;
    /** @type {Map<string, {md5:string, sampleRate:number, sampleCount:number, firstSampleIndex:number}>} */
    this._index = new Map();
  }

  /** @param {string} sessionId @param {string} speakerId @param {number} segmentId @param {number} chunkIndex */
  _key(sessionId, speakerId, segmentId, chunkIndex) {
    return `${sessionId}|${speakerId}|${segmentId}|${chunkIndex}`;
  }

  /**
   * 从对象存储重建内存索引（进程重启后断点续传 / manifest 汇总的前提）。
   *
   * 扫描 `raw/` 前缀下的 `.meta.json` 边车（FileSystemObjectStore.put 产出），
   * 恢复 md5 / sampleRate / sampleCount / firstSampleIndex。
   * 内存存储无持久化语义，直接跳过。
   * @returns {Promise<number>} 恢复的分片数
   */
  async rehydrate() {
    if (typeof this._store.list !== 'function') return 0;
    const keys = await this._store.list('raw/');
    let n = 0;
    for (const key of keys) {
      // raw/{sessionId}/{speakerId}/seg_{s}_chunk_{i}.pcm
      const m = key.match(/^raw\/([^/]+)\/([^/]+)\/seg_(\d+)_chunk_(\d+)\.pcm$/);
      if (!m) continue;
      const [, sessionId, speakerId, seg, idx] = m;
      const idxKey = this._key(sessionId, speakerId, Number(seg), Number(idx));
      if (this._index.has(idxKey)) continue;
      try {
        const body = await this._store.get(key);
        // 边车 meta 由 FileSystemObjectStore 写入；读不到时按内容重算 md5
        let meta = null;
        if (typeof this._store.readMeta === 'function') {
          meta = await this._store.readMeta(key);
        } else if (typeof this._store.meta === 'function') {
          meta = this._store.meta(key);
        }
        if (!meta) meta = {};
        this._index.set(idxKey, {
          md5: meta.md5 ?? md5Hex(body),
          sampleRate: Number(meta['sample-rate'] ?? A.RAW_SAMPLE_RATE),
          sampleCount: Number(meta['sample-count'] ?? body.length / A.BYTES_PER_SAMPLE),
          firstSampleIndex: Number(meta['first-sample-index'] ?? 0),
        });
        n += 1;
      } catch {
        // 单个对象损坏不阻断其余恢复；manifest 不变量会拦住缺口
      }
    }
    return n;
  }

  /**
   * 写入一个分片。
   *
   * @param {Object} req
   * @param {string} req.sessionId
   * @param {string} req.speakerId
   * @param {number} req.segmentId
   * @param {number} req.chunkIndex
   * @param {number} req.sampleRate
   * @param {number} req.sampleCount
   * @param {number} req.firstSampleIndex
   * @param {string} req.md5
   * @param {Buffer} req.body
   * @returns {Promise<{status: 201|200|409|400, objectKey: string, duplicate: boolean}>}
   */
  async putChunk(req) {
    const {
      sessionId, speakerId, segmentId, chunkIndex,
      sampleRate, sampleCount, firstSampleIndex, md5, body,
    } = req;

    // ── 入参校验 ──
    if (!sessionId || !speakerId) {
      throw new ChunkUploadError('sessionId / speakerId 缺失', 400);
    }
    if (!Number.isInteger(segmentId) || segmentId < 1) {
      throw new ChunkUploadError(`segmentId 必须为正整数：${segmentId}`, 400);
    }
    if (!Number.isInteger(chunkIndex) || chunkIndex < 0) {
      throw new ChunkUploadError(`chunkIndex 必须为非负整数：${chunkIndex}`, 400);
    }
    if (!Number.isInteger(sampleCount) || sampleCount <= 0) {
      throw new ChunkUploadError(`sampleCount 必须为正整数：${sampleCount}`, 400);
    }
    if (!Number.isInteger(sampleRate) || sampleRate <= 0) {
      throw new ChunkUploadError(`sampleRate 必须为正整数：${sampleRate}`, 400);
    }
    if (!Number.isInteger(firstSampleIndex) || firstSampleIndex < 0) {
      throw new ChunkUploadError(`firstSampleIndex 必须为非负整数：${firstSampleIndex}`, 400);
    }
    if (!Buffer.isBuffer(body)) {
      throw new ChunkUploadError('body 必须为 Buffer', 400);
    }
    const expectBytes = sampleCount * A.BYTES_PER_SAMPLE;
    if (body.length !== expectBytes) {
      throw new ChunkUploadError(
        `分片长度不符：body=${body.length} 字节，sampleCount=${sampleCount} 应为 ${expectBytes} 字节`,
        400,
      );
    }
    if (sampleCount > CHUNK.SAMPLES_RAW) {
      throw new ChunkUploadError(
        `分片采样点数 ${sampleCount} 超过上限 ${CHUNK.SAMPLES_RAW}（${CHUNK.SEC}s/块）`,
        400,
      );
    }
    const actualMd5 = md5Hex(body);
    if (md5 && md5.toLowerCase() !== actualMd5) {
      throw new ChunkUploadError(
        `MD5 不符：声明 ${md5}，实际 ${actualMd5}`, 400,
      );
    }

    // ── 幂等判定 ──
    const idxKey = this._key(sessionId, speakerId, segmentId, chunkIndex);
    const existing = this._index.get(idxKey);
    const objectKey = chunkObjectKey(sessionId, speakerId, segmentId, chunkIndex);
    if (existing) {
      if (existing.md5 === actualMd5) {
        return { status: 200, objectKey, duplicate: true };
      }
      throw new ChunkUploadError(
        `同 key 异 MD5 冲突：${objectKey} 已存在 md5=${existing.md5}，本次 ${actualMd5}`,
        409,
      );
    }

    await this._store.put(objectKey, body, {
      'sample-rate': String(sampleRate),
      'sample-count': String(sampleCount),
      'first-sample-index': String(firstSampleIndex),
      md5: actualMd5,
    });
    this._index.set(idxKey, {
      md5: actualMd5, sampleRate, sampleCount, firstSampleIndex,
    });
    return { status: 201, objectKey, duplicate: false };
  }

  /**
   * 查询已入库分片（断点续传用）。
   * @param {string} sessionId
   * @param {string} speakerId
   * @returns {{chunks: Array<{segment_id:number, chunk_index:number, sample_rate:number, sample_count:number, first_sample_index:number, md5:string, object_key:string}>}}
   */
  getStatus(sessionId, speakerId) {
    const chunks = [];
    for (const [k, v] of this._index.entries()) {
      const [sid, spk, seg, idx] = k.split('|');
      if (sid !== sessionId || spk !== speakerId) continue;
      chunks.push({
        segment_id: Number(seg),
        chunk_index: Number(idx),
        sample_rate: v.sampleRate,
        sample_count: v.sampleCount,
        first_sample_index: v.firstSampleIndex,
        md5: v.md5,
        object_key: chunkObjectKey(sessionId, speakerId, Number(seg), Number(idx)),
      });
    }
    chunks.sort((a, b) => (a.segment_id - b.segment_id) || (a.chunk_index - b.chunk_index));
    return { chunks };
  }

  /**
   * 列出某 session 全部说话人的分片（manifest 汇总用）。
   * @param {string} sessionId
   * @returns {Map<string, Array<object>>}
   */
  listBySession(sessionId) {
    /** @type {Map<string, Array<object>>} */
    const out = new Map();
    for (const [k] of this._index.entries()) {
      const [sid, spk] = k.split('|');
      if (sid !== sessionId) continue;
      if (!out.has(spk)) out.set(spk, []);
    }
    for (const spk of out.keys()) {
      out.set(spk, this.getStatus(sessionId, spk).chunks);
    }
    return out;
  }

  /** 清空索引（测试用）。 */
  reset() {
    this._index.clear();
  }
}

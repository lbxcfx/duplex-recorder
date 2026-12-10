/**
 * M9 分块上传器：并发 + 指数退避重试 + 断点续传。
 *
 * 线协议（方案 §2.4）：
 *   PUT /api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex
 *     → 201 首次 / 200 幂等重放 / 409 同 key 异 md5 / 400 头或长度不符 / 413 超块上限
 *   GET /api/upload/:sessionId/:speakerId/status → 断点续传
 *
 * 关键约束：
 *   - **409 不重试**：同 key 异 md5 说明内容冲突，重试只会重复失败
 *   - **400/413 不重试**：请求本身非法，重试无意义
 *   - 幂等重放（200）是正常路径：网络抖动后的重试不得产生重复数据
 */
import { A, CHUNK } from '../../../contracts/index.js';

/**
 * 客户端上传策略。
 *
 * 注意：这些是**客户端策略**而非方案阈值（方案未规定重试参数），
 * 故定义在本模块而非 `contracts/constants.json`。
 */
export const UPLOAD_POLICY = Object.freeze({
  MAX_CONCURRENCY: 3,
  MAX_ATTEMPTS: 5,
  BASE_DELAY_MS: 500,
  BACKOFF_FACTOR: 2,
  MAX_DELAY_MS: 15000,
});

/** 不可重试的状态码：重试必然再次失败。 */
const NON_RETRYABLE = new Set([400, 409, 413, 414, 415]);

/**
 * @param {number} attempt 从 0 开始
 * @returns {number} 退避毫秒数
 */
export function backoffMs(attempt) {
  const d = UPLOAD_POLICY.BASE_DELAY_MS * (UPLOAD_POLICY.BACKOFF_FACTOR ** attempt);
  return Math.min(d, UPLOAD_POLICY.MAX_DELAY_MS);
}

export class ChunkUploadError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, retryable?: boolean, segmentId?: number, chunkIndex?: number}} [info]
   */
  constructor(message, info = {}) {
    super(message);
    this.name = 'ChunkUploadError';
    this.status = info.status ?? null;
    this.retryable = info.retryable ?? true;
    this.segmentId = info.segmentId ?? null;
    this.chunkIndex = info.chunkIndex ?? null;
  }
}

export class ChunkUploader {
  /**
   * @param {Object} deps
   * @param {import('./buffer.js').ChunkBuffer} deps.buffer
   * @param {typeof fetch} deps.fetch
   * @param {string} deps.baseUrl
   * @param {string} deps.sessionId
   * @param {string} deps.speakerId
   * @param {(ms: number) => Promise<void>} [deps.sleep]
   * @param {() => number} [deps.random] 用于退避抖动，测试可注入
   * @param {number} [deps.concurrency]
   */
  constructor({
    buffer,
    fetch: fetchImpl,
    baseUrl,
    sessionId,
    speakerId,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    random = Math.random,
    concurrency = UPLOAD_POLICY.MAX_CONCURRENCY,
  }) {
    if (!buffer) throw new Error('buffer 缺失');
    if (typeof fetchImpl !== 'function') throw new Error('fetch 缺失');
    if (!sessionId || !speakerId) throw new Error('sessionId / speakerId 缺失');
    if (!Number.isInteger(concurrency) || concurrency < 1) {
      throw new Error(`concurrency 必须为正整数：${concurrency}`);
    }
    this._buffer = buffer;
    this._fetch = fetchImpl;
    this._baseUrl = baseUrl.replace(/\/+$/, '');
    this._sessionId = sessionId;
    this._speakerId = speakerId;
    this._sleep = sleep;
    this._random = random;
    this._concurrency = concurrency;
  }

  /**
   * 查询服务端已入库分片（断点续传用）。
   * @returns {Promise<Set<string>>} `${segmentId}:${chunkIndex}` 集合
   */
  async fetchServerStatus() {
    const res = await this._fetch(
      `${this._baseUrl}/api/upload/${this._sessionId}/${this._speakerId}/status`,
      { method: 'GET' },
    );
    if (!res.ok) {
      throw new ChunkUploadError(`查询续传状态失败：HTTP ${res.status}`, {
        status: res.status,
        retryable: res.status >= 500 || res.status === 429,
      });
    }
    const body = await res.json();
    return new Set((body.chunks ?? []).map((c) => `${c.segment_id}:${c.chunk_index}`));
  }

  /**
   * 上传全部待传分片。
   *
   * @param {{onProgress?: (done: number, total: number) => void}} [opts]
   * @returns {Promise<{uploaded: number, skipped: number, failed: Array<object>}>}
   */
  async uploadAll({ onProgress = () => {} } = {}) {
    const pending = await this._buffer.pending();
    if (pending.length === 0) {
      onProgress(0, 0);
      return { uploaded: 0, skipped: 0, failed: [] };
    }

    // 断点续传：服务端已有的块直接确认并删除本地副本
    let alreadyOnServer = new Set();
    try {
      alreadyOnServer = await this.fetchServerStatus();
    } catch (e) {
      // 状态查询失败不应阻断上传：全部按首次上传处理，幂等由服务端保证
      if (e.retryable === false) throw e;
    }

    let done = 0;
    let skipped = 0;
    /** @type {Array<object>} */
    const failed = [];
    /** @type {SealedChunk[]} */
    const queue = [];
    for (const c of pending) {
      if (alreadyOnServer.has(`${c.segmentId}:${c.chunkIndex}`)) {
        await this._buffer.ack(c.segmentId, c.chunkIndex);
        skipped += 1;
        done += 1;
        onProgress(done, pending.length);
      } else {
        queue.push(c);
      }
    }

    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next;
        next += 1;
        if (i >= queue.length) return;
        const chunk = queue[i];
        try {
          await this._uploadWithRetry(chunk);
          await this._buffer.ack(chunk.segmentId, chunk.chunkIndex);
        } catch (e) {
          failed.push({
            segmentId: chunk.segmentId,
            chunkIndex: chunk.chunkIndex,
            status: e.status ?? null,
            message: e.message,
            retryable: e.retryable ?? true,
          });
        }
        done += 1;
        onProgress(done, pending.length);
      }
    };

    const workers = [];
    for (let i = 0; i < Math.min(this._concurrency, queue.length); i += 1) {
      workers.push(worker());
    }
    await Promise.all(workers);

    return { uploaded: queue.length - failed.length, skipped, failed };
  }

  /**
   * 单块上传 + 退避重试。
   * @param {object} chunk
   */
  async _uploadWithRetry(chunk) {
    let lastError = null;
    for (let attempt = 0; attempt < UPLOAD_POLICY.MAX_ATTEMPTS; attempt += 1) {
      try {
        await this._putChunk(chunk);
        return;
      } catch (e) {
        lastError = e;
        if (!e.retryable) throw e;
        if (attempt === UPLOAD_POLICY.MAX_ATTEMPTS - 1) break;
        // 指数退避 + 抖动，避免重试风暴
        const jitter = 0.5 + this._random() * 0.5;
        await this._sleep(Math.round(backoffMs(attempt) * jitter));
      }
    }
    throw lastError;
  }

  /**
   * @param {object} chunk
   * @returns {Promise<void>}
   */
  async _putChunk(chunk) {
    if (chunk.samples.length > CHUNK.SAMPLES_RAW) {
      throw new ChunkUploadError(
        `分片 ${chunk.samples.length} 采样超过上限 ${CHUNK.SAMPLES_RAW}`,
        { status: 400, retryable: false, segmentId: chunk.segmentId, chunkIndex: chunk.chunkIndex },
      );
    }
    const body = new Uint8Array(
      chunk.samples.buffer,
      chunk.samples.byteOffset,
      chunk.samples.byteLength,
    );
    let res;
    try {
      res = await this._fetch(
        `${this._baseUrl}/api/upload/${this._sessionId}/${this._speakerId}`
        + `/${chunk.segmentId}/${chunk.chunkIndex}`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/octet-stream',
            'X-Sample-Rate': String(chunk.sampleRate ?? A.RAW_SAMPLE_RATE),
            'X-Sample-Count': String(chunk.samples.length),
            'X-First-Sample-Index': String(chunk.firstSampleIndex),
            'Content-MD5': chunk.md5,
          },
          body,
        },
      );
    } catch (e) {
      // 网络层错误：可重试
      throw new ChunkUploadError(`网络错误：${e.message}`, {
        retryable: true, segmentId: chunk.segmentId, chunkIndex: chunk.chunkIndex,
      });
    }

    if (res.status === 200 || res.status === 201) return;

    let detail = '';
    try {
      detail = (await res.text()).slice(0, 200);
    } catch {
      // 忽略读取失败
    }
    throw new ChunkUploadError(`上传失败 HTTP ${res.status}：${detail}`, {
      status: res.status,
      retryable: !NON_RETRYABLE.has(res.status),
      segmentId: chunk.segmentId,
      chunkIndex: chunk.chunkIndex,
    });
  }
}

/**
 * HTTP 传输层基础件：请求体读取、请求头解析、响应写出。
 *
 * 本文件只处理"传输"语义（字节、头、状态码），不含任何业务逻辑。
 * 业务规则一律下沉到 M1–M4，由 api/server.js 装配调用。
 *
 * 入参校验与错误类型定义在 `common/input.js`（transport 层也要用），
 * 此处再导出以保持既有引用路径不变。
 */
import { CHUNK } from '../../../contracts/index.js';
import { HttpError, INT_RE } from '../common/input.js';

export { HttpError, requireId, requireStr, requirePathInt } from '../common/input.js';

/** 分片请求体上限 = 30s 块字节数（方案 §3.4.1）。超限一律 413，绝不读入内存。 */
export const MAX_CHUNK_BODY_BYTES = CHUNK.BYTES;

/** JSON 请求体上限。传输层保护值，非方案阈值。 */
export const MAX_JSON_BODY_BYTES = 1 << 20;

/** 32 位十六进制 MD5。 */
const MD5_RE = /^[0-9a-fA-F]{32}$/;

/**
 * 读取请求体，超过 maxBytes 即拒绝（不缓冲超限数据）。
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {number} maxBytes
 * @returns {Promise<Buffer>}
 */
export async function readBody(req, maxBytes) {
  // 先看 Content-Length：超限直接拒，避免为超大请求体分配内存
  const declared = req.headers['content-length'];
  if (declared !== undefined) {
    const n = Number(declared);
    if (!Number.isInteger(n) || n < 0) {
      throw new HttpError(400, `Content-Length 非法：${declared}`);
    }
    if (n > maxBytes) {
      throw new HttpError(413, `请求体 ${n} 字节超过上限 ${maxBytes} 字节`);
    }
  }

  /** @type {Buffer[]} */
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of req) {
      total += chunk.length;
      if (total > maxBytes) {
        // 不调用 req.destroy()：那会让客户端在写完之前收到 RST，读不到 413，
        // 上传端会误判为网络错误而无限重试。此处停止缓冲并抛错，
        // 剩余请求体由 Node 在响应结束后自动丢弃（不占内存）。
        throw new HttpError(413, `请求体超过上限 ${maxBytes} 字节`);
      }
      chunks.push(chunk);
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    throw new HttpError(400, `读取请求体失败：${e.message}`);
  }
  return Buffer.concat(chunks, total);
}

/**
 * 读取并解析 JSON 请求体。
 *
 * @param {import('node:http').IncomingMessage} req
 * @returns {Promise<any>}
 */
export async function readJsonBody(req) {
  const buf = await readBody(req, MAX_JSON_BODY_BYTES);
  if (buf.length === 0) return {};
  let parsed;
  try {
    parsed = JSON.parse(buf.toString('utf8'));
  } catch (e) {
    throw new HttpError(400, `请求体不是合法 JSON：${e.message}`);
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return parsed;
}

/**
 * 取必填的非负整数请求头。
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string} name
 * @returns {number}
 */
export function requireIntHeader(headers, name) {
  const raw = headers[name.toLowerCase()];
  if (raw === undefined || raw === '') {
    throw new HttpError(400, `缺少请求头 ${name}`);
  }
  const s = Array.isArray(raw) ? raw[0] : raw;
  if (!INT_RE.test(s)) {
    throw new HttpError(400, `请求头 ${name} 必须为非负整数：${s}`);
  }
  const n = Number(s);
  if (!Number.isSafeInteger(n)) {
    throw new HttpError(400, `请求头 ${name} 超出安全整数范围：${s}`);
  }
  return n;
}

/**
 * 取必填的 32 位十六进制 MD5 请求头（线协议约定 hex，而非 RFC 的 base64）。
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @param {string} name
 * @returns {string} 小写 hex
 */
export function requireMd5Header(headers, name) {
  const raw = headers[name.toLowerCase()];
  if (raw === undefined || raw === '') {
    throw new HttpError(400, `缺少请求头 ${name}`);
  }
  const s = (Array.isArray(raw) ? raw[0] : raw).trim();
  if (!MD5_RE.test(s)) {
    throw new HttpError(400, `请求头 ${name} 必须为 32 位十六进制：${s}`);
  }
  return s.toLowerCase();
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 * @param {Record<string, string>} [headers]
 */
export function sendJson(res, status, payload, headers = {}) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

/**
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {string} message
 * @param {{code?: string|null, details?: unknown, headers?: Record<string,string>}} [extra]
 */
export function sendError(res, status, message, extra = {}) {
  sendJson(
    res,
    status,
    { error: { status, message, code: extra.code ?? null, details: extra.details ?? null } },
    extra.headers ?? {},
  );
}

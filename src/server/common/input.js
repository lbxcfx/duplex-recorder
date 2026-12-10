/**
 * 服务端通用入参校验与错误类型。
 *
 * 独立成模块的原因：`api/`（装配层）与 `transport/`（媒体传输层）都需要
 * 标识符白名单与统一的 HTTP 错误类型，而 transport 不应反向依赖 api。
 */

/** 传输层错误：携带 HTTP 状态码，由各层的顶层统一转成响应。 */
export class HttpError extends Error {
  /**
   * @param {number} status
   * @param {string} message
   * @param {{code?: string, details?: unknown}} [opts]
   */
  constructor(status, message, opts = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = opts.code ?? null;
    this.details = opts.details ?? null;
  }
}

/** 标识符白名单：sessionId / speakerId 等会直接拼进对象 key，必须严格收窄。 */
export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const INT_RE = /^\d+$/;

/**
 * @param {unknown} value
 * @param {string} name
 * @returns {string}
 */
export function requireId(value, name) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new HttpError(400, `${name} 非法（仅允许字母/数字/下划线/连字符，1–64 字符）：${String(value)}`);
  }
  return value;
}

/**
 * @param {unknown} v
 * @param {string} name
 * @returns {string}
 */
export function requireStr(v, name) {
  if (typeof v !== 'string' || v.length === 0) {
    throw new HttpError(400, `${name} 必须为非空字符串`);
  }
  return v;
}

/**
 * 取路径参数中的非负整数。
 * @param {string} v
 * @param {string} name
 * @returns {number}
 */
export function requirePathInt(v, name) {
  if (!INT_RE.test(v)) {
    throw new HttpError(400, `${name} 必须为非负整数：${v}`);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n)) {
    throw new HttpError(400, `${name} 超出安全整数范围：${v}`);
  }
  return n;
}

/**
 * 会中 WebSocket：握手超时 + 断线指数退避重连 + 发送背压（审查 M4 / m1 / m2）。
 *
 * - 首次连接：open 与 `joined` 回执各有超时；服务端 `error` 回执按状态码分类：
 *   401/403/404 为致命（令牌失效/会话不存在），其余（如 409 旧连接尚未被服务端
 *   判离）可重试。
 * - 断线：同一 identity 指数退避重连；每次重连前调用 `beforeReconnect()`，
 *   由调用方确认会话仍在录制（否则停止重连、进入结算）。
 * - 背压：`bufferedAmount` 超过阈值时丢弃媒体帧（参考轨允许缺口，按 loss 标注），
 *   绝不让发送缓冲在弱网下无限增长。控制消息不受影响。
 */
import { t } from '../i18n/index.js';

export const SOCKET_POLICY = Object.freeze({
  OPEN_TIMEOUT_MS: 8000,
  JOIN_TIMEOUT_MS: 8000,
  BASE_DELAY_MS: 500,
  MAX_DELAY_MS: 10000,
  /** 约 1.3s 的 48k PCM 媒体帧 */
  MAX_BUFFERED_BYTES: 128 * 1024,
});

/**
 * @param {number} attempt 从 0 开始
 * @param {() => number} [random]
 * @returns {number}
 */
export function reconnectDelayMs(attempt, random = Math.random) {
  const base = Math.min(SOCKET_POLICY.BASE_DELAY_MS * (2 ** Math.min(attempt, 10)), SOCKET_POLICY.MAX_DELAY_MS);
  return Math.round(base * (0.5 + 0.5 * random()));
}

/**
 * @param {number} bufferedAmount
 * @param {number} [max]
 * @returns {boolean}
 */
export function shouldDropMedia(bufferedAmount, max = SOCKET_POLICY.MAX_BUFFERED_BYTES) {
  return !(bufferedAmount <= max);
}

/** @param {number|undefined} status */
export function isFatalJoinStatus(status) {
  return status === 401 || status === 403 || status === 404;
}

export class RoomSocketError extends Error {
  constructor(message, { status = null, fatal = false } = {}) {
    super(message);
    this.name = 'RoomSocketError';
    this.status = status;
    this.fatal = fatal;
  }
}

const OPEN = 1;

export class RoomSocket {
  /**
   * @param {Object} o
   * @param {() => string} o.url 每次连接时取（令牌可能刷新）
   * @param {any} [o.WebSocketCtor]
   * @param {(msg: any) => void} [o.onText] 已解析的控制消息（joined 之后）
   * @param {(data: ArrayBuffer) => void} [o.onBinary]
   * @param {(s: {state: string, attempt?: number, delayMs?: number, error?: string}) => void} [o.onStatus]
   * @param {(joined: any, info: {reconnect: boolean}) => void} [o.onJoined]
   * @param {(err: RoomSocketError) => void} [o.onFatal]
   * @param {() => Promise<boolean>} [o.beforeReconnect] false → 停止重连
   * @param {(fn: Function, ms: number) => any} [o.setTimer]
   * @param {(t: any) => void} [o.clearTimer]
   * @param {() => number} [o.random]
   */
  constructor({
    url, WebSocketCtor = globalThis.WebSocket,
    onText = () => {}, onBinary = () => {}, onStatus = () => {}, onJoined = () => {},
    onFatal = () => {}, beforeReconnect = async () => true,
    setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t),
    random = Math.random,
  }) {
    this._url = url;
    this._Ctor = WebSocketCtor;
    this._onText = onText;
    this._onBinary = onBinary;
    this._onStatus = onStatus;
    this._onJoined = onJoined;
    this._onFatal = onFatal;
    this._beforeReconnect = beforeReconnect;
    this._setTimer = setTimer;
    this._clearTimer = clearTimer;
    this._random = random;
    /** @type {any} */
    this._ws = null;
    this._closed = false;
    this._joinedOnce = false;
    this._attempt = 0;
    this._reconnectTimer = null;
    this.droppedMediaFrames = 0;
    this.reconnects = 0;
  }

  /** @returns {boolean} */
  get isOpen() {
    return !!this._ws && this._ws.readyState === OPEN && this._joined === true;
  }

  /**
   * 首次连接：成功返回 joined 回执；失败抛 RoomSocketError（不自动重连）。
   * @returns {Promise<any>}
   */
  connect() {
    return this._dial(false);
  }

  /**
   * @param {boolean} reconnect
   * @returns {Promise<any>}
   */
  _dial(reconnect) {
    return new Promise((resolve, reject) => {
      if (this._closed) {
        reject(new RoomSocketError(t('连接已关闭')));
        return;
      }
      let ws;
      try {
        ws = new this._Ctor(this._url());
      } catch (e) {
        reject(new RoomSocketError(t('WebSocket 创建失败：{0}', e.message)));
        return;
      }
      ws.binaryType = 'arraybuffer';
      this._ws = ws;
      this._joined = false;
      let settled = false;
      const finish = (err, val) => {
        if (settled) return;
        settled = true;
        this._clearTimer(timer);
        if (err) {
          try { ws.close(); } catch { /* 忽略 */ }
          reject(err);
        } else {
          resolve(val);
        }
      };
      let timer = this._setTimer(() => finish(new RoomSocketError(t('连接超时'))), SOCKET_POLICY.OPEN_TIMEOUT_MS);

      ws.onopen = () => {
        this._clearTimer(timer);
        timer = this._setTimer(() => finish(new RoomSocketError(t('入会回执超时'))), SOCKET_POLICY.JOIN_TIMEOUT_MS);
      };
      ws.onerror = () => {
        if (!settled) finish(new RoomSocketError(t('WebSocket 连接失败')));
      };
      ws.onmessage = (ev) => {
        if (typeof ev.data !== 'string') {
          if (this._joined) this._onBinary(ev.data);
          return;
        }
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (!this._joined) {
          if (msg.t === 'joined') {
            this._joined = true;
            this._joinedOnce = true;
            this._attempt = 0;
            finish(null, msg);
            this._onStatus({ state: 'open' });
            this._onJoined(msg, { reconnect });
          } else if (msg.t === 'error') {
            finish(new RoomSocketError(msg.message ?? t('入会被拒绝'), {
              status: msg.status ?? null, fatal: isFatalJoinStatus(msg.status),
            }));
          }
          return;
        }
        this._onText(msg);
      };
      ws.onclose = () => {
        if (!settled) finish(new RoomSocketError(t('连接被服务端关闭')));
        const wasJoined = this._joined;
        this._joined = false;
        if (this._ws === ws && wasJoined && !this._closed) this._scheduleReconnect();
      };
    });
  }

  _scheduleReconnect() {
    if (this._closed || this._reconnectTimer) return;
    const delayMs = reconnectDelayMs(this._attempt, this._random);
    this._onStatus({ state: 'reconnecting', attempt: this._attempt + 1, delayMs });
    this._attempt += 1;
    this._reconnectTimer = this._setTimer(async () => {
      this._reconnectTimer = null;
      if (this._closed) return;
      let go = true;
      try {
        go = await this._beforeReconnect();
      } catch {
        go = true;   // 状态查询本身失败（仍在断网）→ 继续尝试
      }
      if (!go || this._closed) {
        this.close();
        this._onStatus({ state: 'closed' });
        return;
      }
      try {
        await this._dial(true);
        this.reconnects += 1;
      } catch (e) {
        if (e.fatal) {
          this.close();
          this._onFatal(e);
          return;
        }
        this._scheduleReconnect();
      }
    }, delayMs);
  }

  /**
   * @param {object} obj
   * @returns {boolean} 是否已发送
   */
  sendJson(obj) {
    if (!this.isOpen) return false;
    try {
      this._ws.send(JSON.stringify(obj));
      return true;
    } catch {
      return false;
    }
  }

  /**
   * 发送媒体帧（头 + PCM）。断线或背压时丢弃。
   * @param {object} header
   * @param {ArrayBuffer} payload
   * @returns {boolean}
   */
  sendMedia(header, payload) {
    if (!this.isOpen || shouldDropMedia(this._ws.bufferedAmount ?? 0)) {
      this.droppedMediaFrames += 1;
      return false;
    }
    try {
      this._ws.send(JSON.stringify(header));
      this._ws.send(payload);
      return true;
    } catch {
      this.droppedMediaFrames += 1;
      return false;
    }
  }

  /**
   * 连接假死（弱网下 TCP 半开：看似 open，实际收发都已停滞）：丢弃当前连接并立即重连。
   * 不等浏览器的 close 握手（假死连接上 onclose 可能迟迟不触发）。服务端对同一身份的
   * 新连接做"接管"，无需等旧连接超时。
   */
  reconnectNow() {
    if (this._closed || this._reconnectTimer || !this._joined) return;
    const ws = this._ws;
    if (ws) {
      ws.onclose = null;
      ws.onmessage = null;
      ws.onerror = null;
      try { ws.close(4001, 'stale'); } catch { /* 已关闭 */ }
    }
    this._ws = null;
    this._joined = false;
    this._attempt = 0;
    this._scheduleReconnect();
  }

  /**
   * 网络恢复（浏览器 online 事件，如 Windows 切换 Wi-Fi 后）：正在退避等待重连时
   * 不再等计时器（断网越久退避越长，最长 10s），立即发起下一次重连。
   */
  retryNow() {
    if (this._closed || !this._reconnectTimer) return;
    this._clearTimer(this._reconnectTimer);
    this._reconnectTimer = null;
    this._attempt = 0;
    this._scheduleReconnect();
  }

  /** 永久关闭（不再重连）。服务端据此记录离场。 */
  close() {
    this._closed = true;
    if (this._reconnectTimer) {
      this._clearTimer(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    const ws = this._ws;
    this._ws = null;
    this._joined = false;
    try { ws?.close(1000, 'leave'); } catch { /* 已关闭 */ }
  }
}

/**
 * 最小 RFC 6455 服务端实现（握手 + 帧编解码 + 连接封装）。
 *
 * 为什么手写：本项目服务端保持**零依赖**（架构 §1.2），而 Node 标准库没有
 * WebSocket 服务端（只有 Node 22+ 的全局 `WebSocket` **客户端**）。
 *
 * 覆盖范围：文本帧、二进制帧、分片、ping/pong、close、掩码校验、长度上限。
 * 不支持：permessage-deflate 扩展、RSV 位（遇到即协议错误）。
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** WebSocket 操作码。 */
export const OP = Object.freeze({
  CONT: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
});

/** 单条消息上限。传输层保护值：PCM 帧 1920 字节、控制消息数十字节，1MB 绰绰有余。 */
export const WS_MAX_MESSAGE_BYTES = 1 << 20;

/** 协议错误：携带 WebSocket 关闭码。 */
export class WsProtocolError extends Error {
  /**
   * @param {number} code WebSocket 关闭码（1002 协议错误 / 1009 消息过大）
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.name = 'WsProtocolError';
    this.code = code;
  }
}

/**
 * 计算 `Sec-WebSocket-Accept`（RFC 6455 §4.2.2）。
 * @param {string} key
 * @returns {string}
 */
export function acceptKey(key) {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/**
 * 校验握手请求头。
 * @param {import('node:http').IncomingHttpHeaders} headers
 * @returns {string|null} 合法返回 null，否则返回错误说明
 */
export function validateHandshake(headers) {
  if (String(headers.upgrade ?? '').toLowerCase() !== 'websocket') {
    return 'Upgrade 必须为 websocket';
  }
  const connection = String(headers.connection ?? '').toLowerCase();
  if (!connection.split(',').map((s) => s.trim()).includes('upgrade')) {
    return 'Connection 必须包含 Upgrade';
  }
  if (String(headers['sec-websocket-version']) !== '13') {
    return 'Sec-WebSocket-Version 必须为 13';
  }
  const key = headers['sec-websocket-key'];
  if (typeof key !== 'string' || key.length === 0) {
    return '缺少 Sec-WebSocket-Key';
  }
  return null;
}

/**
 * 编码服务端帧（服务端帧**不得**掩码）。
 * @param {number} opcode
 * @param {Buffer} [payload]
 * @returns {Buffer}
 */
export function encodeFrame(opcode, payload = Buffer.alloc(0)) {
  const len = payload.length;
  /** @type {Buffer} */
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | opcode;
  return Buffer.concat([header, payload]);
}

/**
 * 编码 close 帧载荷。
 * @param {number} code
 * @param {string} [reason]
 * @returns {Buffer}
 */
export function encodeClosePayload(code, reason = '') {
  const reasonBuf = Buffer.from(reason, 'utf8');
  // 关闭码 2 字节 + 原因；RFC 要求控制帧总长 ≤ 125
  const truncated = reasonBuf.subarray(0, 123);
  const out = Buffer.alloc(2 + truncated.length);
  out.writeUInt16BE(code, 0);
  truncated.copy(out, 2);
  return out;
}

/**
 * 增量帧解析器：喂入字节流，吐出**完整消息**（已处理分片与控制帧）。
 */
export class FrameParser {
  /** @param {{maxMessageBytes?: number}} [opts] */
  constructor({ maxMessageBytes = WS_MAX_MESSAGE_BYTES } = {}) {
    this._max = maxMessageBytes;
    /** @type {Buffer} */
    this._buf = Buffer.alloc(0);
    /** @type {Buffer[]} */
    this._fragments = [];
    /** @type {number|null} */
    this._fragOpcode = null;
    this._fragBytes = 0;
  }

  /**
   * @param {Buffer} chunk
   * @returns {Array<{opcode: number, payload: Buffer}>} 完整消息
   * @throws {WsProtocolError}
   */
  push(chunk) {
    this._buf = this._buf.length === 0 ? chunk : Buffer.concat([this._buf, chunk]);
    /** @type {Array<{opcode:number, payload:Buffer}>} */
    const out = [];
    for (;;) {
      const f = this._readFrame();
      if (!f) break;

      if (f.opcode === OP.CONT) {
        if (this._fragOpcode === null) {
          throw new WsProtocolError(1002, '收到无起始帧的 continuation 帧');
        }
        this._fragments.push(f.payload);
        this._fragBytes += f.payload.length;
        if (this._fragBytes > this._max) {
          throw new WsProtocolError(1009, `分片消息累计 ${this._fragBytes} 字节超过上限 ${this._max}`);
        }
        if (f.fin) {
          out.push({ opcode: this._fragOpcode, payload: Buffer.concat(this._fragments, this._fragBytes) });
          this._fragments = [];
          this._fragOpcode = null;
          this._fragBytes = 0;
        }
        continue;
      }

      // 控制帧：不得分片，已在 _readFrame 内校验
      if (f.opcode === OP.CLOSE || f.opcode === OP.PING || f.opcode === OP.PONG) {
        out.push({ opcode: f.opcode, payload: f.payload });
        continue;
      }

      if (f.opcode !== OP.TEXT && f.opcode !== OP.BINARY) {
        throw new WsProtocolError(1002, `未知 opcode：${f.opcode}`);
      }

      if (f.fin) {
        out.push({ opcode: f.opcode, payload: f.payload });
      } else {
        this._fragOpcode = f.opcode;
        this._fragments = [f.payload];
        this._fragBytes = f.payload.length;
      }
    }
    return out;
  }

  /**
   * 尝试从缓冲读出一帧；数据不足返回 null。
   * @returns {{fin: boolean, opcode: number, payload: Buffer}|null}
   */
  _readFrame() {
    const b = this._buf;
    if (b.length < 2) return null;

    const b0 = b[0];
    const b1 = b[1];
    const fin = (b0 & 0x80) !== 0;
    const rsv = b0 & 0x70;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let offset = 2;

    if (rsv !== 0) throw new WsProtocolError(1002, 'RSV 位必须为 0（未协商扩展）');

    if (len === 126) {
      if (b.length < offset + 2) return null;
      len = b.readUInt16BE(offset);
      offset += 2;
    } else if (len === 127) {
      if (b.length < offset + 8) return null;
      const big = b.readBigUInt64BE(offset);
      if (big > BigInt(this._max)) {
        throw new WsProtocolError(1009, `帧长度 ${big} 超过上限 ${this._max}`);
      }
      len = Number(big);
      offset += 8;
    }

    if (len > this._max) {
      throw new WsProtocolError(1009, `帧长度 ${len} 超过上限 ${this._max}`);
    }
    // RFC 6455 §5.1：客户端发往服务端的帧必须掩码
    if (!masked) throw new WsProtocolError(1002, '客户端帧必须掩码');
    if (b.length < offset + 4 + len) return null;

    const mask = b.subarray(offset, offset + 4);
    offset += 4;
    const payload = Buffer.from(b.subarray(offset, offset + len));
    for (let i = 0; i < len; i += 1) payload[i] ^= mask[i & 3];
    offset += len;

    this._buf = b.subarray(offset);

    if ((opcode & 0x8) !== 0) {
      if (!fin) throw new WsProtocolError(1002, '控制帧不得分片');
      if (len > 125) throw new WsProtocolError(1002, '控制帧载荷不得超过 125 字节');
    }

    return { fin, opcode, payload };
  }
}

/**
 * 单条 WebSocket 连接。
 *
 * 事件：`message`（{opcode, payload}）、`close`（code）、`error`（Error）。
 */
export class WsConnection extends EventEmitter {
  /** @param {import('node:net').Socket} socket 已完成握手的套接字 */
  constructor(socket) {
    super();
    this._socket = socket;
    this._parser = new FrameParser();
    this._closeSent = false;
    /** @type {boolean} */
    this.closed = false;
    /** 最近一次收到对端任何数据的时刻（Date.now 毫秒，仅用于存活检测，不进时间轴） */
    this.lastSeenAt = Date.now();

    // 实时语音：禁用 Nagle，20ms 小帧不被合并延迟
    socket.setNoDelay?.(true);
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this._onSocketClose());
    socket.on('error', (e) => this.emit('error', e));
  }

  /** @param {Buffer} chunk */
  _onData(chunk) {
    this.lastSeenAt = Date.now();
    let messages;
    try {
      messages = this._parser.push(chunk);
    } catch (e) {
      if (e instanceof WsProtocolError) {
        this.close(e.code, e.message);
      } else {
        this.emit('error', e);
        this.close(1011, '内部错误');
      }
      return;
    }
    for (const m of messages) {
      if (m.opcode === OP.PING) {
        this._write(encodeFrame(OP.PONG, m.payload));
      } else if (m.opcode === OP.PONG) {
        // 忽略
      } else if (m.opcode === OP.CLOSE) {
        const code = m.payload.length >= 2 ? m.payload.readUInt16BE(0) : 1005;
        this.close(code === 1005 ? 1000 : code, '');
        return;
      } else {
        this.emit('message', m);
      }
    }
  }

  /** @param {Buffer} frame */
  _write(frame) {
    if (this.closed || this._socket.destroyed) return;
    this._socket.write(frame);
  }

  /** @param {string} text */
  sendText(text) {
    this._write(encodeFrame(OP.TEXT, Buffer.from(text, 'utf8')));
  }

  /** @param {Buffer} payload */
  sendBinary(payload) {
    this._write(encodeFrame(OP.BINARY, payload));
  }

  /** @returns {number} 套接字尚未写出的字节数（背压判断用） */
  get bufferedBytes() {
    return this._socket.writableLength ?? 0;
  }

  /** 强制断开（存活检测超时 / 对端不响应 close 时使用）。 */
  terminate() {
    this._closeSent = true;
    if (!this._socket.destroyed) this._socket.destroy();
  }

  /** @param {Buffer} [payload] */
  ping(payload = Buffer.alloc(0)) {
    this._write(encodeFrame(OP.PING, payload));
  }

  /**
   * 发送 close 帧并结束连接（幂等）。
   * @param {number} [code]
   * @param {string} [reason]
   */
  close(code = 1000, reason = '') {
    if (this._closeSent) return;
    this._closeSent = true;
    if (!this.closed && !this._socket.destroyed) {
      this._socket.write(encodeFrame(OP.CLOSE, encodeClosePayload(code, reason)));
      this._socket.end();
      // 对端不回 close / 不关 TCP 时兜底销毁，避免半开连接泄漏
      const t = setTimeout(() => this.terminate(), 5000);
      t.unref?.();
    }
  }

  _onSocketClose() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', 1006);
  }
}

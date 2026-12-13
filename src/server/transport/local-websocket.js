/**
 * M6 媒体传输抽象 + 本地 WebSocket 参考实现。
 *
 * 架构 §1.2：媒体传输可插拔——定义 `MediaTransport` 接口，提供
 * `LocalWebSocketTransport`（参考实现）与未来的 `LiveKitTransport`（生产适配）。
 * 本机无 LiveKit 运行时，故先用参考实现跑通全链路；LiveKit 只需实现同一接口。
 *
 * 线协议（方案 §2.4）：
 *   WS /api/ws?session=<id>&identity=<id>&kind=standard|recorder[&speaker=<speakerId>]
 *   服务端 → 客户端：joined / peer-joined / peer-left / track-muted / track-unmuted / state / t-end / error
 *   客户端 → 服务端：{t:"audio", seq, rtp_ts, samples, plc, muted_frames?} + 紧随其后的二进制 PCM16LE 帧
 *     （方案 v3.1：载荷为 16k、每帧 320 采样；rtp_ts 为 16k 时钟）
 *     （muted_frames：紧邻本帧之前因闭麦未上行的帧数；客户端闭麦期间不发媒体帧）
 *                    {t:"mute"} / {t:"unmute"} / {t:"hello", speaker_id}
 *
 * 关键约束：
 *   - 媒体帧到达时刻取服务端单调时钟（方案 §3.1），禁用 Date.now()
 *   - 媒体帧按到达顺序**同步**写入录制器，不经异步队列（保序是 RTP 定位的前提）
 *   - 录制 Bot 只参与主备领导权，不发布音频；Leader 掉线即触发 switchover
 */
import { EventEmitter } from 'node:events';
import { A, RECORDER, SESSION, PORTAL } from '../../../contracts/index.js';
import { HttpError, requireId } from '../common/input.js';
import { State } from '../orchestrator/session.js';
import { assertIdentityOwnedBy, assertSpeakerOwnedBy, isLoopback } from '../common/identity.js';
import {
  encodeDownlink, DOWNLINK_MAX_BUFFERED_BYTES,
} from './downlink.js';
import {
  OP, WsConnection, acceptKey, validateHandshake,
} from './ws.js';

/**
 * @typedef {Object} ParticipantInfo
 * @property {string} identity
 * @property {'standard'|'recorder'} kind
 * @property {string|null} speakerId
 * @property {boolean} muted
 * @property {number} joinedAtMonoMs
 */

/**
 * @typedef {Object} JoinTicket
 * @property {string} roomId
 * @property {string} identity
 * @property {'standard'|'recorder'} kind
 * @property {string|null} speakerId
 * @property {number} joinedAtMonoMs
 * @property {number|null} t0MonoMs
 * @property {number} maxParticipants
 */

/** 简易异步队列：供 `subscribe()` 暴露 AsyncIterable。 */
class AsyncQueue {
  constructor() {
    /** @type {any[]} */
    this._items = [];
    /** @type {Array<(r: any) => void>} */
    this._waiters = [];
    this._done = false;
  }

  /** @param {any} item */
  push(item) {
    const w = this._waiters.shift();
    if (w) w({ value: item, done: false });
    else this._items.push(item);
  }

  close() {
    this._done = true;
    for (const w of this._waiters.splice(0)) w({ value: undefined, done: true });
  }

  [Symbol.asyncIterator]() {
    const q = this;
    return {
      next() {
        if (q._items.length > 0) return Promise.resolve({ value: q._items.shift(), done: false });
        if (q._done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => q._waiters.push(resolve));
      },
      return() {
        q.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}

/**
 * 把 PCM 字节安全地转成 Int16Array 视图。
 *
 * Node Buffer 走内存池时 `byteOffset` 可能为奇数，而 `Int16Array` 要求 2 字节对齐，
 * 直接取视图会抛 RangeError。此时先拷到对齐的缓冲。
 *
 * @param {Buffer} payload
 * @param {number} samples
 * @returns {Int16Array}
 */
function toInt16View(payload, samples) {
  if (payload.byteOffset % 2 === 0) {
    return new Int16Array(payload.buffer, payload.byteOffset, samples);
  }
  const aligned = Buffer.alloc(payload.length);
  payload.copy(aligned);
  return new Int16Array(aligned.buffer, aligned.byteOffset, samples);
}

export class LocalWebSocketTransport extends EventEmitter {
  /**
   * @param {Object} deps
   * @param {import('../orchestrator/session.js').SessionOrchestrator} deps.orchestrator
   * @param {import('../recorder/recorder.js').RecorderRegistry} [deps.recorders]
   * @param {import('../orchestrator/clock.js').MonotonicClock} deps.clock
   * @param {{error: (msg: string, e?: unknown) => void}} [deps.logger]
   * @param {import('../portal/auth.js').AuthService} [deps.auth] 门户账号：启用后真人入会须携带有效令牌
   */
  constructor({
    orchestrator, recorders = null, clock, logger = console, auth = null,
    recorderToken = null, heartbeat = { pingAfterMs: 10_000, timeoutMs: 30_000 },
  }) {
    super();
    this._orchestrator = orchestrator;
    this._recorders = recorders;
    this._clock = clock;
    this._logger = logger;
    this._auth = auth;
    /** 录制 Bot 接入口令（门户启用时 kind=recorder 必须携带；未配置则仅允许本机回环接入） */
    this._recorderToken = recorderToken;
    this._heartbeat = heartbeat;
    /** 同一连接的媒体写入错误限流：identity → 上次报错时刻 */
    this._lastFrameErrorAt = new Map();

    /** @type {Map<string, {roomId: string, maxParticipants: number, members: Map<string, any>, lastState: string|null, lastTEnd: number|null}>} */
    this._rooms = new Map();
    /** @type {Map<string, AsyncQueue>} `${roomId}|${identity}` → 订阅队列 */
    this._subs = new Map();
  }

  // ───────────────────────── MediaTransport 接口 ─────────────────────────

  /**
   * @param {string} roomId
   * @param {{maxParticipants?: number}} [opts]
   */
  async createRoom(roomId, { maxParticipants = SESSION.MAX_PARTICIPANTS } = {}) {
    requireId(roomId, 'roomId');
    if (!this._rooms.has(roomId)) {
      this._rooms.set(roomId, {
        roomId, maxParticipants, members: new Map(), lastState: null, lastTEnd: null,
      });
    }
  }

  /** @param {string} roomId */
  async closeRoom(roomId) {
    const room = this._rooms.get(roomId);
    if (!room) return;
    this._rooms.delete(roomId);
    // 先摘出成员列表再逐个清理：_removeMember 会从 room.members 中删除
    for (const m of [...room.members.values()]) {
      m.ws?.close(1001, '房间关闭');
      this._removeMember(room, m);
    }
    for (const key of [...this._subs.keys()]) {
      if (key.startsWith(`${roomId}|`)) {
        this._subs.get(key).close();
        this._subs.delete(key);
      }
    }
  }

  /**
   * 移除成员并触发全部副作用（幂等）。
   *
   * 幂等是必需的：`closeRoom` 与 socket 的 `close` 事件可能先后到达同一成员，
   * 必须只广播一次 `peer-left`、只结算一次主备。
   *
   * @param {any} room
   * @param {any} member
   * @returns {boolean} 是否确实移除了该成员
   */
  _removeMember(room, member) {
    if (!room.members.delete(member.identity)) return false;
    try {
      this._orchestrator.leave(room.roomId, member.identity);
    } catch {
      // session 可能已关闭，忽略
    }
    const subKey = `${room.roomId}|${member.identity}`;
    this._subs.get(subKey)?.close();
    this._subs.delete(subKey);
    this.emit('participant-left', { roomId: room.roomId, identity: member.identity });
    this._broadcastExcept(room, member.identity, { t: 'peer-left', identity: member.identity });
    if (member.kind === 'recorder') this._onRecorderLeft(room.roomId, member.identity);
    return true;
  }

  /**
   * @param {string} roomId
   * @param {string} identity
   * @param {'standard'|'recorder'} [kind]
   * @param {{speakerId?: string|null, displayName?: string|null}} [opts]
   * @returns {Promise<JoinTicket>}
   */
  async join(roomId, identity, kind = 'standard', { speakerId = null, displayName = null, listen = true } = {}) {
    requireId(roomId, 'roomId');
    requireId(identity, 'identity');
    if (kind !== 'standard' && kind !== 'recorder') {
      throw new HttpError(400, `kind 必须为 standard | recorder：${String(kind)}`);
    }
    await this.createRoom(roomId);
    const room = this._rooms.get(roomId);
    if (room.members.has(identity)) {
      throw new HttpError(409, `identity 已在房间内：${identity}`);
    }
    // 人数与真人上限由编排器裁定（方案 §3.1：15 真人 + 1 Leader + 1 Standby）
    // displayName 仅会中界面展示（快照 participants.display_name），不进 manifest
    this._orchestrator.join(roomId, identity, kind, { speakerId, displayName });

    const member = {
      identity, kind, speakerId, displayName, muted: false,
      /** 是否接收他人实时语音（下行） */
      listen: kind === 'standard' && listen !== false,
      joinedAtMonoMs: this._clock.nowMs(),
      /** @type {WsConnection|null} */
      ws: null,
    };
    room.members.set(identity, member);

    const session = this._orchestrator.get(roomId);
    this.emit('participant-joined', { roomId, identity, kind });
    return {
      roomId,
      identity,
      kind,
      speakerId,
      joinedAtMonoMs: member.joinedAtMonoMs,
      t0MonoMs: session.t0MonoMs,
      maxParticipants: room.maxParticipants,
    };
  }

  /**
   * 订阅某身份发布的媒体帧。
   * @param {string} roomId
   * @param {string} identity
   * @returns {AsyncIterable<import('../../../contracts/protocol.js').MediaFrame>}
   */
  subscribe(roomId, identity) {
    const key = `${roomId}|${identity}`;
    let q = this._subs.get(key);
    if (!q) {
      q = new AsyncQueue();
      this._subs.set(key, q);
    }
    return q;
  }

  /**
   * 发布一帧媒体。
   *
   * 录制走**同步**写入：参考轨按 RTP 时间戳增量定位（方案 §3.3.2），帧序一旦
   * 乱序就会产生错误空洞，故不经异步队列。
   *
   * @param {string} roomId
   * @param {string} identity
   * @param {object} frame MediaFrame
   */
  publish(roomId, identity, frame) {
    const room = this._rooms.get(roomId);
    const member = room?.members.get(identity);
    if (!member) throw new HttpError(404, `发布者不在房间内：${identity}`);
    // 缺 speakerId 的帧无法归属到任何参考轨，必须拒绝而不是静默丢弃
    if (!frame.speakerId) {
      throw new HttpError(400, 'frame.speakerId 缺失，无法归属参考轨');
    }

    const q = this._subs.get(`${roomId}|${identity}`);
    if (q) q.push(frame);

    // 实时语音下行先于参考轨写入：参考轨写入异常不应让其他人听不到
    this._forwardDownlink(room, member, frame);

    if (this._recorders) {
      const session = this._orchestrator.get(roomId);
      // 参考轨只接收 RECORDING 期间的帧：CREATED 时 T0 未定（以 now 充当 T0 会让
      // 录制器锚点永久错位），T_end 冻结后录制器已/将 finalize。其余状态静默丢弃。
      if (session.state !== State.RECORDING || session.t0MonoMs === null) return;
      this._recorders.ensure(roomId, frame.speakerId, session.t0MonoMs).write(frame);
    }
  }

  /**
   * 把一帧上行音频（客户端已抽取为 16k）原样转发给同房间其他收听中的真人。
   * 闭麦成员不转发；接收端积压过多则丢帧（实时语音宁丢勿延迟）。
   * @param {any} room
   * @param {any} member 发送者
   * @param {{seq: number, samples: Int16Array}} frame
   */
  _forwardDownlink(room, member, frame) {
    if (member.kind !== 'standard') return;
    if (member.muted) return;
    let listeners = 0;
    for (const m of room.members.values()) {
      if (m !== member && m.listen && m.ws && !m.ws.closed) listeners += 1;
    }
    if (listeners === 0) return;
    let payload;
    try {
      payload = encodeDownlink(member.identity, frame.seq, frame.samples);
    } catch (e) {
      this._logger.error?.(`[transport] 下行编码失败 ${room.roomId}/${member.identity}`, e);
      return;
    }
    for (const m of room.members.values()) {
      if (m === member || !m.listen || !m.ws || m.ws.closed) continue;
      if (m.ws.bufferedBytes > DOWNLINK_MAX_BUFFERED_BYTES) {
        m.downlinkDropped = (m.downlinkDropped ?? 0) + 1;
        continue;
      }
      m.ws.sendBinary(payload);
    }
  }

  /**
   * @param {string} roomId
   * @param {string} identity
   * @param {boolean} muted
   */
  setMuted(roomId, identity, muted) {
    const room = this._rooms.get(roomId);
    const member = room?.members.get(identity);
    if (!member) throw new HttpError(404, `成员不在房间内：${identity}`);
    if (member.muted === muted) return;
    member.muted = muted;
    this.emit(muted ? 'track-muted' : 'track-unmuted', { roomId, identity });
    this._broadcast(room, { t: muted ? 'track-muted' : 'track-unmuted', identity });
  }

  /**
   * @param {string} roomId
   * @returns {ParticipantInfo[]}
   */
  participants(roomId) {
    const room = this._rooms.get(roomId);
    if (!room) return [];
    return [...room.members.values()].map((m) => ({
      identity: m.identity,
      kind: m.kind,
      speakerId: m.speakerId,
      displayName: m.displayName ?? null,
      muted: m.muted,
      joinedAtMonoMs: m.joinedAtMonoMs,
    }));
  }

  // ───────────────────────── 状态同步 ─────────────────────────

  /**
   * 广播状态迁移与 T_end。由 API 层 tick 周期调用（与编排器同源时钟）。
   */
  sync() {
    const now = Date.now();
    for (const room of [...this._rooms.values()]) {
      // 存活检测：移动端断网常留下半开 TCP，服务端永远收不到 close，
      // 该成员会一直被算作在线（全员离开判定、在线人数全部失真）。
      for (const m of [...room.members.values()]) {
        const ws = m.ws;
        if (!ws || ws.closed) continue;
        const idle = now - ws.lastSeenAt;
        if (idle >= this._heartbeat.timeoutMs) {
          this._logger.error?.(`[transport] 连接 ${idle}ms 无响应，判定失联：${room.roomId}/${m.identity}`);
          ws.terminate();
          this._removeMember(room, m);
        } else if (idle >= this._heartbeat.pingAfterMs) {
          ws.ping();
        }
      }

      if (!this._orchestrator.has(room.roomId)) {
        if (room.members.size === 0) this._rooms.delete(room.roomId);
        continue;
      }
      const session = this._orchestrator.get(room.roomId);
      // 已关闭且无人的房间释放（多会议长期运行时防止 _rooms 无限增长）
      if (session.state === State.CLOSED && room.members.size === 0) {
        this._rooms.delete(room.roomId);
        continue;
      }

      if (session.state !== room.lastState) {
        room.lastState = session.state;
        this._broadcast(room, { t: 'state', state: session.state });
      }
      if (session.tEndMonoMs !== null && room.lastTEnd !== session.tEndMonoMs) {
        room.lastTEnd = session.tEndMonoMs;
        this._broadcast(room, {
          t: 't-end',
          t_end_mono_ms: session.tEndMonoMs,
          duration_ms: session.durationMs,
        });
      }
    }
  }

  /** @param {any} room @param {object} msg */
  _broadcast(room, msg) {
    const text = JSON.stringify(msg);
    for (const m of room.members.values()) m.ws?.sendText(text);
  }

  // ───────────────────────── WS 接入 ─────────────────────────

  /**
   * 处理 HTTP Upgrade，接入一条客户端连接。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} head
   */
  handleUpgrade(req, socket, head) {
    const problem = validateHandshake(req.headers);
    if (problem) {
      this._rejectUpgrade(socket, 400, problem);
      return;
    }

    let params;
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      params = {
        session: requireId(url.searchParams.get('session'), 'session'),
        identity: requireId(url.searchParams.get('identity'), 'identity'),
        kind: url.searchParams.get('kind') ?? 'standard',
        speaker: url.searchParams.get('speaker'),
        name: url.searchParams.get('name'),
        listen: url.searchParams.get('listen') !== '0',
      };
      if (params.speaker !== null) requireId(params.speaker, 'speaker');
      if (params.kind !== 'standard' && params.kind !== 'recorder') {
        throw new HttpError(400, `kind 必须为 standard | recorder：${params.kind}`);
      }
      if (!this._orchestrator.has(params.session)) {
        throw new HttpError(404, `session 不存在：${params.session}`);
      }
      // 门户启用时真人入会须携带有效令牌（URL 参数 token；录制 Bot 走内网免鉴权）
      params.displayName = null;
      if (this._auth && params.kind === 'recorder') {
        const ok = this._recorderToken
          ? url.searchParams.get('token') === this._recorderToken
          : isLoopback(req.socket?.remoteAddress);
        if (!ok) throw new HttpError(403, '录制 Bot 接入口令无效');
      }
      if (this._auth && params.kind === 'standard') {
        const user = this._auth.userForToken(url.searchParams.get('token'));
        if (!user) throw new HttpError(401, '未登录或登录已过期');
        // 身份绑定：identity / speaker 必须属于令牌对应账号，防止冒充他人入会或写他人参考轨
        assertIdentityOwnedBy(params.identity, user.user_id);
        if (params.speaker === null) throw new HttpError(400, '真人入会必须声明 speaker');
        assertSpeakerOwnedBy(params.speaker, user.user_id);
        // 展示名：入会参数优先（用户可改），否则用注册姓名
        const raw = params.name ?? user.display_name;
        params.displayName = String(raw).trim().slice(0, PORTAL.DISPLAY_NAME_MAX_LEN) || user.display_name;
      }
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 400;
      this._rejectUpgrade(socket, status, e.message);
      return;
    }

    // 握手成功
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptKey(req.headers['sec-websocket-key'])}`,
      '',
      '',
    ].join('\r\n'));

    const ws = new WsConnection(socket);
    if (head && head.length > 0) ws._onData(head);

    // 接管：同一真人身份重连时旧连接仍在（弱网下旧 TCP 连接"假死"，服务端要 30s 才判离）。
    // 身份已由令牌校验归属本账号，直接把成员切到新连接，不经离会/入会（不影响在线人数统计）。
    // 仅在门户鉴权启用时接管（identity 已经令牌证明归属本人）；免鉴权部署仍按 409 拒绝，防冒用。
    const existing = this._rooms.get(params.session)?.members.get(params.identity);
    if (this._auth && existing && existing.kind === 'standard' && params.kind === 'standard') {
      const room = this._rooms.get(params.session);
      const old = existing.ws;
      existing.ws = ws;
      existing.listen = params.listen;
      if (params.displayName) existing.displayName = params.displayName;
      this._attach(ws, room, existing);
      try { old?.close(4000, 'replaced'); } catch { /* 旧连接已断 */ }
      const session = this._orchestrator.get(params.session);
      ws.sendText(JSON.stringify({
        t: 'joined',
        identity: existing.identity,
        room: room.roomId,
        speaker_id: existing.speakerId,
        t0_mono_ms: session.t0MonoMs,
        max_participants: SESSION.MAX_PARTICIPANTS,
      }));
      // 他人借此刷新成员列表（接管期间可能错过的状态由客户端定期校对补齐）
      this._broadcastExcept(room, existing.identity, { t: 'peer-joined', identity: existing.identity });
      return;
    }

    // 入房失败也要把连接接上，以便把错误回给客户端
    this.join(params.session, params.identity, params.kind, {
      speakerId: params.speaker, displayName: params.displayName ?? null, listen: params.listen,
    })
      .then((ticket) => {
        const room = this._rooms.get(params.session);
        const member = room.members.get(params.identity);
        member.ws = ws;
        this._attach(ws, room, member);
        ws.sendText(JSON.stringify({
          t: 'joined',
          identity: ticket.identity,
          room: ticket.roomId,
          speaker_id: ticket.speakerId,
          t0_mono_ms: ticket.t0MonoMs,
          max_participants: ticket.maxParticipants,
        }));
        this._broadcastExcept(room, params.identity, { t: 'peer-joined', identity: params.identity });
        if (params.kind === 'recorder') this._onRecorderJoined(params.session, params.identity);
      })
      .catch((e) => {
        ws.sendText(JSON.stringify({
          t: 'error',
          status: e instanceof HttpError ? e.status : 500,
          message: e.message,
        }));
        ws.close(1008, e.message);
      });
  }

  /**
   * @param {WsConnection} ws
   * @param {any} room
   * @param {any} member
   */
  _attach(ws, room, member) {
    /** @type {{seq:number, rtpTs:number, samples:number, plc:boolean, mutedFrames:number}|null} */
    let pendingAudio = null;

    ws.on('message', ({ opcode, payload }) => {
      if (opcode === OP.BINARY) {
        if (!pendingAudio) {
          ws.sendText(JSON.stringify({ t: 'error', status: 400, message: '收到无 audio 头的二进制帧' }));
          return;
        }
        const pending = pendingAudio;
        pendingAudio = null;
        if (payload.length !== pending.samples * A.BYTES_PER_SAMPLE) {
          ws.sendText(JSON.stringify({
            t: 'error',
            status: 400,
            message: `PCM 长度不符：${payload.length} 字节，应为 ${pending.samples * A.BYTES_PER_SAMPLE}`,
          }));
          return;
        }
        if (!member.speakerId) {
          ws.sendText(JSON.stringify({ t: 'error', status: 400, message: '尚未声明 speaker_id' }));
          return;
        }
        try {
          this.publish(room.roomId, member.identity, {
            speakerId: member.speakerId,
            seq: pending.seq,
            rtpTs: pending.rtpTs,
            samples: toInt16View(payload, pending.samples),
            plc: pending.plc,
            mutedFrames: pending.mutedFrames,
            arrivalMonoMs: this._clock.nowMs(),
          });
        } catch (e) {
          // 限流：异常帧可能以 50 帧/秒持续到来，逐帧打日志/回错会拖垮事件循环
          const key = `${room.roomId}|${member.identity}`;
          const now = Date.now();
          if (now - (this._lastFrameErrorAt.get(key) ?? 0) >= 5000) {
            this._lastFrameErrorAt.set(key, now);
            this._logger.error(`[transport] 写入媒体帧失败 ${room.roomId}/${member.identity}`, e);
            ws.sendText(JSON.stringify({ t: 'error', status: 500, message: e.message }));
          }
        }
        return;
      }

      if (opcode !== OP.TEXT) return;
      let msg;
      try {
        msg = JSON.parse(payload.toString('utf8'));
      } catch {
        ws.sendText(JSON.stringify({ t: 'error', status: 400, message: '控制消息不是合法 JSON' }));
        return;
      }
      this._onControl(ws, room, member, msg, (p) => { pendingAudio = p; });
    });

    ws.on('close', () => {
      // 已被同一身份的新连接接管（见 handleUpgrade 的"接管"分支）：旧连接关闭不算离会
      if (member.ws !== ws) return;
      this._removeMember(room, member);
    });

    ws.on('error', (e) => {
      this._logger.error(`[transport] 连接错误 ${room.roomId}/${member.identity}`, e);
    });
  }

  /**
   * @param {WsConnection} ws
   * @param {any} room
   * @param {any} member
   * @param {any} msg
   * @param {(p: any) => void} setPending
   */
  _onControl(ws, room, member, msg, setPending) {
    const t = msg?.t;
    if (t === 'audio') {
      const err = validateAudioHeader(msg);
      if (err) {
        ws.sendText(JSON.stringify({ t: 'error', status: 400, message: err }));
        return;
      }
      setPending({
        seq: msg.seq,
        rtpTs: msg.rtp_ts,
        samples: msg.samples,
        plc: msg.plc === true,
        mutedFrames: msg.muted_frames ?? 0,
      });
      return;
    }
    if (t === 'mute' || t === 'unmute') {
      try {
        this.setMuted(room.roomId, member.identity, t === 'mute');
      } catch (e) {
        ws.sendText(JSON.stringify({ t: 'error', status: 400, message: e.message }));
      }
      return;
    }
    if (t === 'hello') {
      try {
        member.speakerId = requireId(msg.speaker_id, 'speaker_id');
      } catch (e) {
        ws.sendText(JSON.stringify({ t: 'error', status: 400, message: e.message }));
      }
      return;
    }
    if (t === 'ping') {
      ws.sendText(JSON.stringify({ t: 'pong' }));
      return;
    }
    if (t === 'listen') {
      // 收听通道切换：客户端改走 WebRTC 收听时关闭 WS 下行（省带宽），回退时再打开
      if (member.kind === 'standard') member.listen = msg.on === true;
      return;
    }
    ws.sendText(JSON.stringify({ t: 'error', status: 400, message: `未知控制消息：${String(t)}` }));
  }

  // ───────────────────────── 录制器主备 ─────────────────────────

  /**
   * 录制 Bot 入房：Leader 身份即成为当前 Leader（方案 §3.3.1）。
   *
   * 首次就位**不触发 switchover**——没有领导权变更，就没有 part 边界与空窗。
   * 只有 Leader 掉线后由 Standby 接管（或无人接管）才需要切换。
   *
   * @param {string} roomId
   * @param {string} identity
   */
  _onRecorderJoined(roomId, identity) {
    if (!this._recorders) return;
    if (identity.endsWith(RECORDER.LEADER_SUFFIX)) {
      this._recorders.setLeader(roomId, identity);
    }
  }

  /**
   * 录制 Bot 离房：若为 Leader，优先由 Standby 接管，否则标空窗。
   * @param {string} roomId
   * @param {string} identity
   */
  _onRecorderLeft(roomId, identity) {
    if (!this._recorders) return;
    if (!identity.endsWith(RECORDER.LEADER_SUFFIX)) return;
    const room = this._rooms.get(roomId);
    const standby = room
      ? [...room.members.values()].find(
        (m) => m.kind === 'recorder' && m.identity.endsWith(RECORDER.STANDBY_SUFFIX),
      )
      : null;
    // 冷备：Standby 未就绪时 leader_identity 置空，空窗由 loss_mask=3 标注
    this._recorders.switchoverAll(
      roomId,
      standby?.identity ?? null,
      this._lastWrittenRtpTs(roomId),
    );
  }

  /**
   * 收集各说话人 Leader 最后写入的 RTP 时间戳（切换连续性校验用）。
   * @param {string} roomId
   * @returns {Map<string, number>}
   */
  _lastWrittenRtpTs(roomId) {
    /** @type {Map<string, number>} */
    const out = new Map();
    if (!this._recorders) return out;
    for (const speakerId of this._recorders.speakersOf(roomId)) {
      const ts = this._recorders.get(roomId, speakerId)?.lastWrittenRtpTs;
      if (ts !== null && ts !== undefined) out.set(speakerId, ts);
    }
    return out;
  }

  // ───────────────────────── 辅助 ─────────────────────────

  /**
   * @param {any} room
   * @param {string} exceptIdentity
   * @param {object} msg
   */
  _broadcastExcept(room, exceptIdentity, msg) {
    const text = JSON.stringify(msg);
    for (const m of room.members.values()) {
      if (m.identity !== exceptIdentity) m.ws?.sendText(text);
    }
  }

  /**
   * 握手阶段拒绝：直接回 HTTP 响应并断开。
   * @param {import('node:net').Socket} socket
   * @param {number} status
   * @param {string} message
   */
  _rejectUpgrade(socket, status, message) {
    const body = JSON.stringify({ error: { status, message } });
    socket.write([
      `HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : 'Bad Request'}`,
      'Content-Type: application/json; charset=utf-8',
      `Content-Length: ${Buffer.byteLength(body)}`,
      'Connection: close',
      '',
      body,
    ].join('\r\n'));
    socket.destroy();
  }

  /** 关闭全部连接（测试与停机用）。 */
  async dispose() {
    for (const roomId of [...this._rooms.keys()]) {
      await this.closeRoom(roomId);
    }
  }
}

/** muted_frames 上限：整场（含收尾容差）的 20ms 帧数 */
const MAX_MUTED_FRAMES = Math.ceil((SESSION.MAX_SEC * 1000 + SESSION.CLOSE_TOLERANCE_MS) / A.FRAME_MS);

/**
 * 校验 `{t:"audio", ...}` 控制头。
 * @param {any} msg
 * @returns {string|null} 合法返回 null
 */
export function validateAudioHeader(msg) {
  if (!Number.isInteger(msg.seq) || msg.seq < 0) return `seq 必须为非负整数：${String(msg.seq)}`;
  if (!Number.isInteger(msg.rtp_ts) || msg.rtp_ts < 0 || msg.rtp_ts > 0xffffffff) {
    return `rtp_ts 必须为 uint32：${String(msg.rtp_ts)}`;
  }
  if (msg.samples !== A.LIVE_FRAME_SAMPLES) {
    return `samples 必须为 ${A.LIVE_FRAME_SAMPLES}（20ms @${A.LIVE_SAMPLE_RATE}，方案 v3.1 实时链路 16k）：${String(msg.samples)}`;
  }
  if (msg.plc !== undefined && typeof msg.plc !== 'boolean') {
    return `plc 必须为布尔值：${String(msg.plc)}`;
  }
  // 紧邻本帧之前因闭麦未上行的帧数（客户端闭麦不传媒体帧）；上限 = 整场帧数
  if (msg.muted_frames !== undefined
      && (!Number.isInteger(msg.muted_frames) || msg.muted_frames < 0
        || msg.muted_frames > MAX_MUTED_FRAMES)) {
    return `muted_frames 必须为 0–${MAX_MUTED_FRAMES} 的整数：${String(msg.muted_frames)}`;
  }
  return null;
}

export { State };

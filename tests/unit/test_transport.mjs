/**
 * M6 媒体传输层模块测试。
 *
 * 分两层：
 *   1. RFC 6455 帧编解码单测（掩码、分片、控制帧、长度上限、协议错误）
 *   2. LocalWebSocketTransport 端到端：用 Node 内置 WebSocket 客户端连真实监听端口，
 *      验证线协议（joined / peer-* / state / t-end / mute）与媒体帧落盘。
 */
import test from 'node:test';
import { AuthService } from '../../src/server/portal/auth.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

import {
  OP, FrameParser, WsProtocolError, acceptKey, validateHandshake, encodeFrame,
  encodeClosePayload, WS_MAX_MESSAGE_BYTES,
} from '../../src/server/transport/ws.js';
import { LocalWebSocketTransport, validateAudioHeader } from '../../src/server/transport/local-websocket.js';
import { createApiServer } from '../../src/server/api/server.js';
import { SessionOrchestrator, State } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';
import { RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { A, RECORDER, SESSION } from '../../contracts/index.js';

const silentLogger = { error: () => {} };
const FRAME = A.LIVE_FRAME_SAMPLES;   // v3.1 实时链路 / 参考轨 16k

// ───────────────────────── 握手 ─────────────────────────

test('§2.4 acceptKey 符合 RFC 6455 示例', () => {
  // RFC 6455 §1.3 的示例 key/accept 对
  assert.equal(acceptKey('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
});

test('§2.4 validateHandshake：非法握手被识别', () => {
  const ok = {
    upgrade: 'websocket',
    connection: 'keep-alive, Upgrade',
    'sec-websocket-version': '13',
    'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
  };
  assert.equal(validateHandshake(ok), null);
  assert.equal(validateHandshake({ ...ok, upgrade: 'h2c' }), 'Upgrade 必须为 websocket');
  assert.equal(validateHandshake({ ...ok, connection: 'keep-alive' }), 'Connection 必须包含 Upgrade');
  assert.equal(validateHandshake({ ...ok, 'sec-websocket-version': '8' }), 'Sec-WebSocket-Version 必须为 13');
  const noKey = { ...ok };
  delete noKey['sec-websocket-key'];
  assert.equal(validateHandshake(noKey), '缺少 Sec-WebSocket-Key');
});

// ───────────────────────── 帧编码 ─────────────────────────

test('帧编码：三种长度字段', () => {
  const small = encodeFrame(OP.TEXT, Buffer.from('hi'));
  assert.equal(small[0], 0x81, 'FIN + TEXT');
  assert.equal(small[1], 2, '7 位长度');
  assert.equal(small.subarray(2).toString(), 'hi');

  const mid = encodeFrame(OP.BINARY, Buffer.alloc(200));
  assert.equal(mid[1], 126, '16 位长度标记');
  assert.equal(mid.readUInt16BE(2), 200);

  const big = encodeFrame(OP.BINARY, Buffer.alloc(70000));
  assert.equal(big[1], 127, '64 位长度标记');
  assert.equal(Number(big.readBigUInt64BE(2)), 70000);

  // 服务端帧不得掩码
  assert.equal(small[1] & 0x80, 0);
});

test('close 载荷：关闭码 + 原因截断到 125 字节内', () => {
  const p = encodeClosePayload(1002, 'x'.repeat(500));
  assert.ok(p.length <= 125, `close 载荷不得超过 125 字节，实际 ${p.length}`);
  assert.equal(p.readUInt16BE(0), 1002);
});

// ───────────────────────── 帧解析 ─────────────────────────

/** 构造一个已掩码的客户端帧。 */
function clientFrame(opcode, payload, { fin = true, mask = Buffer.from([1, 2, 3, 4]) } = {}) {
  const len = payload.length;
  /** @type {Buffer} */
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = 0x80 | len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = (fin ? 0x80 : 0x00) | opcode;
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) masked[i] ^= mask[i & 3];
  return Buffer.concat([header, mask, masked]);
}

test('帧解析：文本帧解掩码还原', () => {
  const p = new FrameParser();
  const msgs = p.push(clientFrame(OP.TEXT, Buffer.from('hello')));
  assert.equal(msgs.length, 1);
  assert.equal(msgs[0].opcode, OP.TEXT);
  assert.equal(msgs[0].payload.toString(), 'hello');
});

test('帧解析：分片消息拼接为一条', () => {
  const p = new FrameParser();
  const out = [
    ...p.push(clientFrame(OP.TEXT, Buffer.from('ab'), { fin: false })),
    ...p.push(clientFrame(OP.CONT, Buffer.from('cd'), { fin: false })),
    ...p.push(clientFrame(OP.CONT, Buffer.from('ef'), { fin: true })),
  ];
  assert.equal(out.length, 1);
  assert.equal(out[0].opcode, OP.TEXT);
  assert.equal(out[0].payload.toString(), 'abcdef');
});

test('帧解析：字节流切分不影响结果', () => {
  const payload = Buffer.alloc(200).fill(7);
  const frame = clientFrame(OP.BINARY, payload);
  const p = new FrameParser();
  const out = [];
  for (let i = 0; i < frame.length; i += 7) {
    out.push(...p.push(frame.subarray(i, Math.min(i + 7, frame.length))));
  }
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].payload, payload);
});

test('帧解析：一次喂入多帧', () => {
  const p = new FrameParser();
  const buf = Buffer.concat([
    clientFrame(OP.TEXT, Buffer.from('a')),
    clientFrame(OP.TEXT, Buffer.from('b')),
    clientFrame(OP.PING, Buffer.from('c')),
  ]);
  const out = p.push(buf);
  assert.deepEqual(out.map((m) => m.payload.toString()), ['a', 'b', 'c']);
});

test('帧解析：控制帧原样透出', () => {
  const p = new FrameParser();
  const out = p.push(clientFrame(OP.CLOSE, encodeClosePayload(1000, 'bye')));
  assert.equal(out[0].opcode, OP.CLOSE);
  assert.equal(out[0].payload.readUInt16BE(0), 1000);
});

test('帧解析：未掩码的客户端帧 → 协议错误 1002', () => {
  const p = new FrameParser();
  const unmasked = Buffer.from([0x81, 0x02, 0x68, 0x69]);   // FIN+TEXT, len=2, 无掩码
  assert.throws(() => p.push(unmasked), (e) => e instanceof WsProtocolError && e.code === 1002);
});

test('帧解析：RSV 位非零 → 协议错误 1002', () => {
  const p = new FrameParser();
  const frame = clientFrame(OP.TEXT, Buffer.from('x'));
  frame[0] |= 0x40;                                          // 置 RSV1
  assert.throws(() => p.push(frame), (e) => e.code === 1002);
});

test('帧解析：未知 opcode → 协议错误 1002', () => {
  const p = new FrameParser();
  assert.throws(() => p.push(clientFrame(0x3, Buffer.alloc(0))), (e) => e.code === 1002);
});

test('帧解析：无起始帧的 continuation → 协议错误 1002', () => {
  const p = new FrameParser();
  assert.throws(() => p.push(clientFrame(OP.CONT, Buffer.from('x'), { fin: true })), (e) => e.code === 1002);
});

test('帧解析：控制帧分片 → 协议错误 1002', () => {
  const p = new FrameParser();
  assert.throws(() => p.push(clientFrame(OP.PING, Buffer.from('x'), { fin: false })), (e) => e.code === 1002);
});

test('帧解析：控制帧载荷超 125 字节 → 协议错误 1002', () => {
  const p = new FrameParser();
  assert.throws(() => p.push(clientFrame(OP.PING, Buffer.alloc(126))), (e) => e.code === 1002);
});

test('帧解析：单帧超上限 → 1009', () => {
  const p = new FrameParser({ maxMessageBytes: 100 });
  assert.throws(() => p.push(clientFrame(OP.BINARY, Buffer.alloc(101))), (e) => e.code === 1009);
});

test('帧解析：分片累计超上限 → 1009', () => {
  const p = new FrameParser({ maxMessageBytes: 100 });
  p.push(clientFrame(OP.BINARY, Buffer.alloc(60), { fin: false }));
  assert.throws(
    () => p.push(clientFrame(OP.CONT, Buffer.alloc(60), { fin: true })),
    (e) => e.code === 1009,
  );
});

test('帧解析：64 位长度超上限 → 1009（不分配巨型缓冲）', () => {
  const p = new FrameParser({ maxMessageBytes: WS_MAX_MESSAGE_BYTES });
  const header = Buffer.alloc(10);
  header[0] = 0x82;
  header[1] = 0x80 | 127;
  header.writeBigUInt64BE(BigInt('9000000000'), 2);         // 9GB
  assert.throws(() => p.push(header), (e) => e.code === 1009);
});

// ───────────────────────── audio 控制头校验 ─────────────────────────

test('§2.4 audio 控制头校验', () => {
  const ok = { t: 'audio', seq: 0, rtp_ts: 5913600, samples: FRAME, plc: false };
  assert.equal(validateAudioHeader(ok), null);
  assert.equal(validateAudioHeader({ ...ok, plc: undefined }), null);

  for (const bad of [
    { ...ok, seq: -1 },
    { ...ok, seq: 1.5 },
    { ...ok, rtp_ts: -1 },
    { ...ok, rtp_ts: 0x1_0000_0000 },      // 超 uint32
    { ...ok, samples: 480 },
    { ...ok, samples: 0 },
    { ...ok, plc: 'yes' },
  ]) {
    assert.notEqual(validateAudioHeader(bad), null, `应拒绝：${JSON.stringify(bad)}`);
  }
});

// ───────────────────────── 端到端脚手架 ─────────────────────────

async function withTransport(fn) {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const recorders = new RecorderRegistry({ store, clock });
  const orchestrator = new SessionOrchestrator({ clock });
  const transport = new LocalWebSocketTransport({
    orchestrator, recorders, clock, logger: silentLogger,
  });
  const api = createApiServer({
    orchestrator, uploads, recorders, transport, logger: silentLogger,
  });
  const { url } = await api.listen(0, '127.0.0.1');
  const wsUrl = url.replace('http://', 'ws://');
  try {
    await fn({ url, wsUrl, api, clock, store, uploads, recorders, orchestrator, transport });
  } finally {
    await transport.dispose();
    await api.close();
  }
}

/** 建会话并开始录制。 */
async function boot(url, sessionId = 's1') {
  await fetch(`${url}/api/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionId, topic: 't', language: 'de', recordTime: '20261209_180000',
    }),
  });
  await fetch(`${url}/api/session/${sessionId}/start`, { method: 'POST' });
}

/**
 * 连一条 WS 并收集消息。
 * @returns {Promise<{ws: WebSocket, msgs: any[], waitFor: (t: string, ms?: number) => Promise<any>, send: (o: any) => void, sendBin: (b: Buffer) => void, closed: Promise<number>}>}
 */
function connect(wsUrl, query) {
  const ws = new WebSocket(`${wsUrl}/api/ws?${query}`);
  ws.binaryType = 'arraybuffer';
  /** @type {any[]} */
  const msgs = [];
  /** @type {Array<{t: string, resolve: (v: any) => void}>>} */
  const waiters = [];
  let closeResolve;
  const closed = new Promise((r) => { closeResolve = r; });

  ws.addEventListener('message', (ev) => {
    const m = typeof ev.data === 'string' ? JSON.parse(ev.data) : { t: '__binary__' };
    msgs.push(m);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].t === m.t) {
        waiters.splice(i, 1)[0].resolve(m);
        break;
      }
    }
  });
  ws.addEventListener('close', (ev) => closeResolve(ev.code));

  const waitFor = (t, ms = 2000) => {
    const hit = msgs.find((m) => m.t === t);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待 ${t} 超时；已收到 ${JSON.stringify(msgs)}`)), ms);
      waiters.push({ t, resolve: (v) => { clearTimeout(timer); resolve(v); } });
    });
  };

  return {
    ws,
    msgs,
    waitFor,
    closed,
    send: (o) => ws.send(JSON.stringify(o)),
    sendBin: (b) => ws.send(b),
    ready: new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve);
      ws.addEventListener('error', () => reject(new Error('WS 连接失败')));
    }),
  };
}

/** 等到条件成立（轮询，避免依赖固定时序）。 */
async function until(pred, ms = 2000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 10));
  }
}

const pcmFrame = (fill = 1000) => {
  const s = new Int16Array(FRAME).fill(fill);
  return Buffer.from(s.buffer, s.byteOffset, s.byteLength);
};

// ───────────────────────── 端到端：信令 ─────────────────────────

test('§2.4 WS：joined 回执含 t0 与人数上限', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    const joined = await c.waitFor('joined');
    assert.equal(joined.identity, 'u1');
    assert.equal(joined.room, 's1');
    assert.equal(joined.speaker_id, 'spk01');
    assert.equal(joined.t0_mono_ms, 0);
    assert.equal(joined.max_participants, SESSION.MAX_PARTICIPANTS);
    c.ws.close();
  });
});

test('§2.4 WS：peer-joined / peer-left 广播', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const a = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await a.waitFor('joined');
    const b = connect(wsUrl, 'session=s1&identity=u2&kind=standard&speaker=spk02');
    await b.waitFor('joined');

    const pj = await a.waitFor('peer-joined');
    assert.equal(pj.identity, 'u2');

    b.ws.close();
    const pl = await a.waitFor('peer-left');
    assert.equal(pl.identity, 'u2');
    a.ws.close();
  });
});

test('§2.4 WS：mute / unmute 广播', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const a = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await a.waitFor('joined');
    const b = connect(wsUrl, 'session=s1&identity=u2&kind=standard&speaker=spk02');
    await b.waitFor('joined');

    b.send({ t: 'mute' });
    const m = await a.waitFor('track-muted');
    assert.equal(m.identity, 'u2');

    b.send({ t: 'unmute' });
    const u = await a.waitFor('track-unmuted');
    assert.equal(u.identity, 'u2');

    a.ws.close();
    b.ws.close();
  });
});

test('§2.4 WS：tick 广播 state 与 t-end', async () => {
  await withTransport(async ({ url, wsUrl, clock, api }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    // 首次 sync 应广播当前状态
    api.tick();
    const st = await c.waitFor('state');
    assert.equal(st.state, State.RECORDING);

    clock.advance(1000);
    await fetch(`${url}/api/session/s1/end`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'manual' }),
    });
    api.tick();

    const te = await c.waitFor('t-end');
    assert.equal(te.t_end_mono_ms, 1000);
    assert.equal(te.duration_ms, 1000);
    // state 会先后到达多条（RECORDING → UPLOADING），须等迁移后的那一条
    const st2 = await until(() => c.msgs.find((m) => m.t === 'state' && m.state === State.UPLOADING));
    assert.equal(st2.state, State.UPLOADING);
    c.ws.close();
  });
});

test('WS：未知 session / 非法 identity / 非法 kind 在握手阶段被拒', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    for (const q of [
      'session=nope&identity=u1&kind=standard',
      'session=s1&identity=bad%2Fid&kind=standard',
      'session=s1&identity=u1&kind=weird',
      'session=s1&identity=u1&kind=standard&speaker=bad%2Fspk',
    ]) {
      await assert.rejects(
        async () => {
          const c = connect(wsUrl, q);
          await c.ready;
        },
        /WS 连接失败/,
        `应拒绝：${q}`,
      );
    }
  });
});

test('WS：重复 identity → 连接后收到 error 并被关闭', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const a = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await a.waitFor('joined');
    const b = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    const err = await b.waitFor('error');
    assert.equal(err.status, 409);
    a.ws.close();
  });
});

test('WS：ping 控制消息回 pong', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');
    c.send({ t: 'ping' });
    await c.waitFor('pong');
    c.ws.close();
  });
});

test('WS：未知控制消息 → error', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');
    c.send({ t: 'nope' });
    const err = await c.waitFor('error');
    assert.equal(err.status, 400);
    c.ws.close();
  });
});

// ───────────────────────── 端到端：媒体帧 ─────────────────────────

test('§3.3.2 WS 媒体帧按 RTP 时间戳写入参考轨', async () => {
  await withTransport(async ({ url, wsUrl, recorders, clock }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    for (let i = 0; i < 5; i += 1) {
      c.send({ t: 'audio', seq: i, rtp_ts: i * FRAME, samples: FRAME, plc: false });
      c.sendBin(pcmFrame(1000 + i));
      await new Promise((r) => setTimeout(r, 5));
    }

    const rec = await until(() => recorders.get('s1', 'spk01'));
    assert.equal(rec.framesWritten, 5);
    assert.equal(rec.lossFrames, 0, 'RTP 连续不应产生 loss');

    const parts = await rec.finalizeAll({ totalSamples: FRAME * 5 });
    assert.equal(parts[0].sample_count, FRAME * 5);
    c.ws.close();
  });
});

test('§3.3.2 WS 媒体帧到达时刻取服务端单调时钟', async () => {
  await withTransport(async ({ url, wsUrl, recorders, clock }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    clock.advance(500);
    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: FRAME, plc: false });
    c.sendBin(pcmFrame());
    const rec = await until(() => recorders.get('s1', 'spk01'));
    await until(() => rec.framesWritten === 1);
    // 锚点 = 首帧到达时刻（500ms → 24000 采样），与客户端发送时刻无关
    assert.equal(rec.stats().anchorSample, Math.round((500 * A.LIVE_SAMPLE_RATE) / 1000));
    c.ws.close();
  });
});

test('§3.3.2 WS 媒体帧 seq 缺口 → loss_mask=1', async () => {
  await withTransport(async ({ url, wsUrl, recorders, store }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    for (const i of [0, 1, 4]) {
      c.send({ t: 'audio', seq: i, rtp_ts: i * FRAME, samples: FRAME, plc: false });
      c.sendBin(pcmFrame());
      await new Promise((r) => setTimeout(r, 5));
    }

    const rec = await until(() => recorders.get('s1', 'spk01'));
    await until(() => rec.framesWritten === 3);
    assert.equal(rec.lossFrames, 2);

    const parts = await rec.finalizeAll({ totalSamples: FRAME * 5 });
    const mask = new Uint8Array(await store.get(parts[0].mask_object_key));
    assert.deepEqual(
      [...mask],
      [RECORDER.MASK_OK, RECORDER.MASK_OK, RECORDER.MASK_LOSS, RECORDER.MASK_LOSS, RECORDER.MASK_OK],
    );
    c.ws.close();
  });
});

test('§3.3.2 WS PLC 帧标 loss_mask=2', async () => {
  await withTransport(async ({ url, wsUrl, recorders, store }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: FRAME, plc: false });
    c.sendBin(pcmFrame());
    c.send({ t: 'audio', seq: 1, rtp_ts: FRAME, samples: FRAME, plc: true });
    c.sendBin(pcmFrame());
    await new Promise((r) => setTimeout(r, 20));

    const rec = await until(() => recorders.get('s1', 'spk01'));
    await until(() => rec.framesWritten === 2);
    assert.equal(rec.plcFrames, 1);
    c.ws.close();
  });
});

test('WS：PCM 长度与 samples 不符 → error，不写入', async () => {
  await withTransport(async ({ url, wsUrl, recorders }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');

    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: FRAME, plc: false });
    c.sendBin(Buffer.alloc(FRAME * 2 - 2));          // 少 1 个采样
    const err = await c.waitFor('error');
    assert.equal(err.status, 400);
    assert.match(err.message, /PCM 长度不符/);
    assert.equal(recorders.get('s1', 'spk01')?.framesWritten ?? 0, 0);
    c.ws.close();
  });
});

test('WS：无 audio 头的二进制帧 → error', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');
    c.sendBin(pcmFrame());
    const err = await c.waitFor('error');
    assert.match(err.message, /无 audio 头/);
    c.ws.close();
  });
});

test('WS：非法 audio 头 → error', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await c.waitFor('joined');
    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: 480, plc: false });
    const err = await c.waitFor('error');
    assert.match(err.message, /samples/);
    c.ws.close();
  });
});

test('WS：未声明 speaker_id 时发音频 → error', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard');
    await c.waitFor('joined');
    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: FRAME, plc: false });
    c.sendBin(pcmFrame());
    const err = await c.waitFor('error');
    assert.match(err.message, /speaker_id/);
    c.ws.close();
  });
});

test('WS：hello 可事后声明 speaker_id', async () => {
  await withTransport(async ({ url, wsUrl, recorders }) => {
    await boot(url);
    const c = connect(wsUrl, 'session=s1&identity=u1&kind=standard');
    await c.waitFor('joined');
    c.send({ t: 'hello', speaker_id: 'spk07' });
    await new Promise((r) => setTimeout(r, 20));
    c.send({ t: 'audio', seq: 0, rtp_ts: 0, samples: FRAME, plc: false });
    c.sendBin(pcmFrame());
    const rec = await until(() => recorders.get('s1', 'spk07'));
    await until(() => rec.framesWritten === 1);
    c.ws.close();
  });
});

// ───────────────────────── 端到端：主备 ─────────────────────────

test('§3.3.1 录制 Leader 离房 → Standby 接管并触发 switchover', async () => {
  await withTransport(async ({ url, wsUrl, recorders, orchestrator }) => {
    await boot(url);
    // 先让某说话人有录制器，才能观察到 part 切换
    const rec = recorders.ensure('s1', 'spk01', 0);
    rec.write({
      speakerId: 'spk01', seq: 0, rtpTs: 0,
      samples: new Int16Array(FRAME).fill(1000), plc: false, arrivalMonoMs: 0,
    });

    const leader = connect(wsUrl, `session=s1&identity=${RECORDER.IDENTITY_PREFIX}${RECORDER.LEADER_SUFFIX.slice(1)}&kind=recorder`);
    await leader.waitFor('joined');
    await until(() => recorders.recorderInfo('s1').leader_identity !== null);
    assert.ok(recorders.recorderInfo('s1').leader_identity.endsWith(RECORDER.LEADER_SUFFIX));

    const standby = connect(wsUrl, `session=s1&identity=${RECORDER.IDENTITY_PREFIX}${RECORDER.STANDBY_SUFFIX.slice(1)}&kind=recorder`);
    await standby.waitFor('joined');

    const partBefore = rec.partNo;
    leader.ws.close();
    await until(() => rec.partNo > partBefore);

    const info = recorders.recorderInfo('s1');
    assert.ok(info.leader_identity.endsWith(RECORDER.STANDBY_SUFFIX), `应切到 Standby，实际 ${info.leader_identity}`);
    assert.equal(info.switchovers.length, 1);
    standby.ws.close();
  });
});

test('§3.3.1 录制 Leader 离房且无 Standby → leader_identity 置空，空窗标 recorder_gap', async () => {
  await withTransport(async ({ url, wsUrl, recorders, store }) => {
    await boot(url);
    const rec = recorders.ensure('s1', 'spk01', 0);
    rec.write({
      speakerId: 'spk01', seq: 0, rtpTs: 0,
      samples: new Int16Array(FRAME).fill(1000), plc: false, arrivalMonoMs: 0,
    });

    const leader = connect(wsUrl, `session=s1&identity=${RECORDER.IDENTITY_PREFIX}${RECORDER.LEADER_SUFFIX.slice(1)}&kind=recorder`);
    await leader.waitFor('joined');
    await until(() => recorders.recorderInfo('s1').leader_identity !== null);

    leader.ws.close();
    await until(() => recorders.recorderInfo('s1').leader_identity === null);

    // 再写入一帧，空窗区间应被标为 recorder_gap
    rec.write({
      speakerId: 'spk01', seq: 5, rtpTs: FRAME * 5,
      samples: new Int16Array(FRAME).fill(1000), plc: false, arrivalMonoMs: 200,
    });
    const parts = await rec.finalizeAll({ totalSamples: FRAME * 6 });
    const mask = new Uint8Array(await store.get(parts[0].mask_object_key));
    assert.equal(mask[0], RECORDER.MASK_OK);
    assert.ok(
      [...mask].includes(RECORDER.MASK_RECORDER_GAP),
      `空窗应标 recorder_gap，实际 ${[...mask]}`,
    );
  });
});

test('录制 Bot 不发布音频：缺少 speaker 时 publish 被拒', async () => {
  await withTransport(async ({ url, wsUrl, transport }) => {
    await boot(url);
    const c = connect(wsUrl, `session=s1&identity=${RECORDER.IDENTITY_PREFIX}${RECORDER.LEADER_SUFFIX.slice(1)}&kind=recorder`);
    await c.waitFor('joined');
    const identity = `${RECORDER.IDENTITY_PREFIX}${RECORDER.LEADER_SUFFIX.slice(1)}`;
    assert.throws(
      () => transport.publish('s1', identity, {
        speakerId: null, seq: 0, rtpTs: 0,
        samples: new Int16Array(FRAME), plc: false, arrivalMonoMs: 0,
      }),
      /speakerId/,
    );
    c.ws.close();
  });
});

// ───────────────────────── MediaTransport 接口 ─────────────────────────

test('MediaTransport：createRoom / participants / subscribe / closeRoom', async () => {
  await withTransport(async ({ orchestrator, transport }) => {
    orchestrator.createSession({
      sessionId: 's2', topic: 't', language: 'de', recordTime: 'r',
    });
    await transport.createRoom('s2', { maxParticipants: 4 });
    assert.deepEqual(transport.participants('s2'), []);

    const ticket = await transport.join('s2', 'u1', 'standard', { speakerId: 'spk01' });
    assert.equal(ticket.roomId, 's2');
    assert.equal(ticket.speakerId, 'spk01');
    assert.equal(ticket.maxParticipants, 4);

    const ps = transport.participants('s2');
    assert.equal(ps.length, 1);
    assert.equal(ps[0].identity, 'u1');
    assert.equal(ps[0].kind, 'standard');
    assert.equal(ps[0].muted, false);

    // subscribe 收到 publish 的帧
    const sub = transport.subscribe('s2', 'u1');
    const frame = {
      speakerId: 'spk01', seq: 0, rtpTs: 0,
      samples: new Int16Array(FRAME), plc: false, arrivalMonoMs: 0,
    };
    transport.publish('s2', 'u1', frame);
    const it = sub[Symbol.asyncIterator]();
    const got = await it.next();
    assert.equal(got.value.seq, 0);

    // 重复 join 被拒
    await assert.rejects(() => transport.join('s2', 'u1', 'standard'), /已在房间内/);
    // 非法 kind 被拒
    await assert.rejects(() => transport.join('s2', 'u2', 'weird'), /kind/);

    await transport.closeRoom('s2');
    assert.deepEqual(transport.participants('s2'), []);
  });
});

test('MediaTransport：事件回调 participant-joined / left / track-muted', async () => {
  await withTransport(async ({ orchestrator, transport }) => {
    orchestrator.createSession({
      sessionId: 's3', topic: 't', language: 'de', recordTime: 'r',
    });
    /** @type {string[]} */
    const seen = [];
    transport.on('participant-joined', (e) => seen.push(`joined:${e.identity}`));
    transport.on('track-muted', (e) => seen.push(`muted:${e.identity}`));
    transport.on('participant-left', (e) => seen.push(`left:${e.identity}`));

    await transport.join('s3', 'u1', 'standard', { speakerId: 'spk01' });
    transport.setMuted('s3', 'u1', true);
    transport.setMuted('s3', 'u1', true);          // 幂等：不重复发事件
    await transport.closeRoom('s3');

    assert.deepEqual(seen, ['joined:u1', 'muted:u1', 'left:u1']);
  });
});

test('MediaTransport：setMuted / publish 对未知成员抛 404', async () => {
  await withTransport(async ({ orchestrator, transport }) => {
    orchestrator.createSession({
      sessionId: 's4', topic: 't', language: 'de', recordTime: 'r',
    });
    await transport.createRoom('s4');
    assert.throws(() => transport.setMuted('s4', 'ghost', true), /不在房间内/);
    assert.throws(
      () => transport.publish('s4', 'ghost', {
        speakerId: 'spk01', seq: 0, rtpTs: 0,
        samples: new Int16Array(FRAME), plc: false, arrivalMonoMs: 0,
      }),
      /不在房间内/,
    );
  });
});

test('WS：listen 控制消息开关下行（改走 WebRTC 收听时关闭，回退时恢复）', async () => {
  await withTransport(async ({ url, wsUrl }) => {
    await boot(url);
    const a = connect(wsUrl, 'session=s1&identity=u1&kind=standard&speaker=spk01');
    await a.waitFor('joined');
    const b = connect(wsUrl, 'session=s1&identity=u2&kind=standard&speaker=spk02');
    await b.waitFor('joined');
    const bins = () => b.msgs.filter((m) => m.t === '__binary__').length;
    const sendA = (seq) => {
      a.send({ t: 'audio', seq, rtp_ts: seq * FRAME, samples: FRAME, plc: false });
      a.sendBin(pcmFrame());
    };

    sendA(0);
    await until(() => bins() === 1);

    b.send({ t: 'listen', on: false });
    await new Promise((r) => setTimeout(r, 50));
    sendA(1);
    sendA(2);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(bins(), 1, '关闭后不再下行');

    b.send({ t: 'listen', on: true });
    await new Promise((r) => setTimeout(r, 50));
    sendA(3);
    await until(() => bins() === 2);
    a.ws.close();
    b.ws.close();
  });
});

test('WS：同一身份重连接管旧连接（弱网假死不必等 30s 判离）；不算离会；静音态保留', async () => {
  // 接管只在门户鉴权启用时生效：identity 已由令牌证明归属本人
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const orchestrator = new SessionOrchestrator({ clock });
  const auth = new AuthService();
  const reg = (u) => auth.register({
    username: u, password: 'abc12345', displayName: u, gender: 'female', ageGroup: '18-30', language: 'de', environment: 'indoor',
  });
  reg('alice'); reg('bob');
  const ta = auth.login('alice', 'abc12345');
  const tb = auth.login('bob', 'abc12345');
  const ids = (u) => {
    const num = u.user.user_id.replace(/^usr_/, '');
    return `identity=u_${u.user.user_id}_d_1&speaker=spk_${num}_d_1&token=${u.token}`;
  };
  const transport = new LocalWebSocketTransport({ orchestrator, recorders: new RecorderRegistry({ store, clock }), clock, logger: silentLogger, auth });
  const api = createApiServer({
    orchestrator, uploads: new ChunkUploadService({ store }), transport, logger: silentLogger,
  });
  const { url } = await api.listen(0, '127.0.0.1');
  const wsUrl = url.replace('http://', 'ws://');
  try {
    await boot(url);
    const idB = `u_${tb.user.user_id}_d_1`;
    const a = connect(wsUrl, `session=s1&kind=standard&${ids(ta)}`);
    await a.waitFor('joined');
    const b = connect(wsUrl, `session=s1&kind=standard&${ids(tb)}`);
    await b.waitFor('joined');
    b.send({ t: 'mute' });
    await a.waitFor('track-muted');

    const b2 = connect(wsUrl, `session=s1&kind=standard&${ids(tb)}`);
    const j = await b2.waitFor('joined');
    assert.equal(j.identity, idB);
    assert.equal(await b.closed, 4000, '旧连接以 4000 replaced 关闭');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(a.msgs.filter((m) => m.t === 'peer-left').length, 0, '接管不广播离会');

    const snap = await (await fetch(`${url}/api/session/s1`)).json();
    const p2 = snap.participants.find((p) => p.identity === idB);
    assert.equal(p2.left_at_mono_ms, null, '编排器中仍在会');
    assert.equal(p2.muted, true, '快照带静音态');
    assert.equal(p2.connected, true);

    b2.send({ t: 'unmute' });
    await a.waitFor('track-unmuted');
    a.ws.close();
    b2.ws.close();
  } finally {
    await transport.dispose();
    await api.close();
  }
});

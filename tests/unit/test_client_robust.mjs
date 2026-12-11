/**
 * 客户端稳健性单测：attempt 身份、幽灵分段、延迟原点/前跳、缓冲兜底、
 * 断点续传、结算无限重试、WS 重连/背压、下行抖动缓冲与混音、重采样。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES as Q } from '../../src/client/capture/worklet-protocol.js';
import { CaptureEngine } from '../../src/client/capture/capture.js';
import { StreamResampler } from '../../src/client/capture/resample.js';
import { InMemoryChunkStore, chunkKey } from '../../src/client/chunker/store.js';
import { ChunkAssembler, ChunkBuffer, BufferOverflowError } from '../../src/client/chunker/buffer.js';
import {
  ChunkUploader, UploadAuthError, classifyFailure, settleBackoffMs, UPLOAD_POLICY,
} from '../../src/client/chunker/uploader.js';
import { snapshotSegments, planResume, resumeLeftover } from '../../src/client/chunker/recovery.js';
import {
  newAttemptId, buildParticipantIds, belongsToUser, isStale, registryAdd, registryRemove,
  leftoverCandidates, dbNameFor, STALE_MS,
} from '../../src/client/session/attempt.js';
import {
  RoomSocket, reconnectDelayMs, shouldDropMedia, SOCKET_POLICY,
} from '../../src/client/net/room-socket.js';
import {
  parseDownlinkFrame, encodeDownlinkFrame, JitterBuffer, PlaybackMixer, DOWNLINK, JITTER,
} from '../../src/client/playback/jitter.js';
import { BUFFER } from '../../contracts/index.js';

// ───────────────────────── attempt 身份 ─────────────────────────

test('attempt：每次入会新后缀，identity/speakerId 满足服务端前缀契约且 ≤64', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) seen.add(newAttemptId());
  assert.equal(seen.size, 200, '后缀不重复');
  const a = newAttemptId();
  assert.match(a, /^[0-9a-f]{8}$/);
  const { identity, speakerId } = buildParticipantIds('usr_000042', 'ab12cd34', a);
  assert.ok(identity.startsWith('u_usr_000042_'));
  assert.ok(speakerId.startsWith('spk_000042_'));
  assert.ok(identity.length <= 64 && speakerId.length <= 64);
  const b = buildParticipantIds('usr_000042', 'ab12cd34', newAttemptId());
  assert.notEqual(b.speakerId, speakerId, '重进/刷新不与上一次撞 key');
  assert.throws(() => buildParticipantIds('usr_x', 'bad suffix!', 'a'));
});

test('attempt：归属/心跳/登记表/候选库', () => {
  assert.equal(belongsToUser({ speakerId: 'spk_000042_ab_cd' }, 'usr_000042'), true);
  assert.equal(belongsToUser({ speakerId: 'spk_000043_ab_cd' }, 'usr_000042'), false);
  assert.equal(belongsToUser(null, 'usr_000042'), false);
  assert.equal(isStale({ updatedAt: 1000 }, 1000 + STALE_MS - 1), false);
  assert.equal(isStale({ updatedAt: 1000 }, 1000 + STALE_MS + 1), true);
  assert.equal(isStale({}, 0), true);
  let reg = registryAdd([], 'duplex-a');
  reg = registryAdd(reg, 'duplex-a');
  assert.deepEqual(reg, ['duplex-a']);
  assert.deepEqual(registryRemove(reg, 'duplex-a'), []);
  assert.deepEqual(registryAdd('garbage', 'x'), ['x']);
  const c = leftoverCandidates(['duplex-a', 'other'], [{ name: 'duplex-b' }, { name: 'duplex-a' }, {}], 'duplex-b');
  assert.deepEqual(c, ['duplex-a']);
  assert.equal(dbNameFor('s1', 'spk_1'), 'duplex-s1-spk_1');
});

// ───────────────────────── 采集：幽灵分段 / 延迟原点 / 前跳 ─────────────────────────

function rig(over = {}) {
  const nodes = [];
  class FakeNode {
    constructor(ctx, name, opts) {
      this.opts = opts;
      this.sent = [];
      this.port = { onmessage: null, postMessage: (m) => this.sent.push(m) };
      nodes.push(this);
    }

    disconnect() {}
  }
  const ctx = {
    audioWorklet: { addModule: async () => {} },
    createMediaStreamSource: () => ({ connect: () => {}, disconnect: () => {} }),
  };
  let tracksStopped = 0;
  const mediaDevices = {
    getUserMedia: async () => ({
      getTracks: () => [{ stop: () => { tracksStopped += 1; } }],
      getAudioTracks: () => [],
    }),
  };
  const out = {
    samples: [], frames: [], segStarts: [], segEnds: [], boundaries: [], inputs: [],
  };
  const engine = new CaptureEngine({
    audioContext: ctx,
    mediaDevices,
    workletUrl: '/w.js',
    audioWorkletNodeCtor: FakeNode,
    clock: { nowMs: () => 0 },
    onSamples: (s, i) => out.samples.push({ n: s.length, i }),
    onMediaFrame: (f) => out.frames.push(f),
    onSegmentStart: (s) => out.segStarts.push(s),
    onSegmentEnd: (s) => out.segEnds.push(s),
    onBoundary: (b) => out.boundaries.push(b),
    onInputState: (s) => out.inputs.push(s),
    ...over,
  });
  const msg = (data) => nodes[0].port.onmessage({ data });
  return {
    engine,
    nodes,
    out,
    getStopped: () => tracksStopped,
    quantum: (i) => msg({ type: WORKLET_MSG.FRAME, samples: new Int16Array(Q).fill(7), startSampleIndex: i }),
    boundary: (muted, i) => msg({ type: WORKLET_MSG.BOUNDARY, muted, sampleIndex: i }),
    origin: (i, muted = false) => msg({ type: WORKLET_MSG.ORIGIN, sampleIndex: i, muted }),
    skipped: (i, muted = false) => msg({ type: WORKLET_MSG.SKIPPED, sampleIndex: i, muted }),
    input: (present, i) => msg({ type: WORKLET_MSG.INPUT_STATE, present, sampleIndex: i }),
  };
}

test('C4：入会后立即闭麦（无任何数据写入）不产生幽灵分段', async () => {
  const r = rig();
  await r.engine.start();
  r.engine.setMuted(true);
  r.boundary(true, 384);           // worklet 回报边界时本段一个采样都没写
  await r.engine.stop();
  assert.equal(r.out.segEnds.length, 0, '0 长度分段被丢弃');
  assert.deepEqual(r.engine.segments, []);
});

test('C4：startMuted 以闭麦启动 → 不开段；开麦后从权威边界开段', async () => {
  const r = rig({ startMuted: true });
  await r.engine.start();
  assert.equal(r.engine.muted, true);
  assert.equal(r.engine.openSegment, null);
  assert.deepEqual(r.nodes[0].sent[0], { type: WORKLET_MSG.SET_MUTED, muted: true }, '接音源前先闭麦');
  r.boundary(true, 0);
  r.quantum(0);
  assert.equal(r.out.samples.length, 0);
  assert.equal(r.engine.setMuted(false), true, '启动闭麦不占用防连点冷却');
  r.boundary(false, 256);
  for (let i = 256; i < 256 + 4 * Q; i += Q) r.quantum(i);
  await r.engine.stop();
  assert.equal(r.engine.segments.length, 1);
  assert.equal(r.engine.segments[0].audioSampleIndexStart, 256);
  assert.equal(r.engine.segments[0].audioSampleIndexEnd, 256 + 4 * Q);
});

test('开麦指令在途：早于新段起点的旧静音量子不得写入（分片不早于分段）', async () => {
  const r = rig({ startMuted: true });
  await r.engine.start();
  r.boundary(true, 0);
  r.engine.setMuted(false);         // 主线程已开麦，但 worklet 边界尚未回报
  r.quantum(0);                     // 在途旧量子
  assert.equal(r.out.samples.length, 0);
  r.boundary(false, Q);
  r.quantum(Q);
  assert.deepEqual(r.out.samples, [{ n: Q, i: Q }]);
});

test('deferOrigin：原点设定前丢弃一切；ORIGIN 回执在权威索引开段', async () => {
  const r = rig({ deferOrigin: true });
  await r.engine.start();
  assert.equal(r.nodes[0].opts.processorOptions.deferOrigin, true);
  assert.equal(r.engine.openSegment, null);
  r.quantum(0);
  r.boundary(true, 0);
  assert.equal(r.out.samples.length + r.out.frames.length + r.out.boundaries.length, 0);
  const p = r.engine.setOrigin(480000.4);
  assert.deepEqual(r.nodes[0].sent.at(-1), { type: WORKLET_MSG.SET_ORIGIN, sampleIndex: 480000 });
  r.origin(480000);
  assert.equal(await p, 480000);
  assert.equal(r.engine.originIndex, 480000);
  assert.equal(r.engine.openSegment.audioSampleIndexStart, 480000);
  for (let i = 0; i < 960 / Q; i += 1) r.quantum(480000 + i * Q);
  assert.equal(r.out.frames.length, 1);
  assert.equal(r.out.frames[0].startSampleIndex, 480000, '媒体帧 rtpTs 落在房间域');
  assert.equal(await r.engine.setOrigin(1), 480000, '原点只设一次');
});

test('deferOrigin + 闭麦入会：原点处记一条闭麦边界，不开段', async () => {
  const r = rig({ deferOrigin: true, startMuted: true });
  await r.engine.start();
  const p = r.engine.setOrigin(1000);
  r.origin(1000, true);
  await p;
  assert.equal(r.engine.openSegment, null);
  assert.deepEqual(r.out.boundaries.map((b) => [b.muted, b.sampleIndex]), [[true, 1000]]);
});

test('M3 上下文挂起恢复：skipAhead 在写入末端封段，索引前跳后重新开段', async () => {
  const r = rig();
  await r.engine.start();
  for (let i = 0; i < 10; i += 1) r.quantum(i * Q);
  const p = r.engine.skipAhead(48000);
  assert.equal(r.out.segEnds.length, 1);
  assert.equal(r.out.segEnds[0].audioSampleIndexEnd, 10 * Q);
  assert.deepEqual(r.nodes[0].sent.at(-1), { type: WORKLET_MSG.SKIP, samples: 48000 });
  r.quantum(10 * Q);                // 在途旧量子：丢弃
  r.skipped(10 * Q + 48000);
  assert.equal(await p, 10 * Q + 48000);
  assert.equal(r.engine.openSegment.audioSampleIndexStart, 10 * Q + 48000);
  r.quantum(10 * Q + 48000);
  await r.engine.stop();
  const segs = r.engine.segments;
  assert.equal(segs.length, 2);
  const written = r.out.samples.reduce((a, s) => a + s.n, 0);
  const declared = segs.reduce((a, s) => a + s.audioSampleIndexEnd - s.audioSampleIndexStart, 0);
  assert.equal(declared, written, '分段总长 == 写入总长（I4）');
});

test('无输入回报透传；启动失败释放自己申请的麦克风', async () => {
  const r = rig();
  await r.engine.start();
  r.input(false, 512);
  r.input(true, 1024);
  assert.deepEqual(r.out.inputs, [{ present: false, sampleIndex: 512 }, { present: true, sampleIndex: 1024 }]);

  const bad = rig({ audioWorkletNodeCtor: class { constructor() { throw new Error('boom'); } } });
  await assert.rejects(bad.engine.start(), /boom/);
  assert.equal(bad.getStopped(), 1);
  assert.equal(bad.engine.started, false);
});

// ───────────────────────── 重采样 ─────────────────────────

test('StreamResampler：44.1k → 48k 采样数按比例、正弦幅度保持', () => {
  const rs = new StreamResampler(44100, 48000);
  let out = 0;
  let peak = 0;
  const f = 440;
  for (let b = 0; b < 100; b += 1) {
    const x = new Float32Array(441);
    for (let i = 0; i < x.length; i += 1) x[i] = 0.5 * Math.sin((2 * Math.PI * f * (b * 441 + i)) / 44100);
    const y = rs.process(x);
    out += y.length;
    if (b > 2) for (const v of y) peak = Math.max(peak, Math.abs(v));
  }
  assert.ok(Math.abs(out - 48000) <= 4, `输出 ${out}`);
  assert.ok(Math.abs(peak - 0.5) < 0.01, `峰值 ${peak}`);
  assert.equal(new StreamResampler(48000, 48000).passthrough, true);
});

// ───────────────────────── 缓冲：计数 / 写失败兜底 / 可恢复账本 ─────────────────────────

class CountingStore extends InMemoryChunkStore {
  constructor() {
    super();
    this.sizeCalls = 0;
    this.failPuts = 0;
  }

  async sizeBytes() { this.sizeCalls += 1; return super.sizeBytes(); }

  async put(k, v) {
    if (this.failPuts > 0) { this.failPuts -= 1; throw new Error('QuotaExceededError'); }
    return super.put(k, v);
  }
}

function sealedChunks(n, size = 4, segmentId = 1, start = 0) {
  const asm = new ChunkAssembler({ chunkSamples: size });
  return asm.push(segmentId, new Int16Array(n * size).fill(3), start);
}

test('M5：占用增量计数，put 不再全量 sizeBytes', async () => {
  const store = new CountingStore();
  const buf = new ChunkBuffer({ store });
  for (const c of sealedChunks(5)) await buf.put(c);
  assert.equal(await buf.sizeBytes(), 5 * 8);
  assert.equal(store.sizeCalls, 0);
  await buf.ack(1, 0);
  assert.equal(await buf.sizeBytes(), 4 * 8);
  const d = await buf.pendingDescriptors();
  assert.equal(d.length, 4);
  assert.equal(d[0].samples, undefined, '描述符不含 PCM');
  assert.equal((await buf.load(d[0])).samples.length, 4);
});

test('M6：写入失败 ≠ 溢出：转内存暂存、可被上传、恢复后落盘', async () => {
  const store = new CountingStore();
  store.failPuts = 1;
  const errors = [];
  const timers = [];
  const buf = new ChunkBuffer({
    store, onStoreError: (e) => errors.push(e.message), setTimer: (fn) => timers.push(fn),
  });
  const [c0, c1] = sealedChunks(2);
  const r0 = await buf.put(c0);
  assert.equal(r0.stored, false);
  assert.equal(buf.overflowed, false);
  assert.equal(buf.memoryOnlyCount, 1);
  await buf.put(c1);
  assert.equal(errors.length, 1);
  const pend = await buf.pendingDescriptors();
  assert.equal(pend.length, 2);
  assert.ok(pend[0].samples, '内存暂存分片自带 PCM，可直接上传');
  assert.equal(buf.durableEnd(1, 0), 0, '首块未落盘 → 可恢复末端仍为段起点');
  assert.equal(timers.length, 1);
  await timers[0]();
  await new Promise((r) => setImmediate(r));
  assert.equal(buf.memoryOnlyCount, 0);
  assert.equal(buf.durableEnd(1, 0), 8);
  assert.ok(await store.get(chunkKey(1, 0)));
});

test('硬上限：只有总占用超过上限才抛 BufferOverflowError（块本身已保存）', async () => {
  const buf = new ChunkBuffer({ store: new InMemoryChunkStore() });
  const cap = BUFFER.IDB_HARD_CAP_MB * 1024 * 1024;
  const big = (i) => ({
    segmentId: 1, chunkIndex: i, firstSampleIndex: i, sampleRate: 48000, md5: 'x',
    samples: { length: cap / 4, byteLength: cap / 2 },
  });
  await buf.put(big(0));
  await buf.put(big(1));
  await assert.rejects(buf.put(big(2)), BufferOverflowError);
  assert.equal(buf.overflowed, true);
  assert.equal((await buf.pendingDescriptors()).length, 3);
});

test('可恢复账本：从首块起连续；上传确认同样计入', async () => {
  const buf = new ChunkBuffer({ store: new InMemoryChunkStore() });
  const cs = sealedChunks(3, 4, 2, 100);
  await buf.put(cs[0]);
  await buf.put(cs[2]);
  assert.equal(buf.durableEnd(2, 100), 104, '中间缺块 → 停在缺口');
  await buf.put(cs[1]);
  await buf.ack(2, 0);
  assert.equal(buf.durableEnd(2, 100), 112);
  assert.equal(buf.durableEnd(9, 50), 50);
});

// ───────────────────────── 快照 / 续传 ─────────────────────────

test('snapshotSegments：只声明可恢复数据；无数据的段不出现', () => {
  const ends = { 1: 300, 2: 500, 3: 600 };
  const segs = snapshotSegments({
    segments: [
      { segmentId: 1, audioSampleIndexStart: 0, audioSampleIndexEnd: 300 },
      { segmentId: 2, audioSampleIndexStart: 400, audioSampleIndexEnd: 700 },
    ],
    openSegment: { segmentId: 3, audioSampleIndexStart: 600 },
    durableEnd: (id, st) => ends[id] ?? st,
  });
  assert.deepEqual(segs, [
    { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 300 },
    { segment_id: 2, audio_sample_index_start: 400, audio_sample_index_end: 500 },
  ]);
});

test('planResume：归属/心跳/会话状态决策', () => {
  const rec = { speakerId: 'spk_000001_d_a', sessionId: 's', updatedAt: 0 };
  const ctx = { userId: 'usr_000001', nowMs: STALE_MS + 1, chunkCount: 2, sessionState: 'RECORDING' };
  assert.equal(planResume(rec, ctx), 'resume');
  assert.equal(planResume(rec, { ...ctx, sessionState: 'UPLOADING' }), 'resume');
  assert.equal(planResume(rec, { ...ctx, sessionState: 'CLOSED' }), 'drop');
  assert.equal(planResume(rec, { ...ctx, sessionState: null }), 'drop');
  assert.equal(planResume(rec, { ...ctx, nowMs: 5 }), 'skip-active');
  assert.equal(planResume(rec, { ...ctx, userId: 'usr_000002' }), 'skip-foreign');
  assert.equal(planResume(null, { ...ctx, chunkCount: 0 }), 'destroy-empty');
  assert.equal(planResume(null, ctx), 'skip-legacy');
});

function fakeServer({ putStatus = () => 201 } = {}) {
  const received = new Map();
  const calls = [];
  const impl = async (url, opts = {}) => {
    calls.push({ url, method: opts.method ?? 'GET' });
    if (url.endsWith('/status')) {
      return {
        ok: true, status: 200,
        json: async () => ({ chunks: [...received.keys()].map((k) => ({ segment_id: +k.split(':')[0], chunk_index: +k.split(':')[1] })) }),
      };
    }
    const m = url.match(/\/(\d+)\/(\d+)$/);
    const st = putStatus(calls.length);
    if (st === 'neterr') throw new Error('offline');
    if (st === 200 || st === 201) received.set(`${m[1]}:${m[2]}`, true);
    return { ok: st < 300, status: st, text: async () => '' };
  };
  return { impl, received, calls };
}

test('resumeLeftover：上传残留分片 → 写元数据 → 删库', async () => {
  const store = new InMemoryChunkStore();
  for (const c of sealedChunks(3)) {
    await store.put(chunkKey(c.segmentId, c.chunkIndex), { ...c });
  }
  const record = {
    sessionId: 's1', speakerId: 'spk_000001_d_a', updatedAt: 0, meta: { recording_segments: [] },
  };
  await store.putMeta(record);
  let destroyed = false;
  store.destroy = async () => { destroyed = true; };
  const srv = fakeServer();
  const metas = [];
  const r = await resumeLeftover({
    store,
    userId: 'usr_000001',
    now: () => STALE_MS * 10,
    getSessionState: async () => 'UPLOADING',
    makeBuffer: (st) => new ChunkBuffer({ store: st }),
    makeUploader: (buf, rec) => new ChunkUploader({
      buffer: buf, fetch: srv.impl, baseUrl: 'http://x', sessionId: rec.sessionId, speakerId: rec.speakerId,
      sleep: async () => {},
    }),
    putMeta: async (rec) => { metas.push(rec); },
  });
  assert.equal(r.action, 'resume');
  assert.equal(srv.received.size, 3);
  assert.equal(metas.length, 1);
  assert.equal(destroyed, true);
});

test('resumeLeftover：会话已关闭 → 丢弃本地数据且不写元数据', async () => {
  const store = new InMemoryChunkStore();
  await store.putMeta({ sessionId: 's1', speakerId: 'spk_000001_d_a', updatedAt: 0, meta: {} });
  let destroyed = false;
  store.destroy = async () => { destroyed = true; };
  const r = await resumeLeftover({
    store, userId: 'usr_000001', now: () => STALE_MS * 10,
    getSessionState: async () => 'CLOSED',
    makeBuffer: () => assert.fail('不应上传'),
    makeUploader: () => assert.fail('不应上传'),
    putMeta: async () => assert.fail('不应写元数据'),
  });
  assert.equal(r.action, 'drop');
  assert.equal(destroyed, true);
});

// ───────────────────────── 结算：直到传完 ─────────────────────────

async function settleRig(putStatus) {
  const buffer = new ChunkBuffer({ store: new InMemoryChunkStore() });
  for (const c of sealedChunks(2)) await buffer.put(c);
  const srv = fakeServer({ putStatus });
  const waits = [];
  const uploader = new ChunkUploader({
    buffer, fetch: srv.impl, baseUrl: 'http://x', sessionId: 's', speakerId: 'spk', sleep: async () => {},
  });
  return { buffer, srv, waits, uploader };
}

test('M7 uploadUntilDone：瞬时失败超过单块重试上限也继续，直到全部入库', async () => {
  let n = 0;
  const r0 = await settleRig(() => { n += 1; return n <= UPLOAD_POLICY.MAX_ATTEMPTS * 3 ? 'neterr' : 201; });
  const waited = [];
  const res = await r0.uploader.uploadUntilDone({ wait: async (ms) => { waited.push(ms); } });
  assert.ok(waited.length >= 1, '轮间等待');
  assert.equal(r0.srv.received.size, 2);
  assert.equal((await r0.buffer.pendingDescriptors()).length, 0);
  assert.deepEqual(res.dropped, []);
  assert.ok(waited.every((ms) => ms <= UPLOAD_POLICY.SETTLE_MAX_DELAY_MS));
});

test('uploadUntilDone：409 拒收丢弃并记录；401 抛 UploadAuthError 且保留本地', async () => {
  const a = await settleRig(() => 409);
  const res = await a.uploader.uploadUntilDone({ wait: async () => assert.fail('不应等待') });
  assert.equal(res.dropped.length, 2);
  assert.equal((await a.buffer.pendingDescriptors()).length, 0);

  const b = await settleRig(() => 401);
  await assert.rejects(b.uploader.uploadUntilDone({ wait: async () => {} }), UploadAuthError);
  assert.equal((await b.buffer.pendingDescriptors()).length, 2);
});

test('结算退避封顶；失败分类', () => {
  assert.equal(settleBackoffMs(0), 1000);
  assert.equal(settleBackoffMs(50), UPLOAD_POLICY.SETTLE_MAX_DELAY_MS);
  assert.equal(classifyFailure(401), 'auth');
  assert.equal(classifyFailure(404), 'gone');
  assert.equal(classifyFailure(409), 'drop');
  assert.equal(classifyFailure(503), 'retry');
  assert.equal(classifyFailure(null), 'retry');
});

// ───────────────────────── WS：超时 / 致命错误 / 重连 / 背压 ─────────────────────────

function wsRig({ script = [] } = {}) {
  const sockets = [];
  class FakeWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.bufferedAmount = 0;
      this.sent = [];
      sockets.push(this);
      const step = script[sockets.length - 1] ?? 'join';
      queueMicrotask(() => {
        if (step === 'refuse') { this.onerror?.(); this.onclose?.(); return; }
        this.readyState = 1;
        this.onopen?.();
        if (step === 'join') this.onmessage?.({ data: JSON.stringify({ t: 'joined', identity: 'u' }) });
        if (typeof step === 'number') this.onmessage?.({ data: JSON.stringify({ t: 'error', status: step, message: 'x' }) });
      });
    }

    send(d) { this.sent.push(d); }

    close() { this.readyState = 3; queueMicrotask(() => this.onclose?.()); }

    serverDrop() { this.readyState = 3; this.onclose?.(); }
  }
  const timers = [];
  const statuses = [];
  const joined = [];
  const fatal = [];
  let allow = true;
  const sock = new RoomSocket({
    url: () => 'ws://x',
    WebSocketCtor: FakeWS,
    setTimer: (fn, ms) => { const t = { fn, ms, on: true }; timers.push(t); return t; },
    clearTimer: (t) => { if (t) t.on = false; },
    random: () => 1,
    onStatus: (s) => statuses.push(s),
    onJoined: (m, info) => joined.push(info.reconnect),
    onFatal: (e) => fatal.push(e),
    beforeReconnect: async () => allow,
  });
  const fire = async () => {
    const t = timers.filter((x) => x.on).pop();
    t.on = false;
    await t.fn();
    await new Promise((r) => setImmediate(r));
  };
  return {
    sock, sockets, timers, statuses, joined, fatal, fire, setAllow: (v) => { allow = v; },
  };
}

test('WS：入会成功；致命错误（404）不重试；超时报错', async () => {
  const ok = wsRig();
  await ok.sock.connect();
  assert.equal(ok.sock.isOpen, true);
  assert.deepEqual(ok.joined, [false]);

  const gone = wsRig({ script: [404] });
  await assert.rejects(gone.sock.connect(), (e) => e.fatal === true && e.status === 404);

  const slow = wsRig({ script: ['open-only'] });
  const p = slow.sock.connect();
  await new Promise((r) => setImmediate(r));
  const t = slow.timers.filter((x) => x.on).pop();
  assert.equal(t.ms, SOCKET_POLICY.JOIN_TIMEOUT_MS);
  t.fn();
  await assert.rejects(p, /超时/);
});

test('WS：断线后指数退避重连（同 identity），失败继续重试；会话结束则停止', async () => {
  const r = wsRig({ script: ['join', 'refuse', 409, 'join'] });
  await r.sock.connect();
  r.sockets[0].serverDrop();
  assert.equal(r.statuses.at(-1).state, 'reconnecting');
  await r.fire();                         // 第 1 次：连接被拒
  await r.fire();                         // 第 2 次：409（旧连接尚未判离）→ 可重试
  await r.fire();                         // 第 3 次：成功
  assert.equal(r.sockets.length, 4);
  assert.equal(r.sock.isOpen, true);
  assert.deepEqual(r.joined, [false, true]);
  assert.equal(r.statuses.at(-1).state, 'open');

  r.setAllow(false);
  r.sockets[3].serverDrop();
  await r.fire();
  assert.equal(r.sock.isOpen, false);
  assert.equal(r.statuses.at(-1).state, 'closed');
  assert.equal(r.sockets.length, 4, '会话已结束 → 不再拨号');
});

test('WS：背压超过阈值丢媒体帧；断线时发送返回 false；主动关闭不重连', async () => {
  const r = wsRig();
  await r.sock.connect();
  const ws = r.sockets[0];
  assert.equal(r.sock.sendMedia({ t: 'audio' }, new ArrayBuffer(4)), true);
  ws.bufferedAmount = SOCKET_POLICY.MAX_BUFFERED_BYTES + 1;
  assert.equal(r.sock.sendMedia({ t: 'audio' }, new ArrayBuffer(4)), false);
  assert.equal(r.sock.droppedMediaFrames, 1);
  assert.equal(r.sock.sendJson({ t: 'ping' }), true, '控制消息不受背压影响');
  r.sock.close();
  await new Promise((res) => setImmediate(res));
  assert.equal(r.sock.sendJson({ t: 'ping' }), false);
  assert.equal(r.timers.filter((t) => t.on).length, 0, '主动关闭不安排重连');
  assert.equal(shouldDropMedia(0), false);
  assert.equal(shouldDropMedia(undefined), true);
  for (let a = 0; a < 20; a += 1) assert.ok(reconnectDelayMs(a, () => 1) <= SOCKET_POLICY.MAX_DELAY_MS);
});

// ───────────────────────── 下行：解析 / 抖动缓冲 / 混音 ─────────────────────────

const frame = (v) => new Int16Array(DOWNLINK.FRAME_SAMPLES).fill(v);

test('下行帧：编码/解析往返；非法格式返回 null', () => {
  const buf = encodeDownlinkFrame('u_usr_1_ab_cd', 0xfffffffe, frame(-1234));
  const f = parseDownlinkFrame(buf);
  assert.equal(f.sourceId, 'u_usr_1_ab_cd');
  assert.equal(f.seq, 0xfffffffe);
  assert.equal(f.pcm.length, 320);
  assert.equal(f.pcm[319], -1234);
  assert.equal(parseDownlinkFrame(new ArrayBuffer(10)), null);
  const bad = encodeDownlinkFrame('a', 1, frame(0));
  new DataView(bad).setUint8(0, 9);
  assert.equal(parseDownlinkFrame(bad), null);
  assert.equal(parseDownlinkFrame(encodeDownlinkFrame('a', 1, new Int16Array(10))), null);
});

function drain(jb, frames) {
  const out = [];
  for (let i = 0; i < frames * DOWNLINK.FRAME_SAMPLES; i += 1) out.push(jb.nextSample());
  return out;
}

test('JitterBuffer：攒够 60ms 才起播；乱序到达按 seq 播放', () => {
  const jb = new JitterBuffer();
  jb.push(11, frame(2 * 3277));
  jb.push(10, frame(1 * 3277));
  assert.equal(jb.nextSample(), 0, '未达目标深度');
  jb.push(12, frame(3 * 3277));
  const out = drain(jb, 3);
  assert.ok(out[0] > 0.09 && out[0] < 0.11);
  assert.ok(out[320] > 0.19 && out[640] > 0.29);
});

test('JitterBuffer：迟到帧丢弃、缺帧静音补齐、欠载后重新缓冲', () => {
  const jb = new JitterBuffer();
  for (const s of [1, 2, 4]) jb.push(s, frame(1000));
  jb.push(5, frame(1000));
  const out = drain(jb, 4);            // 1,2,(3 缺→静音),4
  assert.equal(out[2 * 320], 0);
  assert.equal(jb.stats.concealed, 1);
  jb.push(2, frame(1000));
  assert.equal(jb.stats.late, 1);
  drain(jb, 1);                        // 5
  jb.nextSample();                     // 空 → 欠载
  assert.equal(jb.stats.underruns, 1);
  assert.equal(jb.playing, false);
  jb.push(6, frame(1000));
  assert.equal(jb.nextSample(), 0, '欠载后须重新攒到目标深度');
});

test('JitterBuffer：积压超过 200ms 丢最旧帧追回目标延迟；seq 大跳变重置', () => {
  const jb = new JitterBuffer();
  for (let s = 0; s <= JITTER.MAX_FRAMES; s += 1) jb.push(s, frame(100));
  assert.equal(jb.bufferedFrames, JITTER.TARGET_FRAMES);
  assert.ok(jb.stats.dropped > 0);
  jb.push(100000, frame(100));
  assert.equal(jb.stats.resets, 1);
  assert.equal(jb.bufferedFrames, 1);
});

test('PlaybackMixer：16k→48k 输出、两源相加并限幅、静默源回收', () => {
  const mx = new PlaybackMixer({ outRate: 48000, idleMs: 1000 });
  for (let s = 0; s < 4; s += 1) {
    mx.push('a', s, frame(30000), 0);
    mx.push('b', s, frame(30000), 0);
  }
  const out = new Float32Array(128);
  let maxAbs = 0;
  for (let k = 0; k < 6; k += 1) {
    mx.render(out, 10);
    for (const v of out) maxAbs = Math.max(maxAbs, Math.abs(v));
  }
  assert.equal(maxAbs, 1, '两路 0.9 相加限幅到 1');
  assert.deepEqual(mx.sources.sort(), ['a', 'b']);
  for (let k = 0; k < 200; k += 1) mx.render(out, 5000);
  assert.deepEqual(mx.sources, []);
});

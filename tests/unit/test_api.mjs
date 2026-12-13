/**
 * M7 HTTP 传输层模块测试。
 *
 * 覆盖：路由器、请求体上限、请求头解析、说话人元数据校验，
 * 以及在真实监听端口上的端到端 HTTP 行为（上传状态码矩阵 / 会话生命周期 / manifest）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Router } from '../../src/server/api/router.js';
import {
  HttpError, readBody, requireId, requireStr, requirePathInt,
  requireIntHeader, requireMd5Header, MAX_CHUNK_BODY_BYTES,
} from '../../src/server/api/http.js';
import { SpeakerMetaStore } from '../../src/server/api/speaker-meta.js';
import { createApiServer } from '../../src/server/api/server.js';
import { SessionOrchestrator, State } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore, md5Hex } from '../../src/server/upload/store.js';
import { RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { A, CHUNK, SESSION, refSamples, targetSamples } from '../../contracts/index.js';

const silentLogger = { error: () => {} };

// ───────────────────────── 路由器 ─────────────────────────

test('路由：模板匹配与参数提取', () => {
  const r = new Router();
  r.add('PUT', '/api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex', () => 'put');
  r.add('GET', '/api/upload/:sessionId/:speakerId/status', () => 'status');

  const a = r.match('PUT', '/api/upload/s1/spk01/1/0');
  assert.equal(a.route.handler(), 'put');
  assert.deepEqual(a.params, {
    sessionId: 's1', speakerId: 'spk01', segmentId: '1', chunkIndex: '0',
  });

  const b = r.match('GET', '/api/upload/s1/spk01/status');
  assert.equal(b.route.handler(), 'status');
  assert.deepEqual(b.params, { sessionId: 's1', speakerId: 'spk01' });
});

test('路由：路径不匹配 → notFound；方法不匹配 → 405 + allow', () => {
  const r = new Router();
  r.add('GET', '/health', () => {});
  r.add('PUT', '/api/upload/:a/:b/:c/:d', () => {});

  assert.equal(r.match('GET', '/nope').notFound, true);
  assert.equal(r.match('GET', '/api/upload/1/2').notFound, true, '段数不同 → 404');

  const m = r.match('POST', '/health');
  assert.equal(m.methodNotAllowed, true);
  assert.deepEqual(m.allow, ['GET']);

  const m2 = r.match('DELETE', '/api/upload/s1/spk01/1/0');
  assert.equal(m2.methodNotAllowed, true);
  assert.deepEqual(m2.allow, ['PUT']);
});

test('路由：百分号编码参数被解码，非法编码视为不匹配', () => {
  const r = new Router();
  r.add('GET', '/x/:name', () => {});
  assert.equal(r.match('GET', '/x/a%20b').params.name, 'a b');
  assert.equal(r.match('GET', '/x/%E0%A4%A').notFound, true);
});

test('路由：多个方法注册同一路径时 allow 汇总', () => {
  const r = new Router();
  r.add('GET', '/x', () => {});
  r.add('PUT', '/x', () => {});
  r.add('DELETE', '/x', () => {});
  assert.deepEqual(r.match('POST', '/x').allow, ['DELETE', 'GET', 'PUT']);
});

// ───────────────────────── 请求头与入参解析 ─────────────────────────

test('§2.4 requireIntHeader：缺失/非整数/超界一律 400', () => {
  assert.equal(requireIntHeader({ 'x-sample-count': '1440000' }, 'X-Sample-Count'), 1440000);
  assert.equal(requireIntHeader({ 'x-sample-count': '0' }, 'X-Sample-Count'), 0);

  for (const bad of [
    {},
    { 'x-sample-count': '' },
    { 'x-sample-count': 'abc' },
    { 'x-sample-count': '-1' },
    { 'x-sample-count': '1.5' },
    { 'x-sample-count': '1e3' },
    { 'x-sample-count': '99999999999999999999' },
  ]) {
    assert.throws(
      () => requireIntHeader(bad, 'X-Sample-Count'),
      (e) => e instanceof HttpError && e.status === 400,
      `应拒绝：${JSON.stringify(bad)}`,
    );
  }
});

test('§2.4 requireMd5Header：必须为 32 位十六进制，输出小写', () => {
  assert.equal(
    requireMd5Header({ 'content-md5': '900150983CD24FB0D6963F7D28E17F72' }, 'Content-MD5'),
    '900150983cd24fb0d6963f7d28e17f72',
  );
  for (const bad of ['', 'abc', 'z'.repeat(32), '0'.repeat(31), '0'.repeat(33)]) {
    assert.throws(
      () => requireMd5Header({ 'content-md5': bad }, 'Content-MD5'),
      (e) => e instanceof HttpError && e.status === 400,
      `应拒绝：${bad}`,
    );
  }
});

test('标识符白名单：拒绝越界与非法字符', () => {
  assert.equal(requireId('de_20261209_180000_0001', 'sessionId'), 'de_20261209_180000_0001');
  assert.equal(requireId('__recorder__leader', 'identity'), '__recorder__leader');
  for (const bad of ['', '../x', 'a/b', 'a\\b', 'a b', 'a'.repeat(65), 'a.b', null, 123]) {
    assert.throws(
      () => requireId(bad, 'sessionId'),
      (e) => e instanceof HttpError && e.status === 400,
      `应拒绝：${String(bad)}`,
    );
  }
});

test('requireStr / requirePathInt', () => {
  assert.equal(requireStr('x', 'topic'), 'x');
  assert.throws(() => requireStr('', 'topic'), (e) => e.status === 400);
  assert.throws(() => requireStr(123, 'topic'), (e) => e.status === 400);

  assert.equal(requirePathInt('0', 'chunkIndex'), 0);
  assert.equal(requirePathInt('12', 'segmentId'), 12);
  for (const bad of ['-1', '1.5', 'abc', '']) {
    assert.throws(() => requirePathInt(bad, 'chunkIndex'), (e) => e.status === 400);
  }
});

test('§3.4.1 MAX_CHUNK_BODY_BYTES 等于 30s 块字节数', () => {
  assert.equal(MAX_CHUNK_BODY_BYTES, CHUNK.BYTES);
  assert.equal(MAX_CHUNK_BODY_BYTES, CHUNK.SAMPLES_RAW * A.BYTES_PER_SAMPLE);
});

test('readBody：Content-Length 超限 → 413 且不缓冲', async () => {
  const fake = {
    headers: { 'content-length': String(MAX_CHUNK_BODY_BYTES + 1) },
    destroy() { this.destroyed = true; },
    async *[Symbol.asyncIterator]() { throw new Error('不应被迭代'); },
  };
  await assert.rejects(
    () => readBody(fake, MAX_CHUNK_BODY_BYTES),
    (e) => e instanceof HttpError && e.status === 413,
  );
});

test('readBody：流式累计超限 → 413 且不销毁请求流', async () => {
  const fake = {
    headers: {},
    destroyed: false,
    destroy() { this.destroyed = true; },
    async *[Symbol.asyncIterator]() {
      yield Buffer.alloc(60);
      yield Buffer.alloc(60);
    },
  };
  await assert.rejects(
    () => readBody(fake, 100),
    (e) => e instanceof HttpError && e.status === 413,
  );
  assert.equal(fake.destroyed, false, '不得销毁请求流：客户端需要读到 413 而非 RST');
});

test('readBody：Content-Length 非法 → 400', async () => {
  const fake = {
    headers: { 'content-length': 'abc' },
    async *[Symbol.asyncIterator]() {},
  };
  await assert.rejects(() => readBody(fake, 100), (e) => e.status === 400);
});

test('readBody：正常拼接', async () => {
  const fake = {
    headers: { 'content-length': '5' },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from([1, 2]);
      yield Buffer.from([3, 4, 5]);
    },
  };
  assert.deepEqual(await readBody(fake, 100), Buffer.from([1, 2, 3, 4, 5]));
});

// ───────────────────────── 说话人元数据 ─────────────────────────

test('说话人元数据：登记与按 speaker_id 升序读取', () => {
  const s = new SpeakerMetaStore();
  s.put('s1', 'spk02', { identity: 'u2', joined_at_mono_ms: 10 });
  s.put('s1', 'spk01', { identity: 'u1', joined_at_mono_ms: 0 });
  assert.deepEqual(s.list('s1').map((m) => m.speaker_id), ['spk01', 'spk02']);
  assert.equal(s.get('s1', 'spk01').identity, 'u1');
  assert.equal(s.get('s1', 'nope'), null);
  assert.deepEqual(s.list('unknown'), []);
});

test('说话人元数据：缺省数组归一化为空数组', () => {
  const s = new SpeakerMetaStore();
  const m = s.put('s1', 'spk01', { identity: 'u1', joined_at_mono_ms: 0 });
  assert.deepEqual(m.recording_segments, []);
  assert.deepEqual(m.mute_events, []);
  assert.deepEqual(m.buffer_overflow_events, []);
  assert.equal(m.left_at_mono_ms, null);
});

test('说话人元数据：结构错误一律 400', () => {
  const s = new SpeakerMetaStore();
  const base = { identity: 'u1', joined_at_mono_ms: 0 };
  const bad = [
    { ...base, joined_at_mono_ms: -1 },
    { ...base, joined_at_mono_ms: NaN },
    { ...base, joined_at_mono_ms: '10' },                   // 字符串不接受
    { ...base, left_at_mono_ms: -0.5 },
    { ...base, identity: '' },
    { ...base, speaker_id: 'spk99' },                       // 与路径不一致
    { ...base, recording_segments: 'x' },
    { ...base, recording_segments: [null] },
    { ...base, recording_segments: [{ segment_id: 0, audio_sample_index_start: 0, audio_sample_index_end: 1 }] },
    { ...base, recording_segments: [{ segment_id: 1, audio_sample_index_start: -1, audio_sample_index_end: 1 }] },
    { ...base, mute_events: [1] },
    { ...base, buffer_overflow_events: 'x' },
  ];
  for (const b of bad) {
    assert.throws(() => s.put('s1', 'spk01', b), (e) => e instanceof HttpError && e.status === 400,
      `应拒绝：${JSON.stringify(b)}`);
  }
  assert.throws(() => s.put('s1', 'spk01', []), (e) => e.status === 400);
});

test('说话人元数据：浮点毫秒时间戳接受并归一化为整数（服务端单调钟为亚毫秒浮点）', () => {
  const s = new SpeakerMetaStore();
  // 复现线上缺陷场景：left_at 取自会话快照 t_end（hrtime 浮点毫秒）
  const m = s.put('s1', 'spk01', {
    identity: 'u1',
    joined_at_mono_ms: 7287000.1234,
    left_at_mono_ms: 7287795.3684,
  });
  assert.equal(m.joined_at_mono_ms, 7287000);
  assert.equal(m.left_at_mono_ms, 7287795);
  assert.ok(Number.isInteger(m.joined_at_mono_ms));
  assert.ok(Number.isInteger(m.left_at_mono_ms));
  // 0 与 null 边界仍正常
  const m2 = s.put('s1', 'spk02', { identity: 'u2', joined_at_mono_ms: 0, left_at_mono_ms: null });
  assert.equal(m2.joined_at_mono_ms, 0);
  assert.equal(m2.left_at_mono_ms, null);
});

// ───────────────────────── HTTP 端到端脚手架 ─────────────────────────

/**
 * 起一个真实监听的 API 服务。
 * @param {{recorders?: any, clock?: FakeClock}} [opts]
 */
async function withServer(opts, fn) {
  const clock = opts?.clock ?? new FakeClock(0);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const recorders = opts?.recorders === null ? null : (opts?.recorders ?? new RecorderRegistry({ store, clock }));
  const orchestrator = new SessionOrchestrator({ clock });
  const api = createApiServer({ orchestrator, uploads, recorders, logger: silentLogger });
  const { url } = await api.listen(0, '127.0.0.1');
  try {
    await fn({ url, api, clock, store, uploads, recorders, orchestrator });
  } finally {
    await api.close();
  }
}

async function call(url, path, init = {}) {
  const res = await fetch(url + path, init);
  const text = await res.text();
  let body = null;
  if (text) {
    try { body = JSON.parse(text); } catch { body = text; }
  }
  return { status: res.status, body, headers: res.headers };
}

const json = (method, payload) => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload ?? {}),
});

/** 构造 PCM16LE 小端字节。 */
function pcm(n, fill = 0) {
  const samples = new Int16Array(n);
  if (fill) samples.fill(fill);
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

/** 分片上传请求。 */
function putChunk(body, over = {}) {
  const sampleCount = over.sampleCount ?? body.length / 2;
  /** @type {Record<string,string>} */
  const headers = {
    'Content-Type': 'application/octet-stream',
    'X-Sample-Rate': String(over.sampleRate ?? A.RAW_SAMPLE_RATE),
    'X-Sample-Count': String(sampleCount),
    'X-First-Sample-Index': String(over.firstSampleIndex ?? 0),
    'Content-MD5': over.md5 ?? md5Hex(body),
  };
  if (over.omit) for (const h of over.omit) delete headers[h];
  if (over.rawHeaders) Object.assign(headers, over.rawHeaders);
  return { method: 'PUT', headers, body };
}

/** 建会话 → 进房 → 开始录制。 */
async function bootSession(url, sessionId = 's1') {
  await call(url, '/api/session', json('POST', {
    sessionId, topic: 'tech_talk', topicPrompt: 'p',
    aiTopicCards: ['c1'], language: 'de', recordTime: '20261209_180000',
  }));
  await call(url, `/api/session/${sessionId}/join`, json('POST', { identity: 'u1', kind: 'standard' }));
  await call(url, `/api/session/${sessionId}/start`, json('POST'));
}

// ───────────────────────── 基础路由 ─────────────────────────

test('GET /health → 200', async () => {
  await withServer({}, async ({ url }) => {
    const r = await call(url, '/health');
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ok');
    assert.equal(r.body.sessions, 0);
  });
});

test('未知路由 → 404；方法不允许 → 405 + Allow', async () => {
  await withServer({}, async ({ url }) => {
    const a = await call(url, '/nope');
    assert.equal(a.status, 404);
    assert.equal(a.body.error.status, 404);

    const b = await call(url, '/health', { method: 'POST' });
    assert.equal(b.status, 405);
    assert.equal(b.headers.get('allow'), 'GET');

    const c = await call(url, '/api/upload/s1/spk01/1/0', { method: 'DELETE' });
    assert.equal(c.status, 405);
    assert.equal(c.headers.get('allow'), 'PUT');
  });
});

test('响应带 Cache-Control: no-store（manifest 不得被缓存）', async () => {
  await withServer({}, async ({ url }) => {
    const r = await call(url, '/health');
    assert.equal(r.headers.get('cache-control'), 'no-store');
  });
});

// ───────────────────────── 会话生命周期 ─────────────────────────

test('§3.1 会话生命周期：创建 → 进房 → 开始 → 结束 → 关闭', async () => {
  await withServer({}, async ({ url, clock }) => {
    const c = await call(url, '/api/session', json('POST', {
      sessionId: 's1', topic: 'tech_talk', language: 'de', recordTime: '20261209_180000',
    }));
    assert.equal(c.status, 201);
    assert.equal(c.body.state, State.CREATED);
    assert.equal(c.body.t0_mono_ms, null);

    const j = await call(url, '/api/session/s1/join', json('POST', { identity: 'u1' }));
    assert.equal(j.status, 200);
    assert.equal(j.body.kind, 'standard');
    assert.equal(j.body.max_participants, SESSION.MAX_PARTICIPANTS);

    const s = await call(url, '/api/session/s1/start', json('POST'));
    assert.equal(s.status, 200);
    assert.equal(s.body.t0_mono_ms, 0);
    assert.equal(s.body.state, State.RECORDING);

    clock.advance(1000);
    const e = await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    assert.equal(e.status, 200);
    assert.equal(e.body.t_end_mono_ms, 1000);
    assert.equal(e.body.duration_ms, 1000);
    assert.equal(e.body.target_samples, targetSamples(1000));
    assert.equal(e.body.state, State.UPLOADING);

    const cl = await call(url, '/api/session/s1/close', json('POST'));
    assert.equal(cl.status, 200);
    assert.equal(cl.body.state, State.CLOSED);
  });
});

test('重复创建 session → 409；未知 session → 404', async () => {
  await withServer({}, async ({ url }) => {
    const p = json('POST', {
      sessionId: 's1', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    assert.equal((await call(url, '/api/session', p)).status, 201);
    assert.equal((await call(url, '/api/session', p)).status, 409);

    assert.equal((await call(url, '/api/session/nope')).status, 404);
    assert.equal((await call(url, '/api/session/nope/join', json('POST', { identity: 'u1' }))).status, 404);
    assert.equal((await call(url, '/api/upload/nope/spk01/status')).status, 404);
  });
});

test('创建 session：缺字段 / 非法字段 → 400', async () => {
  await withServer({}, async ({ url }) => {
    const bad = [
      { topic: 't', language: 'de', recordTime: 'r' },                      // 缺 sessionId
      { sessionId: '../x', topic: 't', language: 'de', recordTime: 'r' },
      { sessionId: 's1', language: 'de', recordTime: 'r' },                  // 缺 topic
      { sessionId: 's1', topic: 't', recordTime: 'r' },                      // 缺 language
      { sessionId: 's1', topic: 't', language: 'de' },                       // 缺 recordTime
      { sessionId: 's1', topic: 't', language: 'de', recordTime: 'r', aiTopicCards: 'x' },
    ];
    for (const b of bad) {
      const r = await call(url, '/api/session', json('POST', b));
      assert.equal(r.status, 400, `应拒绝：${JSON.stringify(b)}`);
    }
  });
});

test('非法 JSON 请求体 → 400', async () => {
  await withServer({}, async ({ url }) => {
    const r = await call(url, '/api/session', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    });
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /JSON/);
  });
});

test('§3.1 进房上限：真人说话人超 15 人 → 409', async () => {
  await withServer({}, async ({ url }) => {
    await call(url, '/api/session', json('POST', {
      sessionId: 's1', topic: 't', language: 'de', recordTime: 'r',
    }));
    for (let i = 0; i < SESSION.MAX_SPEAKERS; i += 1) {
      const r = await call(url, '/api/session/s1/join', json('POST', { identity: `u${i}` }));
      assert.equal(r.status, 200, `第 ${i} 人应可进房`);
    }
    const over = await call(url, '/api/session/s1/join', json('POST', { identity: 'u99' }));
    assert.equal(over.status, 409);
    assert.match(over.body.error.message, /上限/);
  });
});

test('end/close 的 reason 白名单', async () => {
  await withServer({}, async ({ url, clock }) => {
    await bootSession(url);
    const bad = await call(url, '/api/session/s1/end', json('POST', { reason: 'whatever' }));
    assert.equal(bad.status, 400);

    clock.advance(1000);
    const ok = await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    assert.equal(ok.status, 200);

    const badClose = await call(url, '/api/session/s1/close', json('POST', { reason: 'nope' }));
    assert.equal(badClose.status, 400);
  });
});

test('非法状态迁移 → 409（未开始即结束 / 重复开始）', async () => {
  await withServer({}, async ({ url }) => {
    await call(url, '/api/session', json('POST', {
      sessionId: 's1', topic: 't', language: 'de', recordTime: 'r',
    }));
    const e = await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    assert.equal(e.status, 409);

    await call(url, '/api/session/s1/start', json('POST'));
    const s2 = await call(url, '/api/session/s1/start', json('POST'));
    assert.equal(s2.status, 409);
  });
});

// ───────────────────────── 分片上传状态码矩阵 ─────────────────────────

test('§2.4 首次上传 → 201，幂等重放 → 200', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const body = pcm(960, 1);
    const r1 = await call(url, '/api/upload/s1/spk01/1/0', putChunk(body));
    assert.equal(r1.status, 201);
    assert.equal(r1.body.duplicate, false);
    assert.equal(r1.body.object_key, 'raw/s1/spk01/seg_1_chunk_0000.pcm');

    const r2 = await call(url, '/api/upload/s1/spk01/1/0', putChunk(body));
    assert.equal(r2.status, 200);
    assert.equal(r2.body.duplicate, true);
  });
});

test('§2.4 同 key 异 MD5 → 409', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960, 1)));
    const r = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960, 2)));
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /冲突/);
  });
});

test('§2.4 头缺失 → 400', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const body = pcm(960);
    for (const h of ['X-Sample-Rate', 'X-Sample-Count', 'X-First-Sample-Index', 'Content-MD5']) {
      const r = await call(url, '/api/upload/s1/spk01/1/0', putChunk(body, { omit: [h] }));
      assert.equal(r.status, 400, `缺 ${h} 应 400`);
      assert.match(r.body.error.message, new RegExp(h));
    }
  });
});

test('§2.4 头非整数 / MD5 非十六进制 → 400', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const body = pcm(960);
    const a = await call(url, '/api/upload/s1/spk01/1/0', putChunk(body, {
      rawHeaders: { 'X-Sample-Count': 'abc' },
    }));
    assert.equal(a.status, 400);

    const b = await call(url, '/api/upload/s1/spk01/1/0', putChunk(body, {
      rawHeaders: { 'Content-MD5': 'nothex' },
    }));
    assert.equal(b.status, 400);
  });
});

test('§2.4 声明 MD5 与实际不符 → 400', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const r = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960), { md5: '0'.repeat(32) }));
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /MD5 不符/);
  });
});

test('§2.4 长度与 sampleCount 不符 → 400', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const r = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960), { sampleCount: 480 }));
    assert.equal(r.status, 400);
    assert.match(r.body.error.message, /长度不符/);
  });
});

test('§3.4.1 块大小边界：恰好 30s 块 → 201；多 1 字节 → 413', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);

    // 恰好一个完整块（2,880,000 字节）必须被接受
    const exact = Buffer.alloc(MAX_CHUNK_BODY_BYTES);
    const ok = await call(url, '/api/upload/s1/spk01/1/0', putChunk(exact, {
      sampleCount: CHUNK.SAMPLES_RAW,
    }));
    assert.equal(ok.status, 201, JSON.stringify(ok.body));

    // 多 1 字节 → 传输层直接拒，客户端必须能读到 413（不能是 ECONNRESET）
    const over = Buffer.alloc(MAX_CHUNK_BODY_BYTES + 1);
    const r = await call(url, '/api/upload/s1/spk01/1/1', putChunk(over, {
      sampleCount: CHUNK.SAMPLES_RAW + 1,
    }));
    assert.equal(r.status, 413);
    assert.match(r.body.error.message, /超过上限/);
  });
});

test('§2.4 路径参数非法 → 400', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const body = pcm(960);
    for (const p of [
      '/api/upload/s1/spk01/0/0',        // segmentId 必须 ≥ 1
      '/api/upload/s1/spk01/1/-1',
      '/api/upload/s1/spk01/1/abc',
      '/api/upload/s1/spk01/x/0',
      '/api/upload/bad%2Fid/spk01/1/0',
    ]) {
      const r = await call(url, p, putChunk(body));
      assert.equal(r.status, 400, `应拒绝：${p}`);
    }
  });
});

test('状态门禁：未开始 → 409；已关闭 → 409', async () => {
  await withServer({}, async ({ url, clock }) => {
    await call(url, '/api/session', json('POST', {
      sessionId: 's1', topic: 't', language: 'de', recordTime: 'r',
    }));
    const before = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960)));
    assert.equal(before.status, 409);
    assert.match(before.body.error.message, /尚未开始录制/);

    await call(url, '/api/session/s1/join', json('POST', { identity: 'u1' }));
    await call(url, '/api/session/s1/start', json('POST'));
    assert.equal((await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(960)))).status, 201);

    clock.advance(1000);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/session/s1/close', json('POST'));

    const after = await call(url, '/api/upload/s1/spk01/1/1', putChunk(pcm(960)));
    assert.equal(after.status, 409);
    assert.match(after.body.error.message, /已关闭/);
  });
});

test('§2.4 status：按 (segment, chunk) 排序，供断点续传', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    for (const [seg, idx] of [[2, 1], [1, 5], [1, 0], [2, 0]]) {
      const r = await call(url, `/api/upload/s1/spk01/${seg}/${idx}`, putChunk(pcm(960)));
      assert.equal(r.status, 201);
    }
    const st = await call(url, '/api/upload/s1/spk01/status');
    assert.equal(st.status, 200);
    assert.deepEqual(
      st.body.chunks.map((c) => `${c.segment_id}.${c.chunk_index}`),
      ['1.0', '1.5', '2.0', '2.1'],
    );
    assert.equal(st.body.chunks[0].object_key, 'raw/s1/spk01/seg_1_chunk_0000.pcm');

    const other = await call(url, '/api/upload/s1/spk02/status');
    assert.deepEqual(other.body.chunks, []);
  });
});

// ───────────────────────── manifest ─────────────────────────

test('manifest：T_end 未冻结 → 409', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const r = await call(url, '/api/session/s1/manifest');
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /尚未冻结 T_end/);
  });
});

test('manifest：无说话人元数据 → 409', async () => {
  await withServer({}, async ({ url, clock }) => {
    await bootSession(url);
    clock.advance(1000);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    const r = await call(url, '/api/session/s1/manifest');
    assert.equal(r.status, 409);
    assert.match(r.body.error.message, /尚无说话人元数据/);
  });
});

test('§2.2 manifest 端到端：六条不变量全部通过', async () => {
  await withServer({}, async ({ url, clock, recorders }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);        // 48000

    await bootSession(url);
    // 模拟 M6 送达媒体帧
    const rec = recorders.ensure('s1', 'spk01', 0);
    let rtp = 0;
    for (let i = 0; i < 10; i += 1) {
      rec.write({
        speakerId: 'spk01', seq: i, rtpTs: rtp,
        samples: new Int16Array(A.LIVE_FRAME_SAMPLES).fill(1000),
        plc: false, arrivalMonoMs: i * 20,
      });
      rtp += A.LIVE_FRAME_SAMPLES;
    }

    // 本地轨：一个分段、一个分片，恰好覆盖
    const up = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    assert.equal(up.status, 201);

    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));

    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1',
      gender: 'female',
      age_group: '18-30',
      environment: { type: 'indoor', detail: 'home' },
      joined_at_mono_ms: 0,
      left_at_mono_ms: durationMs,
      rtt_median_ms: 42,
      rtt_p95_ms: 68,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));
    assert.equal(meta.status, 200);
    assert.equal(meta.body.segments, 1);

    await call(url, '/api/session/s1/close', json('POST'));

    const r = await call(url, '/api/session/s1/manifest');
    assert.equal(r.status, 200, JSON.stringify(r.body));

    const m = r.body;
    assert.equal(m.schema_version, '2.0');
    assert.equal(m.session_id, 's1');
    assert.equal(m.duration_ms, durationMs);
    assert.equal(m.target_samples, targetSamples(durationMs));
    assert.equal(m.anchor_mode, 'arrival');
    assert.equal(m.speakers.length, 1);

    const sp = m.speakers[0];
    assert.equal(sp.speaker_id, 'spk01');
    assert.equal(sp.local_chunks.length, 1);
    assert.equal(sp.local_chunks[0].sample_count, total);
    assert.equal(sp.ref_parts.length, 1);
    assert.equal(sp.ref_parts[0].sample_count, total, '参考轨整场等长');
    // 交付物不得含昵称/真实姓名（方案 §5.1 L-d）
    assert.equal('nickname' in sp, false);
    assert.equal('speaker_name' in sp, false);
  });
});

test('§2.2 manifest：分片缺失 → 不变量 I4 违反 → 409 且带不变量编号', async () => {
  await withServer({}, async ({ url, clock, recorders }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    const rec = recorders.ensure('s1', 'spk01', 0);
    rec.write({
      speakerId: 'spk01', seq: 0, rtpTs: 0,
      samples: new Int16Array(A.LIVE_FRAME_SAMPLES).fill(1000),
      plc: false, arrivalMonoMs: 0,
    });

    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1',
      joined_at_mono_ms: 0,
      // 声明了 48000 采样的分段，但一个分片都没上传
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));

    const r = await call(url, '/api/session/s1/manifest');
    assert.equal(r.status, 409);
    assert.equal(r.body.error.code, 'I4');
    assert.match(r.body.error.message, /I4/);
  });
});

test('说话人元数据：PUT 校验失败 → 400；GET 未知 → 404', async () => {
  await withServer({}, async ({ url }) => {
    await bootSession(url);
    const bad = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1',
    }));
    assert.equal(bad.status, 400);
    assert.match(bad.body.error.message, /joined_at_mono_ms/);

    const miss = await call(url, '/api/session/s1/speaker/spk01/meta');
    assert.equal(miss.status, 404);
  });
});

// ───────────────────────── 时钟驱动关闭 ─────────────────────────

test('§3.1 tick：达 45min 硬上限 → 自动 CLOSING，T_end 精确钉在上限', async () => {
  await withServer({ recorders: null }, async ({ url, clock, api, orchestrator }) => {
    await bootSession(url);
    clock.advance(SESSION.MAX_SEC * 1000 + 5000);
    api.tick();
    const s = orchestrator.get('s1');
    assert.equal(s.state, State.UPLOADING);
    assert.equal(s.closeReason, 'timeout');
    assert.equal(s.durationMs, SESSION.MAX_SEC * 1000, 'T_end 必须精确钉在 T0 + MAX_SEC×1000');

    const r = await call(url, '/api/session/s1');
    assert.equal(r.body.duration_ms, SESSION.MAX_SEC * 1000);
    assert.equal(r.body.target_samples, targetSamples(SESSION.MAX_SEC * 1000));
  });
});

test('§3.1 tick：全员离开 + 10s 宽限 → 自动 CLOSING', async () => {
  await withServer({ recorders: null }, async ({ url, clock, api, orchestrator }) => {
    await bootSession(url);
    await call(url, '/api/session/s1/leave', json('POST', { identity: 'u1' }));
    clock.advance(SESSION.ALL_LEFT_GRACE_MS - 1);
    api.tick();
    assert.equal(orchestrator.get('s1').state, State.RECORDING, '宽限未满不应关闭');

    clock.advance(1);
    api.tick();
    const s = orchestrator.get('s1');
    assert.equal(s.state, State.UPLOADING);
    assert.equal(s.closeReason, 'all-left');
  });
});

test('§3.1 tick：录制 Bot 离开不触发全员离开', async () => {
  await withServer({ recorders: null }, async ({ url, clock, api, orchestrator }) => {
    await bootSession(url);
    await call(url, '/api/session/s1/join', json('POST', {
      identity: '__recorder__leader', kind: 'recorder',
    }));
    await call(url, '/api/session/s1/leave', json('POST', { identity: '__recorder__leader' }));
    clock.advance(SESSION.ALL_LEFT_GRACE_MS + 1000);
    api.tick();
    assert.equal(orchestrator.get('s1').state, State.RECORDING, '真人仍在场，不得关闭');
  });
});

test('参考轨落盘幂等：多次请求 manifest 只 finalize 一次', async () => {
  await withServer({}, async ({ url, clock, recorders }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    const rec = recorders.ensure('s1', 'spk01', 0);
    rec.write({
      speakerId: 'spk01', seq: 0, rtpTs: 0,
      samples: new Int16Array(A.LIVE_FRAME_SAMPLES).fill(1000),
      plc: false, arrivalMonoMs: 0,
    });
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total), { sampleCount: total }));
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));

    const a = await call(url, '/api/session/s1/manifest');
    const b = await call(url, '/api/session/s1/manifest');
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.deepEqual(a.body, b.body, '重复请求必须得到同一份 manifest');
  });
});

test('§3.1 全员尾块齐备 → 自动 CLOSED（无需手动 close），manifest 自动落盘', async () => {
  await withServer({}, async ({ url, clock, recorders }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);

    const rec = recorders.ensure('s1', 'spk01', 0);
    let rtp = 0;
    for (let i = 0; i < 10; i += 1) {
      rec.write({
        speakerId: 'spk01', seq: i, rtpTs: rtp,
        samples: new Int16Array(A.LIVE_FRAME_SAMPLES).fill(1000),
        plc: false, arrivalMonoMs: i * 20,
      });
      rtp += A.LIVE_FRAME_SAMPLES;
    }
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));

    // 会中临时元数据即使与到账分片完全吻合，也不能据此收尾（终稿未到）
    const prov = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0, provisional: true,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));
    assert.equal(prov.status, 200);
    assert.equal(prov.body.provisional, true);
    assert.equal(prov.body.auto_closed, false, '临时元数据不触发收尾');

    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0, left_at_mono_ms: durationMs,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));
    assert.equal(meta.status, 200);
    assert.equal(meta.body.auto_closed, true, '尾块齐备 → 自动关闭');
    assert.equal(meta.body.session_state, State.CLOSED);

    const snap = await call(url, '/api/session/s1');
    assert.equal(snap.body.state, State.CLOSED);
    // manifest 已自动落盘 → 运营报表立即可用（方案 §3.1 CLOSED 触发流水线）
    const rep = await call(url, '/api/report');
    assert.equal(rep.status, 200);
  });
});

test('§3.1 尾块未齐备 → 不自动关闭（等待 24h 超时收尾）', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    const half = total / 2;
    await bootSession(url);
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));

    // 声明整段，只上传了前一半
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(half, 7), {
      sampleCount: half, firstSampleIndex: 0,
    }));
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));
    assert.equal(meta.body.auto_closed, false, '尾块未齐 → 保持 UPLOADING');
    assert.equal((await call(url, '/api/session/s1')).body.state, State.UPLOADING);

    // 尾块补齐后（分片到达触发检查）→ 自动关闭
    const tail = await call(url, '/api/upload/s1/spk01/1/1', putChunk(pcm(half, 7), {
      sampleCount: half, firstSampleIndex: half,
    }));
    assert.equal(tail.body.auto_closed, true);
    assert.equal((await call(url, '/api/session/s1')).body.state, State.CLOSED);
  });
});

test('§3.1 多人房间：任一说话人尾块未齐 → 不关闭', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await call(url, '/api/session', json('POST', {
      sessionId: 's1', topic: 't', language: 'de', recordTime: '20261209_180000',
    }));
    await call(url, '/api/session/s1/join', json('POST', { identity: 'u1' }));
    await call(url, '/api/session/s1/join', json('POST', { identity: 'u2' }));
    await call(url, '/api/session/s1/start', json('POST'));
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));

    // u1 齐备
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    const m1 = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(m1.body.auto_closed, false, 'u2 尚未上报 → 不关闭');

    // u2 元数据到但未上传分片
    const m2 = await call(url, '/api/session/s1/speaker/spk02/meta', json('PUT', {
      identity: 'u2', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(m2.body.auto_closed, false, 'u2 尾块未到 → 不关闭');
    assert.equal((await call(url, '/api/session/s1')).body.state, State.UPLOADING);

    // u2 尾块到账 → 全员齐备 → 关闭
    const up2 = await call(url, '/api/upload/s1/spk02/1/0', putChunk(pcm(total, 9), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    assert.equal(up2.body.auto_closed, true);
    assert.equal((await call(url, '/api/session/s1')).body.state, State.CLOSED);
  });
});

test('§3.1 自动关房后 POST /close 幂等（200 already_closed），不重复迁移', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(meta.body.auto_closed, true);

    // 客户端/运维仍按旧流程调用 close → 必须幂等成功，而不是 409
    const again = await call(url, '/api/session/s1/close', json('POST', {}));
    assert.equal(again.status, 200, '重复 close 必须幂等成功');
    assert.equal(again.body.state, State.CLOSED);
    assert.equal(again.body.already_closed, true);

    const snap = await call(url, '/api/session/s1');
    assert.equal(snap.body.transitions.filter((t) => t.to === State.CLOSED).length, 1,
      'CLOSED 迁移只发生一次');
  });
});

test('§2.4 自动关房后：已到账分片重放仍 200 duplicate，新分片仍 409', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(meta.body.auto_closed, true);

    // 尾块响应丢失 → 客户端重试同一分片：必须 200 duplicate（否则死循环重试）
    const replay = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);

    // 关闭后新内容一律拒绝（manifest 已产出，不得再改数据）
    const fresh = await call(url, '/api/upload/s1/spk01/1/1', putChunk(pcm(1000, 9), {
      sampleCount: 1000, firstSampleIndex: total,
    }));
    assert.equal(fresh.status, 409);
  });
});

test('§3.1 /end 时尾块与元数据已齐备 → 立即自动 CLOSED（不必等下一次 PUT）', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    // 录制期就把分片与元数据全部送达（此时仍是 RECORDING，不应关闭）
    const up = await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    assert.equal(up.body.auto_closed, false, 'RECORDING 期间不关房');
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(meta.body.auto_closed, false, '尚未冻结 T_end');

    clock.advance(durationMs);
    const end = await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    assert.equal(end.status, 200);
    assert.equal(end.body.auto_closed, true, '/end 后条件已满足 → 立即关闭');
    assert.equal(end.body.state, State.CLOSED);
    // manifest 需参考轨等长（本用例未推媒体帧 → I3 会拒绝），只校验状态机已到 CLOSED
    assert.equal((await call(url, '/api/session/s1')).body.state, State.CLOSED);
  });
});

test('§3.1 有分片但未声明分段 → 不自动关房（矛盾数据不得放进 manifest）', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    // 旧版本客户端曾上报空 recording_segments（数据却在）→ 曾被视为"齐备"
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0, recording_segments: [],
    }));
    assert.equal(meta.body.auto_closed, false, '分片无对应分段 → 不得判为齐备');
    assert.equal((await call(url, '/api/session/s1')).body.state, State.UPLOADING);
  });
});

test('§3.1 分片引用未声明的 segment_id → 不自动关房', async () => {
  await withServer({}, async ({ url, clock }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await bootSession(url);
    clock.advance(durationMs);
    await call(url, '/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call(url, '/api/upload/s1/spk01/1/0', putChunk(pcm(total, 7), {
      sampleCount: total, firstSampleIndex: 0,
    }));
    // seg2 不在声明里 → manifest I5 必炸，不能放行
    await call(url, '/api/upload/s1/spk01/2/0', putChunk(pcm(100, 7), {
      sampleCount: 100, firstSampleIndex: 0,
    }));
    const meta = await call(url, '/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    assert.equal(meta.body.auto_closed, false);
    assert.equal((await call(url, '/api/session/s1')).body.state, State.UPLOADING);
  });
});

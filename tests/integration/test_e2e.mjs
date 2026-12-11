/**
 * 端到端联调：M1–M7 全链路。
 *
 * 真实 HTTP + 真实 WebSocket + 真实时钟推进，合成一场多说话人会话，
 * 断言产出的 session-manifest 满足 §2.2 六条不变量，且参考轨/本地轨/掩码
 * 各自符合方案语义。
 *
 * 与单测的区别：这里不直接调用任何内部模块的方法来"喂"数据——
 * 媒体帧只经 WS 线协议送达，本地分片只经 HTTP PUT 送达。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { createApiServer } from '../../src/server/api/server.js';
import { LocalWebSocketTransport } from '../../src/server/transport/local-websocket.js';
import { SessionOrchestrator, State } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore, md5Hex } from '../../src/server/upload/store.js';
import { RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { assertManifestInvariants } from '../../src/server/manifest/builder.js';
import {
  A, RECORDER, SESSION, refSamples, targetSamples, maskLength,
} from '../../contracts/index.js';

const FRAME = A.LIVE_FRAME_SAMPLES;   // v3.1 实时链路 / 参考轨 16k
const DURATION_MS = 2000;
const TOTAL_REF = refSamples(DURATION_MS);        // 32,000（参考轨 16k）

// ───────────────────────── 脚手架 ─────────────────────────

async function withSystem(fn) {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const recorders = new RecorderRegistry({ store, clock });
  const orchestrator = new SessionOrchestrator({ clock });
  const transport = new LocalWebSocketTransport({
    orchestrator, recorders, clock, logger: { error: () => {} },
  });
  const api = createApiServer({
    orchestrator, uploads, recorders, transport, logger: { error: () => {} },
  });
  const { url } = await api.listen(0, '127.0.0.1');
  const wsUrl = url.replace('http://', 'ws://');
  try {
    await fn({
      url, wsUrl, api, clock, store, uploads, recorders, orchestrator, transport,
    });
  } finally {
    await transport.dispose();
    await api.close();
  }
}

const post = (url, path, payload = {}) => fetch(url + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

const put = (url, path, payload) => fetch(url + path, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

/** 等到条件成立（轮询，避免依赖固定时序）。 */
async function until(pred, ms = 3000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function connect(wsUrl, query) {
  const ws = new WebSocket(`${wsUrl}/api/ws?${query}`);
  /** @type {any[]} */
  const msgs = [];
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
  });
  return {
    ws,
    msgs,
    send: (o) => ws.send(JSON.stringify(o)),
    sendBin: (b) => ws.send(b),
    join: () => until(() => msgs.find((m) => m.t === 'joined')),
  };
}

function pcm(n, fill = 0) {
  const s = new Int16Array(n);
  if (fill) s.fill(fill);
  return Buffer.from(s.buffer, s.byteOffset, s.byteLength);
}

/** 上传一个本地分片。 */
async function uploadChunk(url, {
  sessionId, speakerId, segmentId, chunkIndex, firstSampleIndex, samples, fill,
}) {
  const body = pcm(samples, fill);
  const res = await fetch(
    `${url}/api/upload/${sessionId}/${speakerId}/${segmentId}/${chunkIndex}`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Sample-Rate': String(A.RAW_SAMPLE_RATE),
        'X-Sample-Count': String(samples),
        'X-First-Sample-Index': String(firstSampleIndex),
        'Content-MD5': md5Hex(body),
      },
      body,
    },
  );
  return { status: res.status, body: await res.json() };
}

/**
 * 经 WS 发送一帧媒体，并等服务端落盘后再推进时钟（保证到达时刻确定）。
 *
 * @param {object} c connect() 的返回值
 * @param {object} rec 目标录制器
 * @param {{seq:number, rtpTs:number, plc?:boolean, fill?:number}} o
 */
async function sendFrame(c, rec, { seq, rtpTs, plc = false, fill = 1000 }) {
  const before = rec.framesWritten;
  c.send({ t: 'audio', seq, rtp_ts: rtpTs, samples: FRAME, plc });
  c.sendBin(pcm(FRAME, fill));
  await until(() => rec.framesWritten === before + 1);
}

/** 把参考轨各 part 拼成整场数组与整场掩码。 */
async function loadRefTrack(store, parts, totalSamples = TOTAL_REF) {
  const pcmOut = new Int16Array(totalSamples);
  const maskOut = new Uint8Array(maskLength(totalSamples));
  for (const p of parts) {
    const start = Math.round((p.t0_offset_ms * A.LIVE_SAMPLE_RATE) / 1000);
    const buf = await store.get(p.object_key);
    assert.equal(buf.length, p.sample_count * 2, `${p.object_key} 字节数必须 = 采样点数 × 2`);
    const view = new Int16Array(buf.buffer, buf.byteOffset, p.sample_count);
    pcmOut.set(view, start);

    const m = new Uint8Array(await store.get(p.mask_object_key));
    assert.equal(m.length, p.mask_length);
    const f0 = Math.floor(start / FRAME);
    maskOut.set(m, f0);
  }
  return { pcm: pcmOut, mask: maskOut };
}

// ───────────────────────── 主用例：完整会话 ─────────────────────────

test('E2E：双说话人会话产出满足六条不变量的 manifest', async () => {
  await withSystem(async ({ url, wsUrl, clock, store, recorders, api }) => {
    // ── 1. 建会话 ──
    const created = await post(url, '/api/session', {
      sessionId: 'de_20261209_180000_0001',
      topic: 'tech_talk',
      topicPrompt: '聊聊你最近在做的项目',
      aiTopicCards: ['卡片一', '卡片二'],
      language: 'de',
      recordTime: '20261209_180000',
    });
    assert.equal(created.status, 201);

    // ── 2. 两名说话人经 WS 进房 ──
    const c1 = connect(wsUrl, 'session=de_20261209_180000_0001&identity=u1&kind=standard&speaker=spk01');
    const c2 = connect(wsUrl, 'session=de_20261209_180000_0001&identity=u2&kind=standard&speaker=spk02');
    const j1 = await c1.join();
    const j2 = await c2.join();
    assert.equal(j1.speaker_id, 'spk01');
    assert.equal(j2.speaker_id, 'spk02');
    assert.equal(j1.max_participants, SESSION.MAX_PARTICIPANTS);

    // ── 3. 开始录制，置 T0 = 0 ──
    const started = await post(url, '/api/session/de_20261209_180000_0001/start');
    assert.equal((await started.json()).t0_mono_ms, 0);

    // ── 4. 经 WS 送媒体帧 ──
    // spk01：第 50–59 帧网络丢失（10 帧）；spk02：全程 100 帧
    const r1 = recorders.ensure('de_20261209_180000_0001', 'spk01', 0);
    const r2 = recorders.ensure('de_20261209_180000_0001', 'spk02', 0);
    for (let seq = 0; seq < 100; seq += 1) {
      if (seq < 50 || seq >= 60) {
        await sendFrame(c1, r1, { seq, rtpTs: seq * FRAME, fill: 1000 });
      }
      await sendFrame(c2, r2, { seq, rtpTs: seq * FRAME, fill: 2000 });
      clock.advance(A.FRAME_MS);
    }
    assert.equal(r1.framesWritten, 90, 'spk01 应写入 90 帧（10 帧丢失）');
    assert.equal(r1.lossFrames, 10);
    assert.equal(r2.framesWritten, 100, 'spk02 全程 100 帧');
    assert.equal(r2.lossFrames, 0);

    // ── 5. 经 HTTP 上传本地分片（仅开麦段） ──
    // spk01：闭麦 1.0s–1.25s → 两段
    const u1 = await uploadChunk(url, {
      sessionId: 'de_20261209_180000_0001', speakerId: 'spk01',
      segmentId: 1, chunkIndex: 0, firstSampleIndex: 0, samples: 48000, fill: 11,
    });
    const u2 = await uploadChunk(url, {
      sessionId: 'de_20261209_180000_0001', speakerId: 'spk01',
      segmentId: 2, chunkIndex: 0, firstSampleIndex: 60000, samples: 36000, fill: 12,
    });
    // spk02：全程开麦 → 一段两块
    const u3 = await uploadChunk(url, {
      sessionId: 'de_20261209_180000_0001', speakerId: 'spk02',
      segmentId: 1, chunkIndex: 0, firstSampleIndex: 0, samples: 48000, fill: 21,
    });
    const u4 = await uploadChunk(url, {
      sessionId: 'de_20261209_180000_0001', speakerId: 'spk02',
      segmentId: 1, chunkIndex: 1, firstSampleIndex: 48000, samples: 48000, fill: 22,
    });
    for (const u of [u1, u2, u3, u4]) assert.equal(u.status, 201);

    // ── 6. 结束录制，冻结 T_end ──
    const ended = await post(url, '/api/session/de_20261209_180000_0001/end', { reason: 'manual' });
    const endBody = await ended.json();
    assert.equal(endBody.duration_ms, DURATION_MS);
    assert.equal(endBody.target_samples, targetSamples(DURATION_MS));

    // ── 7. 上报说话人元数据 ──
    const m1 = await put(url, '/api/session/de_20261209_180000_0001/speaker/spk01/meta', {
      identity: 'u1',
      gender: 'female',
      age_group: '18-30',
      environment: { type: 'indoor', detail: 'home_living_room' },
      device: 'MacBook Pro',
      consent_id: 'CNS-2026-000123',
      joined_at_mono_ms: 0,
      left_at_mono_ms: DURATION_MS,
      rtt_median_ms: 42,
      rtt_p95_ms: 68,
      recording_segments: [
        { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 },
        { segment_id: 2, audio_sample_index_start: 60000, audio_sample_index_end: 96000 },
      ],
      mute_events: [{
        audio_sample_index_start: 48000,
        audio_sample_index_end: 60000,
      }],
      buffer_overflow_events: [],
    });
    assert.equal(m1.status, 200);

    const m2 = await put(url, '/api/session/de_20261209_180000_0001/speaker/spk02/meta', {
      identity: 'u2',
      gender: 'male',
      age_group: '31-45',
      environment: { type: 'indoor', detail: 'office' },
      joined_at_mono_ms: 0,
      left_at_mono_ms: DURATION_MS,
      rtt_median_ms: 55,
      rtt_p95_ms: 90,
      recording_segments: [
        { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 96000 },
      ],
    });
    assert.equal(m2.status, 200);

    // ── 8. 关闭并取 manifest ──
    const closed = await post(url, '/api/session/de_20261209_180000_0001/close');
    assert.equal((await closed.json()).state, State.CLOSED);

    const mf = await fetch(`${url}/api/session/de_20261209_180000_0001/manifest`);
    assert.equal(mf.status, 200);
    const manifest = await mf.json();

    // ── 9. 断言 ──
    assert.equal(assertManifestInvariants(manifest), true, '六条不变量必须全部通过');
    assert.equal(manifest.session_id, 'de_20261209_180000_0001');
    assert.equal(manifest.duration_ms, DURATION_MS);
    assert.equal(manifest.target_samples, targetSamples(DURATION_MS));
    assert.equal(manifest.anchor_mode, 'arrival');
    assert.equal(manifest.speakers.length, 2);
    assert.deepEqual(manifest.speakers.map((s) => s.speaker_id), ['spk01', 'spk02']);

    // 交付物不得含昵称/真实姓名（方案 §5.1 L-d）
    for (const sp of manifest.speakers) {
      for (const forbidden of ['nickname', 'speaker_name', 'real_name']) {
        assert.equal(forbidden in sp, false, `交付物不得含 ${forbidden}`);
      }
    }

    // 本地轨：spk01 两段两块、spk02 一段两块
    const sp1 = manifest.speakers[0];
    assert.equal(sp1.local_chunks.length, 2);
    assert.equal(sp1.recording_segments.length, 2);
    assert.equal(sp1.mute_events.length, 1);
    const sp2 = manifest.speakers[1];
    assert.equal(sp2.local_chunks.length, 2);
    assert.equal(sp2.recording_segments.length, 1);

    // 参考轨：整场等长
    for (const sp of manifest.speakers) {
      const sum = sp.ref_parts.reduce((a, p) => a + p.sample_count, 0);
      assert.equal(sum, TOTAL_REF, `${sp.speaker_id} 参考轨必须整场等长`);
    }

    // 参考轨内容与掩码
    const t1 = await loadRefTrack(store, sp1.ref_parts);
    assert.equal(t1.pcm[0], 1000, 'spk01 首帧内容落在位置 0');
    assert.equal(t1.pcm[50 * FRAME], 0, '丢包区间必须补零');
    assert.equal(t1.pcm[60 * FRAME], 1000, '丢包后的帧内容正确');
    for (let f = 50; f < 60; f += 1) {
      assert.equal(t1.mask[f], RECORDER.MASK_LOSS, `第 ${f} 帧应标 loss`);
    }
    assert.equal(t1.mask[0], RECORDER.MASK_OK);
    assert.equal(t1.mask[60], RECORDER.MASK_OK);

    const t2 = await loadRefTrack(store, sp2.ref_parts);
    assert.equal(t2.pcm[0], 2000);
    assert.ok([...t2.mask].every((v) => v === RECORDER.MASK_OK), 'spk02 全程无丢包');

    c1.ws.close();
    c2.ws.close();
  });
});

test('E2E：manifest 可重复获取且内容一致（离线可重放）', async () => {
  await withSystem(async ({ url, wsUrl, clock, recorders }) => {
    await post(url, '/api/session', {
      sessionId: 's2', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    const c = connect(wsUrl, 'session=s2&identity=u1&kind=standard&speaker=spk01');
    await c.join();
    await post(url, '/api/session/s2/start');

    const rec = recorders.ensure('s2', 'spk01', 0);
    for (let seq = 0; seq < 10; seq += 1) {
      await sendFrame(c, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }
    await uploadChunk(url, {
      sessionId: 's2', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      firstSampleIndex: 0, samples: 9600, fill: 5,
    });
    clock.advance(DURATION_MS - 200);
    await post(url, '/api/session/s2/end', { reason: 'manual' });
    await put(url, '/api/session/s2/speaker/spk01/meta', {
      identity: 'u1',
      joined_at_mono_ms: 0,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 9600,
      }],
    });
    await post(url, '/api/session/s2/close');

    const a = await (await fetch(`${url}/api/session/s2/manifest`)).json();
    const b = await (await fetch(`${url}/api/session/s2/manifest`)).json();
    assert.deepEqual(a, b, '重复获取必须得到完全相同的 manifest');
    assert.equal(assertManifestInvariants(a), true);
    c.ws.close();
  });
});

test('E2E：主备切换在参考轨掩码中留下 recorder_gap', async () => {
  await withSystem(async ({ url, wsUrl, clock, store, recorders }) => {
    await post(url, '/api/session', {
      sessionId: 's3', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    const c = connect(wsUrl, 'session=s3&identity=u1&kind=standard&speaker=spk01');
    await c.join();
    const leader = connect(
      wsUrl,
      `session=s3&identity=${RECORDER.IDENTITY_PREFIX}${RECORDER.LEADER_SUFFIX.slice(1)}&kind=recorder`,
    );
    await leader.join();
    await post(url, '/api/session/s3/start');

    const rec = recorders.ensure('s3', 'spk01', 0);
    for (let seq = 0; seq < 20; seq += 1) {
      await sendFrame(c, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }
    assert.equal(rec.partNo, 1, 'Leader 首次就位不应产生 part 切换');

    // Leader 掉线 → 触发 switchover
    leader.ws.close();
    await until(() => rec.partNo === 2);

    // 切换后 Standby 接管：seq 跳到 30，中间 10 帧在切换期间缺失。
    // 切换后的首个 seq 缺口归因于切换空窗（recorder_gap），而非网络丢包（loss）。
    for (let seq = 30; seq < 100; seq += 1) {
      await sendFrame(c, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }

    await uploadChunk(url, {
      sessionId: 's3', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      firstSampleIndex: 0, samples: targetSamples(DURATION_MS), fill: 3,
    });
    clock.advance(DURATION_MS - 90 * A.FRAME_MS);
    await post(url, '/api/session/s3/end', { reason: 'manual' });
    await put(url, '/api/session/s3/speaker/spk01/meta', {
      identity: 'u1',
      joined_at_mono_ms: 0,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: targetSamples(DURATION_MS),
      }],
    });
    await post(url, '/api/session/s3/close');

    const manifest = await (await fetch(`${url}/api/session/s3/manifest`)).json();
    assert.equal(assertManifestInvariants(manifest), true);

    // recorder 字段记录了领导权时间线
    assert.equal(manifest.recorder.switchovers.length, 1);
    assert.equal(manifest.recorder.switchovers[0].from_part, 1);
    assert.equal(manifest.recorder.switchovers[0].to_part, 2);
    assert.equal(manifest.recorder.parts.length, 2);

    // 空窗在掩码中可见，且不得被误标为网络丢包
    const sp = manifest.speakers[0];
    const track = await loadRefTrack(store, sp.ref_parts, TOTAL_REF);
    for (let f = 0; f < 20; f += 1) {
      assert.equal(track.mask[f], RECORDER.MASK_OK, `第 ${f} 帧（切换前）应正常`);
    }
    for (let f = 20; f < 30; f += 1) {
      assert.equal(track.mask[f], RECORDER.MASK_RECORDER_GAP, `第 ${f} 帧应标 recorder_gap`);
    }
    for (let f = 30; f < 100; f += 1) {
      assert.equal(track.mask[f], RECORDER.MASK_OK, `第 ${f} 帧（切换后）应正常`);
    }
    // 空窗区间不得含音频
    assert.equal(track.pcm[20 * FRAME], 0, 'recorder_gap 区间必须补零');

    c.ws.close();
  });
});

test('E2E：说话人中途离场再进场，manifest 仍满足不变量', async () => {
  await withSystem(async ({ url, wsUrl, clock, recorders, transport }) => {
    await post(url, '/api/session', {
      sessionId: 's4', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    const c1 = connect(wsUrl, 'session=s4&identity=u1&kind=standard&speaker=spk01');
    await c1.join();
    await post(url, '/api/session/s4/start');

    const rec = recorders.ensure('s4', 'spk01', 0);
    for (let seq = 0; seq < 10; seq += 1) {
      await sendFrame(c1, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }

    // 离场：须等服务端真正处理完离房，否则同 identity 重新进房会被判 409
    c1.ws.close();
    await until(() => transport.participants('s4').length === 0);

    // 重新进场（新连接，同一 speaker_id）
    const c2 = connect(wsUrl, 'session=s4&identity=u1&kind=standard&speaker=spk01');
    await c2.join();
    for (let seq = 10; seq < 20; seq += 1) {
      await sendFrame(c2, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }

    await uploadChunk(url, {
      sessionId: 's4', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      firstSampleIndex: 0, samples: 19200, fill: 9,
    });
    clock.advance(DURATION_MS - 20 * A.FRAME_MS);
    await post(url, '/api/session/s4/end', { reason: 'manual' });
    await put(url, '/api/session/s4/speaker/spk01/meta', {
      identity: 'u1',
      joined_at_mono_ms: 0,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 19200,
      }],
    });
    await post(url, '/api/session/s4/close');

    const manifest = await (await fetch(`${url}/api/session/s4/manifest`)).json();
    assert.equal(assertManifestInvariants(manifest), true);
    assert.equal(manifest.speakers.length, 1);
    assert.equal(manifest.speakers[0].ref_parts.reduce((a, p) => a + p.sample_count, 0), TOTAL_REF);
    c2.ws.close();
  });
});

test('E2E：分片缺失时拒绝产出 manifest（不变量 I4）', async () => {
  await withSystem(async ({ url, wsUrl, clock, recorders }) => {
    await post(url, '/api/session', {
      sessionId: 's5', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    const c = connect(wsUrl, 'session=s5&identity=u1&kind=standard&speaker=spk01');
    await c.join();
    await post(url, '/api/session/s5/start');

    const rec = recorders.ensure('s5', 'spk01', 0);
    for (let seq = 0; seq < 5; seq += 1) {
      await sendFrame(c, rec, { seq, rtpTs: seq * FRAME });
      clock.advance(A.FRAME_MS);
    }
    clock.advance(DURATION_MS - 100);
    await post(url, '/api/session/s5/end', { reason: 'manual' });
    // 声明了两段，但只上传了第一段
    await uploadChunk(url, {
      sessionId: 's5', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      firstSampleIndex: 0, samples: 48000, fill: 1,
    });
    await put(url, '/api/session/s5/speaker/spk01/meta', {
      identity: 'u1',
      joined_at_mono_ms: 0,
      recording_segments: [
        { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 },
        { segment_id: 2, audio_sample_index_start: 48000, audio_sample_index_end: 96000 },
      ],
    });
    await post(url, '/api/session/s5/close');

    const res = await fetch(`${url}/api/session/s5/manifest`);
    assert.equal(res.status, 409, '分片缺失必须拒绝产出');
    const body = await res.json();
    assert.equal(body.error.code, 'I4');
    c.ws.close();
  });
});

test('E2E：端点续传 status 与已上传分片一致', async () => {
  await withSystem(async ({ url, wsUrl }) => {
    await post(url, '/api/session', {
      sessionId: 's6', topic: 't', language: 'de', recordTime: '20261209_180000',
    });
    const c = connect(wsUrl, 'session=s6&identity=u1&kind=standard&speaker=spk01');
    await c.join();
    await post(url, '/api/session/s6/start');

    for (const [seg, idx, first, n] of [[1, 0, 0, 48000], [1, 1, 48000, 48000]]) {
      const r = await uploadChunk(url, {
        sessionId: 's6', speakerId: 'spk01', segmentId: seg, chunkIndex: idx,
        firstSampleIndex: first, samples: n, fill: 7,
      });
      assert.equal(r.status, 201);
    }
    // 重放其中一块 → 200 幂等
    const again = await uploadChunk(url, {
      sessionId: 's6', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      firstSampleIndex: 0, samples: 48000, fill: 7,
    });
    assert.equal(again.status, 200);
    assert.equal(again.body.duplicate, true);

    const st = await (await fetch(`${url}/api/upload/s6/spk01/status`)).json();
    assert.deepEqual(
      st.chunks.map((k) => `${k.segment_id}.${k.chunk_index}`),
      ['1.0', '1.1'],
    );
    assert.equal(st.chunks.length, 2, '幂等重放不得产生重复条目');
    c.ws.close();
  });
});

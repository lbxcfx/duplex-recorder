/**
 * 闭麦不上行、未开麦不录制。
 *
 *   - 客户端：整帧闭麦的媒体帧不上行；恢复上行的首帧携带 mutedFrames；
 *     跨开/闭麦边界的帧照常发送；时间轴前跳后不再声明闭麦帧。
 *   - 服务端参考轨：mutedFrames 区间记为数字静音（mask=0、音频为 0），
 *     不计入丢包；缺口中多出的部分仍标 loss；声明值钳到 seq 缺口之内。
 *   - 传输层：muted_frames 头字段校验。
 *   - manifest：全程未开麦的参会人不进 speakers、不落参考轨，只在 skipped_speakers 留名。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { A, RECORDER, refSamples } from '../../contracts/index.js';
import { CaptureEngine } from '../../src/client/capture/capture.js';
import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES as QUANTUM } from '../../src/client/capture/worklet-protocol.js';
import { ReferenceRecorder, RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { validateAudioHeader } from '../../src/server/transport/local-websocket.js';
import { createApiServer } from '../../src/server/api/server.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore, md5Hex } from '../../src/server/upload/store.js';

const FRAME = A.LIVE_FRAME_SAMPLES;   // v3.1 实时链路 / 参考轨 16k
const RAW_FRAME = A.FRAME_SAMPLES_RAW;   // 客户端采集帧 48k

// ───────────────────────── 客户端：闭麦不上行 ─────────────────────────

function rig() {
  const nodes = [];
  class FakeNode {
    constructor() {
      this.sent = [];
      this.port = { onmessage: null, postMessage: (m) => this.sent.push(m) };
      nodes.push(this);
    }

    disconnect() {}
  }
  const frames = [];
  const engine = new CaptureEngine({
    audioContext: {
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => ({ connect: () => {}, disconnect: () => {} }),
    },
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) },
    workletUrl: '/w.js',
    audioWorkletNodeCtor: FakeNode,
    onMediaFrame: (f) => frames.push(f),
  });
  let cursor = 0;
  const send = (data) => nodes[0].port.onmessage({ data });
  return {
    engine,
    frames,
    /** 送 n 个量子；silent=true 模拟 worklet 闭麦（全零 + silent 标记） */
    quanta(n, silent) {
      for (let i = 0; i < n; i += 1) {
        const s = new Int16Array(QUANTUM);
        if (!silent) s.fill(1000);
        send({ type: WORKLET_MSG.FRAME, samples: s, startSampleIndex: cursor, silent });
        cursor += QUANTUM;
      }
    },
    boundary(muted) { send({ type: WORKLET_MSG.BOUNDARY, muted, sampleIndex: cursor }); },
    skipped(samples) {
      cursor += samples;
      send({ type: WORKLET_MSG.SKIPPED, sampleIndex: cursor, muted: true });
    },
    get cursor() { return cursor; },
  };
}

// 15 个量子 = 1920 采样 = 恰好 2 帧
const Q_PER_2_FRAMES = (2 * RAW_FRAME) / QUANTUM;

test('闭麦：整帧闭麦的媒体帧不上行，恢复首帧携带 mutedFrames', async () => {
  const r = rig();
  await r.engine.start();
  r.quanta(Q_PER_2_FRAMES, false);              // 开麦 2 帧
  r.boundary(true);
  r.quanta(Q_PER_2_FRAMES * 2, true);           // 闭麦 4 帧
  r.boundary(false);
  r.quanta(Q_PER_2_FRAMES, false);              // 开麦 2 帧

  assert.equal(r.frames.length, 4, '只上行开麦的 4 帧');
  assert.deepEqual(r.frames.map((f) => f.seq), [0, 1, 6, 7], 'seq 仍按音频时钟推导');
  assert.deepEqual(r.frames.map((f) => f.mutedFrames), [0, 0, 4, 0]);
  assert.equal(r.engine.withheldFramesTotal, 4);
});

test('闭麦：跨开/闭麦边界的帧照常上行（闭麦部分为零）', async () => {
  const r = rig();
  await r.engine.start();
  r.quanta(3, false);                           // 384 采样后闭麦（帧中途）
  r.boundary(true);
  r.quanta(Q_PER_2_FRAMES * 2 - 3, true);       // 补满到第 4 帧末
  // 第 0 帧含开麦数据 → 上行；第 1–3 帧整帧闭麦 → 扣下
  assert.equal(r.frames.length, 1);
  assert.equal(r.frames[0].seq, 0);
  // 上行的是 16k 抽取后的帧：384 个 48k 采样 = 128 个 16k 采样有声，之后为零
  assert.equal(r.frames[0].sampleRate, A.LIVE_SAMPLE_RATE);
  assert.equal(r.frames[0].samples.length, FRAME);
  assert.ok(Math.abs(r.frames[0].samples[64] - 1000) < 20, '开麦部分（滤波稳定后）幅度保持');
  assert.equal(r.frames[0].samples[FRAME - 1], 0, '闭麦部分为零');
  r.boundary(false);
  r.quanta(Q_PER_2_FRAMES, false);
  assert.equal(r.frames[1].seq, 4);
  assert.equal(r.frames[1].mutedFrames, 3);
});

test('闭麦：全程未开麦（入会即闭麦）不上行任何媒体帧', async () => {
  const r = rig();
  await r.engine.start();
  r.boundary(true);
  r.quanta(Q_PER_2_FRAMES * 10, true);
  assert.equal(r.frames.length, 0);
  assert.equal(r.engine.withheldFramesTotal, 20);
});

test('闭麦：时间轴前跳后不再把前跳前的闭麦帧声明为闭麦（交给服务端按缺口处理）', async () => {
  const r = rig();
  await r.engine.start();
  r.quanta(Q_PER_2_FRAMES, false);
  r.boundary(true);
  r.quanta(Q_PER_2_FRAMES, true);               // 2 帧闭麦被扣下
  const p = r.engine.skipAhead(RAW_FRAME * 5);
  r.skipped(RAW_FRAME * 5);
  await p;
  r.boundary(false);
  r.quanta(Q_PER_2_FRAMES, false);
  const resumed = r.frames[r.frames.length - 2];
  assert.equal(resumed.mutedFrames, 0, '前跳打断连续性，闭麦计数清零');
});

test('闭麦：旧 worklet 不带 silent 标记时照常上行（兼容）', async () => {
  const r = rig();
  await r.engine.start();
  r.quanta(Q_PER_2_FRAMES, undefined);
  assert.equal(r.frames.length, 2);
});

// ───────────────────────── 服务端参考轨 ─────────────────────────

const mkFrame = (seq, over = {}) => ({
  speakerId: 'spk01', seq, rtpTs: seq * FRAME,
  samples: new Int16Array(FRAME).fill(1000), plc: false, arrivalMonoMs: seq * 20, ...over,
});

async function recordAndRead(frames, nFrames) {
  const store = new InMemoryObjectStore();
  const rec = new ReferenceRecorder({
    sessionId: 's1', speakerId: 'spk01', sampleRate: A.LIVE_SAMPLE_RATE,
    store, clock: new FakeClock(0), t0MonoMs: 0,
  });
  for (const f of frames) rec.write(f);
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * nFrames });
  const mask = [...new Uint8Array(await store.get(meta.mask_object_key))];
  const buf = await store.get(meta.object_key);
  const pcm = new Int16Array(buf.buffer, buf.byteOffset, FRAME * nFrames);
  return { rec, mask, pcm };
}

test('参考轨：mutedFrames 区间记数字静音（mask=0、音频 0），不计丢包', async () => {
  const { rec, mask, pcm } = await recordAndRead(
    [mkFrame(0), mkFrame(5, { mutedFrames: 4 })], 6,
  );
  assert.deepEqual(mask, [0, 0, 0, 0, 0, 0].map(() => RECORDER.MASK_OK));
  assert.equal(rec.lossFrames, 0);
  assert.equal(rec.mutedFrames, 4);
  assert.equal(pcm[FRAME * 2], 0, '闭麦区间为数字静音');
  assert.equal(pcm[FRAME * 5], 1000);
});

test('参考轨：缺口大于 mutedFrames 时，更早的部分仍标 loss', async () => {
  const { rec, mask } = await recordAndRead(
    [mkFrame(0), mkFrame(6, { mutedFrames: 3 })], 7,
  );
  const { MASK_OK: O, MASK_LOSS: L } = RECORDER;
  assert.deepEqual(mask, [O, L, L, O, O, O, O]);
  assert.equal(rec.lossFrames, 2);
  assert.equal(rec.mutedFrames, 3);
});

test('参考轨：mutedFrames 超过 seq 缺口时钳到缺口之内', async () => {
  const { rec, mask } = await recordAndRead(
    [mkFrame(0), mkFrame(3, { mutedFrames: 100 })], 4,
  );
  assert.deepEqual(mask, [0, 0, 0, 0]);
  assert.equal(rec.mutedFrames, 2);
  assert.equal(rec.lossFrames, 0);
});

test('参考轨：无闭麦声明的 seq 缺口照旧标 loss', async () => {
  const { rec, mask } = await recordAndRead([mkFrame(0), mkFrame(3)], 4);
  const { MASK_OK: O, MASK_LOSS: L } = RECORDER;
  assert.deepEqual(mask, [O, L, L, O]);
  assert.equal(rec.lossFrames, 2);
  assert.equal(rec.mutedFrames, 0);
});

// ───────────────────────── 传输层头校验 ─────────────────────────

test('传输层：muted_frames 可缺省；须为非负整数且不超过整场帧数', () => {
  const base = { t: 'audio', seq: 1, rtp_ts: 960, samples: FRAME, plc: false };
  assert.equal(validateAudioHeader(base), null);
  assert.equal(validateAudioHeader({ ...base, muted_frames: 0 }), null);
  assert.equal(validateAudioHeader({ ...base, muted_frames: 1500 }), null);
  assert.match(validateAudioHeader({ ...base, muted_frames: -1 }), /muted_frames/);
  assert.match(validateAudioHeader({ ...base, muted_frames: 1.5 }), /muted_frames/);
  assert.match(validateAudioHeader({ ...base, muted_frames: '3' }), /muted_frames/);
  assert.match(validateAudioHeader({ ...base, muted_frames: 10_000_000 }), /muted_frames/);
});

// ───────────────────────── manifest：未开麦不录制 ─────────────────────────

const json = (method, payload) => ({
  method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload ?? {}),
});

async function withServer(fn) {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const recorders = new RecorderRegistry({ store, clock });
  const orchestrator = new SessionOrchestrator({ clock });
  const api = createApiServer({ orchestrator, uploads, recorders, logger: { error: () => {} } });
  const { url } = await api.listen(0, '127.0.0.1');
  const call = async (path, init) => {
    const res = await fetch(url + path, init);
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  try {
    await fn({ call, clock, store, recorders });
  } finally {
    await api.close();
  }
}

async function boot(call, identities) {
  await call('/api/session', json('POST', {
    sessionId: 's1', topic: 't', language: 'de', recordTime: '20261211_100000',
  }));
  for (const id of identities) {
    await call('/api/session/s1/join', json('POST', { identity: id, kind: 'standard' }));
  }
  await call('/api/session/s1/start', json('POST'));
}

const mutedMeta = (identity) => ({
  identity, joined_at_mono_ms: 0, left_at_mono_ms: 1000, recording_segments: [],
});

test('manifest：全程未开麦的参会人不进 speakers、不落参考轨，只在 skipped_speakers 留名', async () => {
  await withServer(async ({ call, clock, store, recorders }) => {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await boot(call, ['u1', 'u2']);
    // u1 开麦说话：媒体帧 + 一个覆盖全程的分片
    const rec = recorders.ensure('s1', 'spk01', 0);
    for (let i = 0; i < 10; i += 1) rec.write(mkFrame(i));
    const body = Buffer.from(new Int16Array(total).fill(7).buffer);
    const up = await call('/api/upload/s1/spk01/1/0', {
      method: 'PUT',
      headers: {
        'X-Sample-Rate': '48000', 'X-Sample-Count': String(total),
        'X-First-Sample-Index': '0', 'Content-MD5': md5Hex(body),
      },
      body,
    });
    assert.equal(up.status, 201);
    clock.advance(durationMs);
    await call('/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call('/api/session/s1/speaker/spk01/meta', json('PUT', {
      identity: 'u1', joined_at_mono_ms: 0, left_at_mono_ms: durationMs,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total }],
    }));
    // u2 全程闭麦：没有媒体帧、没有分片，元数据分段为空
    const m2 = await call('/api/session/s1/speaker/spk02/meta', json('PUT', mutedMeta('u2')));
    assert.equal(m2.status, 200);
    assert.equal(m2.body.auto_closed, true, '闭麦者不阻塞自动关房');

    const r = await call('/api/session/s1/manifest');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.speakers.map((s) => s.speaker_id), ['spk01']);
    assert.equal(r.body.skipped_speakers.length, 1);
    assert.equal(r.body.skipped_speakers[0].speaker_id, 'spk02');
    assert.equal(r.body.skipped_speakers[0].reason, 'never_unmuted');
    assert.ok(r.body.skipped_speakers[0].person_id.startsWith('p_'), '只留会话内假名');
    const refKeys = await store.list('ref/s1/');
    assert.ok(refKeys.some((k) => k.startsWith('ref/s1/spk01_')));
    assert.equal(refKeys.some((k) => k.includes('spk02')), false, '未开麦者不落参考轨');
  });
});

test('manifest：全员未开麦 → speakers 为空，不生成任何参考轨', async () => {
  await withServer(async ({ call, clock, store }) => {
    await boot(call, ['u1']);
    clock.advance(1000);
    await call('/api/session/s1/end', json('POST', { reason: 'manual' }));
    await call('/api/session/s1/speaker/spk01/meta', json('PUT', mutedMeta('u1')));
    const r = await call('/api/session/s1/manifest');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.speakers.length, 0);
    assert.equal(r.body.skipped_speakers.length, 1);
    const refKeys = await store.list('ref/s1/');
    assert.equal(refKeys.some((k) => k.endsWith('.pcm')), false);
  });
});

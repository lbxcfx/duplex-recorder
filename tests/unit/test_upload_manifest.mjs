/**
 * M3 分片上传 + M4 manifest 模块测试。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  InMemoryObjectStore, FileSystemObjectStore, md5Hex,
} from '../../src/server/upload/store.js';
import { ChunkUploadService, ChunkUploadError, chunkObjectKey } from '../../src/server/upload/chunks.js';
import {
  ManifestBuilder, ManifestInvariantError, assertManifestInvariants,
} from '../../src/server/manifest/builder.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { SessionOrchestrator, State } from '../../src/server/orchestrator/session.js';
import { A, CHUNK, SESSION, refSamples, targetSamples, maskLength } from '../../contracts/index.js';

// ───────────────────────── 对象存储 ─────────────────────────

test('§2.4 InMemoryObjectStore 基础读写', async () => {
  const s = new InMemoryObjectStore();
  assert.equal(await s.has('a/b'), false);
  await s.put('a/b', Buffer.from('hello'), { k: 'v' });
  assert.equal(await s.has('a/b'), true);
  assert.equal((await s.get('a/b')).toString(), 'hello');
  assert.deepEqual(s.meta('a/b'), { k: 'v' });
  assert.deepEqual(await s.list('a/'), ['a/b']);
  await assert.rejects(() => s.get('nope'), /对象不存在/);
});

test('§2.4 FileSystemObjectStore 落盘与列举', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dr-store-'));
  try {
    const s = new FileSystemObjectStore(root);
    await s.put('raw/s1/spk01/seg_1_chunk_0000.pcm', Buffer.from([1, 2, 3]), { md5: 'x' });
    await s.put('raw/s1/spk01/seg_1_chunk_0001.pcm', Buffer.from([4, 5]), {});
    assert.equal(await s.has('raw/s1/spk01/seg_1_chunk_0000.pcm'), true);
    assert.deepEqual((await s.get('raw/s1/spk01/seg_1_chunk_0000.pcm')), Buffer.from([1, 2, 3]));
    const keys = await s.list('raw/s1/spk01');
    assert.equal(keys.length, 2, 'meta.json 不应出现在对象列表中');
    assert.ok(keys.every((k) => !k.endsWith('.meta.json')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('§2.4 FileSystemObjectStore 拒绝越界与非法 key', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dr-store-'));
  try {
    const s = new FileSystemObjectStore(root);
    await assert.rejects(() => s.put('../escape', Buffer.from('x')), /非法路径段|越界/);
    await assert.rejects(() => s.put('a/../../b', Buffer.from('x')), /非法路径段|越界/);
    await assert.rejects(() => s.put('a\\b', Buffer.from('x')), /反斜杠/);
    await assert.rejects(() => s.put('', Buffer.from('x')), /不能为空/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('md5Hex 与 Node crypto 一致', () => {
  assert.equal(md5Hex(Buffer.from('')), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(Buffer.from('abc')), '900150983cd24fb0d6963f7d28e17f72');
});

// ───────────────────────── 分片上传 ─────────────────────────

const makeChunk = (n = 960, fill = 0) => {
  const samples = new Int16Array(n);
  if (fill) samples.fill(fill);
  const body = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  return { samples, body, md5: md5Hex(body) };
};

test('§2.4 首次上传 → 201', async () => {
  const store = new InMemoryObjectStore();
  const svc = new ChunkUploadService({ store });
  const { body, md5 } = makeChunk();
  const r = await svc.putChunk({
    sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
    sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0, md5, body,
  });
  assert.equal(r.status, 201);
  assert.equal(r.duplicate, false);
  assert.equal(r.objectKey, 'raw/s1/spk01/seg_1_chunk_0000.pcm');
  assert.equal(await store.has(r.objectKey), true);
});

test('§2.4 幂等重放（同 key 同 md5）→ 200', async () => {
  const store = new InMemoryObjectStore();
  const svc = new ChunkUploadService({ store });
  const { body, md5 } = makeChunk();
  const req = {
    sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
    sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0, md5, body,
  };
  assert.equal((await svc.putChunk(req)).status, 201);
  const r2 = await svc.putChunk(req);
  assert.equal(r2.status, 200);
  assert.equal(r2.duplicate, true);
  assert.equal(store.size, 1, '幂等重放不得产生重复对象');
});

test('§2.4 同 key 异 md5 → 409 冲突', async () => {
  const store = new InMemoryObjectStore();
  const svc = new ChunkUploadService({ store });
  const a = makeChunk(960, 1);
  const b = makeChunk(960, 2);
  const base = {
    sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
    sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0,
  };
  await svc.putChunk({ ...base, md5: a.md5, body: a.body });
  await assert.rejects(
    () => svc.putChunk({ ...base, md5: b.md5, body: b.body }),
    (e) => e instanceof ChunkUploadError && e.status === 409,
  );
});

test('§2.4 长度不符 → 400', async () => {
  const svc = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const { body, md5 } = makeChunk(960);
  await assert.rejects(
    () => svc.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: 480, firstSampleIndex: 0, md5, body,
    }),
    (e) => e.status === 400 && /长度不符/.test(e.message),
  );
});

test('§2.4 声明 MD5 与实际不符 → 400', async () => {
  const svc = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const { body } = makeChunk(960);
  await assert.rejects(
    () => svc.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0,
      md5: '0'.repeat(32), body,
    }),
    (e) => e.status === 400 && /MD5 不符/.test(e.message),
  );
});

test('§2.4 超过 30s 块上限 → 400', async () => {
  const svc = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const n = CHUNK.SAMPLES_RAW + 1;
  const samples = new Int16Array(n);
  const body = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  await assert.rejects(
    () => svc.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: n, firstSampleIndex: 0,
      md5: md5Hex(body), body,
    }),
    (e) => e.status === 400 && /超过上限/.test(e.message),
  );
});

test('§2.4 非法入参被拒绝', async () => {
  const svc = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const { body, md5 } = makeChunk();
  const base = {
    sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
    sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0, md5, body,
  };
  await assert.rejects(() => svc.putChunk({ ...base, sessionId: '' }), /缺失/);
  await assert.rejects(() => svc.putChunk({ ...base, segmentId: 0 }), /正整数/);
  await assert.rejects(() => svc.putChunk({ ...base, chunkIndex: -1 }), /非负整数/);
  await assert.rejects(() => svc.putChunk({ ...base, sampleCount: 0 }), /正整数/);
  await assert.rejects(() => svc.putChunk({ ...base, firstSampleIndex: -1 }), /非负整数/);
  await assert.rejects(() => svc.putChunk({ ...base, body: 'not-buffer' }), /Buffer/);
});

test('§2.4 status 查询按 (segment, chunk) 排序，供断点续传', async () => {
  const svc = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const put = async (segmentId, chunkIndex) => {
    const { body, md5 } = makeChunk();
    await svc.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId, chunkIndex,
      sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0, md5, body,
    });
  };
  await put(2, 1);
  await put(1, 5);
  await put(1, 0);
  await put(2, 0);
  const st = svc.getStatus('s1', 'spk01');
  assert.deepEqual(
    st.chunks.map((c) => `${c.segment_id}.${c.chunk_index}`),
    ['1.0', '1.5', '2.0', '2.1'],
  );
  // 其它说话人不受影响
  assert.deepEqual(svc.getStatus('s1', 'spk02').chunks, []);
});

test('§2.2 chunkObjectKey 命名格式', () => {
  assert.equal(chunkObjectKey('s1', 'spk01', 1, 0), 'raw/s1/spk01/seg_1_chunk_0000.pcm');
  assert.equal(chunkObjectKey('s1', 'spk01', 12, 345), 'raw/s1/spk01/seg_12_chunk_0345.pcm');
});

// ───────────────────────── manifest 不变量 ─────────────────────────

/**
 * 构造一个最小合法 manifest。
 * @param {object} [over]
 */
function minimalManifest(over = {}) {
  const durationMs = 1000;                       // 1 秒
  const nOut = targetSamples(durationMs);      // 48000（交付 48k）
  const refN = refSamples(durationMs);        // 16000（参考轨 16k）
  return {
    schema_version: '2.0',
    session_id: 's1',
    topic: 't',
    topic_prompt: '',
    ai_topic_cards: [],
    language: 'de',
    record_time: '20261209_180000',
    t0_mono_ms: 0,
    t_end_mono_ms: durationMs,
    duration_ms: durationMs,
    target_samples: nOut,
    sample_rate: 48000,
    ref_sample_rate: 16000,
    anchor_mode: 'arrival',
    speakers: [{
      speaker_id: 'spk01',
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 }],
      mute_events: [],
      buffer_overflow_events: [],
      local_chunks: [{
        segment_id: 1, chunk_index: 0, object_key: 'raw/s1/spk01/seg_1_chunk_0000.pcm',
        sample_rate: 48000, sample_count: 48000, first_sample_index: 0, md5: 'x',
      }],
      ref_parts: [{
        part: 1, object_key: 'ref/s1/spk01_p1.pcm', mask_object_key: 'ref/s1/spk01_p1.mask',
        sample_rate: 16000, sample_count: refN, mask_length: maskLength(refN),
        t0_offset_ms: 0, md5: 'y',
      }],
    }],
    recorder: { leader_identity: null, parts: [], switchovers: [] },
    ...over,
  };
}

test('§2.2 最小合法 manifest 通过全部六条不变量', () => {
  assert.equal(assertManifestInvariants(minimalManifest()), true);
});

test('§2.2 I1：duration_ms 与 t_end − t0 不一致 → 拒绝', () => {
  const m = minimalManifest({ duration_ms: 999 });
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I1');
});

test('§2.2 I1：duration_ms 超过 45min 硬上限 → 拒绝', () => {
  const d = SESSION.MAX_SEC * 1000 + 1;
  const m = minimalManifest({
    t_end_mono_ms: d, duration_ms: d, target_samples: targetSamples(d),
  });
  m.speakers[0].ref_parts[0].sample_count = refSamples(d);
  m.speakers[0].ref_parts[0].mask_length = maskLength(refSamples(d));
  m.speakers[0].recording_segments[0].audio_sample_index_end = 48000;
  m.speakers[0].local_chunks[0].sample_count = 48000;
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I1');
});

test('§2.2 I1：t0/t_end 缺失 → 拒绝', () => {
  const m = minimalManifest({ t0_mono_ms: null });
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I1');
});

test('§2.2 I2：target_samples 计算错误 → 拒绝', () => {
  const m = minimalManifest({ target_samples: 12345 });
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I2');
});

test('§2.2 I3：参考轨采样点数之和 ≠ round(D×16000/1000) → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].ref_parts[0].sample_count = 47000;
  m.speakers[0].ref_parts[0].mask_length = maskLength(47000);
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I3');
});

test('§2.2 I3：mask_length 与 sample_count 不匹配 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].ref_parts[0].mask_length = 5;
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I3');
});

test('§2.2 I4：分片总长 ≠ 分段总长 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].local_chunks[0].sample_count = 24000;
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I4');
});

test('§2.2 I5：chunk_index 不连续 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].local_chunks = [
    { segment_id: 1, chunk_index: 0, sample_rate: 48000, sample_count: 24000, first_sample_index: 0, md5: 'a', object_key: 'k0' },
    { segment_id: 1, chunk_index: 2, sample_rate: 48000, sample_count: 24000, first_sample_index: 24000, md5: 'b', object_key: 'k2' },
  ];
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I5');
});

test('§2.2 I5：分片 first_sample_index 首尾不相接 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].local_chunks = [
    { segment_id: 1, chunk_index: 0, sample_rate: 48000, sample_count: 24000, first_sample_index: 0, md5: 'a', object_key: 'k0' },
    { segment_id: 1, chunk_index: 1, sample_rate: 48000, sample_count: 24000, first_sample_index: 30000, md5: 'b', object_key: 'k1' },
  ];
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I5');
});

test('§2.2 I5：分片引用不存在的 segment_id → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].local_chunks[0].segment_id = 9;
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I5');
});

test('§2.2 I6：分段重叠 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].recording_segments = [
    { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 30000 },
    { segment_id: 2, audio_sample_index_start: 20000, audio_sample_index_end: 48000 },
  ];
  m.speakers[0].local_chunks = [
    { segment_id: 1, chunk_index: 0, sample_rate: 48000, sample_count: 30000, first_sample_index: 0, md5: 'a', object_key: 'k0' },
    { segment_id: 2, chunk_index: 0, sample_rate: 48000, sample_count: 28000, first_sample_index: 20000, md5: 'b', object_key: 'k1' },
  ];
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I6');
});

test('§2.2 I6：分段长度非正 → 拒绝', () => {
  const m = minimalManifest();
  m.speakers[0].recording_segments[0].audio_sample_index_end = 0;
  m.speakers[0].local_chunks[0].sample_count = 0;
  assert.throws(() => assertManifestInvariants(m), (e) => e.invariant === 'I6');
});

test('§2.2 违反多条不变量时全部列出', () => {
  const m = minimalManifest({ duration_ms: 999, target_samples: 1 });
  try {
    assertManifestInvariants(m);
    assert.fail('应当抛出');
  } catch (e) {
    assert.ok(e instanceof ManifestInvariantError);
    assert.match(e.message, /I1/);
    assert.match(e.message, /I2/);
  }
});

// ───────────────────────── ManifestBuilder ─────────────────────────

test('§2.2 ManifestBuilder 汇总 session + 分片 + 参考轨', async () => {
  const clock = new FakeClock(0);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({
    sessionId: 's1', topic: 'tech_talk', topicPrompt: 'p',
    aiTopicCards: ['c1'], language: 'de', recordTime: '20261209_180000',
  });
  orch.join('s1', 'u1', 'standard');
  orch.startRecording('s1');
  clock.advance(1000);
  orch.endRecording('s1', 'manual');

  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const { body, md5 } = makeChunk(48000);
  await uploads.putChunk({
    sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
    sampleRate: 48000, sampleCount: 48000, firstSampleIndex: 0, md5, body,
  });

  const fakeRecorders = {
    partsFor: () => [{
      part: 1, object_key: 'ref/s1/spk01_p1.pcm', mask_object_key: 'ref/s1/spk01_p1.mask',
      sample_rate: 16000, sample_count: 16000, mask_length: maskLength(16000),
      t0_offset_ms: 0, md5: 'y',
    }],
    recorderInfo: () => ({ leader_identity: '__recorder__leader', parts: [], switchovers: [] }),
  };

  const b = new ManifestBuilder({ uploads, recorders: fakeRecorders });
  const m = b.build(orch.get('s1'), [{
    speaker_id: 'spk01',
    identity: 'u1',
    gender: 'female',
    age_group: '18-30',
    environment: { type: 'indoor', detail: 'home' },
    joined_at_mono_ms: 0,
    left_at_mono_ms: 1000,
    rtt_median_ms: 42,
    rtt_p95_ms: 68,
    recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 }],
    mute_events: [],
    buffer_overflow_events: [],
    mic_device_label: 'USB Mic',
    device_switch_events: [{ audio_sample_index: 24000, wall_ms: 1, from_label: 'USB Mic', to_label: 'Headset', reason: 'user' }],
  }]);

  assert.equal(m.speakers[0].mic_device_label, 'USB Mic', '入会麦克风进 manifest');
  assert.deepEqual(m.speakers[0].device_switch_events.map((e) => e.audio_sample_index), [24000],
    '会中换麦事件原样进 manifest');
  assert.equal(m.session_id, 's1');
  assert.equal(m.duration_ms, 1000);
  assert.equal(m.target_samples, 48000);
  assert.equal(m.schema_version, '2.0');
  assert.equal(m.sample_rate, 48000);
  assert.equal(m.ref_sample_rate, 16000);
  assert.equal(m.anchor_mode, 'arrival');
  assert.equal(m.speakers.length, 1);
  assert.equal(m.speakers[0].speaker_id, 'spk01');
  assert.equal(m.speakers[0].local_chunks.length, 1);
  assert.equal(m.speakers[0].ref_parts.length, 1);
  assert.equal(m.recorder.leader_identity, '__recorder__leader');
  // 交付物不得含 nickname / 真实姓名（方案 §5.1 L-d）
  assert.equal('nickname' in m.speakers[0], false);
  assert.equal('speaker_name' in m.speakers[0], false);
});

test('§2.2 ManifestBuilder：T_end 未冻结时拒绝产出', () => {
  const clock = new FakeClock(0);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({
    sessionId: 's1', topic: 't', topicPrompt: '', aiTopicCards: [],
    language: 'de', recordTime: '20261209_180000',
  });
  const b = new ManifestBuilder({
    uploads: new ChunkUploadService({ store: new InMemoryObjectStore() }),
    recorders: null,
  });
  assert.throws(() => b.build(orch.get('s1'), []), /尚未冻结 T_end/);
});

test('§2.2 ManifestBuilder：分片缺失导致 I4 违反时拒绝产出', async () => {
  const clock = new FakeClock(0);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({
    sessionId: 's1', topic: 't', topicPrompt: '', aiTopicCards: [],
    language: 'de', recordTime: '20261209_180000',
  });
  orch.join('s1', 'u1', 'standard');
  orch.startRecording('s1');
  clock.advance(1000);
  orch.endRecording('s1', 'manual');

  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const fakeRecorders = {
    partsFor: () => [{
      part: 1, object_key: 'r', mask_object_key: 'm', sample_rate: 16000,
      sample_count: 16000, mask_length: maskLength(16000), t0_offset_ms: 0, md5: 'y',
    }],
    recorderInfo: () => ({ leader_identity: null, parts: [], switchovers: [] }),
  };
  const b = new ManifestBuilder({ uploads, recorders: fakeRecorders });
  // 声明分段 48000 采样，但没有任何分片入库
  assert.throws(
    () => b.build(orch.get('s1'), [{
      speaker_id: 'spk01', identity: 'u1', joined_at_mono_ms: 0,
      recording_segments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 }],
    }]),
    (e) => e instanceof ManifestInvariantError && e.invariant === 'I4',
  );
});

test('§2.2 ManifestBuilder：state 必须为已冻结（UPLOADING/CLOSED）', () => {
  const clock = new FakeClock(0);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({
    sessionId: 's1', topic: 't', topicPrompt: '', aiTopicCards: [],
    language: 'de', recordTime: '20261209_180000',
  });
  orch.join('s1', 'u1', 'standard');
  orch.startRecording('s1');
  assert.equal(orch.get('s1').state, State.RECORDING);
  const b = new ManifestBuilder({
    uploads: new ChunkUploadService({ store: new InMemoryObjectStore() }),
    recorders: null,
  });
  assert.throws(() => b.build(orch.get('s1'), []), ManifestInvariantError);
});

// ───────────────────────── 重启恢复（上线可用性） ─────────────────────────

test('§3.1 进程重启：ChunkUploadService.rehydrate 从文件系统恢复索引（幂等重放仍 200/409）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dr-rehydrate-'));
  try {
    const store = new FileSystemObjectStore(root);
    const up1 = new ChunkUploadService({ store });
    const body = Buffer.alloc(960 * 2, 7);
    await up1.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0,
      md5: md5Hex(body), body,
    });
    // "重启"：新实例 + 同一存储
    const up2 = new ChunkUploadService({ store: new FileSystemObjectStore(root) });
    assert.equal(up2.getStatus('s1', 'spk01').chunks.length, 0);
    const n = await up2.rehydrate();
    assert.equal(n, 1);
    const st = up2.getStatus('s1', 'spk01').chunks;
    assert.equal(st.length, 1);
    assert.equal(st[0].sample_count, 960);
    assert.equal(st[0].md5, md5Hex(body));
    // 幂等重放 → 200；同 key 异内容 → 409
    const again = await up2.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0,
      md5: md5Hex(body), body,
    });
    assert.equal(again.status, 200);
    const bad = Buffer.alloc(960 * 2, 9);
    await assert.rejects(() => up2.putChunk({
      sessionId: 's1', speakerId: 'spk01', segmentId: 1, chunkIndex: 0,
      sampleRate: 48000, sampleCount: 960, firstSampleIndex: 0,
      md5: md5Hex(bad), body: bad,
    }), (e) => e instanceof ChunkUploadError && e.status === 409);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('§3.1 进程重启：orchestrator 快照导出/恢复保状态机与时间轴（T_end 冻结不可变）', () => {
  const clock = new FakeClock(1000);
  const orch1 = new SessionOrchestrator({ clock });
  orch1.createSession({
    sessionId: 's1', topic: 't', topicPrompt: '', aiTopicCards: ['a'],
    language: 'de', recordTime: '20261210_120000',
  });
  orch1.join('s1', 'u1', 'standard', { speakerId: 'spk01' });
  orch1.startRecording('s1');
  clock.advance(60_000);
  orch1.endRecording('s1', 'manual');
  const snaps = orch1.exportSnapshots();

  // "重启"：新编排器恢复
  const orch2 = new SessionOrchestrator({ clock });
  assert.equal(orch2.restoreSnapshots(snaps), 1);
  const s = orch2.get('s1');
  assert.equal(s.state, State.UPLOADING);
  assert.equal(s.t0MonoMs, 1000);
  assert.equal(s.tEndMonoMs, 61_000);
  assert.equal(s.durationMs, 60_000);
  assert.equal(s.participants.get('u1').meta.speakerId, 'spk01');
  assert.equal(s.transitions.at(-1).reason, 't_end_persisted');
  // 恢复后仍可正常收尾
  orch2.close('s1', 'all-chunks-confirmed');
  assert.equal(orch2.get('s1').state, State.CLOSED);
  // 重复恢复拒绝覆盖
  assert.equal(orch2.restoreSnapshots(snaps), 0);
});

test('§3.1 进程重启：单调钟归零后活跃会话重定基，T_end 仍可冻结且时长连续', () => {
  // 旧进程：时钟已走 100s，录制开始于 100s，又录了 60s 后导出（此时 now=160s）
  const clock1 = new FakeClock(100_000);
  const orch1 = new SessionOrchestrator({ clock: clock1 });
  orch1.createSession({
    sessionId: 's1', topic: 't', topicPrompt: '', aiTopicCards: [],
    language: 'zh', recordTime: '30min',
  });
  orch1.join('s1', 'u1', 'standard', { speakerId: 'spk01' });
  orch1.startRecording('s1');                    // t0 = 100_000
  clock1.advance(60_000);                        // 已录 60s，仍在 RECORDING
  const payload = orch1.exportSnapshots();
  assert.equal(payload.clockAtPersistMs, 160_000);
  assert.equal(payload.snapshots[0].tEndMonoMs, null);

  // 新进程：hrtime 归零，从 0 重新计数
  const clock2 = new FakeClock(0);
  const orch2 = new SessionOrchestrator({ clock: clock2 });
  assert.equal(orch2.restoreSnapshots(payload), 1);
  const s = orch2.get('s1');
  assert.equal(s.state, State.RECORDING);
  // delta = now(新)=0 − atPersist(旧)=160_000 = −160_000，活跃时间轴整体平移：
  assert.equal(s.t0MonoMs, 100_000 + (0 - 160_000));   // = −60_000（保持已录 60s）
  assert.equal(s.participants.get('u1').joinedAtMonoMs, 100_000 - 160_000);
  // 新进程又录 30s 后结束：T_end 必须晚于重定基后的 t0，总时长 90s
  clock2.advance(30_000);
  const tEnd = orch2.endRecording('s1', 'manual');
  assert.equal(tEnd, 30_000);
  assert.equal(orch2.get('s1').durationMs, 90_000);
});

test('§3.1 进程重启：已冻结 T_end 的会话时间轴原样保留（不重定基）', () => {
  const clock1 = new FakeClock(100_000);
  const orch1 = new SessionOrchestrator({ clock: clock1 });
  orch1.createSession({
    sessionId: 's2', topic: 't', topicPrompt: '', aiTopicCards: [],
    language: 'zh', recordTime: '30min',
  });
  orch1.startRecording('s2');
  clock1.advance(45_000);
  orch1.endRecording('s2', 'manual');
  const payload = orch1.exportSnapshots();

  const clock2 = new FakeClock(0);
  const orch2 = new SessionOrchestrator({ clock: clock2 });
  assert.equal(orch2.restoreSnapshots(payload), 1);
  const s = orch2.get('s2');
  assert.equal(s.t0MonoMs, 100_000);
  assert.equal(s.tEndMonoMs, 145_000);
  assert.equal(s.durationMs, 45_000);
  orch2.close('s2', 'all-chunks-confirmed');
  assert.equal(orch2.get('s2').state, State.CLOSED);
});

export { minimalManifest, makeChunk };

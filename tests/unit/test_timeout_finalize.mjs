/**
 * 超时收尾路径单测：rebuildSegmentsForTimeout + UPLOADING 24h tick + manifest 截断。
 * 方案 §3.1：UPLOADING 超时按实际到账数据产出；缺块后缀写 expected 字段供热备兜底。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { rebuildSegmentsForTimeout, ManifestBuilder } from '../../src/server/manifest/builder.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { A, SESSION, refSamples, maskLength } from '../../contracts/index.js';

const SR = 48000;

function seg(id, startSec, endSec) {
  return {
    segment_id: id,
    audio_sample_index_start: startSec * SR,
    audio_sample_index_end: endSec * SR,
  };
}

function chunk(segId, idx, firstSec, lenSec) {
  return {
    segment_id: segId, chunk_index: idx,
    object_key: `raw/x/seg_${segId}_chunk_${idx}`,
    sample_rate: SR, sample_count: lenSec * SR,
    first_sample_index: firstSec * SR, md5: 'x',
  };
}

test('完整到账：重建后段与分片不变（无 expected 字段）', () => {
  const segs = [seg(1, 0, 60)];
  const chunks = [chunk(1, 0, 0, 30), chunk(1, 1, 30, 30)];
  const r = rebuildSegmentsForTimeout(segs, chunks);
  assert.equal(r.truncated, false);
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].expected_audio_sample_index_end, undefined);
  assert.equal(r.chunks.length, 2);
});

test('尾部缺块：段截断 + expected_audio_sample_index_end 指向真实段尾', () => {
  const segs = [seg(1, 0, 90)];
  const chunks = [chunk(1, 0, 0, 30), chunk(1, 1, 30, 30)]; // 60–90s 缺失
  const r = rebuildSegmentsForTimeout(segs, chunks);
  assert.equal(r.truncated, true);
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].audio_sample_index_end, 60 * SR);
  assert.equal(r.segments[0].expected_audio_sample_index_end, 90 * SR);
});

test('中段缺块：切成两个连续 run 子段，重新编号', () => {
  const segs = [seg(1, 0, 90)];
  const chunks = [chunk(1, 0, 0, 30), chunk(1, 2, 60, 30)]; // 30–60s 缺失
  const r = rebuildSegmentsForTimeout(segs, chunks);
  assert.equal(r.truncated, true);
  assert.equal(r.segments.length, 2);
  assert.deepEqual(r.segments.map((s) => s.segment_id), [1, 2]);
  assert.equal(r.segments[0].audio_sample_index_end, 30 * SR);
  assert.equal(r.segments[1].audio_sample_index_start, 60 * SR);
  // 末 run 到段尾 → 无 expected；首 run 截断但缺块在中段，
  // 流水线靠第二个子段起点与第一子段终点之间的间隙识别？——
  // 中段缺块由 expected 表达：首 run 的 expected 指向原段尾
  assert.equal(r.segments[0].expected_audio_sample_index_end, undefined);
  assert.equal(r.chunks[1].segment_id, 2);
  assert.equal(r.chunks[1].chunk_index, 0);
});

test('§3.1 UPLOADING 24h 超时 → tick 自动 CLOSED(timeout)', () => {
  const clock = new FakeClock(1000);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({
    sessionId: 's1', topic: 't', language: 'de', recordTime: 'rt',
  });
  orch.startRecording('s1');
  clock.advance(600_000);
  orch.endRecording('s1', 'manual');
  assert.equal(orch.get('s1').state, 'UPLOADING');
  // 23h59m：一直有上传活动（每 30min 一次）→ 空闲收尾不触发，24h 硬上限也未到
  const total = SESSION.UPLOAD_TIMEOUT_HOURS * 3_600_000 - 60_000;
  for (let t = 0; t < total; t += 1_800_000) {
    clock.advance(Math.min(1_800_000, total - t));
    orch.get('s1').touchUpload();
    assert.deepEqual(orch.tick(), []);
  }
  assert.equal(orch.get('s1').state, 'UPLOADING');
  // 满 24h：即使仍有活动也触发
  clock.advance(60_000);
  orch.get('s1').touchUpload();
  const closed = orch.tick();
  assert.deepEqual(closed, [{ sessionId: 's1', reason: 'upload-timeout' }]);
  const s = orch.get('s1');
  assert.equal(s.state, 'CLOSED');
  assert.equal(s.transitions.at(-1).reason, 'timeout');
});

test('UPLOADING 空闲收尾：会议结束后 UPLOAD_IDLE_CLOSE_MIN 内无任何上传活动 → CLOSED(timeout)', () => {
  const clock = new FakeClock(1000);
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({ sessionId: 's1', topic: 't', language: 'de', recordTime: 'rt' });
  orch.startRecording('s1');
  clock.advance(600_000);
  orch.endRecording('s1', 'manual');
  const idleMs = SESSION.UPLOAD_IDLE_CLOSE_MIN * 60_000;
  // 结束后 40min 还有分片到账 → 计时从这次活动重新开始
  clock.advance(40 * 60_000);
  orch.get('s1').touchUpload();
  clock.advance(idleMs - 1000);
  assert.deepEqual(orch.tick(), [], '最后一次活动后未满空闲时长');
  clock.advance(1000);
  assert.deepEqual(orch.tick(), [{ sessionId: 's1', reason: 'upload-idle' }]);
  const s = orch.get('s1');
  assert.equal(s.state, 'CLOSED');
  assert.equal(s.transitions.at(-1).reason, 'timeout', '与 24h 超时走同一收尾路径（按到账数据截断）');
});

test('UPLOADING 空闲收尾：进程重启视同一次活动（不因未落盘的活动记录提前收尾）', () => {
  const clock1 = new FakeClock(5_000_000);
  const orch1 = new SessionOrchestrator({ clock: clock1 });
  orch1.createSession({ sessionId: 's1', topic: 't', language: 'de', recordTime: 'rt' });
  orch1.startRecording('s1');
  clock1.advance(60_000);
  orch1.endRecording('s1', 'manual');
  clock1.advance(SESSION.UPLOAD_IDLE_CLOSE_MIN * 60_000 - 5000);
  const snap = JSON.parse(JSON.stringify(orch1.exportSnapshots()));
  const clock2 = new FakeClock(0);
  const orch2 = new SessionOrchestrator({ clock: clock2 });
  orch2.restoreSnapshots(snap);
  clock2.advance(10_000);
  assert.deepEqual(orch2.tick(), [], '重启后重新计时');
  clock2.advance(SESSION.UPLOAD_IDLE_CLOSE_MIN * 60_000);
  assert.deepEqual(orch2.tick(), [{ sessionId: 's1', reason: 'upload-idle' }]);
});

test('ManifestBuilder truncateToReceived：截断 manifest 通过六条不变量', async () => {
  const clock = new FakeClock(1000);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const orch = new SessionOrchestrator({ clock });
  const session = orch.createSession({
    sessionId: 's2', topic: 't', language: 'de', recordTime: 'rt',
  });
  orch.startRecording('s2');
  // 上传 0–60s（两块），期望段 0–90s
  for (const [idx, first] of [[0, 0], [1, 30 * SR]]) {
    const body = Buffer.alloc(30 * SR * 2);
    await uploads.putChunk({
      sessionId: 's2', speakerId: 'spk01', segmentId: 1, chunkIndex: idx,
      sampleRate: SR, sampleCount: 30 * SR, firstSampleIndex: first,
      md5: '', body,
    });
  }
  clock.advance(90_000);
  orch.endRecording('s2', 'manual');
  // 参考轨桩：整场 90s 等长（I3 只约束参考轨，与本地缺块无关）
  const refN = refSamples(90_000);
  const fakeRecorders = {
    partsFor: () => [{
      part: 1, object_key: 'ref/s2/spk01_p1.pcm', mask_object_key: 'ref/s2/spk01_p1.mask',
      sample_rate: A.LIVE_SAMPLE_RATE, sample_count: refN, mask_length: maskLength(refN),
      t0_offset_ms: 0, md5: 'y',
    }],
    recorderInfo: () => ({ leader_identity: null, parts: [], switchovers: [] }),
  };
  const builder = new ManifestBuilder({ uploads, recorders: fakeRecorders });
  const meta = [{
    speaker_id: 'spk01', identity: 'u1', joined_at_mono_ms: 1000,
    recording_segments: [seg(1, 0, 90)],
  }];
  // 正常路径：分片总长 ≠ 分段总长 → I4 拒绝
  assert.throws(() => builder.build(session, meta), /I4/);
  // 超时路径：截断后通过，且带 expected 字段
  const m = builder.build(session, meta, { truncateToReceived: true });
  const sp = m.speakers[0];
  assert.equal(sp.recording_segments[0].audio_sample_index_end, 60 * SR);
  assert.equal(sp.recording_segments[0].expected_audio_sample_index_end, 90 * SR);
});

// ───────────── 离会后直接关页面：会中临时元数据 / 无元数据的兜底 ─────────────

import { resolveMetasForTimeout, leftSampleIndex } from '../../src/server/manifest/builder.js';
import { SpeakerMetaStore } from '../../src/server/api/speaker-meta.js';

function closingSession() {
  const clock = new FakeClock(1000);
  const orch = new SessionOrchestrator({ clock });
  const session = orch.createSession({ sessionId: 's3', topic: 't', language: 'de', recordTime: 'rt' });
  orch.join('s3', 'ua', 'standard', { speakerId: 'spkA' });
  orch.join('s3', 'ub', 'standard', { speakerId: 'spkB' });
  orch.startRecording('s3');
  return { clock, orch, session };
}

test('leftSampleIndex：取该人在 [T0, T_end] 内最后离场位置；仍在场取 T_end', () => {
  const { clock, orch, session } = closingSession();
  clock.advance(100_000);
  orch.leave('s3', 'ua');
  clock.advance(20_000);
  orch.endRecording('s3', 'manual');
  assert.equal(leftSampleIndex(session, 'ua'), 100 * SR);
  assert.equal(leftSampleIndex(session, 'ub'), 120 * SR);
});

test('SpeakerMetaStore：临时元数据可被终稿覆盖；终稿后迟到的临时版被忽略', () => {
  const store = new SpeakerMetaStore();
  const base = { identity: 'ua', joined_at_mono_ms: 0, recording_segments: [seg(1, 0, 30)] };
  const p = store.put('s', 'spkA', {
    ...base, provisional: true, open_segment: { segment_id: 1, audio_sample_index_start: 0 },
  });
  assert.equal(p.provisional, true);
  assert.deepEqual(p.open_segment, { segment_id: 1, audio_sample_index_start: 0 });
  store.put('s', 'spkA', { ...base, recording_segments: [seg(1, 0, 60)] });
  const late = store.put('s', 'spkA', { ...base, provisional: true });
  assert.equal(late.ignored, true);
  const now = store.get('s', 'spkA');
  assert.equal(now.provisional, false);
  assert.equal(now.recording_segments[0].audio_sample_index_end, 60 * SR);
  assert.throws(() => store.put('s', 'spkB', { ...base, provisional: true, open_segment: { segment_id: 0, audio_sample_index_start: 0 } }), /open_segment/);
});

test('resolveMetasForTimeout：临时元数据的未封口段延到离场位置并标 open_tail', () => {
  const { clock, orch, session } = closingSession();
  clock.advance(100_000);
  orch.leave('s3', 'ua');
  clock.advance(20_000);
  orch.endRecording('s3', 'manual');
  const metas = [{
    speaker_id: 'spkA', identity: 'ua', joined_at_mono_ms: 0, provisional: true,
    recording_segments: [seg(1, 0, 20), seg(2, 40, 70)],
    open_segment: { segment_id: 2, audio_sample_index_start: 40 * SR },
  }];
  const [a] = resolveMetasForTimeout(session, metas, new Map());
  assert.equal(a.recording_segments[0].audio_sample_index_end, 20 * SR, '已封口段不动');
  assert.equal(a.recording_segments[1].audio_sample_index_end, 100 * SR);
  assert.equal(a.recording_segments[1].open_tail, true);
  // 未封口段尚无已落盘数据（快照里没有该段）：按起点补出整段
  const [b] = resolveMetasForTimeout(session, [{
    ...metas[0], recording_segments: [seg(1, 0, 20)],
    open_segment: { segment_id: 2, audio_sample_index_start: 90 * SR },
  }], new Map());
  assert.deepEqual(b.recording_segments[1], {
    segment_id: 2, audio_sample_index_start: 90 * SR, audio_sample_index_end: 100 * SR, open_tail: true,
  });
});

test('resolveMetasForTimeout：无元数据但有到账分片的参会者 → 按分片推定元数据（不整人丢弃）', () => {
  const { clock, orch, session } = closingSession();
  clock.advance(95_000);
  orch.leave('s3', 'ub');
  clock.advance(5_000);
  orch.endRecording('s3', 'manual');
  const chunks = new Map([['spkB', [chunk(1, 0, 0, 30), chunk(1, 1, 30, 30), chunk(2, 0, 70, 20)]]]);
  const finalA = { speaker_id: 'spkA', identity: 'ua', joined_at_mono_ms: 0, recording_segments: [] };
  const out = resolveMetasForTimeout(session, [finalA], chunks);
  assert.deepEqual(out.map((m) => m.speaker_id), ['spkA', 'spkB']);
  const b = out[1];
  assert.equal(b.synthesized, true);
  assert.equal(b.identity, 'ub');
  assert.deepEqual(b.recording_segments, [
    seg(1, 0, 60),
    { ...seg(2, 70, 95), open_tail: true },
  ]);
  // 进 manifest：截断到到账数据，推定尾段写 expected 字段，标 meta_synthesized
  const refN = refSamples(100_000);
  const uploads = { listBySession: () => chunks };
  const fakeRecorders = {
    partsFor: () => [{
      part: 1, object_key: 'r', mask_object_key: 'm', sample_rate: A.LIVE_SAMPLE_RATE,
      sample_count: refN, mask_length: maskLength(refN), t0_offset_ms: 0, md5: 'y',
    }],
    recorderInfo: () => ({ leader_identity: null, parts: [], switchovers: [] }),
  };
  const m = new ManifestBuilder({ uploads, recorders: fakeRecorders })
    .build(session, out, { truncateToReceived: true });
  const sb = m.speakers.find((s) => s.speaker_id === 'spkB');
  assert.equal(sb.meta_synthesized, true);
  assert.equal(sb.recording_segments[1].audio_sample_index_end, 90 * SR);
  assert.equal(sb.recording_segments[1].expected_audio_sample_index_end, 95 * SR);
  assert.equal(sb.recording_segments[1].open_tail, true);
});

test('rebuildSegmentsForTimeout：整段/段首/段间缺块进 missing（交给流水线热备，而非当作闭麦）', () => {
  const r = rebuildSegmentsForTimeout(
    [seg(1, 0, 90), seg(2, 100, 130)],
    [chunk(1, 1, 30, 30)],
  );
  assert.deepEqual(r.missing, [
    { audio_sample_index_start: 0, audio_sample_index_end: 30 * SR },
    { audio_sample_index_start: 100 * SR, audio_sample_index_end: 130 * SR },
  ]);
  assert.equal(r.segments[0].expected_audio_sample_index_end, 90 * SR);
});

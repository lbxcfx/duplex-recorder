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
  // 23h59m：不触发
  clock.advance(SESSION.UPLOAD_TIMEOUT_HOURS * 3_600_000 - 60_000);
  assert.deepEqual(orch.tick(), []);
  assert.equal(orch.get('s1').state, 'UPLOADING');
  // 满 24h：触发
  clock.advance(60_000);
  const closed = orch.tick();
  assert.deepEqual(closed, [{ sessionId: 's1', reason: 'upload-timeout' }]);
  const s = orch.get('s1');
  assert.equal(s.state, 'CLOSED');
  assert.equal(s.transitions.at(-1).reason, 'timeout');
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

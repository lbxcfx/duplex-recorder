/**
 * M2 参考轨录制器测试。
 * 重点：RTP 时间戳定位、四态 loss_mask、主备切换连续性、整场等长。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ReferenceRecorder, RecorderRegistry, rtpDelta, PagedInt16,
} from '../../src/server/recorder/recorder.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { A, RECORDER, SESSION, refSamples, maskLength } from '../../contracts/index.js';

const FRAME = A.LIVE_FRAME_SAMPLES;   // v3.1 实时链路 / 参考轨 16k

/** 构造一帧。 */
const mkFrame = (over = {}) => ({
  speakerId: 'spk01',
  seq: 0,
  rtpTs: 0,
  samples: new Int16Array(FRAME).fill(1000),
  plc: false,
  arrivalMonoMs: 0,
  ...over,
});

const newRecorder = (over = {}) => {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const rec = new ReferenceRecorder({
    sessionId: 's1', speakerId: 'spk01', sampleRate: A.LIVE_SAMPLE_RATE,
    store, clock, t0MonoMs: 0, ...over,
  });
  return { rec, clock, store };
};

// ───────────────────────── rtpDelta ─────────────────────────

test('§3.3.2 rtpDelta 处理 uint32 回绕', () => {
  assert.equal(rtpDelta(100, 50), 50);
  assert.equal(rtpDelta(50, 100), -50);
  // 回绕：0xFFFFFFF0 → 0x00000010，差应为 +32
  assert.equal(rtpDelta(0x10, 0xFFFFFFF0), 32);
  assert.equal(rtpDelta(0xFFFFFFF0, 0x10), -32);
  assert.equal(rtpDelta(0, 0), 0);
});

// ───────────────────────── PagedInt16 ─────────────────────────

test('PagedInt16 跨页写入与读取一致', () => {
  const b = new PagedInt16(100);
  b.ensure(250);
  assert.equal(b.length, 250);
  b.set(90, Int16Array.from([1, 2, 3, 4, 5]));   // 跨页（90..94，页边界 100）
  const arr = b.toArray();
  assert.equal(arr[90], 1);
  assert.equal(arr[94], 5);
  assert.equal(arr[99], 0);
  assert.equal(arr[100], 0);
  assert.equal(b.get(92), 3);
  assert.equal(b.get(1000), 0, '越界读取返回 0');
});

test('PagedInt16 未写入区域为 0', () => {
  const b = new PagedInt16(10);
  b.set(5, Int16Array.from([7, 8]));
  const arr = b.toArray();
  assert.deepEqual([...arr], [0, 0, 0, 0, 0, 7, 8]);
});

test('PagedInt16.sliceRange：跨页、越界补零、负起点、空区间', () => {
  const b = new PagedInt16(100);
  b.set(90, Int16Array.from([1, 2, 3, 4, 5]));          // 写入 [90, 95)

  // 区间 [90, 100) 跨越页边界 100
  assert.deepEqual([...b.sliceRange(90, 100)], [1, 2, 3, 4, 5, 0, 0, 0, 0, 0]);
  // 完全越界 → 全 0
  assert.deepEqual([...b.sliceRange(1000, 1010)], new Array(10).fill(0));
  // 未分配的页 → 全 0
  assert.deepEqual([...b.sliceRange(200, 210)], new Array(10).fill(0));
  // 负起点：负部分补零，正部分对齐到原位置
  const n = b.sliceRange(-5, 95);
  assert.equal(n.length, 100);
  assert.equal(n[0], 0);
  assert.equal(n[95], 1, '原位置 90 在切片中偏移 95');
  // 空区间
  assert.equal(b.sliceRange(10, 10).length, 0);
  assert.equal(b.sliceRange(20, 10).length, 0);
});

test('PagedInt16.sliceRange 与 toArray 结果一致', () => {
  const b = new PagedInt16(64);
  const src = new Int16Array(500);
  for (let i = 0; i < src.length; i += 1) src[i] = (i * 7) % 1000 - 500;
  b.set(0, src);
  const full = b.toArray();
  for (const [s, e] of [[0, 500], [10, 400], [60, 70], [63, 65], [0, 64], [449, 500]]) {
    assert.deepEqual([...b.sliceRange(s, e)], [...full.subarray(s, e)], `[${s}, ${e})`);
  }
});

// ───────────────────────── RTP 定位 ─────────────────────────

test('§3.3.2 首帧按到达时刻锚定，后续按 RTP 增量定位（不按到达时刻）', () => {
  const { rec } = newRecorder();
  // 首帧到达于 100ms → 锚点 = 100ms × 16 = 1600 采样（16k）
  const f0 = mkFrame({ seq: 0, rtpTs: 1000, arrivalMonoMs: 100 });
  const r0 = rec.write(f0);
  assert.equal(r0.placed, 1600);
  assert.equal(r0.skipped, false);

  // 第二帧：到达时刻抖动到 300ms（远晚于应有的 120ms），但 RTP 只前进 1 帧
  const f1 = mkFrame({ seq: 1, rtpTs: 1000 + FRAME, arrivalMonoMs: 300 });
  const r1 = rec.write(f1);
  assert.equal(r1.placed, 1600 + FRAME, '位置必须由 RTP 增量决定，不受到达抖动影响');
});

test('§3.3.2 到达时刻剧烈抖动不产生重复帧或丢帧', () => {
  const { rec } = newRecorder();
  let rtp = 5000;
  const positions = [];
  for (let i = 0; i < 50; i += 1) {
    // 到达时刻随机抖动 ±250ms（始终晚于 T0）
    const arrival = 1000 + i * 20 + ((i * 37) % 500) - 250;
    const r = rec.write(mkFrame({ seq: i, rtpTs: rtp, arrivalMonoMs: arrival }));
    positions.push(r.placed);
    rtp += FRAME;
  }
  for (let i = 1; i < positions.length; i += 1) {
    assert.equal(positions[i] - positions[i - 1], FRAME, `第 ${i} 帧间隔必须恰为 1 帧`);
  }
  assert.equal(rec.framesWritten, 50);
  assert.equal(rec.lossFrames, 0, 'RTP 连续则不应产生 loss');
});

test('§3.3.2 RTP 时间戳回绕后位置仍然连续', () => {
  const { rec } = newRecorder();
  const start = 0xFFFFFFF0 - FRAME * 2;
  rec.write(mkFrame({ seq: 0, rtpTs: start, arrivalMonoMs: 0 }));
  const r1 = rec.write(mkFrame({ seq: 1, rtpTs: start + FRAME, arrivalMonoMs: 20 }));
  const r2 = rec.write(mkFrame({ seq: 2, rtpTs: start + FRAME * 2, arrivalMonoMs: 40 }));
  assert.equal(r1.placed, FRAME);
  assert.equal(r2.placed, FRAME * 2, '回绕后仍须连续');
});

test('§3.3.2 非法帧被拒绝', () => {
  const { rec } = newRecorder();
  assert.throws(() => rec.write(mkFrame({ rtpTs: -1 })), /rtpTs/);
  assert.throws(() => rec.write(mkFrame({ seq: 1.5 })), /seq/);
  assert.throws(() => rec.write(mkFrame({ samples: new Int16Array(0) })), /非空/);
  assert.throws(() => rec.write(mkFrame({ samples: new Int16Array(100) })), /帧采样点数/);
});

// ───────────────────────── loss_mask ─────────────────────────

test('§3.3.2 连续帧掩码全为 0（正常）', async () => {
  const { rec, store } = newRecorder();
  let rtp = 0;
  for (let i = 0; i < 10; i += 1) {
    rec.write(mkFrame({ seq: i, rtpTs: rtp, arrivalMonoMs: i * 20 }));
    rtp += FRAME;
  }
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * 10 });
  const mask = new Uint8Array(await store.get(meta.mask_object_key));
  assert.equal(mask.length, 10);
  assert.deepEqual([...mask], new Array(10).fill(RECORDER.MASK_OK));
});

test('§3.3.2 序列号缺口 → 空洞标 MASK_LOSS 并补零', async () => {
  const { rec, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  // 跳过 seq 1、2，直接到 seq 3
  rec.write(mkFrame({ seq: 3, rtpTs: FRAME * 3, arrivalMonoMs: 60 }));
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * 4 });
  const mask = new Uint8Array(await store.get(meta.mask_object_key));
  assert.deepEqual(
    [...mask],
    [RECORDER.MASK_OK, RECORDER.MASK_LOSS, RECORDER.MASK_LOSS, RECORDER.MASK_OK],
  );
  assert.equal(rec.lossFrames, 2);
  // 空洞处音频必须是 0
  // 注意：Node Buffer 可能来自内存池（byteOffset≠0），必须按 byteOffset 解码
  const buf = await store.get(meta.object_key);
  const view = new Int16Array(buf.buffer, buf.byteOffset, FRAME * 4);
  assert.equal(view[FRAME], 0, '丢包区间必须补零');
  assert.equal(view[FRAME * 3], 1000, '正常帧内容保留');
});

test('§3.3.2 PLC 帧标 MASK_PLC', async () => {
  const { rec, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  rec.write(mkFrame({ seq: 1, rtpTs: FRAME, arrivalMonoMs: 20, plc: true }));
  rec.write(mkFrame({ seq: 2, rtpTs: FRAME * 2, arrivalMonoMs: 40 }));
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * 3 });
  const mask = new Uint8Array(await store.get(meta.mask_object_key));
  assert.deepEqual([...mask], [0, RECORDER.MASK_PLC, 0]);
  assert.equal(rec.plcFrames, 1);
});

test('§3.3.2 掩码长度 = ceil(sampleCount / 320)', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME + 1 });
  assert.equal(meta.mask_length, 2, '非整帧长度须向上取整');
  assert.equal(meta.mask_length, maskLength(FRAME + 1));
});

test('§3.3.2 未被任何帧覆盖的区间默认标 MASK_LOSS', async () => {
  const { rec, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  // part 区间远大于已写内容
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * 5 });
  const mask = new Uint8Array(await store.get(meta.mask_object_key));
  assert.equal(mask[0], RECORDER.MASK_OK);
  assert.deepEqual([...mask.slice(1)], new Array(4).fill(RECORDER.MASK_LOSS),
    '无音频且无标记的区间不可信，必须标 loss');
});

// ───────────────────────── 主备切换 ─────────────────────────

test('§3.3.1 switchover：空窗标 MASK_RECORDER_GAP', async () => {
  const { rec, clock, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));   // 占据 [0, 320)
  clock.advance(100);                     // 100ms 后切换
  const sw = rec.switchover({ leaderIdentity: '__recorder__leader' });
  assert.equal(sw.fromPart, 1);
  assert.equal(sw.toPart, 2);
  assert.ok(sw.gapSamples > 0);
  assert.equal(rec.partNo, 2);

  // Standby 接管的第一个新帧落在 rtpTs=960 → 位置 960
  rec.write(mkFrame({ seq: 3, rtpTs: FRAME * 3, arrivalMonoMs: 120 }));
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME * 8 });
  const mask = new Uint8Array(await store.get(meta.mask_object_key));
  assert.equal(mask[0], RECORDER.MASK_OK, 'Leader 已写帧保持正常');
  assert.equal(mask[1], RECORDER.MASK_RECORDER_GAP, 'Leader 末端到 Standby 首帧之间标 recorder_gap');
  assert.equal(mask[2], RECORDER.MASK_RECORDER_GAP);
  assert.equal(mask[3], RECORDER.MASK_OK, 'Standby 首帧正常');
  // 空窗区间不得含音频
  const buf = await store.get(meta.object_key);
  const view = new Int16Array(buf.buffer, buf.byteOffset, FRAME * 8);
  assert.equal(view[FRAME], 0, 'recorder_gap 区间必须补零');
});

test('§3.3.1 切换后锚点不变：客户端 RTP 时间戳整场连续', () => {
  const { rec, clock } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 100000, arrivalMonoMs: 0 }));   // 锚点 = 0
  clock.advance(100);
  rec.switchover({});
  // 切换后 Standby 首个包：rtpTs 仍属同一条客户端时间线，位置由原锚点决定，
  // 不因到达时刻变化而漂移
  const r = rec.write(mkFrame({ seq: 1, rtpTs: 100000 + FRAME, arrivalMonoMs: 5000 }));
  assert.equal(r.placed, FRAME, '位置 = 锚点 + rtpDelta(rtpTs, firstRtpTs)，与到达时刻无关');
  assert.equal(r.skipped, false);
});

test('§3.3.1 Standby 接管：与 Leader 重叠的帧被丢弃', () => {
  const { rec, clock } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  rec.write(mkFrame({ seq: 1, rtpTs: FRAME, arrivalMonoMs: 20 }));
  clock.advance(100);
  // Leader 崩溃前最后写入 rtpTs = FRAME（已写到 FRAME*2）
  rec.switchover({ lastWrittenRtpTs: FRAME });
  // Standby 收到与 Leader 重叠的帧（rtpTs = FRAME，位置 = 锚点 + FRAME）
  const r = rec.write(mkFrame({ seq: 1, rtpTs: FRAME, arrivalMonoMs: 120 }));
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'overlap');
});

test('§3.3.1 切换记录写入 parts 与 switchovers', () => {
  const { rec, clock } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  clock.advance(50);
  rec.switchover({ leaderIdentity: '__recorder__leader' });
  assert.equal(rec.parts.length, 2);
  assert.equal(rec.parts[1].leader, '__recorder__leader');
  assert.equal(rec.switchovers.length, 1);
  assert.equal(rec.switchovers[0].fromPart, 1);
  assert.equal(rec.switchovers[0].toPart, 2);
});

test('§3.3.1 finalize 后拒绝写入与切换', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME });
  assert.throws(() => rec.write(mkFrame({ seq: 1, rtpTs: FRAME, arrivalMonoMs: 20 })), /已 finalize/);
  assert.throws(() => rec.switchover({}), /已 finalize/);
});

// ───────────────────────── finalize ─────────────────────────

test('§2.2 finalizePart：区间裁剪 + 补零，长度严格等于区间长度', async () => {
  const { rec, store } = newRecorder();
  // 写入 3 帧，落在 [1600, 1600+3*FRAME)
  let rtp = 0;
  for (let i = 0; i < 3; i += 1) {
    rec.write(mkFrame({ seq: i, rtpTs: rtp, arrivalMonoMs: 100 }));
    rtp += FRAME;
  }
  const partLen = refSamples(1000);    // 1 秒 = 16000（参考轨 16k）
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: partLen });
  assert.equal(meta.sample_count, partLen);
  assert.equal(meta.mask_length, maskLength(partLen));
  const buf = await store.get(meta.object_key);
  assert.equal(buf.length, partLen * 2, '字节数 = 采样点数 × 2');
  const view = new Int16Array(buf.buffer, buf.byteOffset, partLen);
  assert.equal(view[1600], 1000, '已写内容保留');
  assert.equal(view[0], 0, '区间前部补零');
  assert.equal(view[partLen - 1], 0, '区间后部补零');
});

test('§2.2 finalizePart：非法区间被拒绝', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  await assert.rejects(() => rec.finalizePart({ partStartSample: 100, partEndSample: 100 }), /区间非法/);
});

// ───────────────────────── 分 part 落盘 ─────────────────────────

test('§2.2 finalizeAll：45 分钟会话按 MAX_SAMPLES_PER_PART 切分', async () => {
  const { rec, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const total = refSamples(SESSION.MAX_SEC * 1000);      // 43,200,000 采样（16k）
  const parts = await rec.finalizeAll({ totalSamples: total });

  const expectCount = Math.ceil(total / RECORDER.MAX_SAMPLES_PER_PART);
  assert.equal(parts.length, expectCount);
  assert.equal(
    parts.reduce((a, p) => a + p.sample_count, 0), total,
    '各 part 采样点数之和必须严格等于整场长度（方案 §2.2 不变量 3）',
  );

  let cursor = 0;
  for (const [i, p] of parts.entries()) {
    assert.ok(p.sample_count <= RECORDER.MAX_SAMPLES_PER_PART, `part${p.part} 不得超过上限`);
    assert.equal(p.part, 1 + i, 'part 号连续');
    assert.equal(p.object_key, `ref/s1/spk01_p${1 + i}.pcm`);
    assert.equal(p.mask_object_key, `ref/s1/spk01_p${1 + i}.mask`);
    assert.equal(p.mask_length, maskLength(p.sample_count));
    assert.equal(p.t0_offset_ms, Math.round((cursor * 1000) / A.LIVE_SAMPLE_RATE), 't0_offset_ms 按累积起点换算');
    cursor += p.sample_count;
    assert.equal(await store.has(p.object_key), true);
    assert.equal(await store.has(p.mask_object_key), true);
  }
});

test('§2.2 finalizeAll：最后一个 part 吸收余数', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const total = RECORDER.MAX_SAMPLES_PER_PART * 2 + 1000;
  const parts = await rec.finalizeAll({ totalSamples: total });
  assert.deepEqual(parts.map((p) => p.sample_count), [
    RECORDER.MAX_SAMPLES_PER_PART, RECORDER.MAX_SAMPLES_PER_PART, 1000,
  ]);
});

test('§2.2 finalizeAll：整场恰好整除时无空尾 part', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const total = RECORDER.MAX_SAMPLES_PER_PART * 3;
  const parts = await rec.finalizeAll({ totalSamples: total });
  assert.equal(parts.length, 3);
  assert.equal(parts.reduce((a, p) => a + p.sample_count, 0), total);
});

test('§2.2 finalizeAll：part 号从主备切换后的 partNo 接续', async () => {
  const { rec, clock } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  clock.advance(100);
  rec.switchover({ leaderIdentity: '__recorder__leader' });
  assert.equal(rec.partNo, 2);
  const total = RECORDER.MAX_SAMPLES_PER_PART * 2 + 1000;
  const parts = await rec.finalizeAll({ totalSamples: total });
  assert.deepEqual(parts.map((p) => p.part), [2, 3, 4], '已消耗的 part 号不得复用');
});

test('§2.2 finalizeAll：内容与掩码按 part 区间正确切分', async () => {
  const { rec, store } = newRecorder();
  // 写入一帧在位置 0
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0, samples: new Int16Array(FRAME).fill(1000) }));
  const total = FRAME * 4;
  const parts = await rec.finalizeAll({ totalSamples: total });
  assert.equal(parts.length, 1);

  const buf = await store.get(parts[0].object_key);
  const view = new Int16Array(buf.buffer, buf.byteOffset, total);
  assert.equal(view[0], 1000, '已写帧保留');
  assert.equal(view[FRAME], 0, '未写区间补零');

  const mask = new Uint8Array(await store.get(parts[0].mask_object_key));
  assert.equal(mask[0], RECORDER.MASK_OK);
  assert.deepEqual([...mask.slice(1)], new Array(3).fill(RECORDER.MASK_LOSS));
});

test('§2.2 finalizeAll：二次调用与非法 totalSamples 被拒绝', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  for (const bad of [0, -1, 1.5, NaN, '960']) {
    await assert.rejects(
      () => rec.finalizeAll({ totalSamples: bad }),
      /totalSamples/,
      `应拒绝：${String(bad)}`,
    );
  }
  await rec.finalizeAll({ totalSamples: FRAME });
  await assert.rejects(() => rec.finalizeAll({ totalSamples: FRAME }), /已 finalize/);
  assert.throws(() => rec.write(mkFrame({ seq: 1, rtpTs: FRAME, arrivalMonoMs: 20 })), /已 finalize/);
});

test('§2.2 finalizePart：t0_offset_ms 按起始采样换算', async () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const meta = await rec.finalizePart({ partStartSample: 16000, partEndSample: 32000 });
  assert.equal(meta.t0_offset_ms, 1000, '16000 采样 @16k = 1000ms');
});

test('§2.2 产出 MD5 与内容一致', async () => {
  const { rec, store } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  const meta = await rec.finalizePart({ partStartSample: 0, partEndSample: FRAME });
  const { md5Hex } = await import('../../src/server/upload/store.js');
  assert.equal(meta.md5, md5Hex(await store.get(meta.object_key)));
  assert.equal(meta.mask_md5, md5Hex(await store.get(meta.mask_object_key)));
});

// ───────────────────────── 锚定方式 ─────────────────────────

test('§3.3.3 anchorMode=abs_capture_time 使用客户端采集时刻锚定', () => {
  const { rec } = newRecorder({ anchorMode: 'abs_capture_time' });
  // 采集时刻 200ms，到达时刻 260ms（含网络与缓冲延迟）
  const r = rec.write(mkFrame({
    seq: 0, rtpTs: 0, arrivalMonoMs: 260,
    absCaptureTimeNtp: { seconds: 0, fraction: Math.round((200 / 1000) * 0x1_0000_0000) },
  }));
  assert.equal(r.placed, 3200, '应以采集时刻 200ms 锚定，而非到达时刻 260ms');
  assert.equal(rec.anchorMode, 'abs_capture_time');
});

test('§3.3.3 abs_capture_time 缺失时回退到到达锚定', () => {
  const { rec } = newRecorder({ anchorMode: 'abs_capture_time' });
  const r = rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 260 }));
  assert.equal(r.placed, Math.round((260 * A.LIVE_SAMPLE_RATE) / 1000));
});

// ───────────────────────── Registry ─────────────────────────

test('§3.3.1 RecorderRegistry 管理多说话人并整场等长落盘', async () => {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const reg = new RecorderRegistry({ store, clock });
  const durationMs = 1000;
  const total = refSamples(durationMs);

  for (const spk of ['spk01', 'spk02']) {
    const rec = reg.ensure('s1', spk, 0);
    let rtp = 0;
    for (let i = 0; i < 10; i += 1) {
      rec.write(mkFrame({ speakerId: spk, seq: i, rtpTs: rtp, arrivalMonoMs: i * 20 }));
      rtp += FRAME;
    }
  }
  const out = await reg.finalizeSession('s1', durationMs);
  assert.equal(out.size, 2);
  for (const spk of ['spk01', 'spk02']) {
    const parts = reg.partsFor('s1', spk);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].sample_count, total, '参考轨整场等长');
    assert.equal(parts[0].mask_length, maskLength(total));
  }
});

test('§3.3.1 RecorderRegistry.switchoverAll 记录 leader 与切换', async () => {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const reg = new RecorderRegistry({ store, clock });
  const rec = reg.ensure('s1', 'spk01', 0);
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  clock.advance(100);
  reg.switchoverAll('s1', '__recorder__leader', new Map([['spk01', 0]]));
  assert.equal(reg.recorderInfo('s1').leader_identity, '__recorder__leader');
  assert.equal(rec.partNo, 2);
});

test('§3.3.1 RecorderRegistry：未知 session 返回空', async () => {
  const reg = new RecorderRegistry({ store: new InMemoryObjectStore(), clock: new FakeClock() });
  assert.equal(reg.get('nope', 'spk01'), null);
  assert.deepEqual(reg.partsFor('nope', 'spk01'), []);
  assert.equal((await reg.finalizeSession('nope', 1000)).size, 0);
});

test('§2.2 Registry：长会话参考轨整场等长且按上限分 part', async () => {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const reg = new RecorderRegistry({ store, clock });
  const durationMs = SESSION.MAX_SEC * 1000;
  const total = refSamples(durationMs);

  const rec = reg.ensure('s1', 'spk01', 0);
  rec.write(mkFrame({ speakerId: 'spk01', seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  await reg.finalizeSession('s1', durationMs);

  const parts = reg.partsFor('s1', 'spk01');
  assert.equal(parts.length, Math.ceil(total / RECORDER.MAX_SAMPLES_PER_PART));
  assert.equal(
    parts.reduce((a, p) => a + p.sample_count, 0), total,
    '参考轨必须整场等长（方案 §2.2 不变量 3）',
  );
});

test('§3.3.1 recorderInfo 汇总主备领导权时间线（snake_case，进 manifest）', async () => {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const reg = new RecorderRegistry({ store, clock });
  const rec = reg.ensure('s1', 'spk01', 0);
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));

  // 未切换时：单 part、无 switchover
  const before = reg.recorderInfo('s1');
  assert.equal(before.parts.length, 1);
  assert.equal(before.parts[0].part, 1);
  assert.equal(before.parts[0].leader, null);
  assert.equal(typeof before.parts[0].started_mono_ms, 'number');
  assert.deepEqual(before.switchovers, []);

  clock.advance(100);
  reg.switchoverAll('s1', '__recorder__leader', new Map([['spk01', 0]]));

  const info = reg.recorderInfo('s1');
  assert.equal(info.leader_identity, '__recorder__leader');
  assert.equal(info.parts.length, 2);
  assert.equal(info.parts[1].leader, '__recorder__leader');
  assert.equal(info.switchovers.length, 1);
  assert.equal(info.switchovers[0].from_part, 1);
  assert.equal(info.switchovers[0].to_part, 2);
  assert.equal(typeof info.switchovers[0].at_mono_ms, 'number');
  assert.ok(info.switchovers[0].gap_samples > 0);
});

test('§3.3.2 stats 暴露诊断信息', () => {
  const { rec } = newRecorder();
  rec.write(mkFrame({ seq: 0, rtpTs: 0, arrivalMonoMs: 0 }));
  rec.write(mkFrame({ seq: 5, rtpTs: FRAME * 5, arrivalMonoMs: 100, plc: true }));
  const s = rec.stats();
  assert.equal(s.framesWritten, 2);
  assert.equal(s.lossFrames, 4);
  assert.equal(s.plcFrames, 1);
  assert.equal(s.anchorMode, 'arrival');
  assert.equal(s.partNo, 1);
});

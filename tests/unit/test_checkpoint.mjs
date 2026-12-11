/**
 * 在录分片检查点（崩溃/刷新丢失窗口 30s → ~5s）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkAssembler, ChunkBuffer } from '../../src/client/chunker/buffer.js';
import { InMemoryChunkStore, chunkKey } from '../../src/client/chunker/store.js';

const CH = 4800;   // 小块便于测试（0.1s）

function q(n, v = 7) { return new Int16Array(n).fill(v); }

test('peekOpen：返回在录分片副本且不改变组装状态', () => {
  const asm = new ChunkAssembler({ chunkSamples: CH });
  asm.push(1, q(1000), 500);
  const [p] = asm.peekOpen();
  assert.equal(p.partial, true);
  assert.equal(p.chunkIndex, 0);
  assert.equal(p.firstSampleIndex, 500);
  assert.equal(p.samples.length, 1000);
  const sealed = asm.push(1, q(CH - 1000), 1500);
  assert.equal(sealed.length, 1);
  assert.equal(sealed[0].samples.length, CH, '检查点不影响后续封口');
});

test('检查点：计入 durableEnd；实时上传跳过、续传模式包含', async () => {
  const store = new InMemoryChunkStore();
  const asm = new ChunkAssembler({ chunkSamples: CH });
  const live = new ChunkBuffer({ store });
  for (const c of asm.push(1, q(CH + 1200), 0)) await live.put(c);
  for (const p of asm.peekOpen()) assert.equal((await live.putPartial(p)).stored, true);
  assert.equal(live.durableEnd(1, 0), CH + 1200, '快照可声明到检查点末端');
  const liveKeys = (await live.pendingDescriptors()).map((d) => d.chunkIndex);
  assert.deepEqual(liveKeys, [0], '实时上传不含检查点');

  const resume = new ChunkBuffer({ store, includePartial: true });
  const all = await resume.pending();
  assert.deepEqual(all.map((c) => [c.chunkIndex, c.sampleCount]), [[0, CH], [1, 1200]]);
});

test('检查点：正式分片写入后同 key 检查点作废，不会被旧数据覆盖', async () => {
  const store = new InMemoryChunkStore();
  const buf = new ChunkBuffer({ store });
  const asm = new ChunkAssembler({ chunkSamples: CH });
  asm.push(1, q(1000), 0);
  const stale = asm.peekOpen()[0];
  const [sealed] = asm.push(1, q(CH - 1000), 1000);
  // 正式分片先发起，旧检查点后到
  const pSeal = buf.put(sealed);
  const pPart = buf.putPartial(stale);
  await Promise.all([pSeal, pPart]);
  assert.equal((await pPart).stored, false);
  const rec = await store.get(chunkKey(1, 0));
  assert.equal(rec.samples.length, CH);
  assert.notEqual(rec.partial, true);
  assert.equal(buf.durableEnd(1, 0), CH);
});

test('检查点：结算封口的尾块覆盖同 key 检查点（续传与正常结算都一致）', async () => {
  const store = new InMemoryChunkStore();
  const buf = new ChunkBuffer({ store });
  const asm = new ChunkAssembler({ chunkSamples: CH });
  asm.push(1, q(1000), 0);
  await buf.putPartial(asm.peekOpen()[0]);
  asm.push(1, q(500), 1000);
  await buf.put(asm.flush(1));
  const rec = await store.get(chunkKey(1, 0));
  assert.equal(rec.samples.length, 1500);
  assert.notEqual(rec.partial, true);
  assert.deepEqual((await buf.pendingDescriptors()).map((d) => d.sampleCount), [1500]);
});

/**
 * 采集 worklet 处理器单测：在 Node 下以忠实替身运行真实的 worklet.js。
 *
 * 关键：替身 port.postMessage 用 structuredClone(transfer) **真实转移**缓冲——
 * 与浏览器一致，转移后原 TypedArray 被分离（length=0）。此前的桩不分离缓冲，
 * 漏掉了"转移后再读 pcm.length 导致采样索引永不前进"的致命缺陷（真浏览器 E2E 发现）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES } from '../../src/client/capture/worklet-protocol.js';

let Processor = null;
globalThis.sampleRate = 48000;
globalThis.AudioWorkletProcessor = class {
  constructor() {
    this.port = {
      onmessage: null,
      sent: [],
      postMessage(msg, transfer = []) {
        this.sent.push(structuredClone(msg, { transfer }));
      },
    };
  }
};
globalThis.registerProcessor = (_name, cls) => { Processor = cls; };
await import('../../src/client/capture/worklet.js');

function quantum(value = 0.25) {
  return [[new Float32Array(WORKLET_QUANTUM_SAMPLES).fill(value)]];
}

function frames(p) {
  return p.port.sent.filter((m) => m.type === WORKLET_MSG.FRAME);
}

test('worklet：转移缓冲后采样索引仍逐量子前进（真实 transfer 语义）', () => {
  const p = new Processor({ processorOptions: {} });
  for (let i = 0; i < 5; i += 1) p.process(quantum());
  const f = frames(p);
  assert.equal(f.length, 5);
  assert.deepEqual(f.map((m) => m.startSampleIndex), [0, 128, 256, 384, 512]);
  assert.equal(f[0].samples.length, WORKLET_QUANTUM_SAMPLES, '接收端拿到完整数据');
  assert.equal(p.sampleIndex, 5 * WORKLET_QUANTUM_SAMPLES);
});

test('worklet：deferOrigin 时原点前不发数据；设原点后从原点连续计数', () => {
  const p = new Processor({ processorOptions: { deferOrigin: true } });
  p.process(quantum());
  assert.equal(frames(p).length, 0, '原点未定不发帧');
  p.port.onmessage({ data: { type: WORKLET_MSG.SET_ORIGIN, sampleIndex: 342 } });
  for (let i = 0; i < 3; i += 1) p.process(quantum());
  assert.deepEqual(frames(p).map((m) => m.startSampleIndex), [342, 470, 598]);
});

test('worklet：无输入量子补零且索引照常前进；闭麦发全零静音帧并回报边界', () => {
  const p = new Processor({ processorOptions: {} });
  p.process([[]]);                     // 无输入
  p.process(quantum(0.5));
  p.port.onmessage({ data: { type: WORKLET_MSG.SET_MUTED, muted: true } });
  p.process(quantum(0.5));
  const f = frames(p);
  assert.deepEqual(f.map((m) => m.startSampleIndex), [0, 128, 256]);
  assert.ok(f[0].samples.every((v) => v === 0), '无输入补零');
  assert.ok(f[1].samples.some((v) => v !== 0));
  assert.ok(f[2].samples.every((v) => v === 0), '闭麦静音帧');
  const b = p.port.sent.find((m) => m.type === WORKLET_MSG.BOUNDARY);
  assert.equal(b.sampleIndex, 256);
  assert.equal(b.muted, true);
});

test('worklet：闭麦量子标 silent（主线程据此不上行）；硬上限 forceCapture 时不标', () => {
  const p = new Processor({ processorOptions: {} });
  p.process(quantum(0.5));
  p.port.onmessage({ data: { type: WORKLET_MSG.SET_MUTED, muted: true } });
  p.process(quantum(0.5));
  p.port.onmessage({ data: { type: WORKLET_MSG.SET_FORCE_CAPTURE, force: true } });
  p.process(quantum(0.5));
  const f = frames(p);
  assert.deepEqual(f.map((m) => m.silent), [false, true, false]);
  assert.ok(f[2].samples.some((v) => v !== 0), '硬上限兜底：闭麦仍推真实音频');
});

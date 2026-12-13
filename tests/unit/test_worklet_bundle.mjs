/**
 * worklet 单文件打包（scripts/gen-worklets.mjs）：
 *   - 产物必须与源码同步（改了 worklet 或其依赖须重跑生成脚本）；
 *   - 产物无 import/export，可作为 Blob URL 直接 addModule；
 *   - 在替身 worklet 全局里执行能注册处理器，且行为与源码模块一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { staleWorklets, bundleWorklet, WORKLET_ENTRIES } from '../../scripts/gen-worklets.mjs';
import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES } from '../../src/client/capture/worklet-protocol.js';

const OUT = new URL('../../public/worklets/', import.meta.url);

/** 在隔离上下文里执行产物，返回注册的处理器类 */
function loadBundle(name) {
  const registered = {};
  const ctx = {
    sampleRate: 48000,
    currentTime: 0,
    structuredClone,
    console,
    AudioWorkletProcessor: class {
      constructor() {
        this.port = {
          onmessage: null,
          sent: [],
          postMessage(msg, transfer = []) { this.sent.push(structuredClone(msg, { transfer })); },
        };
      }
    },
    registerProcessor: (n, cls) => { registered[n] = cls; },
  };
  vm.createContext(ctx);
  vm.runInContext(readFileSync(new URL(name, OUT), 'utf8'), ctx, { filename: name });
  return registered;
}

test('worklet 打包产物是最新的（改动 worklet 及其依赖后须重跑 scripts/gen-worklets.mjs）', () => {
  assert.deepEqual(staleWorklets(), [], '请运行 node scripts/gen-worklets.mjs');
});

test('worklet 打包产物不含 import/export（Blob URL 无法解析相对 import）', () => {
  for (const name of Object.keys(WORKLET_ENTRIES)) {
    const src = bundleWorklet(name);
    assert.doesNotMatch(src, /^\s*(import|export)\b/m, name);
  }
});

test('采集 worklet 产物：注册 duplex-capture 且逐量子产出 PCM 帧', () => {
  const { 'duplex-capture': P } = loadBundle('capture.worklet.js');
  assert.equal(typeof P, 'function');
  const p = new P({ processorOptions: {} });
  for (let i = 0; i < 3; i += 1) {
    p.process([[new Float32Array(WORKLET_QUANTUM_SAMPLES).fill(0.25)]]);
  }
  const frames = p.port.sent.filter((m) => m.type === WORKLET_MSG.FRAME);
  assert.equal(frames.length, 3);
  assert.deepEqual(frames.map((m) => m.startSampleIndex), [0, 128, 256]);
  assert.equal(frames[0].samples.length, WORKLET_QUANTUM_SAMPLES);
});

test('播放 worklet 产物：注册 duplex-playback 且能播出下行帧', () => {
  const { 'duplex-playback': P } = loadBundle('playback.worklet.js');
  assert.equal(typeof P, 'function');
  const p = new P();
  p.port.onmessage({ data: { type: 'enable', enabled: true } });
  for (let seq = 0; seq < 10; seq += 1) {
    p.port.onmessage({ data: { type: 'frame', sourceId: 1, seq, pcm: new Int16Array(320).fill(8000) } });
  }
  let peak = 0;
  for (let i = 0; i < 40; i += 1) {
    const out = [[new Float32Array(128)]];
    assert.equal(p.process([], out), true);
    for (const v of out[0][0]) peak = Math.max(peak, Math.abs(v));
  }
  assert.ok(peak > 0.1, `应有声音输出，peak=${peak}`);
});

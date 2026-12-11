/**
 * 会中更换麦克风：采集引擎切换输入并记住新设备；元数据校验。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { CaptureEngine } from '../../src/client/capture/capture.js';
import { SpeakerMetaStore } from '../../src/server/api/speaker-meta.js';

function rig() {
  const requests = [];
  const stopped = [];
  const labels = { a: 'USB Mic', b: 'Headset Mic' };
  const mediaDevices = {
    getUserMedia: async (c) => {
      requests.push(c.audio.deviceId?.ideal ?? null);
      const id = c.audio.deviceId?.ideal ?? 'a';
      const track = {
        label: labels[id], stop: () => stopped.push(id),
        getSettings: () => ({ deviceId: id }), addEventListener: () => {},
      };
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
  };
  class FakeNode {
    constructor() { this.port = { onmessage: null, postMessage: () => {} }; }

    disconnect() {}
  }
  const engine = new CaptureEngine({
    audioContext: {
      audioWorklet: { addModule: async () => {} },
      createMediaStreamSource: () => ({ connect: () => {}, disconnect: () => {} }),
    },
    mediaDevices, workletUrl: '/w.js', audioWorkletNodeCtor: FakeNode, deviceId: 'a',
  });
  return { engine, requests, stopped };
}

test('换麦：restartInput 切到新设备，旧轨道停止，之后自动重连沿用新设备', async () => {
  const r = rig();
  await r.engine.start();
  assert.equal(r.engine.inputLabel, 'USB Mic');
  assert.equal(r.engine.inputDeviceId, 'a');
  await r.engine.restartInput({ deviceId: 'b' });
  assert.equal(r.engine.inputLabel, 'Headset Mic');
  assert.equal(r.engine.inputDeviceId, 'b');
  assert.deepEqual(r.stopped, ['a'], '旧麦克风轨道必须释放');
  await r.engine.restartInput();             // 拔线自动重连：不带参数
  assert.equal(r.requests.at(-1), 'b', '自动重连沿用用户选的新设备，而不是入会时的旧设备');
});

test('元数据：device_switch_events 须为对象数组；mic_device_label 截断到 200 字', () => {
  const s = new SpeakerMetaStore();
  const base = { identity: 'u1', joined_at_mono_ms: 0, recording_segments: [] };
  const m = s.put('s1', 'spk01', {
    ...base,
    mic_device_label: 'x'.repeat(500),
    device_switch_events: [{ audio_sample_index: 48000, reason: 'user' }],
  });
  assert.equal(m.mic_device_label.length, 200);
  assert.equal(m.device_switch_events.length, 1);
  assert.deepEqual(s.put('s1', 'spk02', base).device_switch_events, [], '缺省为空数组');
  assert.throws(() => s.put('s1', 'spk03', { ...base, device_switch_events: 'x' }), /device_switch_events/);
  assert.throws(() => s.put('s1', 'spk03', { ...base, device_switch_events: [1] }), /device_switch_events/);
});

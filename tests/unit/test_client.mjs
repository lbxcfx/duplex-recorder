/**
 * 客户端模块测试（M8 采集 / M9 分块上传 / M10 界面）。
 *
 * 浏览器专有 API（AudioContext / AudioWorklet / IndexedDB / fetch）全部通过依赖注入
 * 用替身替换，因此可在 Node 下运行；`worklet.js` 跑在音频渲染线程，
 * 无法导入，其行为通过 `CaptureEngine` 的消息协议间接覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';

import {
  float32ToInt16, peakAbs, rms, INT16_MAX, INT16_MIN,
} from '../../src/client/capture/pcm.js';
import {
  WORKLET_MSG, WORKLET_QUANTUM_SAMPLES,
} from '../../src/client/capture/worklet-protocol.js';
import { CaptureEngine, CAPTURE_CONSTRAINTS, openMicStream } from '../../src/client/capture/capture.js';
import { md5Hex } from '../../src/client/chunker/md5.js';
import { InMemoryChunkStore, chunkKey } from '../../src/client/chunker/store.js';
import { ChunkAssembler, ChunkBuffer } from '../../src/client/chunker/buffer.js';
import { ChunkUploader, UPLOAD_POLICY, backoffMs } from '../../src/client/chunker/uploader.js';
import {
  fft, nextPow2, powerSpectrum, bandEnergy, bandShare,
  detectNarrowband, detectHighFrequency, checkAgcLinearity, runSelfCheck,
  extractVoiceSegment, removeDc, acRmsLevel, highpass,
  SELFCHECK_THRESHOLDS,
} from '../../src/client/ui/selfcheck.js';
import {
  UiFlow, Stage, UiFlowError, LANGUAGES, GENDERS, AGE_GROUPS, ENVIRONMENTS,
  IDENTITY_FORBIDDEN_FIELDS,
} from '../../src/client/ui/flow.js';
import {
  A, CAPTURE, CHUNK, BUFFER, MUTE, QC, NAMING,
} from '../../contracts/index.js';

const FRAME = A.FRAME_SAMPLES_RAW;
const QUANTUM = WORKLET_QUANTUM_SAMPLES;

// ───────────────────────── M8 pcm ─────────────────────────

test('§5.3 float32ToInt16：边界值与饱和', () => {
  const out = float32ToInt16(new Float32Array([0, 1, -1, 0.5, -0.5, 2, -2, NaN, Infinity, -Infinity]));
  assert.equal(out[0], 0);
  assert.equal(out[1], INT16_MAX, '+1.0 → 32767');
  assert.equal(out[2], INT16_MIN, '−1.0 → −32768');
  assert.equal(out[3], 16384);
  assert.equal(out[4], -16384);
  assert.equal(out[5], INT16_MAX, '超 1.0 饱和，不回绕');
  assert.equal(out[6], INT16_MIN, '低于 −1.0 饱和，不回绕');
  assert.equal(out[7], 0, 'NaN → 0');
  assert.equal(out[8], INT16_MAX);
  assert.equal(out[9], INT16_MIN);
});

test('float32ToInt16：等长且不修改输入', () => {
  const input = new Float32Array([0.1, -0.2, 0.3]);
  const copy = Float32Array.from(input);
  const out = float32ToInt16(input);
  assert.equal(out.length, input.length);
  assert.deepEqual([...input], [...copy]);
});

test('peakAbs / rms', () => {
  assert.equal(peakAbs(new Int16Array([1, -5, 3])), 5);
  assert.equal(peakAbs(new Int16Array([])), 0);
  assert.equal(rms(new Int16Array([])), 0);
  assert.equal(rms(new Int16Array([3, 4])), Math.sqrt((9 + 16) / 2));
});

// ───────────────────────── M9 md5 ─────────────────────────

test('md5：RFC 1321 已知向量', () => {
  assert.equal(md5Hex(new Uint8Array(Buffer.from(''))), 'd41d8cd98f00b204e9800998ecf8427e');
  assert.equal(md5Hex(new Uint8Array(Buffer.from('abc'))), '900150983cd24fb0d6963f7d28e17f72');
  assert.equal(
    md5Hex(new Uint8Array(Buffer.from('The quick brown fox jumps over the lazy dog'))),
    '9e107d9d372bb6826bd81d3542a419d6',
  );
});

test('md5：与 Node crypto 逐字节一致（含填充边界）', () => {
  const ref = (b) => createHash('md5').update(b).digest('hex');
  for (const n of [0, 1, 55, 56, 57, 63, 64, 65, 119, 120, 121, 127, 128, 129, 191, 192, 1000, CHUNK.BYTES]) {
    const b = randomBytes(n);
    assert.equal(md5Hex(new Uint8Array(b)), ref(b), `长度 ${n}`);
  }
});

test('md5：Int16Array 按小端字节序解释', () => {
  const s = new Int16Array([1, -1, 32767, -32768, 0, 256]);
  const le = Buffer.alloc(s.length * 2);
  s.forEach((v, i) => le.writeInt16LE(v, i * 2));
  assert.equal(md5Hex(s), createHash('md5').update(le).digest('hex'));
});

test('md5：拒绝非字节序列', () => {
  assert.throws(() => md5Hex('abc'), TypeError);
  assert.throws(() => md5Hex([1, 2, 3]), TypeError);
});

// ───────────────────────── M8 capture ─────────────────────────

/** 构造可注入的采集环境替身。 */
function captureRig(over = {}) {
  /** @type {any[]} */
  const nodes = [];
  /** @type {any[]} */
  const added = [];
  /** @type {any} */
  let gotConstraints = null;
  let stopped = 0;

  class FakeNode {
    constructor(ctx, name, opts) {
      this.name = name;
      this.opts = opts;
      this.sent = [];
      this.port = {
        onmessage: null,
        postMessage: (m) => this.sent.push(m),
      };
      nodes.push(this);
    }

    disconnect() { this.disconnected = true; }
  }

  const ctx = {
    audioWorklet: { addModule: async (url) => { added.push(url); } },
    createMediaStreamSource: () => ({ connect: () => {} }),
  };
  const mediaDevices = {
    getUserMedia: async (constraints) => {
      gotConstraints = constraints;
      return { getTracks: () => [{ stop: () => { stopped += 1; } }] };
    },
  };

  const clock = { now: 0, nowMs() { return this.now; } };
  /** @type {any[]} */
  const samples = [];
  /** @type {any[]} */
  const frames = [];
  /** @type {any[]} */
  const segStarts = [];
  /** @type {any[]} */
  const segEnds = [];
  /** @type {string[]} */
  const overflows = [];

  const engine = new CaptureEngine({
    audioContext: ctx,
    mediaDevices,
    workletUrl: '/worklet.js',
    audioWorkletNodeCtor: FakeNode,
    clock,
    onSamples: (s, i) => samples.push({ s, i }),
    onMediaFrame: (f) => frames.push(f),
    onSegmentStart: (s) => segStarts.push(s),
    onSegmentEnd: (s) => segEnds.push(s),
    onOverflow: (r) => overflows.push(r),
    ...over,
  });

  return {
    engine, nodes, added, clock, samples, frames, segStarts, segEnds, overflows,
    getConstraints: () => gotConstraints,
    getStopped: () => stopped,
    /** 模拟 worklet 送出一个音频量子。 */
    emitQuantum(startSampleIndex, fill = 1000) {
      const s = new Int16Array(QUANTUM).fill(fill);
      nodes[0].port.onmessage({
        data: { type: WORKLET_MSG.FRAME, samples: s, startSampleIndex },
      });
    },
    /** 模拟 worklet 回报边界。 */
    emitBoundary(muted, sampleIndex) {
      nodes[0].port.onmessage({
        data: { type: WORKLET_MSG.BOUNDARY, muted, sampleIndex },
      });
    },
  };
}

test('采集约束：回声消除开、其余三项关，取值来自契约层', () => {
  assert.equal(CAPTURE_CONSTRAINTS.echoCancellation, true);
  assert.equal(CAPTURE_CONSTRAINTS.noiseSuppression, false);
  assert.equal(CAPTURE_CONSTRAINTS.autoGainControl, false);
  assert.equal(CAPTURE_CONSTRAINTS.voiceIsolation, false);
  assert.equal(CAPTURE_CONSTRAINTS.channelCount, 1);
  assert.equal(CAPTURE_CONSTRAINTS.sampleRate, 48000);
  assert.equal(CAPTURE_CONSTRAINTS.sampleRate, CAPTURE.SAMPLE_RATE);
  assert.equal(CAPTURE_CONSTRAINTS.voiceIsolation, CAPTURE.VOICE_ISOLATION);
  // 契约自检已保证取值；此处再确认未被本模块改写
  assert.deepEqual(
    [CAPTURE.ECHO_CANCELLATION, CAPTURE.NOISE_SUPPRESSION, CAPTURE.AUTO_GAIN_CONTROL, CAPTURE.VOICE_ISOLATION],
    [true, false, false, false],
  );
});

test('§3.2 start()：按约束申请麦克风并加载 worklet', async () => {
  const rig = captureRig();
  await rig.engine.start();
  // 未指定设备 → exact 打开系统默认（不交给浏览器"择优"挑设备），其余约束即契约约束
  assert.deepEqual(rig.getConstraints().audio, { ...CAPTURE_CONSTRAINTS, deviceId: { exact: 'default' } });
  assert.deepEqual(rig.added, ['/worklet.js']);
  assert.equal(rig.nodes.length, 1);
  assert.equal(rig.nodes[0].name, 'duplex-capture');
  assert.equal(rig.nodes[0].opts.channelCount, 1);
  assert.equal(rig.nodes[0].opts.numberOfOutputs, 0);
  assert.equal(rig.engine.started, true);
  assert.equal(rig.engine.muted, false);
});

test('§3.4.1 硬上限 enterLocalOnly：本地停写并封口分段，媒体帧照发（参考轨兜底）', async () => {
  const rig = captureRig();
  await rig.engine.start();
  for (let i = 0; i < 960 / QUANTUM; i += 1) rig.emitQuantum(i * QUANTUM);  // 960 采样 → 1 帧
  assert.equal(rig.frames.length, 1);
  assert.equal(rig.engine.enterLocalOnly(), true);
  assert.equal(rig.engine.muted, true);     // 本地等效闭麦
  // worklet 收到 force-capture 与 set-muted 两条消息
  const sent = rig.nodes[0].sent.map((m) => m.type);
  assert.ok(sent.includes('set-force-capture'));
  assert.ok(sent.includes('set-muted'));
  // 硬上限模式下 worklet 仍推数据（forceCapture）：本地不收，媒体帧照发
  const samplesBefore = rig.samples.length;
  for (let i = 0; i < 960 / QUANTUM; i += 1) rig.emitQuantum(960 + i * QUANTUM);
  assert.equal(rig.samples.length, samplesBefore);   // 本地停写
  assert.equal(rig.frames.length, 2);                // 媒体帧继续
  // 不可逆：setMuted 不再生效，enterLocalOnly 幂等
  assert.equal(rig.engine.setMuted(false), false);
  assert.equal(rig.engine.enterLocalOnly(), false);
  // 真实 worklet 收到 set-muted 会回报 BOUNDARY → 分段封口
  rig.emitBoundary(true, 960);
  await rig.engine.stop();
  assert.equal(rig.segEnds.length, 1);      // 分段已封口，边界=960
  assert.equal(rig.segEnds[0].audioSampleIndexEnd, 960);
});

test('§3.2 全程未闭麦直接 stop：分段按音频时钟末端封口（不得封成 0 长度丢弃）', async () => {
  const rig = captureRig();
  await rig.engine.start();
  // 录 2 秒（96000 采样），全程开麦、无任何 BOUNDARY 回报
  for (let i = 0; i < 96000 / QUANTUM; i += 1) rig.emitQuantum(i * QUANTUM);
  assert.equal(rig.segEnds.length, 0);          // 尚未封口
  await rig.engine.stop();
  // 修复前：_lastBoundaryIndex 为 null → 回退段起点 0 → 0 长度分段被丢弃，
  // 元数据 recording_segments 为空 → manifest I4/I5 违反（线上实录缺陷）
  assert.equal(rig.segEnds.length, 1);
  assert.equal(rig.segEnds[0].segmentId, 1);
  assert.equal(rig.segEnds[0].audioSampleIndexStart, 0);
  assert.equal(rig.segEnds[0].audioSampleIndexEnd, 96000);
  assert.equal(rig.engine.segments.length, 1);
  assert.equal(rig.engine.openSegment, null);
});

test('设备自测联动：deviceId 以 exact 约束透传（ideal 会被浏览器换成别的设备），回声消除开、其余处理关', async () => {
  const rig = captureRig({ deviceId: 'mic-42' });
  await rig.engine.start();
  const audio = rig.getConstraints().audio;
  assert.deepEqual(audio.deviceId, { exact: 'mic-42' });
  assert.equal(audio.echoCancellation, true);
  assert.equal(audio.noiseSuppression, false);
  assert.equal(audio.autoGainControl, false);
  assert.equal(audio.voiceIsolation, false);
  assert.equal(audio.sampleRate, CAPTURE.SAMPLE_RATE);
  // 契约对象未被改写
  assert.ok(!('deviceId' in CAPTURE_CONSTRAINTS));
});

test('§3.2 start()：启动即开麦，首个分段从 0 开始', async () => {
  const rig = captureRig();
  await rig.engine.start();
  assert.equal(rig.segStarts.length, 1);
  assert.equal(rig.segStarts[0].segmentId, 1);
  assert.equal(rig.segStarts[0].audioSampleIndexStart, 0);
  assert.deepEqual(rig.engine.segments, [], '未闭合的分段不进 segments');
  assert.equal(rig.engine.openSegment.segmentId, 1);
});

test('§3.2 闭麦边界以 worklet 回报的 audio_sample_index 为权威', async () => {
  const rig = captureRig();
  await rig.engine.start();
  // 先录满 48000 采样（段内有真实数据），再收到 worklet 边界
  for (let i = 0; i < 48000 / QUANTUM; i += 1) rig.emitQuantum(i * QUANTUM);
  rig.clock.now = 111;
  rig.emitBoundary(true, 48000);
  assert.equal(rig.segEnds.length, 1);
  assert.equal(rig.segEnds[0].audioSampleIndexEnd, 48000, '边界取 worklet 索引，而非 click 时刻');
  assert.equal(rig.segEnds[0].clickMonoMsEnd, 111, 'click_mono_ms 仅诊断用');
  assert.equal(rig.engine.segments.length, 1);
  assert.equal(rig.engine.openSegment, null);
});

test('§3.2 开麦恢复：新分段从边界索引开始，segmentId 递增', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.emitBoundary(true, 48000);
  rig.emitBoundary(false, 60000);
  assert.equal(rig.segStarts.length, 2);
  assert.equal(rig.segStarts[1].segmentId, 2);
  assert.equal(rig.segStarts[1].audioSampleIndexStart, 60000);
});

test('§3.2 闭麦不录：闭麦期间不产出采样与媒体帧', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.engine.setMuted(true);
  rig.emitBoundary(true, 48000);
  const before = { samples: rig.samples.length, frames: rig.frames.length };
  rig.emitQuantum(48000);
  rig.emitQuantum(48128);
  assert.equal(rig.samples.length, before.samples, '闭麦期间不得产出本地分片数据');
  assert.equal(rig.frames.length, before.frames, '闭麦期间不得发布媒体帧');
});

test('§3.2 静音防连点：首击立即生效，500ms 内重复点击被忽略', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.clock.now = 0;
  assert.equal(rig.engine.setMuted(true), true, '首击立即生效');
  rig.emitBoundary(true, 960);

  rig.clock.now = 100;
  assert.equal(rig.engine.setMuted(false), false, '冷却期内忽略');
  assert.equal(rig.engine.muted, true);

  rig.clock.now = MUTE.DEBOUNCE_MS - 1;
  assert.equal(rig.engine.setMuted(false), false, '仍处冷却期');

  rig.clock.now = MUTE.DEBOUNCE_MS;
  assert.equal(rig.engine.setMuted(false), true, '冷却期满后生效');
  assert.equal(rig.engine.muted, false);
});

test('§3.2 setMuted：目标态与当前态相同时不动作', async () => {
  const rig = captureRig();
  await rig.engine.start();
  assert.equal(rig.engine.setMuted(false), false);
  assert.equal(rig.nodes[0].sent.length, 0);
});

test('§3.2 setMuted：仅向 worklet 发 set-muted，不释放轨道', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.engine.setMuted(true);
  assert.deepEqual(rig.nodes[0].sent, [{ type: WORKLET_MSG.SET_MUTED, muted: true }]);
  assert.equal(rig.getStopped(), 0, `stopMicTrackOnMute 必须为 ${MUTE.STOP_MIC_TRACK_ON_MUTE}`);
  assert.equal(MUTE.STOP_MIC_TRACK_ON_MUTE, false);
});

test('§3.3 媒体帧：每 960 个 48k 采样一帧，抽取为 320 个 16k 采样上行（v3.1）', async () => {
  const rig = captureRig();
  await rig.engine.start();
  // 960 / 128 = 7.5 个量子 → 第 8 个量子触发首帧
  for (let i = 0; i < 8; i += 1) rig.emitQuantum(i * QUANTUM);
  assert.equal(rig.frames.length, 1);
  assert.equal(rig.frames[0].samples.length, A.LIVE_FRAME_SAMPLES);
  assert.equal(rig.frames[0].sampleRate, A.LIVE_SAMPLE_RATE);
  assert.equal(rig.frames[0].endSampleIndex, FRAME, 'endSampleIndex 仍是 48k 音频时钟');
  // 抽取 FIR 起始有 ~1ms 暂态，之后直流 1000 保持
  assert.ok(Math.abs(rig.frames[0].samples[100] - 1000) <= 5);
  assert.equal(rig.frames[0].plc, false);
});

test('§3.3 媒体帧：seq / rtpTs 由 audio_sample_index 推导', async () => {
  const rig = captureRig({ baseSeq: 100, baseRtpTs: 5000 });
  await rig.engine.start();
  for (let i = 0; i < 8; i += 1) rig.emitQuantum(i * QUANTUM);
  const f = rig.frames[0];
  assert.equal(f.startSampleIndex, 0);
  assert.equal(f.seq, 100 + Math.floor(0 / FRAME));
  assert.equal(f.rtpTs, 5000);
});

test('§3.2 闭麦期间媒体流保持连续（静音帧），参考轨不产生缺口', async () => {
  const boundaries = [];
  const rig = captureRig({
    baseSeq: 0, baseRtpTs: 0, onBoundary: (b) => boundaries.push(b),
  });
  await rig.engine.start();
  for (let i = 0; i < 8; i += 1) rig.emitQuantum(i * QUANTUM);   // 1024 采样 → 1 帧 + 64 残留
  assert.equal(rig.frames.length, 1);

  rig.engine.setMuted(true);
  rig.emitBoundary(true, 1024);
  const localBefore = rig.samples.length;

  // 闭麦期间 worklet 持续推送**静音**量子（等价 LiveKit dtx:false 编码静音帧）
  for (let i = 0; i < 16; i += 1) rig.emitQuantum(1024 + i * QUANTUM, 0);

  assert.equal(rig.samples.length, localBefore, '闭麦期间本地不写（§3.2）');
  assert.ok(rig.frames.length >= 2, '闭麦期间媒体帧照发');

  // 起点在边界之后的帧必须全是数字静音（不泄露语音）
  const afterBoundary = rig.frames.filter((f) => f.startSampleIndex >= 1024);
  assert.ok(afterBoundary.length >= 1);
  for (const f of afterBoundary) {
    assert.ok(f.samples.every((v) => v === 0), '闭麦帧必须为数字静音');
  }
  // 连续性：seq / rtpTs 逐帧递增，参考轨不出现"网络丢包"缺口
  for (let i = 1; i < rig.frames.length; i += 1) {
    assert.equal(rig.frames[i].startSampleIndex,
      rig.frames[i - 1].startSampleIndex + FRAME, '帧起点连续');
    assert.equal(rig.frames[i].seq, rig.frames[i - 1].seq + 1, 'seq 连续（无缺口）');
    assert.equal(rig.frames[i].rtpTs, rig.frames[i - 1].rtpTs + A.LIVE_FRAME_SAMPLES, 'rtpTs 连续（16k 时钟）');
  }
  // 边界回调携带 worklet 权威索引（L-a）
  assert.equal(boundaries.length, 1);
  assert.equal(boundaries[0].muted, true);
  assert.equal(boundaries[0].sampleIndex, 1024);
});

test('§3.2 闭麦/开麦边界：本地分段按 worklet 索引封口与重开，媒体流跨边界连续', async () => {
  const rig = captureRig();
  await rig.engine.start();
  for (let i = 0; i < 4; i += 1) rig.emitQuantum(i * QUANTUM);   // 512 采样，未满一帧
  assert.equal(rig.frames.length, 0);

  rig.engine.setMuted(true);
  rig.emitBoundary(true, 512);
  assert.equal(rig.segEnds.length, 1);
  assert.equal(rig.segEnds[0].audioSampleIndexEnd, 512, '边界取 worklet 索引');
  const localBefore = rig.samples.length;

  // 闭麦期静音帧继续攒帧（不再在边界丢弃残帧 → 不制造 seq 缺口）
  for (let i = 0; i < 8; i += 1) rig.emitQuantum(512 + i * QUANTUM, 0);
  assert.equal(rig.samples.length, localBefore);
  assert.equal(rig.frames.length, 1, '残帧跨边界继续攒满发出');
  assert.equal(rig.frames[0].startSampleIndex, 0);

  rig.clock.now += MUTE.DEBOUNCE_MS;          // 越过防连点冷却期
  rig.engine.setMuted(false);
  rig.emitBoundary(false, 1536);
  assert.equal(rig.segStarts.length, 2);
  assert.equal(rig.segStarts[1].audioSampleIndexStart, 1536, '开麦新段从权威边界开始');

  for (let i = 0; i < 8; i += 1) rig.emitQuantum(1536 + i * QUANTUM);
  assert.ok(rig.samples.length > localBefore, '开麦后恢复本地写入');
});

test('§3.2 帧在量子中途填满时后续帧起点正确（_accStart 不得残留 null）', async () => {
  const rig = captureRig({ baseSeq: 0, baseRtpTs: 0 });
  await rig.engine.start();
  // 960 = 7.5 × 128：第 8 个量子中途填满首帧，剩余 64 采样开启新帧
  for (let i = 0; i < 8; i += 1) rig.emitQuantum(i * QUANTUM);
  assert.equal(rig.frames.length, 1);
  assert.equal(rig.frames[0].startSampleIndex, 0);
  for (let i = 8; i < 15; i += 1) rig.emitQuantum(i * QUANTUM);   // 再 896 采样 → 补满第二帧
  assert.equal(rig.frames.length, 2);
  assert.equal(rig.frames[1].startSampleIndex, 960, '第二帧起点必须是 960 而非 null');
  assert.equal(rig.frames[1].seq, 1);
  assert.equal(rig.frames[1].rtpTs, 320, 'rtpTs 走 16k 时钟 = 960 / 3');
});

test('§3.2 stop()：闭合分段、停止轨道、拒绝后续写入', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.emitBoundary(true, 48000);           // 记录最后边界
  rig.engine.setMuted(false);              // 冷却期外
  await rig.engine.stop();
  assert.equal(rig.engine.started, false);
  assert.equal(rig.getStopped(), 1, '必须停止麦克风轨道');
  assert.equal(rig.engine.openSegment, null);
  assert.throws(() => rig.engine.setMuted(true), /采集未启动/);
});

test('§3.4.1 reportOverflow 触发 onOverflow', async () => {
  const rig = captureRig();
  await rig.engine.start();
  rig.engine.reportOverflow('idb_hard_cap');
  assert.deepEqual(rig.overflows, ['idb_hard_cap']);
});

test('§6.3 capture：注入外部 stream 时不再 getUserMedia，stop 不释放注入流', async () => {
  let injectedStopped = 0;
  const injected = { getTracks: () => [{ stop: () => { injectedStopped += 1; } }] };
  const rig = captureRig({ stream: injected });
  await rig.engine.start();
  // 复用检测页同一条流：不得二次申请麦克风（两次打开可能拿到不同设备）
  assert.equal(rig.getConstraints(), null);
  assert.equal(rig.nodes.length, 1);
  rig.emitQuantum(0);
  assert.ok(rig.samples.length > 0);
  await rig.engine.stop();
  assert.equal(injectedStopped, 0, '注入流所有权归调用方，stop 不得释放');
  assert.equal(rig.getStopped(), 0);
  // 未注入时仍走原路径：申请 + 释放
  const rig2 = captureRig();
  await rig2.engine.start();
  assert.ok(rig2.getConstraints());
  await rig2.engine.stop();
  assert.equal(rig2.getStopped(), 1);
});

test('capture：构造与调用前置校验', async () => {
  assert.throws(() => new CaptureEngine({}), /audioContext 缺失/);
  assert.throws(
    () => new CaptureEngine({ audioContext: {}, mediaDevices: {} }),
    /getUserMedia 缺失/,
  );
  assert.throws(
    () => new CaptureEngine({ audioContext: {}, mediaDevices: { getUserMedia() {} } }),
    /workletUrl 缺失/,
  );
  const rig = captureRig();
  assert.throws(() => rig.engine.setMuted(true), /采集未启动/);
  await rig.engine.start();
  await assert.rejects(() => rig.engine.start(), /采集已启动/);
});

// ───────────────────────── M9 store ─────────────────────────

test('chunkKey：字典序与数值序一致', () => {
  assert.equal(chunkKey(1, 0), '0001:000000');
  assert.equal(chunkKey(12, 345), '0012:000345');
  const keys = [chunkKey(2, 1), chunkKey(1, 5), chunkKey(1, 0), chunkKey(2, 0)].sort();
  assert.deepEqual(keys, ['0001:000000', '0001:000005', '0002:000000', '0002:000001']);
});

test('InMemoryChunkStore：put/get/delete/keys/sizeBytes', async () => {
  const s = new InMemoryChunkStore();
  assert.equal(await s.get('x'), null);
  assert.deepEqual(await s.keys(), []);
  assert.equal(await s.sizeBytes(), 0);

  await s.put('a', { segmentId: 1, chunkIndex: 0, samples: new Int16Array(100) });
  await s.put('b', { segmentId: 1, chunkIndex: 1, samples: new Int16Array(50) });
  assert.deepEqual(await s.keys(), ['a', 'b']);
  assert.equal((await s.get('a')).samples.length, 100);
  assert.equal(await s.sizeBytes(), 300, '仅计 PCM 字节数');

  await s.delete('a');
  assert.equal(await s.get('a'), null);
  assert.deepEqual(await s.keys(), ['b']);
  assert.equal(await s.sizeBytes(), 100);
});

test('InMemoryChunkStore：get 返回的元数据是副本', async () => {
  const s = new InMemoryChunkStore();
  await s.put('a', { segmentId: 1, chunkIndex: 0, samples: new Int16Array(4), md5: 'x' });
  const v = await s.get('a');
  v.md5 = '篡改';
  assert.equal((await s.get('a')).md5, 'x');
});

// ───────────────────────── M9 buffer ─────────────────────────

test('§3.4.1 ChunkAssembler：满 30s 块即封口', () => {
  const asm = new ChunkAssembler({ chunkSamples: 10 });
  assert.deepEqual(asm.push(1, new Int16Array(4).fill(1), 0), []);
  assert.deepEqual(asm.push(1, new Int16Array(4).fill(2), 4), []);
  const sealed = asm.push(1, new Int16Array(4).fill(3), 8);
  assert.equal(sealed.length, 1);
  assert.equal(sealed[0].segmentId, 1);
  assert.equal(sealed[0].chunkIndex, 0);
  assert.equal(sealed[0].firstSampleIndex, 0);
  assert.equal(sealed[0].samples.length, 10);
  assert.deepEqual([...sealed[0].samples], [1, 1, 1, 1, 2, 2, 2, 2, 3, 3]);
  assert.equal(sealed[0].sampleRate, A.RAW_SAMPLE_RATE);
  assert.equal(sealed[0].byteLength, 20);
  assert.equal(sealed[0].md5, md5Hex(sealed[0].samples));
});

test('§3.4.1 ChunkAssembler：一次推入跨多个块', () => {
  const asm = new ChunkAssembler({ chunkSamples: 4 });
  const sealed = asm.push(1, new Int16Array(10).fill(7), 100);
  assert.equal(sealed.length, 2);
  assert.equal(sealed[0].firstSampleIndex, 100);
  assert.equal(sealed[1].firstSampleIndex, 104);
  assert.equal(sealed[1].chunkIndex, 1);
  assert.equal(sealed[0].samples.length, 4);
  assert.equal(sealed[1].samples.length, 4);
  assert.equal(asm.bufferedSamples, 2);
});

test('§3.4.1 ChunkAssembler：默认块大小取契约值', () => {
  const asm = new ChunkAssembler();
  const sealed = asm.push(1, new Int16Array(CHUNK.SAMPLES_RAW), 0);
  assert.equal(sealed.length, 1);
  assert.equal(sealed[0].samples.length, CHUNK.SAMPLES_RAW);
  assert.equal(sealed[0].byteLength, CHUNK.BYTES);
});

test('§3.4.1 ChunkAssembler：flush 封口尾块，flushAll 覆盖全部分段', () => {
  const asm = new ChunkAssembler({ chunkSamples: 10 });
  asm.push(1, new Int16Array(3), 0);
  asm.push(2, new Int16Array(5), 1000);
  const tail = asm.flush(1);
  assert.equal(tail.samples.length, 3);
  assert.equal(tail.chunkIndex, 0);
  assert.equal(asm.flush(1), null, '已 flush 的分段不再有尾块');

  const rest = asm.flushAll();
  assert.equal(rest.length, 1);
  assert.equal(rest[0].segmentId, 2);
  assert.equal(asm.bufferedSamples, 0);
});

test('ChunkAssembler：分段之间互不干扰', () => {
  const asm = new ChunkAssembler({ chunkSamples: 4 });
  asm.push(1, new Int16Array(2).fill(1), 0);
  asm.push(2, new Int16Array(2).fill(2), 500);
  const s1 = asm.flush(1);
  const s2 = asm.flush(2);
  assert.equal(s1.firstSampleIndex, 0);
  assert.equal(s2.firstSampleIndex, 500);
  assert.deepEqual([...s1.samples], [1, 1]);
  assert.deepEqual([...s2.samples], [2, 2]);
});

test('ChunkAssembler：非法入参被拒绝', () => {
  const asm = new ChunkAssembler({ chunkSamples: 4 });
  assert.throws(() => asm.push(0, new Int16Array(1), 0), /segmentId/);
  assert.throws(() => asm.push(1, new Int16Array(0), 0), /非空/);
  assert.throws(() => asm.push(1, [1, 2], 0), /Int16Array/);
  assert.throws(() => asm.push(1, new Int16Array(1), -1), /startSampleIndex/);
  assert.throws(() => new ChunkAssembler({ chunkSamples: 0 }), /正整数/);
});

test('§3.4.1 ChunkBuffer：put / pending / ack / sizeBytes', async () => {
  const store = new InMemoryChunkStore();
  const buf = new ChunkBuffer({ store });
  const asm = new ChunkAssembler({ chunkSamples: 4 });

  const sealed = asm.push(1, new Int16Array(8).fill(3), 0);
  for (const c of sealed) await buf.put(c);
  assert.equal(await buf.sizeBytes(), 16);
  assert.equal((await buf.pending()).length, 2);

  await buf.ack(1, 0);
  const left = await buf.pending();
  assert.equal(left.length, 1);
  assert.equal(left[0].chunkIndex, 1);
  assert.equal(await buf.sizeBytes(), 8);
});

test('§3.4.1 ChunkBuffer：pending 按 segmentId、chunkIndex 升序', async () => {
  const store = new InMemoryChunkStore();
  const buf = new ChunkBuffer({ store });
  const asm = new ChunkAssembler({ chunkSamples: 4 });
  for (const [seg, idx] of [[2, 1], [1, 5], [1, 0], [2, 0]]) {
    await buf.put({
      segmentId: seg, chunkIndex: idx, firstSampleIndex: 0,
      sampleRate: 48000, samples: new Int16Array(4), md5: 'x', byteLength: 8,
    });
  }
  const p = await buf.pending();
  assert.deepEqual(p.map((c) => `${c.segmentId}.${c.chunkIndex}`), ['1.0', '1.5', '2.0', '2.1']);
});

test('§3.4.1 ChunkBuffer：超过硬上限触发 onOverflow 并抛错', async () => {
  const store = new InMemoryChunkStore();
  /** @type {Array<[string, number]>} */
  const overflows = [];
  const buf = new ChunkBuffer({ store, onOverflow: (r, b) => overflows.push([r, b]) });
  const hardCap = BUFFER.IDB_HARD_CAP_MB * 1024 * 1024;
  const per = 16 * 1024 * 1024;                       // 16MB 一块
  const n = Math.floor(hardCap / per) + 1;
  await assert.rejects(async () => {
    for (let i = 0; i <= n; i += 1) {
      await buf.put({
        segmentId: 1, chunkIndex: i, firstSampleIndex: 0,
        sampleRate: 48000, samples: new Int16Array(per / 2), md5: 'x', byteLength: per,
      });
    }
  }, /硬上限/);
  assert.equal(overflows.length, 1);
  assert.equal(overflows[0][0], 'idb_hard_cap');
  assert.equal(buf.overflowed, true);
});

test('§3.4.1 ChunkBuffer：软上限仅告警不阻断', async () => {
  const store = new InMemoryChunkStore();
  const buf = new ChunkBuffer({ store });
  assert.equal(await buf.overSoftCap(), false);
  const softCap = BUFFER.IDB_SOFT_CAP_MB * 1024 * 1024;
  await buf.put({
    segmentId: 1, chunkIndex: 0, firstSampleIndex: 0, sampleRate: 48000,
    samples: new Int16Array(softCap / 2 + 1), md5: 'x', byteLength: softCap + 2,
  });
  assert.equal(await buf.overSoftCap(), true);
  assert.equal(buf.overflowed, false, '软上限不得阻断');
});

// ───────────────────────── M9 uploader ─────────────────────────

/** 构造一个记录请求并按脚本响应的 fetch 替身。 */
function fetchRig(script = {}) {
  /** @type {any[]} */
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    const key = init?.method === 'GET' ? 'status' : 'put';
    const entry = typeof script[key] === 'function' ? script[key] : (script[key] ?? { status: 201 });
    const n = calls.filter((c) => (c.init?.method === 'GET' ? 'status' : 'put') === key).length - 1;
    const r = typeof entry === 'function' ? await entry(n, url, init) : entry;
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      json: async () => r.body ?? {},
      text: async () => r.text ?? '',
    };
  };
  return { impl, calls };
}

test('退避：指数增长并封顶', () => {
  assert.equal(backoffMs(0), UPLOAD_POLICY.BASE_DELAY_MS);
  assert.equal(backoffMs(1), UPLOAD_POLICY.BASE_DELAY_MS * 2);
  assert.equal(backoffMs(2), UPLOAD_POLICY.BASE_DELAY_MS * 4);
  assert.ok(backoffMs(20) <= UPLOAD_POLICY.MAX_DELAY_MS);
});

async function makeUploader(script = {}, opts = {}) {
  const store = new InMemoryChunkStore();
  const buffer = new ChunkBuffer({ store });
  const asm = new ChunkAssembler({ chunkSamples: 4 });
  const sealed = asm.push(1, new Int16Array(8).fill(5), 0);
  for (const c of sealed) await buffer.put(c);

  const rig = fetchRig(script);
  /** @type {number[]} */
  const sleeps = [];
  const uploader = new ChunkUploader({
    buffer,
    fetch: rig.impl,
    baseUrl: 'http://x/',
    sessionId: 's1',
    speakerId: 'spk01',
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 1,                       // 固定抖动，便于断言
    ...opts,
  });
  return { uploader, buffer, store, rig, sleeps, sealed };
}

test('§2.4 上传成功 → 201，本地确认后删除', async () => {
  const { uploader, buffer, rig } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: { status: 201 },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.uploaded, 2);
  assert.equal(r.skipped, 0);
  assert.deepEqual(r.failed, []);
  assert.equal((await buffer.pending()).length, 0, '上传确认即删');

  const puts = rig.calls.filter((c) => c.init.method === 'PUT');
  assert.equal(puts.length, 2);
  assert.equal(puts[0].url, 'http://x/api/upload/s1/spk01/1/0');
  assert.equal(puts[0].init.headers['Content-MD5'], md5Hex(new Int16Array(4).fill(5)));
  assert.equal(puts[0].init.headers['X-Sample-Count'], '4');
  assert.equal(puts[0].init.headers['X-Sample-Rate'], '48000');
  assert.equal(puts[0].init.headers['X-First-Sample-Index'], '0');
});

test('§2.4 幂等重放 200 视为成功', async () => {
  const { uploader, buffer } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: { status: 200 },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.uploaded, 2);
  assert.equal((await buffer.pending()).length, 0);
});

test('§2.4 同 key 异 md5（409）不重试', async () => {
  const { uploader, rig, sleeps } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: { status: 409, text: '冲突' },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.failed.length, 2);
  assert.equal(r.failed[0].status, 409);
  assert.equal(r.failed[0].retryable, false);
  assert.equal(sleeps.length, 0, '409 不得重试');
  assert.equal(rig.calls.filter((c) => c.init.method === 'PUT').length, 2, '每块只发一次');
});

test('400 / 413 不重试', async () => {
  for (const status of [400, 413]) {
    const { uploader, sleeps } = await makeUploader({
      status: { status: 200, body: { chunks: [] } },
      put: { status },
    });
    const r = await uploader.uploadAll();
    assert.equal(r.failed.length, 2, `HTTP ${status}`);
    assert.equal(r.failed[0].retryable, false);
    assert.equal(sleeps.length, 0);
  }
});

test('5xx 退避重试后成功', async () => {
  const { uploader, buffer, rig, sleeps } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: (n) => ({ status: n === 0 ? 503 : 201 }),
  });
  const r = await uploader.uploadAll();
  assert.equal(r.uploaded, 2);
  assert.deepEqual(r.failed, []);
  assert.ok(sleeps.length > 0, '应发生退避');
  assert.equal((await buffer.pending()).length, 0);
});

test('重试耗尽 → 记入 failed，块保留待续传', async () => {
  const { uploader, buffer } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: { status: 500, text: 'boom' },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.failed.length, 2);
  assert.equal(r.failed[0].retryable, true);
  assert.equal((await buffer.pending()).length, 2, '失败的块必须保留');
});

test('网络错误可重试', async () => {
  const store = new InMemoryChunkStore();
  const buffer = new ChunkBuffer({ store });
  await buffer.put({
    segmentId: 1, chunkIndex: 0, firstSampleIndex: 0, sampleRate: 48000,
    samples: new Int16Array(4), md5: 'x', byteLength: 8,
  });
  let n = 0;
  const uploader = new ChunkUploader({
    buffer,
    fetch: async (url, init) => {
      if (init?.method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ chunks: [] }), text: async () => '' };
      }
      n += 1;
      if (n === 1) throw new Error('ECONNRESET');
      return { ok: true, status: 201, json: async () => ({}), text: async () => '' };
    },
    baseUrl: 'http://x',
    sessionId: 's1',
    speakerId: 'spk01',
    sleep: async () => {},
    random: () => 1,
  });
  const r = await uploader.uploadAll();
  assert.equal(r.uploaded, 1);
  assert.deepEqual(r.failed, []);
});

test('§3.4.1 断点续传：服务端已有的块直接确认并删除本地副本', async () => {
  const { uploader, buffer, rig } = await makeUploader({
    status: { status: 200, body: { chunks: [{ segment_id: 1, chunk_index: 0 }] } },
    put: { status: 201 },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.skipped, 1);
  assert.equal(r.uploaded, 1);
  assert.equal((await buffer.pending()).length, 0);
  assert.equal(rig.calls.filter((c) => c.init.method === 'PUT').length, 1, '已有块不得重传');
});

test('续传状态查询失败（可重试）不阻断上传', async () => {
  const { uploader } = await makeUploader({
    status: { status: 503 },
    put: { status: 201 },
  });
  const r = await uploader.uploadAll();
  assert.equal(r.uploaded, 2, '状态查询失败时按首次上传处理，幂等由服务端保证');
});

test('续传状态查询失败（不可重试）直接抛出', async () => {
  const { uploader } = await makeUploader({
    status: { status: 404 },
    put: { status: 201 },
  });
  await assert.rejects(() => uploader.uploadAll(), /续传状态失败/);
});

test('onProgress 覆盖全部块', async () => {
  const { uploader } = await makeUploader({
    status: { status: 200, body: { chunks: [] } },
    put: { status: 201 },
  });
  /** @type {Array<[number, number]>} */
  const seen = [];
  await uploader.uploadAll({ onProgress: (d, t) => seen.push([d, t]) });
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[seen.length - 1], [2, 2]);
});

test('无待传分片时立即返回', async () => {
  const store = new InMemoryChunkStore();
  const buffer = new ChunkBuffer({ store });
  const uploader = new ChunkUploader({
    buffer,
    fetch: async () => { throw new Error('不应发请求'); },
    baseUrl: 'http://x',
    sessionId: 's1',
    speakerId: 'spk01',
  });
  const r = await uploader.uploadAll();
  assert.deepEqual(r, { uploaded: 0, skipped: 0, failed: [] });
});

test('超块上限的本地分片直接拒绝（不重试）', async () => {
  const store = new InMemoryChunkStore();
  const buffer = new ChunkBuffer({ store });
  await buffer.put({
    segmentId: 1, chunkIndex: 0, firstSampleIndex: 0, sampleRate: 48000,
    samples: new Int16Array(CHUNK.SAMPLES_RAW + 1), md5: 'x', byteLength: 0,
  });
  const uploader = new ChunkUploader({
    buffer,
    fetch: async (u, init) => {
      if (init?.method === 'GET') {
        return { ok: true, status: 200, json: async () => ({ chunks: [] }), text: async () => '' };
      }
      throw new Error('不应发出 PUT');
    },
    baseUrl: 'http://x',
    sessionId: 's1',
    speakerId: 'spk01',
    sleep: async () => {},
  });
  const r = await uploader.uploadAll();
  assert.equal(r.failed.length, 1);
  assert.equal(r.failed[0].retryable, false);
});

test('uploader：构造校验', () => {
  assert.throws(() => new ChunkUploader({}), /buffer 缺失/);
  assert.throws(() => new ChunkUploader({ buffer: {} }), /fetch 缺失/);
  assert.throws(
    () => new ChunkUploader({ buffer: {}, fetch: () => {}, sessionId: 's' }),
    /sessionId \/ speakerId 缺失/,
  );
  assert.throws(
    () => new ChunkUploader({
      buffer: {}, fetch: () => {}, sessionId: 's', speakerId: 'p', concurrency: 0,
    }),
    /concurrency/,
  );
});

// ───────────────────────── M10 selfcheck ─────────────────────────

/** 生成正弦（Int16）。 */
function sine(freqHz, sampleRate, n, amp = 8000) {
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = Math.round(amp * Math.sin((2 * Math.PI * freqHz * i) / sampleRate));
  }
  return out;
}

/** 宽带噪声（覆盖全频段）。 */
function noise(n, amp = 4000, seed = 12345) {
  const out = new Int16Array(n);
  let s = seed;
  for (let i = 0; i < n; i += 1) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = Math.round(((s / 0x7fffffff) * 2 - 1) * amp);
  }
  return out;
}

test('nextPow2', () => {
  assert.equal(nextPow2(1), 1);
  assert.equal(nextPow2(2), 2);
  assert.equal(nextPow2(3), 4);
  assert.equal(nextPow2(1000), 1024);
});

test('fft：单频正弦在期望频点出现峰值', () => {
  const n = 1024;
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  const bin = 64;
  for (let i = 0; i < n; i += 1) re[i] = Math.sin((2 * Math.PI * bin * i) / n);
  fft(re, im);
  let peakBin = 0;
  let peak = 0;
  for (let i = 0; i < n / 2; i += 1) {
    const p = re[i] * re[i] + im[i] * im[i];
    if (p > peak) { peak = p; peakBin = i; }
  }
  assert.equal(peakBin, bin);
});

test('bandEnergy / bandShare：频段能量集中在该频段', () => {
  const sr = 48000;
  const s = sine(1000, sr, 8192);
  const spec = powerSpectrum(s, sr);
  const inBand = bandEnergy(spec, 800, 1200);
  const outBand = bandEnergy(spec, 4000, 8000);
  assert.ok(inBand > outBand * 1000, '1kHz 能量应集中在 800–1200Hz');
  assert.ok(bandShare(s, sr, 800, 1200) > 0.9);
});

test('§6.3 窄带检测：宽带信号通过，低通（8k 蓝牙）信号被拦', () => {
  const sr = 48000;
  const wide = noise(16384);
  const nb1 = detectNarrowband(wide, sr);
  assert.equal(nb1.narrowband, false);
  assert.equal(nb1.reason, null);

  // 8k 蓝牙：3.4kHz 以上几乎无能量
  const narrow = sine(1000, sr, 16384);
  const nb2 = detectNarrowband(narrow, sr);
  assert.equal(nb2.narrowband, true);
  assert.match(nb2.reason, /窄带/);
  assert.ok(nb2.highpassShare < SELFCHECK_THRESHOLDS.NARROWBAND_MAX_HIGHPASS_RATIO);
});

test('§6.3 窄带检测：阈值取契约的 NARROWBAND_CUTOFF_HZ', () => {
  assert.equal(QC.NARROWBAND_CUTOFF_HZ, 3400);
  const sr = 48000;
  // 3.5kHz 略高于截止，应被判为有高频
  const s = sine(3500, sr, 16384);
  const r = detectNarrowband(s, sr);
  assert.equal(r.narrowband, false);
});

test('§6.3 陡崖判据：16k 设备（截止 7.8kHz）不得被误判为 8k 蓝牙（正常/边界）', () => {
  const sr = 48000;
  const v = voiceLike({ n: sr, rolloffDbPerOct: 6 });
  // 16k 采集：内容到 8k 才截止，3.4kHz 处没有陡崖 → 按方案"只告警不硬拦"
  const cut16 = brickwallLowpass(v, 7800, 0.01);
  const r = runSelfCheck({ sentence: cut16, sampleRate: sr });
  assert.equal(r.passed, true, r.blockers.join('；'));
  assert.ok(r.detail.narrowband.cliffDb < SELFCHECK_THRESHOLDS.BRICKWALL_MIN_CLIFF_DB);
  // 对照：同一信号在 3.4kHz 一刀切 → 陡崖 ≥ 20dB，必须硬拦
  const cut8 = brickwallLowpass(v, 3400, 0.03);
  const r8 = runSelfCheck({ sentence: cut8, sampleRate: sr });
  assert.equal(r8.passed, false);
  assert.ok(r8.detail.narrowband.cliffDb >= SELFCHECK_THRESHOLDS.BRICKWALL_MIN_CLIFF_DB,
    `cliff=${r8.detail.narrowband.cliffDb}`);
  // 真实嗓音（含强低频污染）陡崖只有几 dB，绝不能被判窄带
  const real = withLowFreqDrift(voiceLike({ n: sr }), 6000);
  assert.ok(runSelfCheck({ sentence: real, sampleRate: sr }).detail.narrowband.cliffDb
    < SELFCHECK_THRESHOLDS.BRICKWALL_MIN_CLIFF_DB);
});

test('试音句高频检测：宽带通过，窄带被拦', () => {
  const sr = 48000;
  const wide = noise(16384);
  assert.equal(detectHighFrequency(wide, sr).broadband, true);
  assert.equal(detectHighFrequency(sine(1000, sr, 16384), sr).broadband, false);
});

test('§5.3 AGC 线性度：电平一致通过，被拉平则不通过', () => {
  const sr = 48000;
  const expected = 8000;
  const ok = checkAgcLinearity(sine(1000, sr, 4096, expected), expected, sr);
  assert.equal(ok.ok, true);
  assert.ok(Math.abs(ok.ratio - 1) < 0.01);

  // AGC 把电平拉高到 3 倍
  const boosted = checkAgcLinearity(sine(1000, sr, 4096, expected * 3), expected, sr);
  assert.equal(boosted.ok, false);
  assert.match(boosted.reason, /AGC/);

  assert.equal(checkAgcLinearity(new Int16Array(10), 0, sr).ok, false);
});

/**
 * 仿真人声：基频谐波 + 每倍频程滚降 + 弱气息噪声 + 音节包络。
 * 人声不是白噪声——高频能量天然比低频低 2~3 个数量级，
 * 自检阈值必须放行这类频谱（回归：旧阈值曾误拦有线耳机正常嗓音）。
 */
function voiceLike({ f0 = 150, rolloffDbPerOct = 12, n = 48000, amp = 5000, seed = 7 }) {
  let s = seed;
  const rnd = () => { s = (s * 1103515245 + 12345) & 0x7fffffff; return s / 0x7fffffff - 0.5; };
  const x = new Float64Array(n);
  for (let k = 1; k <= 120; k += 1) {
    const f = f0 * k;
    if (f > 24000) break;
    const a = 10 ** (-rolloffDbPerOct * Math.log2(k) / 20);
    const ph = rnd() * 6.28;
    for (let i = 0; i < n; i += 1) x[i] += a * Math.sin(2 * Math.PI * f * i / 48000 + ph);
  }
  for (let i = 0; i < n; i += 1) x[i] += 0.02 * rnd() * 2;
  for (let i = 0; i < n; i += 1) x[i] *= 0.4 + 0.6 * Math.abs(Math.sin(2 * Math.PI * 2.5 * i / 48000));
  let peak = 0;
  for (let i = 0; i < n; i += 1) peak = Math.max(peak, Math.abs(x[i]));
  const out = new Int16Array(n);
  for (let i = 0; i < n; i += 1) out[i] = Math.round(x[i] / peak * amp);
  return out;
}

/** 砖墙低通（模拟 8k 蓝牙 HFP 编解码截止），leak 为阻带泄漏系数。 */
function brickwallLowpass(x, cutoffHz, leak) {
  const n = nextPow2(x.length);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  re.set(x);
  fft(re, im);
  for (let k = 0; k < n; k += 1) {
    const f = (k <= n / 2 ? k : n - k) * 48000 / n;
    if (f > cutoffHz) { re[k] *= leak; im[k] *= leak; }
  }
  for (let k = 0; k < n; k += 1) im[k] = -im[k];
  fft(re, im);
  const out = new Int16Array(x.length);
  let peak = 0;
  for (let i = 0; i < x.length; i += 1) peak = Math.max(peak, Math.abs(re[i] / n));
  for (let i = 0; i < x.length; i += 1) out[i] = Math.round(re[i] / n / peak * 5000);
  return out;
}

test('§6.3 回归：正常有线耳机人声（谐波滚降 12–24dB/oct）必须通过自检', () => {
  const sr = 48000;
  for (const cfg of [
    { f0: 120, rolloffDbPerOct: 12 },   // 典型男声
    { f0: 220, rolloffDbPerOct: 12 },   // 典型女声
    { f0: 100, rolloffDbPerOct: 18 },   // 低沉嗓音
    { f0: 90, rolloffDbPerOct: 24 },    // 极暗嗓音
  ]) {
    const x = voiceLike({ ...cfg, n: sr });
    const r = runSelfCheck({ sentence: x, sampleRate: sr });
    assert.equal(r.passed, true,
      `f0=${cfg.f0} rolloff=${cfg.rolloffDbPerOct} 应通过：${r.blockers.join('；')}`);
  }
});

test('§6.3 回归：砖墙蓝牙（即使 −30dB 泄漏）仍被硬拦截', () => {
  const sr = 48000;
  for (const leak of [0.001, 0.01, 0.03]) {
    const bt = brickwallLowpass(voiceLike({ rolloffDbPerOct: 6, n: sr }), 3400, leak);
    const r = runSelfCheck({ sentence: bt, sampleRate: sr });
    assert.equal(r.passed, false, `leak=${leak} 的砖墙蓝牙应被拦截`);
    assert.ok(r.blockers.some((b) => /窄带/.test(b)));
  }
});

test('§6.3 runSelfCheck：宽带 + 测试音 → 通过', () => {
  const sr = 48000;
  const r = runSelfCheck({
    sentence: noise(48000),          // 1 秒，满足最短分析时长
    sampleRate: sr,
    tone: sine(1000, sr, 4096, 8000),
    expectedTonePeakAbs: 8000,
  });
  assert.equal(r.passed, true);
  assert.deepEqual(r.blockers, []);
  assert.equal(r.detail.agcLinearity.ok, true);
});

test('§6.3 runSelfCheck：窄带 → 硬拦截', () => {
  const sr = 48000;
  const r = runSelfCheck({ sentence: sine(1000, sr, 48000), sampleRate: sr });
  assert.equal(r.passed, false);
  assert.ok(r.blockers.length >= 1);
  assert.ok(r.blockers.some((b) => /窄带/.test(b)));
  assert.ok(r.warnings.some((w) => /AGC/.test(w)), '未提供测试音应给告警而非拦截');
});

test('runSelfCheck：时长不足直接拦截', () => {
  const sr = 48000;
  const r = runSelfCheck({ sentence: new Int16Array(100), sampleRate: sr });
  assert.equal(r.passed, false);
  assert.match(r.blockers[0], /不足/);
});

test('§6.3 回归：近乎静音的底噪不得误报"疑似蓝牙"（虚拟声卡/未说话）', () => {
  const sr = 48000;
  // 100Hz 低幅嗡声（≈ −48dBFS）：频谱天然窄带，但电平门必须先拦下，
  // 结论是"未检测到足够人声"，而不是"疑似 8k 蓝牙窄带"。
  const hum = sine(100, sr, sr, 130);
  const r = runSelfCheck({ sentence: hum, sampleRate: sr });
  assert.equal(r.passed, false);
  assert.ok(r.blockers.some((b) => /未检测到足够人声/.test(b)), r.blockers.join('；'));
  assert.ok(!r.blockers.some((b) => /蓝牙|窄带/.test(b)), '不得把底噪误报为蓝牙/窄带');
  assert.ok(r.detail.levelDb < SELFCHECK_THRESHOLDS.MIN_VOICE_LEVEL_DBFS);
  // 正常电平的真实人声仍走频谱判定且通过（电平门不误伤）
  const voice = voiceLike({ n: sr });
  const ok = runSelfCheck({ sentence: voice, sampleRate: sr });
  assert.equal(ok.passed, true, ok.blockers.join('；'));
  assert.ok(ok.detail.levelDb >= SELFCHECK_THRESHOLDS.MIN_VOICE_LEVEL_DBFS);
});

// ───────────────── §6.3 回归：直流偏置 / 底噪稀释不得误报蓝牙 ─────────────────

/** 在信号上叠加直流偏置（Int16，钳幅）。 */
function withDc(x, dc) {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i += 1) {
    out[i] = Math.max(-32768, Math.min(32767, x[i] + dc));
  }
  return out;
}

test('§6.3 removeDc / acRmsLevel：去直流后电平与频谱口径正确（正常/边界/异常）', () => {
  const sr = 48000;
  const v = voiceLike({ n: sr });
  const biased = withDc(v, 8000);           // ≈ −12dBFS 直流
  const clean = removeDc(biased);
  // 去直流后与原信号逐样本接近（均值差 < 2 LSB）
  let maxDiff = 0;
  for (let i = 0; i < v.length; i += 1) maxDiff = Math.max(maxDiff, Math.abs(clean[i] - v[i]));
  assert.ok(maxDiff <= 2, `maxDiff=${maxDiff}`);
  // 旧口径（含直流 RMS）确实被抬高；去直流后回到真实人声电平
  const rmsOf = (x) => {
    let s = 0;
    for (let i = 0; i < x.length; i += 1) { const w = x[i] / 32768; s += w * w; }
    return Math.sqrt(s / x.length);
  };
  assert.ok(rmsOf(biased) > acRmsLevel(v) + 0.1, '旧口径被直流抬高');
  assert.ok(Math.abs(acRmsLevel(biased) - acRmsLevel(v)) < 0.01);
  // 纯直流：AC RMS ≈ 0
  const pureDc = new Int16Array(sr).fill(6000);
  assert.ok(acRmsLevel(pureDc) < 1e-4);
  // 边界/异常
  assert.equal(removeDc(new Int16Array(0)).length, 0);
  assert.equal(acRmsLevel(new Int16Array(0)), 0);
  assert.equal(acRmsLevel(null), 0);
});

// ───── §6.3 回归：100Hz 以下巨大低频成分不得污染"宽带/窄带"判定 ─────
// 真实录音实测：本机麦克风（四项处理全关）输出中 99.99% 能量在 100Hz 以下，
// 整体电平 −18dBFS；旧实现用"全频段"作分母 → 3.4kHz 以上占比被稀释到
// 1.1–1.5e-7，正常麦克风被误判"疑似 8k 蓝牙"（两次不同设备同量级）。

/** 叠加极低频漂移（模拟直流偏置 + 慢漂移，Int16）。 */
function withLowFreqDrift(x, dc, humHz = 30, humAmp = 0.08) {
  const out = new Int16Array(x.length);
  for (let i = 0; i < x.length; i += 1) {
    const drift = humAmp * 32768 * Math.sin((2 * Math.PI * humHz * i) / 48000);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] + dc + drift)));
  }
  return out;
}

test('§6.3 highpass：去直流/极低频、保留语音频段（正常/边界/异常）', () => {
  const sr = 48000;
  const n = sr;
  // 正常：纯直流 → 除启动稳定期外输出接近 0（−60dBFS 以下，不能把 DC 当成声音）
  const dc = new Int16Array(n).fill(6000);
  const hpDc = highpass(dc, sr);
  let dcTail = 0;
  for (let i = Math.round(sr * 0.02); i < n; i += 1) dcTail = Math.max(dcTail, Math.abs(hpDc[i]));
  assert.ok(dcTail < 1e-3, `DC 残留 ${dcTail}`);
  // 正常：1kHz 正弦基本原样保留（幅度偏差 < 5%）
  const tone = new Int16Array(n);
  for (let i = 0; i < n; i += 1) tone[i] = Math.round(8000 * Math.sin((2 * Math.PI * 1000 * i) / sr));
  const hpTone = highpass(tone, sr);
  let peak = 0;
  for (let i = sr * 0.1; i < n; i += 1) peak = Math.max(peak, Math.abs(hpTone[i]));
  assert.ok(Math.abs(peak - 8000 / 32768) < 0.05 * 8000 / 32768, `1kHz 幅度 ${peak}`);
  // 正常：30Hz 漂移被压到 −30dB 以下
  const hum = new Int16Array(n);
  for (let i = 0; i < n; i += 1) hum[i] = Math.round(8000 * Math.sin((2 * Math.PI * 30 * i) / sr));
  const hpHum = highpass(hum, sr);
  let humPeak = 0;
  for (let i = sr * 0.2; i < n; i += 1) humPeak = Math.max(humPeak, Math.abs(hpHum[i]));
  assert.ok(humPeak < (8000 / 32768) * 0.05, `30Hz 残留 ${humPeak}`);
  // 边界/异常：空输入、非法采样率、极短输入（不得超过原长）
  assert.equal(highpass(new Int16Array(0), sr).length, 0);
  assert.equal(highpass(tone, 0).length, n);
  assert.equal(highpass(new Int16Array(30), sr).length, 30);
});

test('§6.3 回归：巨大低频污染下仍能通过自检（真实设备场景）', () => {
  const sr = 48000;
  // 人声 + −14dBFS 直流 + 30Hz 漂移：这是实测设备的真实形态
  const polluted = withLowFreqDrift(voiceLike({ n: sr }), 6000);
  const r = runSelfCheck({ sentence: polluted, sampleRate: sr });
  assert.equal(r.passed, true, r.blockers.join('；'));
  // 高通后 3.4kHz 以上占比必须是"语音频段内"的正常量级，而不是 1e-7
  assert.ok(r.detail.narrowband.highpassShare > SELFCHECK_THRESHOLDS.NARROWBAND_MAX_HIGHPASS_RATIO * 5);
  assert.ok(r.detail.levelDb < -10, `电平应反映人声而非直流：${r.detail.levelDb}`);
});

test('§6.3 回归：只有低频嗡声（无人声）不得报蓝牙/窄带', () => {
  const sr = 48000;
  // 只有直流 + 50Hz 嗡声：旧实现会因分母被低频撑大而报"疑似 8k 蓝牙"
  const humOnly = withLowFreqDrift(new Int16Array(sr), 5000, 50, 0.1);
  const r = runSelfCheck({ sentence: humOnly, sampleRate: sr });
  assert.equal(r.passed, false);
  assert.ok(r.blockers.some((b) => /未检测到足够人声/.test(b)), r.blockers.join('；'));
  assert.ok(!r.blockers.some((b) => /蓝牙|窄带/.test(b)), r.blockers.join('；'));
});

test('§6.3 小声麦克风：电平门可由调用方按实测底噪放宽（正常/边界）', () => {
  const sr = 48000;
  // 正常语速但音量小的人声：整体 AC 电平约 −50dBFS（低于默认 −45 门）
  const quiet = voiceLike({ n: sr, amp: 350 });   // ≈ −46dBFS：低于默认 −45 门
  const r0 = runSelfCheck({ sentence: quiet, sampleRate: sr });
  assert.equal(r0.passed, false);
  assert.ok(r0.blockers.some((b) => /未检测到足够人声/.test(b)), r0.blockers.join('；'));
  // 会前检测已确认"高于底噪 10dB"→ 调用方传入实测底噪，不得再被固定阈值挡回
  const r1 = runSelfCheck({ sentence: quiet, sampleRate: sr, minLevelDb: -58 + 10 - 5 });
  assert.equal(r1.passed, true, r1.blockers.join('；'));
  // 边界：minLevelDb 高于默认值时仍以默认 −45 为下限（不放宽到危险区）
  const r2 = runSelfCheck({ sentence: quiet, sampleRate: sr, minLevelDb: -10 });
  assert.equal(r2.passed, false);
});

test('§6.3 回归：人声 + 大直流偏置仍须通过自检（Intel SST 阵列场景）', () => {
  const sr = 48000;
  const biased = withDc(voiceLike({ n: sr }), 8000);
  const r = runSelfCheck({ sentence: biased, sampleRate: sr });
  assert.equal(r.passed, true, r.blockers.join('；'));
  // 纯直流（没说话）：报"未检测到人声"，绝不报蓝牙/窄带
  const pureDc = new Int16Array(sr).fill(6000);
  const r2 = runSelfCheck({ sentence: pureDc, sampleRate: sr });
  assert.equal(r2.passed, false);
  assert.ok(r2.blockers.some((b) => /未检测到足够人声/.test(b)), r2.blockers.join('；'));
  assert.ok(!r2.blockers.some((b) => /蓝牙|窄带/.test(b)));
});

test('§6.3 extractVoiceSegment：只取能量最高的连续有声片段（正常/边界/异常）', () => {
  const sr = 48000;
  // 2.5s：前 1s 安静底噪 + 中间 0.8s 人声 + 后 0.7s 底噪
  const quiet = noise(Math.round(sr * 1.0), 150, 99);
  const voice = voiceLike({ n: Math.round(sr * 0.8), amp: 6000 });
  const tail = noise(Math.round(sr * 0.7), 150, 77);
  const mix = new Int16Array(quiet.length + voice.length + tail.length);
  mix.set(quiet, 0);
  mix.set(voice, quiet.length);
  mix.set(tail, quiet.length + voice.length);
  const picked = extractVoiceSegment(mix, sr);
  // 选中区间应落在人声段附近（±250ms 窗边界容差），且明显短于全段
  assert.ok(picked.startSample >= quiet.length - sr * 0.25);
  assert.ok(picked.startSample + picked.segment.length <= quiet.length + voice.length + sr * 0.25);
  assert.ok(picked.segment.length < mix.length * 0.6);
  assert.ok(picked.peakDb > -30);
  // 对混合段整体跑自检：必须通过（旧实现整段分析会被底噪稀释误报窄带）
  const r = runSelfCheck({ sentence: mix, sampleRate: sr });
  assert.equal(r.passed, true, r.blockers.join('；'));
  assert.ok(r.detail.voiceSegmentMs < 2500);
  // 全安静：返回整段，peakDb 很低 → 由电平门报"未检测到人声"
  const allQuiet = noise(sr, 100, 5);
  const p2 = extractVoiceSegment(allQuiet, sr);
  assert.equal(p2.segment.length, allQuiet.length);
  const r2 = runSelfCheck({ sentence: allQuiet, sampleRate: sr });
  assert.ok(r2.blockers.some((b) => /未检测到足够人声/.test(b)));
  // 边界/异常：空输入、短于一个窗
  assert.equal(extractVoiceSegment(new Int16Array(0), sr).segment.length, 0);
  const tiny = new Int16Array(100).fill(1000);
  assert.equal(extractVoiceSegment(tiny, sr).segment.length, 100);
});

test('§6.3 回归：砖墙蓝牙 + 直流偏置仍被硬拦截（去直流不放过真窄带）', () => {
  const sr = 48000;
  const bt = withDc(brickwallLowpass(voiceLike({ rolloffDbPerOct: 6, n: sr }), 3400, 0.01), 4000);
  const r = runSelfCheck({ sentence: bt, sampleRate: sr });
  assert.equal(r.passed, false);
  assert.ok(r.blockers.some((b) => /窄带/.test(b)), r.blockers.join('；'));
});

// ───────────────────────── M10 flow ─────────────────────────

const validLogin = {
  nickname: '小李',
  language: 'de',
  gender: 'female',
  ageGroup: '18-30',
  environment: 'indoor',
  environmentDetail: 'home',
  consentId: 'CNS-1',
};

test('§6.3 界面流程：登录 → 自检 → 房间 → 结算 → 完成', () => {
  const flow = new UiFlow();
  assert.equal(flow.stage, Stage.LOGIN);
  flow.login(validLogin);
  assert.equal(flow.stage, Stage.SELFCHECK);

  const r = flow.applySelfCheck({ passed: true, blockers: [], warnings: ['w'], detail: {} });
  assert.equal(r.entered, true);
  assert.equal(flow.stage, Stage.ROOM);

  flow.enterRoom({
    sessionId: 's1', speakerId: 'spk01', identity: 'u1', topic: 't', aiTopicCards: ['c'],
  });
  assert.equal(flow.room.muted, false);
  flow.setMuted(true);
  assert.equal(flow.room.muted, true);
  flow.setRtt(42);
  assert.equal(flow.room.rttMs, 42);

  flow.startSettlement();
  assert.equal(flow.stage, Stage.UPLOADING);
  flow.reportProgress(1, 2);
  assert.equal(flow.settlement.uploaded, 1);

  const fin = flow.finishUpload({ failed: [] });
  assert.equal(fin.done, true);
  assert.equal(flow.stage, Stage.DONE);
  assert.deepEqual(flow.history.map((h) => `${h.from}>${h.to}`), [
    'LOGIN>SELFCHECK', 'SELFCHECK>ROOM', 'ROOM>UPLOADING', 'UPLOADING>DONE',
  ]);
});

test('§6.3 自检不通过 → FAILED，可回登录重试', () => {
  const flow = new UiFlow();
  flow.login(validLogin);
  const r = flow.applySelfCheck({ passed: false, blockers: ['疑似 8k 蓝牙窄带'], warnings: [], detail: {} });
  assert.equal(r.entered, false);
  assert.equal(flow.stage, Stage.FAILED);
  assert.match(flow.failureReason, /蓝牙/);

  flow.retry();
  assert.equal(flow.stage, Stage.LOGIN);
  assert.equal(flow.profile, null);
  assert.equal(flow.failureReason, null);
});

test('登录校验：非法字段被拒', () => {
  const flow = new UiFlow();
  assert.throws(() => flow.login({ ...validLogin, nickname: '' }), /代号不能为空/);
  assert.throws(() => flow.login({ ...validLogin, nickname: 'x'.repeat(33) }), /32 字符/);
  assert.throws(() => flow.login({ ...validLogin, language: 'xx' }), /语种/);
  assert.throws(() => flow.login({ ...validLogin, gender: 'x' }), /性别/);
  assert.throws(() => flow.login({ ...validLogin, ageGroup: 'x' }), /年龄段/);
  assert.throws(() => flow.login({ ...validLogin, environment: 'x' }), /环境/);
  assert.equal(flow.stage, Stage.LOGIN, '校验失败不得推进阶段');
});

test('登录：代号去首尾空白', () => {
  const flow = new UiFlow();
  const p = flow.login({ ...validLogin, nickname: '  小李  ' });
  assert.equal(p.displayNickname, '小李');
});

test('非法界面迁移被拒', () => {
  const flow = new UiFlow();
  assert.throws(() => flow.enterRoom({ sessionId: 's', speakerId: 'p', identity: 'u' }), UiFlowError);
  assert.throws(() => flow.startSettlement(), UiFlowError);
  assert.throws(() => flow.retry(), UiFlowError);
  assert.throws(() => flow.applySelfCheck({ passed: true }), UiFlowError);

  flow.login(validLogin);
  assert.throws(() => flow.login(validLogin), /不可登录/);
  assert.throws(() => flow.finishUpload({ failed: [] }), /不可完成上传/);
});

test('上传有失败分片 → FAILED', () => {
  const flow = new UiFlow();
  flow.login(validLogin);
  flow.applySelfCheck({ passed: true, blockers: [], warnings: [], detail: {} });
  flow.enterRoom({ sessionId: 's1', speakerId: 'spk01', identity: 'u1' });
  flow.startSettlement();
  const r = flow.finishUpload({ failed: [{ segmentId: 1, chunkIndex: 0 }] });
  assert.equal(r.done, false);
  assert.equal(flow.stage, Stage.FAILED);
  assert.match(flow.failureReason, /1 个分片/);
});

test('§5.1 buildSpeakerMeta：不含昵称与被禁字段', () => {
  const flow = new UiFlow();
  flow.login(validLogin);
  flow.applySelfCheck({
    passed: true, blockers: [], warnings: [],
    detail: { agcLinearity: { ok: true } },
  });
  flow.enterRoom({ sessionId: 's1', speakerId: 'spk01', identity: 'u1' });

  const meta = flow.buildSpeakerMeta({
    joinedAtMonoMs: 0,
    leftAtMonoMs: 1000,
    recordingSegments: [{ segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 48000 }],
    rttMedianMs: 42,
    rttP95Ms: 68,
  });

  assert.equal(meta.speaker_id, 'spk01');
  assert.equal(meta.identity, 'u1');
  assert.equal(meta.gender, 'female');
  assert.equal(meta.age_group, '18-30');
  assert.equal(meta.selfcheck_agc_linearity_ok, true);
  assert.equal(meta.joined_at_mono_ms, 0);
  assert.equal(meta.recording_segments.length, 1);

  // 昵称只在 profile 里，不进上报数据
  assert.equal(flow.profile.displayNickname, '小李');
  assert.equal('nickname' in meta, false);
  assert.equal('displayNickname' in meta, false);
  assert.equal(UiFlow.containsForbiddenFields(meta), false);
  for (const f of IDENTITY_FORBIDDEN_FIELDS) {
    assert.equal(f in meta, false, `不得含身份字段 ${f}`);
  }
  // 标签字段是 §2.2 明确要求的，不算身份信息
  assert.equal(meta.gender, 'female');
  assert.equal(meta.age_group, '18-30');
});

test('buildSpeakerMeta：未登录或未进房时拒绝', () => {
  const flow = new UiFlow();
  assert.throws(() => flow.buildSpeakerMeta({ joinedAtMonoMs: 0 }), /尚未登录或进房/);
  flow.login(validLogin);
  flow.applySelfCheck({ passed: true, blockers: [], warnings: [], detail: {} });
  assert.throws(() => flow.buildSpeakerMeta({ joinedAtMonoMs: 0 }), /尚未登录或进房/);
});

test('containsForbiddenFields 能识别身份被禁字段，但不误判标签字段', () => {
  assert.equal(UiFlow.containsForbiddenFields({ nickname: 'x' }), true);
  assert.equal(UiFlow.containsForbiddenFields({ speaker_name: 'x' }), true);
  assert.equal(UiFlow.containsForbiddenFields({ real_name: 'x' }), true);
  assert.equal(UiFlow.containsForbiddenFields({ identity: 'u1' }), false);
  // gender / age_group 是 §2.2 要求的标签字段，不得被误判为身份泄漏
  assert.equal(UiFlow.containsForbiddenFields({ gender: 'female', age_group: '18-30' }), false);
  assert.ok(IDENTITY_FORBIDDEN_FIELDS.includes('nickname'));
  assert.equal(IDENTITY_FORBIDDEN_FIELDS.includes('gender'), false);
});

test('白名单取值来自契约允许的枚举', () => {
  assert.ok(LANGUAGES.includes('de'));
  assert.ok(GENDERS.includes('female'));
  assert.ok(AGE_GROUPS.includes('18-30'));
  assert.ok(ENVIRONMENTS.includes('indoor'));
  // 与 manifest 禁止字段不冲突：gender/age_group 是标签而非身份信息
  assert.ok(NAMING.FORBIDDEN_FIELDS.includes('nickname'));
  assert.ok(NAMING.FORBIDDEN_FIELDS.includes('real_name'));
});

test('§3.2 闭麦封口：段尾收敛到实际写入末端（在途音频丢弃不得虚报区间）', async () => {
  /** @type {any[]} */
  const boundaries = [];
  const rig = captureRig({ onBoundary: (b) => boundaries.push(b) });
  await rig.engine.start();
  for (let i = 0; i < 10; i += 1) rig.emitQuantum(i * QUANTUM, 1000);

  rig.engine.setMuted(true);                 // 主线程立刻停写（fail-safe）
  // worklet 尚未处理 SET_MUTED：这些在途量子仍是真实音频，但已被丢弃
  for (let i = 10; i < 15; i += 1) rig.emitQuantum(i * QUANTUM, 1000);
  rig.emitBoundary(true, 15 * QUANTUM);      // 权威边界晚于实际写入末端

  const written = rig.samples.reduce((a, x) => a + x.s.length, 0);
  assert.equal(written, 10 * QUANTUM);
  assert.equal(rig.segEnds.length, 1);
  assert.equal(rig.segEnds[0].audioSampleIndexEnd, written,
    '段尾必须等于实际写入末端，否则分片长度永远追不上段长（尾块永不齐备）');
  assert.ok(rig.segEnds[0].audioSampleIndexEnd < 15 * QUANTUM,
    '不得把晚于数据的权威边界写成段尾');
  // mute_events 仍取 worklet 权威边界（app 层从 onBoundary 取）
  assert.equal(boundaries.at(-1).sampleIndex, 15 * QUANTUM);
});

test('§3.2 闭麦→开麦→再录：分段声明区间之和严格等于写入采样数（I4/I5 前提）', async () => {
  const rig = captureRig();
  await rig.engine.start();
  for (let i = 0; i < 20; i += 1) rig.emitQuantum(i * QUANTUM, 1000);
  rig.engine.setMuted(true);
  for (let i = 20; i < 25; i += 1) rig.emitQuantum(i * QUANTUM, 1000);  // 在途：丢弃
  rig.emitBoundary(true, 25 * QUANTUM);
  for (let i = 25; i < 28; i += 1) rig.emitQuantum(i * QUANTUM, 0);      // 闭麦静音帧
  rig.clock.now += MUTE.DEBOUNCE_MS;
  rig.engine.setMuted(false);
  rig.emitBoundary(false, 28 * QUANTUM);
  for (let i = 28; i < 40; i += 1) rig.emitQuantum(i * QUANTUM, 1000);
  await rig.engine.stop();

  const segs = rig.engine.segments;
  assert.equal(segs.length, 2);
  assert.deepEqual(
    segs.map((s) => [s.audioSampleIndexStart, s.audioSampleIndexEnd]),
    [[0, 20 * QUANTUM], [28 * QUANTUM, 40 * QUANTUM]],
  );
  const written = rig.samples.reduce((a, x) => a + x.s.length, 0);
  const declared = segs.reduce((a, s) => a + (s.audioSampleIndexEnd - s.audioSampleIndexStart), 0);
  assert.equal(declared, written, '分段总长必须等于写入采样数（流水线 I4）');

  // 段内采样索引连续且首尾对齐段边界（I5：分片首索引必须首尾相接）
  for (const seg of segs) {
    const idx = rig.samples
      .filter((x) => x.i >= seg.audioSampleIndexStart && x.i < seg.audioSampleIndexEnd)
      .map((x) => x.i);
    assert.equal(idx[0], seg.audioSampleIndexStart, '段首对齐');
    for (let k = 1; k < idx.length; k += 1) {
      assert.equal(idx[k], idx[k - 1] + QUANTUM, '段内索引连续');
    }
    assert.equal(idx.at(-1) + QUANTUM, seg.audioSampleIndexEnd, '段尾对齐');
  }
});

// ── openMicStream：exact 打开所选设备；设备不存在才回退（回归：ideal 被 Chrome 换成 ToDesk 虚拟声卡） ──

function fakeDevices(present, failName = 'OverconstrainedError') {
  const calls = [];
  return {
    calls,
    getUserMedia: async ({ audio }) => {
      const want = audio.deviceId?.exact ?? null;
      calls.push(want);
      if (want !== null && !present.includes(want)) {
        throw Object.assign(new Error('no device'), { name: failName });
      }
      return { opened: want ?? 'browser-choice' };
    },
  };
}

test('openMicStream：所选设备存在 → 以 exact 打开该设备，不再尝试其他', async () => {
  const md = fakeDevices(['mic-real', 'default']);
  const s = await openMicStream(md, 'mic-real');
  assert.equal(s.opened, 'mic-real');
  assert.deepEqual(md.calls, ['mic-real']);
});

test('openMicStream：所选设备被拔出 → 回退系统默认 default', async () => {
  const md = fakeDevices(['default']);
  const s = await openMicStream(md, 'mic-gone');
  assert.equal(s.opened, 'default');
  assert.deepEqual(md.calls, ['mic-gone', 'default']);
});

test('openMicStream：无 default（Firefox/Safari）→ 最后不带 deviceId 打开', async () => {
  const md = fakeDevices([], 'NotFoundError');
  const s = await openMicStream(md, 'mic-gone');
  assert.equal(s.opened, 'browser-choice');
  assert.deepEqual(md.calls, ['mic-gone', 'default', null]);
});

test('openMicStream：权限被拒不回退，原样抛出', async () => {
  const md = {
    calls: 0,
    getUserMedia: async () => { md.calls += 1; throw Object.assign(new Error('denied'), { name: 'NotAllowedError' }); },
  };
  await assert.rejects(openMicStream(md, 'mic-real'), { name: 'NotAllowedError' });
  assert.equal(md.calls, 1);
});

test('openMicStream：约束保持契约（回声消除开、其余处理关）', async () => {
  let got;
  await openMicStream({ getUserMedia: async ({ audio }) => { got = audio; return {}; } }, 'mic-1');
  assert.equal(got.echoCancellation, true);
  assert.equal(got.noiseSuppression, false);
  assert.equal(got.autoGainControl, false);
  assert.equal(got.voiceIsolation, false);
  assert.deepEqual(got.deviceId, { exact: 'mic-1' });
});

// ── 页面加载：index.html 的 modulepreload 清单必须覆盖 app.js 的全部静态依赖 ──
test('index.html modulepreload 清单是最新的（新增/删除模块后须重跑 scripts/gen-modulepreload.mjs）', async () => {
  const { isUpToDate, moduleGraph } = await import('../../scripts/gen-modulepreload.mjs');
  assert.ok(moduleGraph().includes('/contracts/index.js'));
  assert.ok(isUpToDate(), '请运行 node scripts/gen-modulepreload.mjs');
});

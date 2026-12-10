/**
 * M10 设备自测（devicetest.js）单测。
 *
 * 覆盖：电平计算（正常/边界/异常）、测试音合成、设备表整理、
 * 音量钳制、设备约束叠加。界面接线部分（DOM/WebAudio）由实机联调覆盖。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  METER_SEGMENTS, METER_MIN_DB,
  rmsLevel, rmsToDbfs, dbToSegments,
  makeSpeakerTestTone, organizeDevices, clampVolume, micConstraintsWithDevice,
  MIC_VOICE_THRESHOLD_DB, MIC_VOICE_MARGIN_DB, micSignalState,
  estimateNoiseFloor, rollingNoiseFloor, trimLevelHistory, envelopeDb,
  MIC_ENVELOPE_RELEASE_DB_PER_S, voiceBandRms, acRmsLevel, MIC_NOISE_WINDOW_MS,
  MIC_VOICE_BAND_HZ, isVirtualAudioDevice, prejoinGate,
  zeroCrossRate, voiceLikeLevelDb, MIC_VOICE_ZCR_MIN,
  SPEECH_INDICATOR_DB, SPEECH_INDICATOR_RELEASE_MS,
} from '../../src/client/ui/devicetest.js';
import { CAPTURE_CONSTRAINTS } from '../../src/client/capture/capture.js';

// ───────────────── 电平计算 ─────────────────

test('rmsLevel：满幅正弦 RMS ≈ 0.707（正常）', () => {
  const n = 4800;
  const x = new Int16Array(n);
  for (let i = 0; i < n; i += 1) x[i] = Math.round(32767 * Math.sin((2 * Math.PI * 100 * i) / 48000));
  const rms = rmsLevel(x);
  assert.ok(Math.abs(rms - Math.SQRT1_2) < 0.01, `rms=${rms}`);
});

test('rmsLevel：静音为 0；空数组为 0（边界）', () => {
  assert.equal(rmsLevel(new Int16Array(960)), 0);
  assert.equal(rmsLevel(new Int16Array(0)), 0);
  assert.equal(rmsLevel(null), 0);
});

test('rmsLevel：Float32 域满幅方波 RMS = 1（正常）', () => {
  const x = new Float32Array(480).fill(1);
  assert.equal(rmsLevel(x, true), 1);
});

test('rmsToDbfs：0 → 量程底；1 → 0dB；0.1 → −20dB（正常/边界）', () => {
  assert.equal(rmsToDbfs(0), METER_MIN_DB);
  assert.equal(rmsToDbfs(-1), METER_MIN_DB);       // 异常输入不产生 NaN
  assert.equal(rmsToDbfs(1), 0);
  assert.ok(Math.abs(rmsToDbfs(0.1) - -20) < 1e-9);
  assert.equal(rmsToDbfs(1e-9), METER_MIN_DB);      // 超小值钳到量程底
});

test('dbToSegments：端点与中点映射（边界）', () => {
  assert.equal(dbToSegments(METER_MIN_DB), 0);
  assert.equal(dbToSegments(0), METER_SEGMENTS);
  assert.equal(dbToSegments(-30), METER_SEGMENTS / 2);
  assert.equal(dbToSegments(-100), 0);              // 超量程钳制
  assert.equal(dbToSegments(6), METER_SEGMENTS);
});

// ───────────────── 测试音合成 ─────────────────

test('makeSpeakerTestTone：结构 = 2×(哔+停)，峰值/淡入淡出正确（正常）', () => {
  const sr = 48000;
  const tone = makeSpeakerTestTone(sr, { beepMs: 350, gapMs: 250, peak: 0.5 });
  assert.equal(tone.length, 2 * (16800 + 12000));
  let peak = 0;
  for (const v of tone) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak <= 0.5 + 1e-6 && peak > 0.49, `peak=${peak}`);
  // 首尾采样淡入淡出为 0（防爆音）
  assert.equal(tone[0], 0);
  assert.ok(Math.abs(tone[16800 - 1]) < 0.01);
  // 停顿区全零
  assert.ok(tone.subarray(16800, 28800).every((v) => v === 0));
  // 第二声哔非零
  assert.ok(tone.subarray(28800, 45600).some((v) => v !== 0));
});

test('makeSpeakerTestTone：非法参数抛错（异常）', () => {
  assert.throws(() => makeSpeakerTestTone(0), /sampleRate/);
  assert.throws(() => makeSpeakerTestTone(48000, { peak: 0 }), /peak/);
  assert.throws(() => makeSpeakerTestTone(48000, { peak: 1.5 }), /peak/);
});

// ───────────────── 设备表整理 ─────────────────

test('organizeDevices：分类 / 过滤空 id / label 兜底（正常+边界）', () => {
  const { inputs, outputs } = organizeDevices([
    { deviceId: 'mic1', kind: 'audioinput', label: '外部麦克风' },
    { deviceId: 'mic2', kind: 'audioinput', label: '' },
    { deviceId: '', kind: 'audioinput', label: '未授权占位' },
    { deviceId: 'spk1', kind: 'audiooutput', label: 'Realtek 扬声器' },
    { deviceId: 'cam1', kind: 'videoinput', label: '摄像头' },
  ]);
  assert.equal(inputs.length, 2);
  assert.equal(outputs.length, 1);
  assert.equal(inputs[0].label, '外部麦克风');
  assert.equal(inputs[1].label, '麦克风 2');
  assert.equal(outputs[0].label, 'Realtek 扬声器');
  assert.equal(inputs[0].virtual, false);
  assert.equal(inputs[1].virtual, false);
});

test('organizeDevices：虚拟声卡打标（ToDesk 等），真实设备不受影响', () => {
  const { inputs } = organizeDevices([
    { deviceId: 'v1', kind: 'audioinput', label: '麦克风 (ToDesk Virtual Audio)' },
    { deviceId: 'r1', kind: 'audioinput', label: '麦克风 (Realtek Audio)' },
  ]);
  assert.equal(inputs[0].virtual, true);
  assert.equal(inputs[1].virtual, false);
});

test('organizeDevices：空/异常输入返回空表（异常）', () => {
  assert.deepEqual(organizeDevices([]), { inputs: [], outputs: [] });
  assert.deepEqual(organizeDevices(null), { inputs: [], outputs: [] });
  assert.deepEqual(organizeDevices([null, {}]), { inputs: [], outputs: [] });
});

// ───────────────── 音量与约束 ─────────────────

test('clampVolume：钳制与非法回退（正常/边界/异常）', () => {
  assert.equal(clampVolume(0.3), 0.3);
  assert.equal(clampVolume(0), 0);
  assert.equal(clampVolume(1), 1);
  assert.equal(clampVolume(-2), 0);
  assert.equal(clampVolume(5), 1);
  assert.equal(clampVolume('abc'), 1);
  assert.equal(clampVolume(NaN, 0.5), 0.5);
});

test('micConstraintsWithDevice：叠加 ideal deviceId 且四项处理保持全关（方案 §5.3）', () => {
  const c = micConstraintsWithDevice(CAPTURE_CONSTRAINTS, 'mic1');
  assert.deepEqual(c.audio.deviceId, { ideal: 'mic1' });
  assert.equal(c.audio.echoCancellation, false);
  assert.equal(c.audio.noiseSuppression, false);
  assert.equal(c.audio.autoGainControl, false);
  assert.equal(c.audio.voiceIsolation, false);
  // 不传 deviceId：与契约约束一致，无 deviceId 键
  const d = micConstraintsWithDevice(CAPTURE_CONSTRAINTS, null);
  assert.ok(!('deviceId' in d.audio));
  // 不修改原对象
  assert.ok(!('deviceId' in CAPTURE_CONSTRAINTS));
});

// ───────────────── 实时麦克风状态与入会门控 ─────────────────

test('micSignalState：实时三态（正常/边界/异常）', () => {
  const floor = -55;   // 安静室内底噪
  assert.equal(micSignalState(-20, true, floor), 'live');     // 正常说话
  assert.equal(micSignalState(-55, true, floor), 'silent');   // 底噪不算有声
  assert.equal(micSignalState(-20, false, floor), 'idle');    // 未检测
  // 绝对阈值边界（用更低的底噪隔离出绝对阈值这一道闸）
  assert.equal(micSignalState(MIC_VOICE_THRESHOLD_DB, true, -90), 'silent');
  assert.equal(micSignalState(MIC_VOICE_THRESHOLD_DB + 0.1, true, -90), 'live');
  assert.equal(micSignalState(-Infinity, true, floor), 'silent');   // 异常输入不产生误判
  assert.equal(micSignalState(NaN, true, floor), 'silent');
});

test('micSignalState：相对底噪闸——恒定底噪/虚拟设备信号不得常亮（回归）', () => {
  // ToDesk 虚拟声卡：无人说话也输出约 −40dBFS 恒定信号。
  // 旧逻辑（仅绝对阈值 −45）会判 live → 等级条常亮；新逻辑必须 silent。
  const floor = -40;
  assert.equal(micSignalState(-40, true, floor), 'silent');
  assert.equal(micSignalState(-38, true, floor), 'silent');   // 高出底噪 2dB 仍不算人声
  assert.equal(micSignalState(floor + MIC_VOICE_MARGIN_DB, true, floor), 'silent');  // 边界：须严格大于
  assert.equal(micSignalState(floor + MIC_VOICE_MARGIN_DB + 0.1, true, floor), 'live');
  // 真实说话（−20）显著高于底噪 → live
  assert.equal(micSignalState(-20, true, floor), 'live');
  // 标定未完成（null）期间一律 silent：宁可不亮，不可假亮
  assert.equal(micSignalState(-10, true, null), 'silent');
  assert.equal(micSignalState(-10, true, NaN), 'silent');
});

test('estimateNoiseFloor：10 分位稳健估计（正常/边界/异常）', () => {
  // 30 帧底噪 −55 + 5 帧说话 −20 → 底噪应仍为 −55（不被说话拉高）
  const levels = [...Array(30).fill(-55), ...Array(5).fill(-20)];
  assert.equal(estimateNoiseFloor(levels), -55);
  // 全恒定（虚拟设备）→ 底噪即该恒定值
  assert.equal(estimateNoiseFloor(Array(20).fill(-40)), -40);
  // 样本不足 / 非法 → null
  assert.equal(estimateNoiseFloor([-55, -54]), null);
  assert.equal(estimateNoiseFloor([]), null);
  assert.equal(estimateNoiseFloor(null), null);
  assert.equal(estimateNoiseFloor([NaN, Infinity, -55]), null);
});

// ───────────────── §6.3 电平口径：去直流 + 人声频带（回归：没说话也常亮） ─────────────────

/** 生成 Float32 帧：直流偏置 + 可选正弦。 */
function frameWithDc(n, dc, { freq = 0, amp = 0, sr = 48000 } = {}) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    x[i] = dc + (freq > 0 ? amp * Math.sin((2 * Math.PI * freq * i) / sr) : 0);
  }
  return x;
}

test('§6.3 acRmsLevel：纯直流帧电平归零（回归：Intel SST 直流偏置常亮）', () => {
  // 0.1 满幅直流 ≈ −20dBFS：旧 RMS 口径会点亮 7 格等级条
  const dc = frameWithDc(1024, 0.1);
  assert.ok(rmsLevel(dc, true) > 0.09, '旧口径确实被直流抬高');
  assert.ok(acRmsLevel(dc, true) < 1e-6, '去直流后必须归零');
  // 直流 + 真实正弦：只保留交流分量
  const mixed = frameWithDc(1024, 0.2, { freq: 1000, amp: 0.1 });
  assert.ok(Math.abs(acRmsLevel(mixed, true) - 0.1 * Math.SQRT1_2) < 0.01);
  // 边界/异常：空帧、null、全零
  assert.equal(acRmsLevel(new Float32Array(0), true), 0);
  assert.equal(acRmsLevel(null, true), 0);
  assert.equal(acRmsLevel(new Float32Array(512), true), 0);
});

test('§6.3 voiceBandRms：带内正弦 ≈ 时域 RMS，直流/工频/超声不计入（正常/边界/异常）', () => {
  const sr = 48000;
  const n = 1024;
  // 1kHz 正弦 amp=0.2：带内 RMS 应 ≈ 0.2/√2（Hann 补偿后同口径）
  const voice = frameWithDc(n, 0, { freq: 1000, amp: 0.2, sr });
  const vb = voiceBandRms(voice, sr, true);
  assert.ok(Math.abs(vb - 0.2 * Math.SQRT1_2) < 0.02, `vb=${vb}`);
  // 同幅值叠加 0.3 直流：结果几乎不变（直流被排除）
  const withDc = frameWithDc(n, 0.3, { freq: 1000, amp: 0.2, sr });
  assert.ok(Math.abs(voiceBandRms(withDc, sr, true) - vb) < 0.02);
  // 50Hz 工频嗡声（带外）：即使幅值很大也不计入
  const hum = frameWithDc(n, 0, { freq: 50, amp: 0.5, sr });
  assert.ok(voiceBandRms(hum, sr, true) < 0.02, '50Hz 嗡声不得点亮等级条');
  // 10kHz 超声（带外）
  const ultra = frameWithDc(n, 0, { freq: 10000, amp: 0.5, sr });
  assert.ok(voiceBandRms(ultra, sr, true) < 0.02);
  // 边界/异常：空帧、非法采样率、null
  assert.equal(voiceBandRms(new Float32Array(0), sr, true), 0);
  assert.equal(voiceBandRms(voice, 0, true), 0);
  assert.equal(voiceBandRms(null, sr, true), 0);
  // Int16 域同口径
  const i16 = Int16Array.from(voice, (v) => Math.round(v * 32768));
  assert.ok(Math.abs(voiceBandRms(i16, sr, false) - vb) < 0.02);
  assert.deepEqual([...MIC_VOICE_BAND_HZ], [100, 4000]);
});

test('§6.3 envelopeDb：快攻慢放，填平音节间谷（正常/边界/异常）', () => {
  // 快攻：瞬间跟上更高的电平
  assert.equal(envelopeDb(-60, -20, 21), -20);
  // 慢放：低于上一包络时按 release 速率回落（40dB/s × 21ms ≈ 0.84dB）
  assert.ok(Math.abs(envelopeDb(-20, -60, 21) - (-20.84)) < 0.01);
  // 50ms 的音节谷只回落约 2dB，不打断"持续 150ms"判定
  assert.ok(envelopeDb(-25, -60, 50) > -28);
  // 边界/异常：首发直接取当前值；非法输入保持原值；dt≤0 取较大者
  assert.equal(envelopeDb(-Infinity, -30, 16), -30);
  assert.equal(envelopeDb(-30, NaN, 16), -30);
  assert.equal(envelopeDb(-30, -50, 0), -30);
  assert.equal(MIC_ENVELOPE_RELEASE_DB_PER_S, 40);
});

test('§6.3 rollingNoiseFloor：滑窗低分位底噪（正常/边界/异常）', () => {
  // 3s 窗口：90% 底噪 −58 + 10% 说话 −30 → 底噪仍是 −58（话音不被吸收）
  const now = 10000;
  const hist = [];
  for (let i = 0; i < 100; i += 1) hist.push({ t: now - 3000 + i * 30, db: i % 10 === 0 ? -30 : -58 });
  assert.equal(rollingNoiseFloor(hist, now), -58);
  // 小声说话（−46，仅高出底噪 10dB 但低于旧绝对阈值 −35）也必须能触发
  assert.equal(micSignalState(-46, true, -58), 'live');
  // 边界：恰好高出 10dB（等号）不算
  assert.equal(micSignalState(-48, true, -58), 'silent');
  // 恒定信号：永远等于自身 → 永远 silent（回归：虚拟声卡/嗡声）
  const flat = Array.from({ length: 100 }, (_, i) => ({ t: now - 3000 + i * 30, db: -40 }));
  assert.equal(rollingNoiseFloor(flat, now), -40);
  assert.equal(micSignalState(-40, true, -40), 'silent');
  // 环境变吵：窗口内只剩新电平 → 底噪跟随（3s 自适应）
  const louder = Array.from({ length: 100 }, (_, i) => ({ t: now - 2000 + i * 20, db: -50 }));
  assert.equal(rollingNoiseFloor(louder, now), -50);
  // 边界/异常：窗口外旧帧不计入；空/非法输入 → null
  assert.equal(rollingNoiseFloor([{ t: 0, db: -70 }], now), null);
  assert.equal(rollingNoiseFloor([], now), null);
  assert.equal(rollingNoiseFloor(null, now), null);
  assert.equal(rollingNoiseFloor(hist, NaN), null);
  // trimLevelHistory：丢弃滑窗外的旧帧，保留窗内
  const h2 = [{ t: 1000, db: -58 }, { t: 9000, db: -40 }, { t: 9500, db: -40 }];
  trimLevelHistory(h2, 10000, MIC_NOISE_WINDOW_MS);
  assert.deepEqual(h2.map((h) => h.t), [9000, 9500]);
  assert.deepEqual(trimLevelHistory([], 10000), []);
});

test('isVirtualAudioDevice：虚拟声卡识别（正常/边界/异常）', () => {
  for (const label of [
    '麦克风 (ToDesk Virtual Audio)',
    'CABLE Input (VB-Audio Virtual Cable)',
    'VoiceMeeter Output',
    'BlackHole 2ch',
    '立体声混音 (Realtek)',
    'What U Hear',
  ]) {
    assert.equal(isVirtualAudioDevice(label), true, label);
  }
  for (const label of [
    '麦克风 (Realtek High Definition Audio)',
    '外部麦克风',
    'Microphone (USB Audio Device)',
    'AirPods Pro',   // 蓝牙由频谱自检拦截，不属于虚拟声卡
  ]) {
    assert.equal(isVirtualAudioDevice(label), false, label);
  }
  assert.equal(isVirtualAudioDevice(''), false);
  assert.equal(isVirtualAudioDevice(null), false);
  assert.equal(isVirtualAudioDevice(undefined), false);
});

test('prejoinGate：收到声音 + 扬声器确认即放行（正常）', () => {
  const g = prejoinGate({ heardVoice: true, speakerConfirmed: true });
  assert.equal(g.ok, true);
  assert.deepEqual(g.reasons, []);
  // 用户决策：不再判蓝牙/窄带——即使调用方误传旧字段也不影响结果
  assert.equal(prejoinGate({ heardVoice: true, speakerConfirmed: true, selfcheckPassed: false }).ok, true);
});

test('prejoinGate：缺任一项 → 拒绝并给出可操作提示（边界/异常）', () => {
  // 麦克风无声
  let g = prejoinGate({ heardVoice: false, speakerConfirmed: true });
  assert.equal(g.ok, false);
  assert.equal(g.reasons.length, 1);
  assert.match(g.reasons[0], /麦克风/);
  // 收到声音就一定放行（不再看宽带/窄带结论）
  g = prejoinGate({ heardVoice: true, speakerConfirmed: true });
  assert.equal(g.ok, true);
  // 扬声器未确认
  g = prejoinGate({ heardVoice: true, speakerConfirmed: false });
  assert.equal(g.ok, false);
  assert.match(g.reasons[0], /扬声器/);
  // 全缺 → 两条原因（麦克风一条 + 扬声器一条）
  g = prejoinGate({ heardVoice: false, selfcheckPassed: false, speakerConfirmed: false });
  assert.equal(g.ok, false);
  assert.equal(g.reasons.length, 2);
});

// ───────────────── 过零率闸：防"无输入设备也亮格"（回归） ─────────────────
//
// 事故现场：用户选中的麦克风其实没有输入信号，设备只输出一个 12Hz、
// 幅度 −18dBFS 的低频大摆动。带内能量口径被窗函数泄漏骗过（−53dBFS），
// 越过 −58dBFS 门限后等级条点亮 1 格，用户据此误判"该设备能用"。

/** 合成低频大摆动：模拟没有输入信号的设备（12Hz、−18dBFS）。 */
function makeLowFreqSwing(n = 48000, hz = 12, amp = 0.33, sr = 48000) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) x[i] = amp * Math.sin((2 * Math.PI * hz * i) / sr);
  return x;
}

/** 合成类语音信号：基频 + 两次谐波（带内能量集中在 300–1500Hz）。 */
function makeVoiced(n = 1024, amp = 0.08, sr = 48000) {
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const t = (2 * Math.PI * i) / sr;
    x[i] = amp * (Math.sin(300 * t) + 0.5 * Math.sin(900 * t) + 0.3 * Math.sin(1500 * t));
  }
  return x;
}

test('zeroCrossRate：纯直流 → 0（异常）', () => {
  const dc = new Float32Array(48000).fill(0.33);
  assert.equal(zeroCrossRate(dc, 48000, true), 0);
});

test('zeroCrossRate：12Hz 大摆动 ≈ 24 次/秒（回归：无输入设备）', () => {
  const rate = zeroCrossRate(makeLowFreqSwing(), 48000, true);
  assert.ok(rate >= 20 && rate <= 30, `rate=${rate}`);
  assert.ok(rate < MIC_VOICE_ZCR_MIN, '低频摆动必须低于语音闸门');
});

test('zeroCrossRate：1kHz 正弦 ≈ 2000 次/秒（正常）', () => {
  const n = 48000;
  const x = new Float32Array(n);
  for (let i = 0; i < n; i += 1) x[i] = 0.3 * Math.sin((2 * Math.PI * 1000 * i) / n);
  const rate = zeroCrossRate(x, 48000, true);
  assert.ok(Math.abs(rate - 2000) < 60, `rate=${rate}`);
  assert.ok(rate > MIC_VOICE_ZCR_MIN);
});

test('zeroCrossRate：静音/空数组/非法采样率 → 0（边界）', () => {
  assert.equal(zeroCrossRate(new Float32Array(1024), 48000, true), 0);
  assert.equal(zeroCrossRate(new Float32Array(0), 48000, true), 0);
  assert.equal(zeroCrossRate(null, 48000, true), 0);
  assert.equal(zeroCrossRate(makeVoiced(), 0, true), 0);
});

test('voiceLikeLevelDb：无输入设备的 12Hz 摆动 → 量程底、0 格（回归 bug 已修）', () => {
  const db = voiceLikeLevelDb(makeLowFreqSwing(1024), 48000, true);
  assert.equal(db, METER_MIN_DB);
  assert.equal(dbToSegments(db), 0, '等级条必须一格都不亮');
  // 对照：这个信号的带内能量本身确实能越过 −58dBFS 门限（旧判据会误亮）
  assert.ok(rmsToDbfs(voiceBandRms(makeLowFreqSwing(1024), 48000, true)) > MIC_VOICE_THRESHOLD_DB);
});

test('voiceLikeLevelDb：类语音信号 → 正常电平且点亮等级条（正常）', () => {
  const db = voiceLikeLevelDb(makeVoiced(), 48000, true);
  assert.ok(db > MIC_VOICE_THRESHOLD_DB, `db=${db}`);
  assert.ok(dbToSegments(db) > 0, '等级条应点亮');
});

test('voiceLikeLevelDb：语音叠加大幅低频摆动 → 仍判为有声（边界）', () => {
  const n = 1024;
  const swing = makeLowFreqSwing(n);
  const voice = makeVoiced(n, 0.06);
  const mixed = new Float32Array(n);
  for (let i = 0; i < n; i += 1) mixed[i] = swing[i] + voice[i];
  const db = voiceLikeLevelDb(mixed, 48000, true);
  assert.ok(db > MIC_VOICE_THRESHOLD_DB, `db=${db}`);

  // 反向：同一条流里低频摆动占绝对主导时，语音不该被"摆动"顶成有声
  const mostlySwing = new Float32Array(n);
  for (let i = 0; i < n; i += 1) mostlySwing[i] = swing[i] + voice[i] * 0.01;
  assert.equal(voiceLikeLevelDb(mostlySwing, 48000, true), METER_MIN_DB);
});

test('会中说话指示常量：门限高于入会门限、保持时长合理（边界）', () => {
  assert.ok(SPEECH_INDICATOR_DB > MIC_VOICE_THRESHOLD_DB,
    '指示器门限必须比入会门限高，底噪不该点亮它');
  assert.ok(SPEECH_INDICATOR_DB <= -30, '又不能高到小声说话点不亮');
  assert.ok(SPEECH_INDICATOR_RELEASE_MS >= 100 && SPEECH_INDICATOR_RELEASE_MS <= 1000);
});

/**
 * 契约层测试。
 * 目标：① 常量自检通过；② 关键取值与方案 v3.0 条款一致；③ 与 Python 端取值一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  CONSTANTS, A, CHUNK, SESSION, MUTE, CAPTURE, RECORDER, ALIGN, HEAL, RESAMPLE, MIX, QC,
  targetSamples, refSamples, maskLength, assertConstantsConsistent,
} from '../../contracts/index.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

test('§2.1 常量自检通过（防止契约被误改）', () => {
  assert.equal(assertConstantsConsistent(), true);
});

test('§3.1 时间轴常量：90 分钟硬上限（v3.2）、15+2 名额', () => {
  assert.equal(SESSION.MAX_SEC, 5400, 'v3.2 单场硬上限 90 分钟');
  assert.equal(SESSION.MAX_PARTICIPANTS, 17, '15 真人 + 1 Leader + 1 Standby');
  assert.equal(SESSION.MAX_SPEAKERS, 15);
  assert.equal(SESSION.ALL_LEFT_GRACE_MS, 10000, '全员离开 10s 宽限');
});

test('采集处理：回声消除开启（外放可用），降噪/自动增益/语音隔离关闭', () => {
  assert.equal(CAPTURE.ECHO_CANCELLATION, true);
  assert.equal(CAPTURE.NOISE_SUPPRESSION, false);
  assert.equal(CAPTURE.AUTO_GAIN_CONTROL, false);
  assert.equal(CAPTURE.VOICE_ISOLATION, false, 'v2.0 评审 P1 高危项');
  assert.equal(CAPTURE.SAMPLE_RATE, 48000);
  assert.equal(CAPTURE.CHANNEL_COUNT, 1);
});

test('§3.2 闭麦语义：stopMicTrackOnMute 必须为 false', () => {
  assert.equal(MUTE.STOP_MIC_TRACK_ON_MUTE, false, 'v2.1 评审 H1 高危项');
  assert.equal(MUTE.DEBOUNCE_MS, 500, '首击立即生效 + 500ms 冷却');
  assert.equal(MUTE.BOUNDARY_EXCLUSION_MS, 200, '开关麦边界 ±200ms 禁区');
});

test('§3.3.2 loss_mask 四态取值', () => {
  assert.equal(RECORDER.MASK_OK, 0);
  assert.equal(RECORDER.MASK_LOSS, 1);
  assert.equal(RECORDER.MASK_PLC, 2);
  assert.equal(RECORDER.MASK_RECORDER_GAP, 3, 'v2.2 评审 L-b');
  assert.equal(RECORDER.STANDBY_MODE, 'cold', 'v2.1 评审 M6：冷备');
  assert.equal(RECORDER.IDENTITY_PREFIX, '__recorder__');
});

test('§3.4.2 热备双门槛严格大于告警门槛', () => {
  assert.equal(HEAL.WARN_RATIO, 0.15);
  assert.equal(HEAL.WARN_SEC, 30);
  assert.equal(HEAL.BLOCK_RATIO, 0.30);
  assert.equal(HEAL.BLOCK_SEC, 60);
  assert.equal(HEAL.BLOCK_ABS_SEC, 300);
  assert.ok(HEAL.BLOCK_RATIO > HEAL.WARN_RATIO);
  assert.ok(HEAL.BLOCK_SEC > HEAL.WARN_SEC);
});

test('§3.5 实时链路抽取：截止频率必须低于 16k 链路的 8kHz 奈奎斯特', () => {
  assert.equal(RESAMPLE.CUTOFF_HZ, 7400);
  assert.ok(RESAMPLE.CUTOFF_HZ < A.LIVE_SAMPLE_RATE / 2);
  assert.equal(RESAMPLE.STOPBAND_DB, 80);
});

test('§6.2 混音目标峰值 −0.5dBFS', () => {
  assert.equal(MIX.TARGET_PEAK, 0.944);
  assert.ok(Math.abs(20 * Math.log10(MIX.TARGET_PEAK) - MIX.TARGET_PEAK_DBFS) < 0.01);
});

test('§4.2 对齐精度门禁', () => {
  assert.equal(ALIGN.RESIDUAL_MS, 5);
  assert.equal(ALIGN.P95_MS, 10);
  assert.equal(ALIGN.MIN_WINDOWS_HIGH, 3);
});

test('§4.3 串音门禁 −25dB', () => {
  assert.equal(QC.CROSSTALK_LIMIT_DB, -25);
  assert.equal(QC.SUSPECTED_PROCESSING_CALIBRATED, false, '阈值未标定前只告警不重录');
});

test('§2.1 派生量（v3.1）：交付 N @48k、参考轨 @16k、mask 按 16k 帧', () => {
  assert.equal(A.OUT_SAMPLE_RATE, 48000, 'v3.1：交付 48k');
  assert.equal(A.LIVE_SAMPLE_RATE, 16000, 'v3.1：实时链路 / 参考轨 16k');
  assert.equal(A.LIVE_FRAME_SAMPLES, 320);
  // 45 分钟满场
  assert.equal(targetSamples(2700000), 129600000);
  assert.equal(refSamples(2700000), 43200000);
  // mask 长度按 20ms 帧（16k → 320 采样/帧）
  assert.equal(maskLength(320), 1);
  assert.equal(maskLength(321), 2);
  assert.equal(maskLength(43200000), 135000);
  // 奇数毫秒的取整
  assert.equal(targetSamples(1203.4 * 1000), 57763200);
  assert.equal(refSamples(1203.4 * 1000), 19254400);
});

test('§2.1 块大小算术：30s @48k/16bit = 2.88MB', () => {
  assert.equal(CHUNK.SAMPLES_RAW, 1440000);
  assert.equal(CHUNK.BYTES, 2880000);
  assert.equal(A.OUT_BYTES_PER_HOUR, 345600000, 'v3.1：48k/16bit 单声道 345.6MB/小时');
});

test('跨语言一致性：JS 与 Python 读取同一份 constants.json', () => {
  const py = execFileSync('python', [
    '-c',
    'import json,sys; sys.path.insert(0, r"' + ROOT.replace(/\\/g, '\\\\') + '");'
    + ' from contracts import CONSTANTS; print(json.dumps(CONSTANTS, sort_keys=True))',
  ], { encoding: 'utf8' });
  const fromPy = JSON.parse(py);
  assert.deepEqual(fromPy, CONSTANTS, '两端常量必须完全一致（防止阈值漂移）');
});

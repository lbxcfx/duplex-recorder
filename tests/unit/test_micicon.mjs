/**
 * 会中麦克风图标：电平映射、平滑、SVG 结构。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  micLevelFromDb, MicLevelSmoother, micIconSvg,
  MIC_LEVEL_FLOOR_DB, MIC_LEVEL_TOP_DB, MIC_SPEAKING_LEVEL,
} from '../../src/client/ui/micicon.js';
import { METER_MIN_DB, SPEECH_INDICATOR_DB } from '../../src/client/ui/devicetest.js';

test('电平映射：底噪/非人声为 0，正常说话落在中段，过载封顶 1', () => {
  assert.equal(micLevelFromDb(METER_MIN_DB), 0, '非人声信号（voiceLikeLevelDb 回落到量程底）不涨绿');
  assert.equal(micLevelFromDb(MIC_LEVEL_FLOOR_DB), 0);
  assert.equal(micLevelFromDb(NaN), 0);
  assert.equal(micLevelFromDb(MIC_LEVEL_TOP_DB), 1);
  assert.equal(micLevelFromDb(0), 1);
  const talk = micLevelFromDb(-35);   // 实测正常说话 −45 ~ −25
  assert.ok(talk > 0.4 && talk < 0.7, `正常说话应在中段：${talk}`);
  assert.ok(micLevelFromDb(-30) > micLevelFromDb(-40), '单调');
});

test('"正在说话"绿圈门限与会中说话指示门限一致量级', () => {
  // 刚过说话门限（−50dB）就应可见一点绿色，但不足以触发绿圈之外的误亮
  assert.ok(micLevelFromDb(SPEECH_INDICATOR_DB) > 0);
  assert.ok(micLevelFromDb(SPEECH_INDICATOR_DB) <= MIC_SPEAKING_LEVEL + 0.05);
});

test('平滑器：瞬时起音、线性回落、不低于目标', () => {
  const s = new MicLevelSmoother(2);
  assert.equal(s.step(0.8, 0), 0.8, '起音瞬时');
  assert.ok(Math.abs(s.step(0, 100) - 0.6) < 1e-9, '100ms 回落 0.2（2/s）');
  assert.equal(s.step(0.7, 150), 0.7, '新起音立即跟上');
  assert.ok(Math.abs(s.step(0.65, 160) - 0.68) < 1e-9, '回落受速率限制');
  assert.equal(s.step(0.66, 200), 0.66, '回落不低于目标');
  s.reset();
  assert.equal(s.value, 0);
  assert.equal(s.step(2, 0), 1, '输入钳到 [0,1]');
});

test('SVG：竖直话筒 + 电平填充 + 斜杠，clipPath id 每个实例唯一', () => {
  const a = micIconSvg();
  const b = micIconSvg('x');
  for (const cls of ['mic-fill', 'mic-body', 'mic-stand', 'mic-slash', 'mic-slash-gap']) {
    assert.ok(a.includes(`class="${cls}"`), cls);
  }
  const id = (s) => s.match(/clipPath id="([^"]+)"/)[1];
  assert.notEqual(id(a), id(b), '同页多个图标不得共用 clipPath id');
  assert.ok(a.includes(`url(#${id(a)})`));
  assert.ok(b.startsWith('<svg class="mic-svg x"'));
  assert.ok(!/rotate|🎤/.test(a), '不倾斜、不用 emoji');
});

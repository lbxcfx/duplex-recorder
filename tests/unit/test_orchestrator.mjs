/**
 * M1 编排服务模块测试。
 * 每条用例对应方案 v3.0 的具体条款（标注 §x.y）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { FakeClock, SystemMonotonicClock, isValidClockReading } from '../../src/server/orchestrator/clock.js';
import {
  Session, SessionOrchestrator, SessionStateError, State, isRecorderBot,
} from '../../src/server/orchestrator/session.js';
import { SESSION, targetSamples } from '../../contracts/index.js';

const baseInput = (sessionId = 's1') => ({
  sessionId,
  topic: 'tech_talk',
  topicPrompt: 'p',
  aiTopicCards: [],
  language: 'de',
  recordTime: '20261209_180000',
});

// ───────────────────────── 时钟 ─────────────────────────

test('§3.1 SystemMonotonicClock 单调递增', () => {
  const c = new SystemMonotonicClock();
  const a = c.nowMs();
  const b = c.nowMs();
  assert.ok(b >= a, '单调时钟不得倒退');
  assert.ok(isValidClockReading(a));
});

test('§3.1 FakeClock 禁止倒退', () => {
  const c = new FakeClock(100);
  assert.equal(c.nowMs(), 100);
  assert.equal(c.advance(50), 150);
  assert.throws(() => c.advance(-1), /不能倒退/);
  assert.throws(() => c.set(100), /不能倒退/);
  assert.equal(c.set(200), 200);
});

// ───────────────────────── 状态机 ─────────────────────────

test('§3.1 初始状态 CREATED，T0/T_end 未置', () => {
  const s = new Session(baseInput(), new FakeClock());
  assert.equal(s.state, State.CREATED);
  assert.equal(s.t0MonoMs, null);
  assert.equal(s.tEndMonoMs, null);
  assert.equal(s.durationMs, 0);
});

test('§3.1 CREATED → RECORDING 置 T0', () => {
  const c = new FakeClock(1000);
  const s = new Session(baseInput(), c);
  const t0 = s.startRecording();
  assert.equal(t0, 1000);
  assert.equal(s.state, State.RECORDING);
  assert.equal(s.t0MonoMs, 1000);
});

test('§3.1 非法迁移被拒绝：CREATED 不能直接到 UPLOADING', () => {
  const s = new Session(baseInput(), new FakeClock());
  assert.throws(() => s.beginUploading(), SessionStateError);
});

test('§3.1 非法迁移被拒绝：CLOSED 后不可再迁移', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(1000);
  s.closeRecording('manual');
  s.beginUploading();
  s.finish('all-chunks-confirmed');
  assert.equal(s.state, State.CLOSED);
  assert.throws(() => s.startRecording(), SessionStateError);
  assert.throws(() => s.closeRecording('manual'), SessionStateError);
});

test('§3.1 未开始录制时不能冻结 T_end', () => {
  const s = new Session(baseInput(), new FakeClock());
  assert.throws(() => s.closeRecording('manual'), /未开始录制/);
});

test('§3.1 D = T_end − T0；N = round(D × 48000 / 1000)（v3.1 交付 48k）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(SESSION.MAX_SEC * 1000);   // 满场（v3.2 起 90 分钟）
  const tEnd = s.closeRecording('timeout');
  assert.equal(tEnd, SESSION.MAX_SEC * 1000);
  assert.equal(s.durationMs, SESSION.MAX_SEC * 1000);
  assert.equal(s.targetSamples, 259200000);
  assert.equal(s.targetSamples, targetSamples(s.durationMs));
});

test('§3.1 T_end 冻结后不可延长（再次 closeRecording 被状态机拒绝）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(1000);
  const tEnd = s.closeRecording('manual');
  c.advance(5000);
  assert.throws(() => s.closeRecording('manual'), SessionStateError);
  assert.equal(s.tEndMonoMs, tEnd, 'T_end 不得被后续调用改写');
  assert.equal(s.durationMs, 1000);
});

test('§3.1 房间时长超过硬上限：手动关闭被拒绝，须走 timeout 精确钉住', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(SESSION.MAX_SEC * 1000 + 5000);
  assert.throws(() => s.closeRecording('manual'), /超过硬上限/);
  // timeout 路径把 T_end 精确钉在 T0 + MAX_SEC×1000，不随 tick 抖动
  const tEnd = s.closeRecording('timeout');
  assert.equal(tEnd, SESSION.MAX_SEC * 1000);
  assert.equal(s.durationMs, SESSION.MAX_SEC * 1000);
});

test('§3.1 timeout 关闭：D 精确等于硬上限（不随 tick 轮询抖动）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(SESSION.MAX_SEC * 1000 + 1234);   // tick 迟到 1234ms
  s.closeRecording('timeout');
  assert.equal(s.durationMs, SESSION.MAX_SEC * 1000, '硬上限必须是确定值');
  assert.equal(s.targetSamples, 259200000);
});

test('§3.1 手动关闭在容差内允许（tick 尚未触发的正常情形）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(SESSION.MAX_SEC * 1000 + SESSION.CLOSE_TOLERANCE_MS - 1);
  assert.doesNotThrow(() => s.closeRecording('manual'));
});

test('§3.1 T_end 必须晚于 T0（零时长被拒绝）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  assert.throws(() => s.closeRecording('manual'), /必须晚于 T0/);
});

test('§3.1 状态迁移历史被完整记录（含原因）', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(100);
  s.closeRecording('all-left');
  s.beginUploading();
  s.finish('timeout');
  assert.deepEqual(
    s.transitions.map((t) => `${t.from}->${t.to}:${t.reason}`),
    ['CREATED->RECORDING:start', 'RECORDING->CLOSING:all-left',
     'CLOSING->UPLOADING:t_end_persisted', 'UPLOADING->CLOSED:timeout'],
  );
});

// ───────────────────────── 参与者 ─────────────────────────

test('§3.1 人数统计排除录制 Bot', () => {
  const s = new Session(baseInput(), new FakeClock());
  s.addParticipant('u1', 'standard');
  s.addParticipant('u2', 'standard');
  s.addParticipant('__recorder__leader', 'recorder');
  s.addParticipant('__recorder__standby', 'recorder');
  assert.equal(s.onlineSpeakerCount, 2, 'Bot 不计入在场说话人数');
  assert.equal(s.allSpeakersLeft, false);
});

test('§3.1 全员离开判定：最后一名真人离开时返回 true', () => {
  const s = new Session(baseInput(), new FakeClock());
  s.addParticipant('u1', 'standard');
  s.addParticipant('u2', 'standard');
  s.addParticipant('__recorder__leader', 'recorder');
  assert.equal(s.removeParticipant('u1'), false);
  assert.equal(s.removeParticipant('__recorder__leader'), false, 'Bot 离开不触发全员离开');
  assert.equal(s.removeParticipant('u2'), true);
  assert.equal(s.allSpeakersLeft, true);
});

test('§3.1 重复加入被拒绝；已离开者可重新加入', () => {
  const s = new Session(baseInput(), new FakeClock());
  s.addParticipant('u1', 'standard');
  assert.throws(() => s.addParticipant('u1', 'standard'), /已在房间内/);
  s.removeParticipant('u1');
  assert.doesNotThrow(() => s.addParticipant('u1', 'standard'));
});

test('§3.1 已关闭 session 拒绝加入', () => {
  const c = new FakeClock(0);
  const s = new Session(baseInput(), c);
  s.startRecording();
  c.advance(10);
  s.closeRecording('manual');
  s.beginUploading();
  s.finish('timeout');
  assert.throws(() => s.addParticipant('u9', 'standard'), /已关闭/);
});

test('§3.3.1 isRecorderBot 双判定（kind 或 identity 前缀）', () => {
  assert.equal(isRecorderBot('__recorder__leader', 'recorder'), true);
  assert.equal(isRecorderBot('__recorder__standby', 'standard'), true, '前缀命中');
  assert.equal(isRecorderBot('user-abc', 'recorder'), true, 'kind 命中');
  assert.equal(isRecorderBot('user-abc', 'standard'), false);
});

// ───────────────────────── 编排服务 ─────────────────────────

test('§3.1 编排服务：完整生命周期', () => {
  const c = new FakeClock(0);
  const events = [];
  const o = new SessionOrchestrator({
    clock: c,
    onClose: (s, r) => events.push(`close:${r}`),
    onClosed: () => events.push('closed'),
  });
  o.createSession(baseInput());
  o.join('s1', 'u1', 'standard', { speakerId: 'spk01' });
  o.join('s1', '__recorder__leader', 'recorder');
  assert.equal(o.startRecording('s1'), 0);
  c.advance(60000);
  assert.equal(o.endRecording('s1', 'manual'), 60000);
  o.close('s1', 'all-chunks-confirmed');
  assert.deepEqual(events, ['close:manual', 'closed']);
  assert.equal(o.get('s1').state, State.CLOSED);
});

test('§3.1 编排服务：重复创建 session 被拒绝', () => {
  const o = new SessionOrchestrator({ clock: new FakeClock() });
  o.createSession(baseInput());
  assert.throws(() => o.createSession(baseInput()), /已存在/);
});

test('§3.1 编排服务：未知 session 抛错', () => {
  const o = new SessionOrchestrator({ clock: new FakeClock() });
  assert.throws(() => o.get('nope'), /不存在/);
});

test('§3.1 真人说话人上限 15 人', () => {
  const o = new SessionOrchestrator({ clock: new FakeClock() });
  o.createSession(baseInput());
  for (let i = 0; i < 15; i += 1) o.join('s1', `u${i}`, 'standard');
  assert.throws(() => o.join('s1', 'u15', 'standard'), /已达上限 15/);
});

test('§3.1 房间总人数上限 17（15 真人 + 1 Leader + 1 Standby）', () => {
  const o = new SessionOrchestrator({ clock: new FakeClock() });
  o.createSession(baseInput());
  for (let i = 0; i < 15; i += 1) o.join('s1', `u${i}`, 'standard');
  o.join('s1', '__recorder__leader', 'recorder');
  o.join('s1', '__recorder__standby', 'recorder');
  assert.throws(() => o.join('s1', 'extra', 'recorder'), /已达上限 17/);
});

// ───────────────────────── tick()：时钟驱动的关闭判定 ─────────────────────────

test('§3.1 tick：全员离开 + 10s 宽限期满 → CLOSING(all-left)', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput());
  o.join('s1', 'u1', 'standard');
  o.join('s1', '__recorder__leader', 'recorder');
  o.startRecording('s1');
  c.advance(5000);
  o.leave('s1', 'u1');

  assert.deepEqual(o.tick(), [], '宽限期未满，不应关闭');
  assert.equal(o.get('s1').state, State.RECORDING);

  c.advance(SESSION.ALL_LEFT_GRACE_MS - 1);
  assert.deepEqual(o.tick(), [], '差 1ms 仍不应关闭');

  c.advance(1);
  assert.deepEqual(o.tick(), [{ sessionId: 's1', reason: 'all-left' }]);
  assert.equal(o.get('s1').state, State.UPLOADING);
  assert.equal(o.get('s1').closeReason, 'all-left');
  assert.equal(o.get('s1').durationMs, 5000 + SESSION.ALL_LEFT_GRACE_MS);
});

test('§3.1 tick：宽限期内有人重新加入则不关闭', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput());
  o.join('s1', 'u1', 'standard');
  o.startRecording('s1');
  o.leave('s1', 'u1');
  o.join('s1', 'u2', 'standard');       // 宽限期内新加入
  c.advance(SESSION.ALL_LEFT_GRACE_MS + 1000);
  assert.deepEqual(o.tick(), [], '有人在场则不应关闭');
  assert.equal(o.get('s1').state, State.RECORDING);
});

test('§3.1 tick：达到硬上限 → CLOSING(timeout)，D 精确等于上限', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput());
  o.join('s1', 'u1', 'standard');
  o.startRecording('s1');

  c.advance(SESSION.MAX_SEC * 1000 - 1);
  assert.deepEqual(o.tick(), [], '差 1ms 不应关闭');

  c.advance(1 + 777);                   // tick 迟到 777ms
  assert.deepEqual(o.tick(), [{ sessionId: 's1', reason: 'timeout' }]);
  const s = o.get('s1');
  assert.equal(s.durationMs, SESSION.MAX_SEC * 1000, '硬上限必须精确，不随 tick 抖动');
  assert.equal(s.targetSamples, 259200000);
});

test('§3.1 tick：非 RECORDING 状态不触发关闭', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput());
  o.join('s1', 'u1', 'standard');
  o.leave('s1', 'u1');                   // 未开始录制
  c.advance(SESSION.ALL_LEFT_GRACE_MS + 1000);
  assert.deepEqual(o.tick(), []);
  assert.equal(o.get('s1').state, State.CREATED);
});

test('§3.1 tick：Bot 全部离开不触发关闭（真人为 0 但 Bot 仍在）', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput());
  o.join('s1', '__recorder__leader', 'recorder');
  o.startRecording('s1');
  o.leave('s1', '__recorder__leader');
  c.advance(SESSION.ALL_LEFT_GRACE_MS + 1000);
  assert.deepEqual(o.tick(), [], '无真人时 allLeftAtMonoMs 未置，不应关闭');
  assert.equal(o.get('s1').state, State.RECORDING);
});

test('§3.1 tick：多 session 并发独立判定', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput('s1'));
  o.createSession(baseInput('s2'));
  o.join('s1', 'u1', 'standard');
  o.join('s2', 'u2', 'standard');
  o.startRecording('s1');
  o.startRecording('s2');
  o.leave('s1', 'u1');
  c.advance(SESSION.ALL_LEFT_GRACE_MS);
  const closed = o.tick();
  assert.deepEqual(closed, [{ sessionId: 's1', reason: 'all-left' }]);
  assert.equal(o.get('s1').state, State.UPLOADING);
  assert.equal(o.get('s2').state, State.RECORDING, 's2 仍有真人在场');
});

test('§3.4.3 ⑥ 在线真人跌破 2 人的时长按进离房时间线精确计算（与 tick 频率无关）', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput('s1'));
  o.join('s1', 'u1', 'standard');
  o.join('s1', 'u2', 'standard');
  o.join('s1', 'bot', 'recorder');   // 录制 Bot 不计入人数（§3.4.3 ⑥）
  o.startRecording('s1');            // T0 = 0

  c.advance(1000);
  o.tick();
  assert.deepEqual(o.get('s1').onlineFloorStats(), { totalMs: 0, maxStreakMs: 0 },
    '满足人数下限（2 真人 + 1 Bot）不计入');

  o.leave('s1', 'u2');               // t=1000 跌到 1 人
  c.advance(10_000);                 // t=11000
  o.join('s1', 'u3', 'standard');    // 恢复到 2 人
  c.advance(5_000);                  // t=16000
  o.leave('s1', 'u3');               // 再跌到 1 人
  c.advance(8_000);                  // t=24000
  o.leave('s1', 'u1');               // 全员离开
  c.advance(SESSION.ALL_LEFT_GRACE_MS);
  o.tick();                          // all-left → 冻结 T_end

  const s = o.get('s1');
  assert.equal(s.state, State.UPLOADING);
  const st = s.onlineFloorStats();
  // 两段跌破：1000–11000（10s）与 16000–T_end；累计 = 两者之和，连续取最长段
  assert.equal(st.totalMs, 10_000 + (s.tEndMonoMs - 16_000));
  assert.equal(st.maxStreakMs, s.tEndMonoMs - 16_000, '最长连续段为第二段');
  assert.ok(st.maxStreakMs < st.totalMs, '连续值严格小于累计值（判据取连续）');
});

test('§3.4.3 ⑥ 单人房间全程低于人数下限；同一 identity 离房再进场不丢区间', () => {
  const c = new FakeClock(0);
  const o = new SessionOrchestrator({ clock: c });
  o.createSession(baseInput('s1'));
  o.join('s1', 'u1', 'standard');
  o.join('s1', 'u2', 'standard');
  o.startRecording('s1');            // T0 = 0
  c.advance(2_000);
  o.leave('s1', 'u2');               // 2s 起跌到 1 人
  c.advance(3_000);
  o.join('s1', 'u2', 'standard');    // 5s 回到 2 人（Map 记录被覆盖）
  c.advance(1_000);
  o.leave('s1', 'u2');               // 6s 再次跌到 1 人
  c.advance(1_000);
  o.endRecording('s1', 'manual');    // T_end = 7000

  const st = o.get('s1').onlineFloorStats();
  assert.equal(st.totalMs, 3_000 + 1_000, '两段跌破区间都要计入（presenceLog 不被覆盖）');
  assert.equal(st.maxStreakMs, 3_000, '最长连续段为 2s–5s');

  // 单人房间：T0 起即低于下限
  const c2 = new FakeClock(0);
  const o2 = new SessionOrchestrator({ clock: c2 });
  o2.createSession(baseInput('s2'));
  o2.join('s2', 'solo', 'standard');
  o2.startRecording('s2');
  c2.advance(SESSION.ONLINE_FLOOR_DURATION_MS + 1_000);
  o2.endRecording('s2', 'manual');
  const st2 = o2.get('s2').onlineFloorStats();
  assert.ok(st2.maxStreakMs > SESSION.ONLINE_FLOOR_DURATION_MS,
    '单人房间持续 > 30s → 流水线据此判内部重录');
});

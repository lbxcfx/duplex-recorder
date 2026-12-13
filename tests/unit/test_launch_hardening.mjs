/**
 * 上线加固回归：鉴权与归属、主持人权限、参考轨落盘/释放/重启恢复、
 * 尾块超时跨重启、实时语音下行、存活检测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { SessionOrchestrator, State } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { RecorderRegistry, ReferenceRecorder } from '../../src/server/recorder/recorder.js';
import { InMemoryObjectStore, FileSystemObjectStore } from '../../src/server/upload/store.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { createApiServer } from '../../src/server/api/server.js';
import { AuthService } from '../../src/server/portal/auth.js';
import { MeetingService } from '../../src/server/portal/meetings.js';
import { LocalWebSocketTransport } from '../../src/server/transport/local-websocket.js';
import {
  Decimator3, encodeDownlink, decodeDownlink, DOWNLINK_FRAME_SAMPLES,
} from '../../src/server/transport/downlink.js';
import { isIdentityOwnedBy, isSpeakerOwnedBy } from '../../src/server/common/identity.js';
import { A, RECORDER, SESSION } from '../../contracts/index.js';

const silentLogger = { error() {}, log() {} };
const FRAME = A.LIVE_FRAME_SAMPLES;   // v3.1 实时链路 / 参考轨 16k
const PAGE = 1_440_000;

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function frame(seq, { value = 1000, speakerId = 'spk1', arrival = 0 } = {}) {
  const samples = new Int16Array(FRAME).fill(value);
  return { speakerId, seq, rtpTs: seq * FRAME, samples, plc: false, arrivalMonoMs: arrival };
}

// ───────────────────────── 身份归属规则 ─────────────────────────

test('身份归属：identity / speakerId 前缀必须属于账号', () => {
  assert.ok(isIdentityOwnedBy('u_usr_000001', 'usr_000001'));
  assert.ok(isIdentityOwnedBy('u_usr_000001_ab12_3', 'usr_000001'));
  assert.ok(!isIdentityOwnedBy('u_usr_0000012', 'usr_000001'), '前缀相同但账号不同');
  assert.ok(!isIdentityOwnedBy('u_usr_000002_x', 'usr_000001'));
  assert.ok(isSpeakerOwnedBy('spk_000001_ab12_1', 'usr_000001'));
  assert.ok(!isSpeakerOwnedBy('spk_000001_', 'usr_000001'), '必须有后缀');
  assert.ok(!isSpeakerOwnedBy('spk_0000011_x', 'usr_000001'));
});

// ───────────────────────── 参考轨：落盘 / 释放 / 恢复 ─────────────────────────

test('参考轨落盘：长会话常驻内存 ≤ 3 页，finalize 内容与全内存实现逐采样一致并释放', async () => {
  const spool = tmp('dr-spool-');
  try {
    const clock = new FakeClock();
    const storeA = new InMemoryObjectStore();
    const storeB = new InMemoryObjectStore();
    const spilled = new RecorderRegistry({ store: storeA, clock, spoolRoot: spool });
    const memory = new RecorderRegistry({ store: storeB, clock });
    const nFrames = Math.ceil((5 * PAGE) / FRAME);   // ≈ 2.5 分钟，跨 5 页
    let maxResident = 0;
    for (let i = 0; i < nFrames; i += 1) {
      const f = frame(i, { value: (i % 2000) - 1000 });
      spilled.ensure('s1', 'spk1', 0).write(f);
      memory.ensure('s1', 'spk1', 0).write({ ...f, samples: f.samples.slice() });
      maxResident = Math.max(maxResident, spilled.residentPages());
    }
    assert.ok(maxResident <= 3, `常驻页数 ${maxResident} 应 ≤ 3`);
    await spilled.get('s1', 'spk1')._buf.drain();
    assert.ok(existsSync(join(spool, 's1', 'spk1', 'p0.pcm')), '旧页应已落盘');

    const durationMs = Math.round((nFrames * FRAME * 1000) / A.LIVE_SAMPLE_RATE);
    const a = await spilled.finalizeSession('s1', durationMs);
    const b = await memory.finalizeSession('s1', durationMs);
    const pa = a.get('spk1');
    const pb = b.get('spk1');
    assert.deepEqual(pa.map((p) => p.md5), pb.map((p) => p.md5), '落盘实现与全内存实现产出必须一致');
    assert.deepEqual(pa.map((p) => p.mask_md5), pb.map((p) => p.mask_md5));
    assert.equal(spilled.residentPages(), 0, 'finalize 后内存释放');
    assert.ok(!existsSync(join(spool, 's1')), 'finalize 后落盘目录清理');
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
});

test('参考轨：进程重启后从 .done.json 恢复 partsFor 与领导权时间线', async () => {
  const root = tmp('dr-store-');
  try {
    const clock = new FakeClock();
    const store = new FileSystemObjectStore(root);
    const r1 = new RecorderRegistry({ store, clock });
    for (let i = 0; i < 100; i += 1) r1.ensure('s1', 'spk1', 0).write(frame(i));
    r1.setLeader('s1', '__recorder___leader');
    const parts = (await r1.finalizeSession('s1', 2000)).get('spk1');

    const r2 = new RecorderRegistry({ store, clock: new FakeClock() });
    assert.deepEqual(r2.partsFor('s1', 'spk1'), [], '重启前内存为空');
    assert.equal(await r2.rehydrate(), 1);
    assert.deepEqual(r2.partsFor('s1', 'spk1'), parts);
    assert.equal(r2.recorderInfo('s1').leader_identity, '__recorder___leader');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('参考轨：录制中崩溃 → 新进程从落盘页恢复已录音频', async () => {
  const spool = tmp('dr-spool-');
  try {
    const store = new InMemoryObjectStore();
    const r1 = new RecorderRegistry({ store, clock: new FakeClock(), spoolRoot: spool });
    // 写满 4 页：写入头在第 3 页时，第 0、1 页已落盘；第 2、3 页仍在内存（崩溃即丢）
    const nFrames = Math.ceil((4 * PAGE) / FRAME);
    for (let i = 0; i < nFrames; i += 1) r1.ensure('s1', 'spk1', 0).write(frame(i, { value: 777 }));
    await r1.get('s1', 'spk1')._buf.drain();
    await new Promise((r) => setTimeout(r, 20));   // 掩码快照在页落盘后异步写入
    // 模拟崩溃：r1 丢弃，r2 用同一落盘目录
    const r2 = new RecorderRegistry({ store, clock: new FakeClock(), spoolRoot: spool });
    const durationMs = Math.round((nFrames * FRAME * 1000) / A.LIVE_SAMPLE_RATE);
    const parts = (await r2.finalizeSession('s1', durationMs, ['spk1'])).get('spk1');
    const pcm = await store.get(parts[0].object_key);
    const view = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2);
    assert.equal(view[0], 777, '第 0 页（已落盘）音频应恢复');
    assert.equal(view[PAGE + 5], 777, '第 1 页（已落盘）音频应恢复');
    assert.equal(view[3 * PAGE + 5], 0, '崩溃时仍在内存的页无法恢复（补零）');
    const mask = await store.get(parts[0].mask_object_key);
    assert.equal(mask[0], RECORDER.MASK_OK, '掩码随落盘恢复');
    assert.equal(mask[Math.floor((3 * PAGE) / FRAME) + 1], RECORDER.MASK_LOSS, '丢失区间如实标 loss，供热备/验收识别');
  } finally {
    rmSync(spool, { recursive: true, force: true });
  }
});

test('参考轨：从未发送媒体帧的说话人也产出整场等长、全 loss 的参考轨（I3 成立）', async () => {
  const store = new InMemoryObjectStore();
  const reg = new RecorderRegistry({ store, clock: new FakeClock() });
  reg.ensure('s1', 'spkA', 0).write(frame(0));
  const out = await reg.finalizeSession('s1', 10_000, ['spkA', 'spkB']);
  const total = Math.round((10_000 * A.LIVE_SAMPLE_RATE) / 1000);
  for (const id of ['spkA', 'spkB']) {
    const sum = out.get(id).reduce((a, p) => a + p.sample_count, 0);
    assert.equal(sum, total, `${id} 参考轨整场等长`);
  }
  const mask = await store.get(out.get('spkB')[0].mask_object_key);
  assert.ok(mask.every((v) => v === RECORDER.MASK_LOSS), '缺席说话人整轨标 loss');
  // 幂等：再次 finalize 不重写、不抛错
  const again = await reg.finalizeSession('s1', 10_000, ['spkA', 'spkB']);
  assert.deepEqual(again.get('spkA'), out.get('spkA'));
});

test('参考轨：并发 finalize 串行化，不会重复 finalize 同一录制器', async () => {
  const reg = new RecorderRegistry({ store: new InMemoryObjectStore(), clock: new FakeClock() });
  reg.ensure('s1', 'spk1', 0).write(frame(0));
  const [a, b] = await Promise.all([
    reg.finalizeSession('s1', 1000),
    reg.finalizeSession('s1', 1000, ['spk1']),
  ]);
  assert.deepEqual(a.get('spk1'), b.get('spk1'));
});

test('参考轨：rtpTs 异常跳到会话硬上限之外的帧被丢弃（防内存撑爆）', () => {
  const rec = new ReferenceRecorder({
    sessionId: 's1', speakerId: 'spk1', sampleRate: A.LIVE_SAMPLE_RATE,
    store: new InMemoryObjectStore(), clock: new FakeClock(), t0MonoMs: 0,
  });
  rec.write(frame(0));
  const r = rec.write({ ...frame(1), rtpTs: 2 ** 31 - FRAME });
  assert.equal(r.skipped, true);
  assert.equal(r.reason, 'beyond_max');
  assert.ok(rec.stats().bufferedSamples < 10 * FRAME);
});

// ───────────────────────── 编排器 ─────────────────────────

test('编排器：会议结束后（UPLOADING）不能再加入', () => {
  const clock = new FakeClock();
  const orch = new SessionOrchestrator({ clock });
  orch.createSession({ sessionId: 's1', topic: 't', language: 'de', recordTime: 'x' });
  orch.join('s1', 'a', 'standard');
  orch.startRecording('s1');
  clock.advance(5000);
  orch.endRecording('s1', 'manual');
  assert.equal(orch.get('s1').state, State.UPLOADING);
  assert.throws(() => orch.join('s1', 'b', 'standard'), /会议已结束/);
});

test('编排器：24h 尾块超时跨进程重启仍按时触发（单调钟归零不推迟超时）', () => {
  const clock1 = new FakeClock(1_000_000_000);   // 旧进程已运行约 11.6 天
  const orch1 = new SessionOrchestrator({ clock: clock1 });
  orch1.createSession({ sessionId: 's1', topic: 't', language: 'de', recordTime: 'x' });
  orch1.join('s1', 'a', 'standard');
  orch1.startRecording('s1');
  clock1.advance(60_000);
  orch1.endRecording('s1', 'manual');
  clock1.advance(3_600_000);   // UPLOADING 已 1h
  const snap = JSON.parse(JSON.stringify(orch1.exportSnapshots()));

  const clock2 = new FakeClock(0);
  const orch2 = new SessionOrchestrator({ clock: clock2 });
  orch2.restoreSnapshots(snap);
  const s = orch2.get('s1');
  assert.equal(s.durationMs, 60_000, '已冻结时长保持');
  // 期间一直有上传活动（每 30min），只验证 24h 硬上限的跨重启计时
  const remain = SESSION.UPLOAD_TIMEOUT_HOURS * 3_600_000 - 3_600_000 - 1000;
  for (let t = 0; t < remain; t += 1_800_000) {
    clock2.advance(Math.min(1_800_000, remain - t));
    s.touchUpload();
    orch2.tick();
  }
  assert.equal(s.state, State.UPLOADING, '未满 24h 不关');
  clock2.advance(2000);
  s.touchUpload();
  orch2.tick();
  assert.equal(s.state, State.CLOSED, '满 24h（含重启前 1h）即超时关房');
});

// ───────────────────────── HTTP 鉴权 ─────────────────────────

async function makePortal({ adminToken = 'ops-secret' } = {}) {
  const clock = new FakeClock();
  const orchestrator = new SessionOrchestrator({ clock });
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const auth = new AuthService();
  const meetings = new MeetingService({ orchestrator });
  const api = createApiServer({
    orchestrator, uploads, auth, meetings, logger: silentLogger, adminToken, store,
  });
  const { url } = await api.listen(0);
  return { api, url, orchestrator, clock, store };
}

async function http(url, path, { method = 'GET', body, token, headers = {} } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

async function register(url, n) {
  const r = await http(url, '/api/auth/register', {
    method: 'POST',
    body: {
      username: `user${n}`, phone: `1380013800${n}`, email: `u${n}@example.com`,
      password: 'abc12345', displayName: `用户${n}`,
      gender: 'female', ageGroup: '18-30', language: 'de', environment: 'indoor',
    },
  });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return { token: r.body.token, userId: r.body.user.user_id };
}

test('HTTP：主持人才能结束会议；参会人 403；is_owner 按请求者返回', async () => {
  const { api, url, clock } = await makePortal();
  try {
    const host = await register(url, 1);
    const guest = await register(url, 2);
    const m = (await http(url, '/api/meetings', {
      method: 'POST', token: host.token, body: { topic: '周会', language: 'zh', durationMin: 30 },
    })).body;
    assert.equal((await http(url, `/api/meetings/${m.meeting_code}`, { token: host.token })).body.is_owner, true);
    assert.equal((await http(url, `/api/meetings/${m.meeting_code}`, { token: guest.token })).body.is_owner, false);

    const sid = m.session_id;
    const hostId = `u_${host.userId}_d1_1`;
    const guestId = `u_${guest.userId}_d2_1`;
    await http(url, `/api/session/${sid}/join`, { method: 'POST', token: host.token, body: { identity: hostId } });
    await http(url, `/api/session/${sid}/join`, { method: 'POST', token: guest.token, body: { identity: guestId } });
    assert.equal((await http(url, `/api/session/${sid}/start`, { method: 'POST', token: host.token, body: {} })).status, 200);

    clock.advance(5000);
    const byGuest = await http(url, `/api/session/${sid}/end`, { method: 'POST', token: guest.token, body: {} });
    assert.equal(byGuest.status, 403);
    const byHost = await http(url, `/api/session/${sid}/end`, { method: 'POST', token: host.token, body: {} });
    assert.equal(byHost.status, 200, JSON.stringify(byHost.body));
  } finally {
    await api.close();
  }
});

test('HTTP：不能冒充他人身份入会、写他人说话人元数据 / 分片 / 查询进度', async () => {
  const { api, url } = await makePortal();
  try {
    const a = await register(url, 1);
    const b = await register(url, 2);
    const m = (await http(url, '/api/meetings', {
      method: 'POST', token: a.token, body: { topic: '周会', language: 'zh', durationMin: 30 },
    })).body;
    const sid = m.session_id;
    const bSpeaker = `spk_${b.userId.replace(/^usr_/, '')}_d2_1`;

    const imp = await http(url, `/api/session/${sid}/join`, {
      method: 'POST', token: a.token, body: { identity: `u_${b.userId}_x` },
    });
    assert.equal(imp.status, 403, '冒充他人 identity');
    const bot = await http(url, `/api/session/${sid}/join`, {
      method: 'POST', token: a.token, body: { identity: `u_${a.userId}_x`, kind: 'recorder' },
    });
    assert.equal(bot.status, 403, '门户用户不能以录制 Bot 身份入会');

    const meta = await http(url, `/api/session/${sid}/speaker/${bSpeaker}/meta`, {
      method: 'PUT', token: a.token, body: { recording_segments: [] },
    });
    assert.equal(meta.status, 403, '写他人元数据');

    const up = await fetch(`${url}/api/upload/${sid}/${bSpeaker}/1/0`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${a.token}`, 'X-Sample-Rate': '48000', 'X-Sample-Count': '1',
        'X-First-Sample-Index': '0', 'Content-MD5': 'a'.repeat(32),
      },
      body: Buffer.alloc(2),
    });
    assert.equal(up.status, 403, '写他人分片');
    assert.equal((await http(url, `/api/upload/${sid}/${bSpeaker}/status`, { token: a.token })).status, 403);
  } finally {
    await api.close();
  }
});

test('HTTP：运维接口（close / manifest / qa / report / 读元数据）须 X-Admin-Token', async () => {
  const { api, url } = await makePortal({ adminToken: 'ops-secret' });
  try {
    const a = await register(url, 1);
    const m = (await http(url, '/api/meetings', {
      method: 'POST', token: a.token, body: { topic: '周会', language: 'zh', durationMin: 30 },
    })).body;
    const sid = m.session_id;
    const paths = [
      ['POST', `/api/session/${sid}/close`, { reason: 'timeout' }],
      ['GET', `/api/session/${sid}/manifest`],
      ['PUT', `/api/session/${sid}/qa`, { speakers: {} }],
      ['GET', '/api/report'],
      ['GET', `/api/session/${sid}/speaker/spk_x/meta`],
    ];
    for (const [method, path, body] of paths) {
      const r = await http(url, path, { method, body, token: a.token });
      assert.equal(r.status, 403, `${method} ${path} 普通用户应 403`);
    }
    const ok = await http(url, '/api/report', { headers: { 'X-Admin-Token': 'ops-secret' } });
    assert.equal(ok.status, 200);
    const qa = await http(url, `/api/session/${sid}/qa`, {
      method: 'PUT', body: { speakers: {} }, headers: { 'X-Admin-Token': 'ops-secret' },
    });
    assert.equal(qa.status, 200);
  } finally {
    await api.close();
  }
});

test('HTTP：QA 摘要持久化，新进程 rehydrateReports 后报表数据源不丢', async () => {
  const { api, url, store, orchestrator } = await makePortal();
  try {
    const a = await register(url, 1);
    const m = (await http(url, '/api/meetings', {
      method: 'POST', token: a.token, body: { topic: '周会', language: 'zh', durationMin: 30 },
    })).body;
    await http(url, `/api/session/${m.session_id}/qa`, {
      method: 'PUT', body: { speakers: { spk1: { speech_duration_sec: 3 } } },
      headers: { 'X-Admin-Token': 'ops-secret' },
    });
    assert.ok(await store.has(`qa/${m.session_id}.json`));
    await store.put(`manifests/${m.session_id}.json`, Buffer.from(JSON.stringify({ session_id: m.session_id })));
    const api2 = createApiServer({
      orchestrator, uploads: new ChunkUploadService({ store }), logger: silentLogger, store,
    });
    assert.equal(await api2.rehydrateReports(), 1);
  } finally {
    await api.close();
  }
});

// ───────────────────────── 实时语音下行 ─────────────────────────

test('下行抽取：1kHz 通带幅度保持，10kHz 阻带强衰减；编解码往返一致', () => {
  const tone = (hz, n, amp = 10000) => {
    const out = new Int16Array(n);
    for (let i = 0; i < n; i += 1) out[i] = Math.round(amp * Math.sin((2 * Math.PI * hz * i) / 48000));
    return out;
  };
  const rms = (a, from = 0) => {
    let s = 0;
    for (let i = from; i < a.length; i += 1) s += a[i] * a[i];
    return Math.sqrt(s / (a.length - from));
  };
  const d1 = new Decimator3();
  const pass = d1.process(tone(1000, 48000));
  assert.equal(pass.length, 16000);
  assert.ok(Math.abs(rms(pass, 100) / (10000 / Math.SQRT2) - 1) < 0.02, '通带增益 ≈ 1');
  const d2 = new Decimator3();
  const stop = d2.process(tone(10000, 48000));
  assert.ok(rms(stop, 100) < 100, `阻带残留 ${rms(stop, 100)} 应 < -40dB`);

  // 跨帧连续：逐帧处理 == 一次处理
  const RAW = A.FRAME_SAMPLES_RAW;              // 抽取器输入是 48k 采集帧
  const sig = tone(700, RAW * 10);
  const whole = new Decimator3().process(sig);
  const dd = new Decimator3();
  const parts = [];
  for (let i = 0; i < 10; i += 1) parts.push(...dd.process(sig.subarray(i * RAW, (i + 1) * RAW)));
  assert.deepEqual(Int16Array.from(parts), whole);

  const pcm = new Int16Array(DOWNLINK_FRAME_SAMPLES).map((_, i) => i - 160);
  const dec = decodeDownlink(encodeDownlink('u_usr_000001_ab', 4_000_000_001, pcm));
  assert.equal(dec.identity, 'u_usr_000001_ab');
  assert.equal(dec.seq, 4_000_000_001);
  assert.deepEqual(dec.pcm, pcm);
});

function fakeWs() {
  return {
    closed: false, bufferedBytes: 0, lastSeenAt: Date.now(), sent: [], texts: [], pings: 0, terminated: false,
    sendBinary(b) { this.sent.push(b); },
    sendText(t) { this.texts.push(t); },
    ping() { this.pings += 1; },
    terminate() { this.terminated = true; this.closed = true; },
    close() { this.closed = true; },
  };
}

async function makeRoom() {
  const clock = new FakeClock();
  const orchestrator = new SessionOrchestrator({ clock });
  orchestrator.createSession({ sessionId: 's1', topic: 't', language: 'de', recordTime: 'x' });
  const recorders = new RecorderRegistry({ store: new InMemoryObjectStore(), clock });
  const transport = new LocalWebSocketTransport({ orchestrator, recorders, clock, logger: silentLogger });
  for (const id of ['a', 'b', 'c']) {
    await transport.join('s1', id, 'standard', { speakerId: `spk_${id}` });
    transport._rooms.get('s1').members.get(id).ws = fakeWs();
  }
  return { transport, orchestrator, recorders, clock, room: transport._rooms.get('s1') };
}

test('下行转发：A 的音频转给 B/C（不回送 A）；闭麦 / 关闭收听 / 积压时不发', async () => {
  const { transport, room, orchestrator } = await makeRoom();
  orchestrator.startRecording('s1');
  const ws = (id) => room.members.get(id).ws;
  transport.publish('s1', 'a', frame(0, { speakerId: 'spk_a' }));
  assert.equal(ws('a').sent.length, 0);
  assert.equal(ws('b').sent.length, 1);
  assert.equal(ws('c').sent.length, 1);
  const d = decodeDownlink(ws('b').sent[0]);
  assert.equal(d.identity, 'a');
  assert.equal(d.pcm.length, DOWNLINK_FRAME_SAMPLES);

  room.members.get('c').listen = false;
  ws('b').bufferedBytes = 10 * 1024 * 1024;
  transport.publish('s1', 'a', frame(1, { speakerId: 'spk_a' }));
  assert.equal(ws('b').sent.length, 1, '积压时丢帧');
  assert.equal(ws('c').sent.length, 1, '关闭收听不发');

  ws('b').bufferedBytes = 0;
  transport.setMuted('s1', 'a', true);
  transport.publish('s1', 'a', frame(2, { speakerId: 'spk_a' }));
  assert.equal(ws('b').sent.length, 1, '闭麦不转发');
});

test('参考轨只接收 RECORDING 期间的帧（CREATED 时 T0 未定，不得以 now 充当锚点）', async () => {
  const { transport, recorders, orchestrator } = await makeRoom();
  transport.publish('s1', 'a', frame(0, { speakerId: 'spk_a' }));
  assert.equal(recorders.get('s1', 'spk_a'), null, 'CREATED 期间不建录制器');
  orchestrator.startRecording('s1');
  transport.publish('s1', 'a', frame(1, { speakerId: 'spk_a' }));
  assert.ok(recorders.get('s1', 'spk_a'));
});

test('存活检测：长时间无数据的半开连接被判定失联并移出房间', async () => {
  const { transport, room, orchestrator } = await makeRoom();
  const b = room.members.get('b');
  b.ws.lastSeenAt = Date.now() - 15_000;
  transport.sync();
  assert.equal(b.ws.pings, 1, '超过 pingAfterMs 先发 ping');
  b.ws.lastSeenAt = Date.now() - 60_000;
  transport.sync();
  assert.equal(b.ws.terminated, true);
  assert.ok(!room.members.has('b'));
  assert.notEqual(orchestrator.get('s1').participants.get('b').leftAtMonoMs, null, '编排器记录离开');
});

test('房间释放：会话关闭且无人后 transport 释放房间对象', async () => {
  const { transport, orchestrator, clock } = await makeRoom();
  orchestrator.startRecording('s1');
  for (const id of ['a', 'b', 'c']) transport._removeMember(transport._rooms.get('s1'), transport._rooms.get('s1').members.get(id));
  clock.advance(20_000);
  orchestrator.tick();   // all-left → UPLOADING
  orchestrator.close('s1', 'all-chunks-confirmed');
  transport.sync();
  assert.ok(!transport._rooms.has('s1'));
});

// ───────────────────────── 登录：异步哈希 + 失败节流 ─────────────────────────

test('登录：连续失败 5 次锁定（429），锁定期内正确密码也被拒；锁定到期后恢复', async () => {
  let now = 1_000_000;
  const auth = new AuthService({ now: () => now });
  await auth.registerAsync({
    username: 'bob', password: 'abc12345', displayName: '鲍勃',
    gender: 'male', ageGroup: '18-30', language: 'de', environment: 'indoor',
  });
  for (let i = 0; i < 5; i += 1) {
    await assert.rejects(auth.loginAsync('bob', 'wrong!!1'), (e) => e.status === 401);
  }
  await assert.rejects(auth.loginAsync('bob', 'abc12345'), (e) => e.status === 429);
  now += 16 * 60_000;
  const { token } = await auth.loginAsync('bob', 'abc12345');
  assert.ok(auth.userForToken(token));
});

test('登录：密码哈希不阻塞事件循环（并发登录期间定时器仍按时触发）', async () => {
  const auth = new AuthService();
  await auth.registerAsync({
    username: 'carol', password: 'abc12345', displayName: '卡罗',
    gender: 'female', ageGroup: '18-30', language: 'de', environment: 'indoor',
  });
  let maxLag = 0;
  let last = Date.now();
  const timer = setInterval(() => {
    const t = Date.now();
    maxLag = Math.max(maxLag, t - last - 5);
    last = t;
  }, 5);
  await Promise.all(Array.from({ length: 8 }, () => auth.loginAsync('carol', 'abc12345')));
  clearInterval(timer);
  assert.ok(maxLag < 60, `事件循环最大延迟 ${maxLag}ms（同步 scrypt 8 次约 600ms）`);
});

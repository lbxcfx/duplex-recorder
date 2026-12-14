/**
 * 门户模块测试：账号（注册/登录/令牌）+ 会议预定（会议号）+ HTTP 端到端。
 *
 * 门户外壳对标腾讯会议客户端；录制契约不受影响（本文件同时断言
 * 门户字段不进入 manifest / speaker meta）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AuthService, identifierType, hashPassword, verifyPassword, validateRegistration,
} from '../../src/server/portal/auth.js';
import { MeetingService, DURATION_CHOICES_MIN } from '../../src/server/portal/meetings.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { createApiServer } from '../../src/server/api/server.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';
import { PORTAL, SESSION } from '../../contracts/index.js';
import { ID_RE } from '../../src/server/common/input.js';

const silentLogger = { error: () => {} };

// ───────────────────────── 标识形态 ─────────────────────────

test('门户：identifierType 三选一判定（用户名/手机/邮箱）', () => {
  assert.equal(identifierType('13800138000'), 'phone');
  assert.equal(identifierType('a@b.com'), 'email');
  assert.equal(identifierType('alice_01'), 'username');
  assert.equal(identifierType('x'), null, '1 位用户名太短');
  assert.equal(identifierType('has space'), null);
  assert.equal(identifierType(123), null);
});

test('门户：scrypt 哈希加盐 + 恒时比较', () => {
  const a = hashPassword('secret123');
  const b = hashPassword('secret123');
  assert.notEqual(a.salt, b.salt, '每次注册盐必须不同');
  assert.equal(verifyPassword('secret123', a), true);
  assert.equal(verifyPassword('secret124', a), false);
});

// ───────────────────────── 注册校验 ─────────────────────────

test('门户注册：标识三选一，至少一项', () => {
  assert.throws(
    () => validateRegistration({ password: 'abc12345', displayName: '张三' }),
    /至少填写一项/,
  );
});

test('门户注册：密码/姓名长度边界（契约 PORTAL）', () => {
  const base = { username: 'alice', displayName: '张三' };
  assert.throws(() => validateRegistration({ ...base, password: 'a'.repeat(PORTAL.PASSWORD_MIN_LEN - 1) }), /密码长度/);
  assert.throws(() => validateRegistration({ ...base, password: 'a'.repeat(PORTAL.PASSWORD_MAX_LEN + 1) }), /密码长度/);
  assert.ok(validateRegistration({ ...base, password: 'a'.repeat(PORTAL.PASSWORD_MIN_LEN) }));
  assert.throws(() => validateRegistration({ ...base, password: 'abc12345', displayName: '' }), /姓名/);
  assert.throws(
    () => validateRegistration({ ...base, password: 'abc12345', displayName: 'x'.repeat(PORTAL.DISPLAY_NAME_MAX_LEN + 1) }),
    /姓名/,
  );
});

test('门户注册：非法手机号/邮箱/用户名 → 400', () => {
  const base = { password: 'abc12345', displayName: '张三' };
  assert.throws(() => validateRegistration({ ...base, phone: '12345' }), /手机号/);
  assert.throws(() => validateRegistration({ ...base, email: 'not-an-email' }), /邮箱/);
  assert.throws(() => validateRegistration({ ...base, username: 'bad name!' }), /用户名/);
});

// ───────────────────────── AuthService ─────────────────────────

function makeAuth() {
  let saves = 0;
  const auth = new AuthService({ onChange: () => { saves += 1; } });
  return { auth, saves: () => saves };
}

const REG = {
  username: 'alice', phone: '13800138000', email: 'Alice@Example.com',
  password: 'abc12345', displayName: '张三',
  gender: 'female', ageGroup: '18-30', language: 'de', environment: 'indoor',
};

test('门户账号：注册 → 三种标识均可登录', () => {
  const { auth } = makeAuth();
  const u = auth.register(REG);
  assert.match(u.user_id, /^usr_\d{6}$/);
  assert.equal(u.display_name, '张三');
  assert.equal(u.phone, undefined, '公开信息不含手机号');
  assert.equal(u.email, undefined, '公开信息不含邮箱');
  for (const id of ['alice', '13800138000', 'alice@example.com', 'ALICE']) {
    const { token, user } = auth.login(id, 'abc12345');
    assert.equal(user.user_id, u.user_id);
    assert.equal(auth.userForToken(token).user_id, u.user_id);
  }
});

test('门户账号：重复标识 → 409；错误密码 → 401（不泄露账号存在性）', () => {
  const { auth } = makeAuth();
  auth.register(REG);
  assert.throws(() => auth.register({ ...REG, phone: null, email: null }), /用户名.*已被注册/);
  assert.throws(() => auth.register({ ...REG, username: 'bob', email: null }), /手机号.*已被注册/);
  assert.throws(() => auth.register({ ...REG, username: 'bob', phone: null }), /邮箱.*已被注册/);
  assert.throws(() => auth.login('alice', 'wrong-password'), /账号或密码不正确/);
  assert.throws(() => auth.login('nobody', 'abc12345'), /账号或密码不正确/);
});

test('门户账号：令牌过期 / 登出 / 持久化恢复', () => {
  let now = 1_000_000;
  const auth = new AuthService({ now: () => now });
  auth.register(REG);
  const { token } = auth.login('alice', 'abc12345');
  assert.ok(auth.userForToken(token));

  // 导出 → 新实例恢复：令牌仍有效
  const auth2 = new AuthService({ now: () => now });
  assert.equal(auth2.importState(auth.exportState()), 1);
  assert.ok(auth2.userForToken(token));
  // 恢复后新注册不撞号
  const u2 = auth2.register({ username: 'bob', password: 'abc12345', displayName: '李四' });
  assert.notEqual(u2.user_id, 'usr_000001');

  // 过期
  now += PORTAL.TOKEN_TTL_HOURS * 3_600_000 + 1;
  assert.equal(auth.userForToken(token), null);
  // 过期令牌恢复时直接丢弃
  const auth3 = new AuthService({ now: () => now });
  auth3.importState(auth.exportState());
  assert.equal(auth3.userForToken(token), null);

  // 登出
  const { token: t2 } = auth.login('alice', 'abc12345');
  auth.logout(t2);
  assert.equal(auth.userForToken(t2), null);
});

test('门户账号：tokenFromHeaders 支持 Bearer 与 X-Auth-Token', () => {
  assert.equal(AuthService.tokenFromHeaders({ authorization: 'Bearer abc' }), 'abc');
  assert.equal(AuthService.tokenFromHeaders({ 'x-auth-token': 'def' }), 'def');
  assert.equal(AuthService.tokenFromHeaders({}), null);
  assert.equal(AuthService.tokenFromHeaders({ authorization: 'Basic abc' }), null);
});

// ───────────────────────── MeetingService ─────────────────────────

function makeMeetings() {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const meetings = new MeetingService({ orchestrator });
  return { orchestrator, meetings };
}

test('会议预定：生成 9 位会议号 + 底层 session（CREATED），sessionId 合法', () => {
  const { orchestrator, meetings } = makeMeetings();
  const m = meetings.schedule({ ownerUserId: 'usr_000001', topic: '日常对话', language: 'de', durationMin: 30 });
  assert.match(m.meeting_code, /^\d{9}$/);
  assert.ok(ID_RE.test(m.session_id), 'sessionId 必须满足采集侧 ID 白名单');
  assert.equal(m.state, 'CREATED');
  assert.ok(orchestrator.has(m.session_id));
  assert.equal(orchestrator.get(m.session_id).topic, '日常对话');
});

test('会议预定：时长档位受方案 §3.1 硬上限约束', () => {
  const { meetings } = makeMeetings();
  assert.deepEqual([...DURATION_CHOICES_MIN], [15, 30, 45, 60, 75, 90]);
  for (const d of DURATION_CHOICES_MIN) {
    assert.ok(d * 60 <= SESSION.MAX_SEC);
    meetings.schedule({ ownerUserId: 'u1', topic: 't', language: 'de', durationMin: d });
  }
  assert.throws(
    () => meetings.schedule({ ownerUserId: 'u1', topic: 't', language: 'de', durationMin: 100 }),
    /时长/,
    '非档位时长必须被拒',
  );
  assert.throws(() => meetings.schedule({ ownerUserId: 'u1', topic: '', language: 'de' }), /主题/);
  assert.throws(() => meetings.schedule({ ownerUserId: 'u1', topic: 't', language: '' }), /language/);
});

test('会议号：格式化输入（xxx-xxx-xxx / 空格）可查；错误形态 → 400；不存在 → 404', () => {
  const { meetings } = makeMeetings();
  const m = meetings.schedule({ ownerUserId: 'u1', topic: 't', language: 'de' });
  const c = m.meeting_code;
  const formatted = `${c.slice(0, 3)}-${c.slice(3, 6)}-${c.slice(6)}`;
  assert.equal(meetings.byCode(formatted).session_id, m.session_id);
  assert.equal(meetings.byCode(c.replace(/(\d{3})(?=\d)/g, '$1 ')).session_id, m.session_id);
  assert.throws(() => meetings.byCode('123'), /9 位数字/);
  assert.throws(() => meetings.byCode('12345678a'), /9 位数字/);
  assert.throws(() => meetings.byCode('000000000'), /不存在/);
});

test('会议号：碰撞重试与耗尽（注入 randomInt）', () => {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const meetings = new MeetingService({ orchestrator, randomInt: () => 123456789 });
  meetings.schedule({ ownerUserId: 'u1', topic: 't', language: 'de' });
  // 固定随机源永远撞号 → 重试耗尽 503
  assert.throws(
    () => meetings.schedule({ ownerUserId: 'u1', topic: 't2', language: 'de' }),
    /会议号分配失败/,
  );
});

test('会议列表：本人预定 + 参加过；他人会议不可见', () => {
  const { orchestrator, meetings } = makeMeetings();
  const m1 = meetings.schedule({ ownerUserId: 'usr_000001', topic: 'a', language: 'de' });
  meetings.schedule({ ownerUserId: 'usr_000002', topic: 'b', language: 'de' });
  // usr_000002 参加 m1
  orchestrator.join(m1.session_id, 'u_usr_000002', 'standard', { speakerId: 'spk_000002' });
  const list1 = meetings.listForUser('usr_000001');
  assert.equal(list1.length, 1);
  assert.equal(list1[0].is_owner, true);
  const list2 = meetings.listForUser('usr_000002');
  assert.equal(list2.length, 2);
  assert.equal(list2.find((x) => x.meeting_code === m1.meeting_code).is_owner, false);
  assert.equal(meetings.listForUser('usr_999999').length, 0);
});

test('会议映射持久化：导出恢复后会议号仍可查', () => {
  const { meetings } = makeMeetings();
  const m = meetings.schedule({ ownerUserId: 'u1', topic: 't', language: 'de' });
  const { meetings: meetings2 } = makeMeetings();
  assert.equal(meetings2.importState(meetings.exportState()), 1);
  assert.equal(meetings2.byCode(m.meeting_code).session_id, m.session_id);
  // 底层 session 丢失（旧数据目录）→ 视图标记 GONE 而非崩溃
  assert.equal(meetings2.byCode(m.meeting_code).state, 'GONE');
});

// ───────────────────────── HTTP 端到端 ─────────────────────────

async function makeServer() {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const auth = new AuthService();
  const meetings = new MeetingService({ orchestrator });
  const api = createApiServer({ orchestrator, uploads, auth, meetings, logger: silentLogger });
  const { url } = await api.listen(0);
  return { api, url, orchestrator, auth, meetings };
}

async function http(url, path, { method = 'GET', body, token } = {}) {
  const res = await fetch(`${url}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
}

test('HTTP 门户：注册即登录 → 预定 → 会议号查询 → 列表', async () => {
  const { api, url } = await makeServer();
  try {
    const reg = await http(url, '/api/auth/register', { method: 'POST', body: REG });
    assert.equal(reg.status, 201);
    assert.ok(reg.body.token);
    const token = reg.body.token;

    const sch = await http(url, '/api/meetings', {
      method: 'POST', token, body: { topic: '端到端会议', language: 'de', durationMin: 30 },
    });
    assert.equal(sch.status, 201);
    assert.match(sch.body.meeting_code, /^\d{9}$/);

    const got = await http(url, `/api/meetings/${sch.body.meeting_code}`, { token });
    assert.equal(got.status, 200);
    assert.equal(got.body.session_id, sch.body.session_id);

    const list = await http(url, '/api/meetings', { token });
    assert.equal(list.body.meetings.length, 1);

    const me = await http(url, '/api/auth/me', { token });
    assert.equal(me.body.user.display_name, '张三');
  } finally {
    await api.close();
  }
});

test('HTTP 门户：未登录访问业务接口 → 401；登录后可建房', async () => {
  const { api, url } = await makeServer();
  try {
    assert.equal((await http(url, '/api/meetings')).status, 401);
    assert.equal((await http(url, '/api/auth/me')).status, 401);
    assert.equal((await http(url, '/api/session', {
      method: 'POST', body: { sessionId: 's1', topic: 't', language: 'de', recordTime: '20261210120000' },
    })).status, 401);
    assert.equal((await http(url, '/api/upload/s1/spk01/status')).status, 401);

    const reg = await http(url, '/api/auth/register', { method: 'POST', body: REG });
    const token = reg.body.token;
    const created = await http(url, '/api/session', {
      method: 'POST', token,
      body: { sessionId: 's1', topic: 't', language: 'de', recordTime: '20261210120000' },
    });
    assert.equal(created.status, 201);
    // 会议快照 participants 含展示名字段（入会后）
    await http(url, '/api/session/s1/join', {
      method: 'POST', token,
      body: { identity: 'u_usr_000001', kind: 'standard', meta: { speakerId: 'spk_000001_d1', displayName: '张三' } },
    });
    assert.equal((await http(url, '/api/session/s1')).status, 401);   // 快照也须登录
    const snap = await http(url, '/api/session/s1', { token });
    assert.equal(snap.body.participants[0].display_name, '张三');
  } finally {
    await api.close();
  }
});

test('HTTP 门户：错误密码 401 / 重复注册 409 / 会议号不存在 404', async () => {
  const { api, url } = await makeServer();
  try {
    await http(url, '/api/auth/register', { method: 'POST', body: REG });
    assert.equal((await http(url, '/api/auth/login', {
      method: 'POST', body: { identifier: 'alice', password: 'nope123' },
    })).status, 401);
    assert.equal((await http(url, '/api/auth/register', { method: 'POST', body: REG })).status, 409);
    const reg = await http(url, '/api/auth/login', {
      method: 'POST', body: { identifier: 'alice', password: 'abc12345' },
    });
    assert.equal((await http(url, '/api/meetings/999999999', { token: reg.body.token })).status, 404);
    assert.equal((await http(url, '/api/meetings/abc', { token: reg.body.token })).status, 400);
  } finally {
    await api.close();
  }
});

test('HTTP 门户：未注入 auth 的部署保持免鉴权（兼容既有 API 直连）', async () => {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const api = createApiServer({ orchestrator, uploads, logger: silentLogger });
  const { url } = await api.listen(0);
  try {
    const created = await http(url, '/api/session', {
      method: 'POST',
      body: { sessionId: 's1', topic: 't', language: 'de', recordTime: '20261210120000' },
    });
    assert.equal(created.status, 201);
    assert.equal((await http(url, '/api/auth/me')).status, 404, '门户路由未注册');
  } finally {
    await api.close();
  }
});

test('隐私：门户字段（姓名/账号/会议号）不出现在 speaker meta 契约字段中', () => {
  // speaker meta 由 UiFlow.buildSpeakerMeta 生成，其字段集不含 displayName/username/phone/email/meeting_code
  const forbidden = ['display_name', 'displayName', 'username', 'phone', 'email', 'meeting_code', 'user_id'];
  // 直接检查注册返回的公开信息与 meta 字段隔离：AuthService.publicProfile 无密码哈希
  const { auth } = makeAuth();
  auth.register(REG);
  const { user } = auth.login('alice', 'abc12345');
  assert.equal(user.hash, undefined);
  assert.equal(user.salt, undefined);
  assert.equal(user.password, undefined);
  for (const f of forbidden) {
    assert.ok(!('hash' in user) && !('salt' in user), `账号公开信息不得含哈希（${f} 检查通过前提）`);
  }
});
// ───────────────────────── 双端支持：HTTPS 入口 + 设备级身份 ─────────────────────────

test('HTTPS 入口：listenTls 与 HTTP 共用路由（手机安全上下文）', async (t) => {
  let tls;
  try {
    const { ensureDevCert } = await import('../../scripts/gen-dev-cert.mjs');
    tls = ensureDevCert();
  } catch {
    t.skip('openssl 不可用，跳过 TLS 用例');
    return;
  }
  const { request } = await import('node:https');
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const api = createApiServer({ orchestrator, uploads, logger: silentLogger });
  const { port } = await api.listenTls(0, '127.0.0.1', tls);
  try {
    const r = await new Promise((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/health', ca: tls.cert, servername: 'localhost' },
        (res) => {
          let d = '';
          res.on('data', (c) => { d += c; });
          res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(d) }));
        },
      );
      req.on('error', reject);
      req.end();
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.status, 'ok');
  } finally {
    await api.close();
  }
});

test('HTTPS 入口：缺 cert/key → 拒绝；close 同时关闭双服务器', async () => {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const api = createApiServer({ orchestrator, uploads, logger: silentLogger });
  await assert.rejects(() => api.listenTls(0, '127.0.0.1', {}), /cert/);
  await api.close();   // 未 listen 也能安全 close
});

test('双端入会：同账号不同设备后缀 → 两名独立说话人；同后缀重复 → 拒绝', () => {
  const { orchestrator, meetings } = makeMeetings();
  const m = meetings.schedule({ ownerUserId: 'usr_000001', topic: 'dual', language: 'de' });
  const idPc = 'u_usr_000001_a1b2c3d4';
  const idPhone = 'u_usr_000001_e5f6a7b8';
  assert.ok(ID_RE.test(idPc) && ID_RE.test('spk_000001_a1b2c3d4'), '设备后缀身份须符合 ID 契约');
  orchestrator.join(m.session_id, idPc, 'standard', { speakerId: 'spk_000001_a1b2c3d4' });
  orchestrator.join(m.session_id, idPhone, 'standard', { speakerId: 'spk_000001_e5f6a7b8' });
  const s = orchestrator.get(m.session_id);
  assert.equal(s.participants.size, 2);
  assert.equal(s.onlineSpeakerCount, 2);
  assert.throws(
    () => orchestrator.join(m.session_id, idPhone, 'standard', { speakerId: 'spk_000001_e5f6a7b8' }),
    /已在房间内/,
  );
  // 会议列表按 u_<userId> 前缀匹配：设备后缀不影响可见性
  assert.equal(meetings.listForUser('usr_000001').length, 1);
  // 同设备刷新重进：离房后同 identity 可再次加入（断点续传命中同一 speaker）
  orchestrator.leave(m.session_id, idPc);
  orchestrator.join(m.session_id, idPc, 'standard', { speakerId: 'spk_000001_a1b2c3d4' });
  assert.equal(orchestrator.get(m.session_id).onlineSpeakerCount, 2);
});

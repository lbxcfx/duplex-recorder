/**
 * 数据采集授权协议（portal/consent.js + API 路由）测试。
 *
 * 覆盖：身份证校验位、字段校验（中/英两版）、签名图校验、可签资格
 * （未结束/未参加/重复签署）、记录持久化与重启恢复、PDF 下载鉴权、HTTP 端到端。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import zlib from 'node:zlib';

import {
  ConsentService, isValidCnIdNo, validateConsentFields, decodeSignaturePng, loadConsentDocs,
} from '../../src/server/portal/consent.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { AuthService } from '../../src/server/portal/auth.js';
import { MeetingService } from '../../src/server/portal/meetings.js';
import { createApiServer } from '../../src/server/api/server.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';
import { CONSENT } from '../../contracts/index.js';

const silentLogger = { error: () => {} };

/** 最小合法 PNG（w×h 灰底）——签名图校验只查魔数/尺寸/大小 */
function makePng(w = 300, h = 120) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 0;   // 8-bit gray
  const crcTable = [...Array(256)].map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (buf) => {
    let c = 0xffffffff;
    for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, sum]);
  };
  const raw = Buffer.alloc(h * (1 + w));   // 每行：filter 字节 + 像素
  for (let y = 0; y < h; y += 1) raw[y * (1 + w)] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const DOCS = {
  zh: { title: '语音数据录制与授权声明书', clauses: ['一、…', '二、…'] },
  en: { title: 'Voice Data …', clauses: ['1. …', '2. …'] },
};
const FIELDS_ZH = {
  name: '王小明', id_no: '11010519491231002X', phone: '13800138000', address: '北京市朝阳区某街道 1 号',
};
const PNG_B64 = makePng().toString('base64');

/** 假渲染器：写一个占位 PDF（渲染本身由 python 侧脚本测试） */
const fakeRenderer = async ({ specPath }) => {
  const spec = JSON.parse(readFileSync(specPath, 'utf8'));
  writeFileSync(spec.out_pdf, Buffer.from('%PDF-1.4 fake-consent-pdf'));
};

function makeService() {
  const clock = new FakeClock(0);
  const orchestrator = new SessionOrchestrator({ clock });
  const root = mkdtempSync(join(tmpdir(), 'consent-'));
  const svc = new ConsentService({
    root, orchestrator, docs: DOCS, partyB: '某某科技有限公司', renderer: fakeRenderer,
    now: () => 1797220000000,
  });
  return { clock, orchestrator, svc, root };
}

/** 建一场 CLOSED 的会议，userIds 依次以 u_<id>_dev 身份入会并离开 */
function endedSession(orchestrator, clock, sessionId, userIds) {
  orchestrator.createSession({
    sessionId, topic: 't', topicPrompt: '', aiTopicCards: [], language: 'zh', recordTime: '20261214',
  });
  for (const u of userIds) orchestrator.join(sessionId, `u_${u}_dev`, 'standard', { speakerId: `spk_${u}_dev` });
  orchestrator.startRecording(sessionId);
  clock.advance(120_000);   // 录 2 分钟（T_end 必须晚于 T0）
  orchestrator.endRecording(sessionId, 'manual');
  orchestrator.close(sessionId, 'all-chunks-confirmed');
}

// ───────────────────────── 纯函数 ─────────────────────────

test('consent：大陆身份证校验位', () => {
  assert.equal(isValidCnIdNo('11010519491231002X'), true);
  assert.equal(isValidCnIdNo('110105194912310020'), false, '校验位错误');
  assert.equal(isValidCnIdNo('11010519491231002'), false, '17 位');
  assert.equal(isValidCnIdNo('abcdefghijklmnopqr'), false);
});

test('consent：字段全手动填写；中文版强制身份证格式', () => {
  assert.deepEqual(validateConsentFields('zh', FIELDS_ZH), FIELDS_ZH);
  assert.throws(() => validateConsentFields('zh', { ...FIELDS_ZH, id_no: '123' }), /身份证号/);
  assert.throws(() => validateConsentFields('zh', { ...FIELDS_ZH, name: '' }), /name 必填/);
  assert.throws(() => validateConsentFields('zh', { ...FIELDS_ZH, phone: 'abc' }), /联系电话/);
  assert.throws(() => validateConsentFields('zh', { ...FIELDS_ZH, address: '短' }), /address 长度/);
  // 英文版：护照号/海外证件按可打印字符放行
  assert.equal(validateConsentFields('en', { ...FIELDS_ZH, id_no: 'P1234567', phone: '+49 30 123456' }).id_no, 'P1234567');
});

test('consent：签名图必须是尺寸合理的 PNG 且不超限', () => {
  assert.ok(decodeSignaturePng(PNG_B64) instanceof Buffer);
  assert.ok(decodeSignaturePng(`data:image/png;base64,${PNG_B64}`) instanceof Buffer);
  assert.throws(() => decodeSignaturePng(Buffer.from('JPEGDATA').toString('base64')), /PNG/);
  assert.throws(() => decodeSignaturePng(''), /signature_png 必填/);
  assert.throws(
    () => decodeSignaturePng(makePng(300, 120).toString('base64') + 'A'.repeat(CONSENT.MAX_SIGNATURE_BYTES * 2)),
    /字节/,
  );
});

test('consent：模板文件缺失 → 功能禁用而非崩溃', () => {
  assert.equal(loadConsentDocs('/nonexistent/consent-docs.json'), null);
});

// ───────────────────────── 签署流程 ─────────────────────────

test('consent：会议未结束/未参加/重复签署分别拦截', async () => {
  const { clock, orchestrator, svc } = makeService();
  orchestrator.createSession({
    sessionId: 'de_t_open', topic: 't', topicPrompt: '', aiTopicCards: [], language: 'zh', recordTime: '20261214',
  });
  assert.deepEqual(svc.eligibility('de_t_open', 'usr_1'), { can_sign: false, reason: 'not_ended' });

  endedSession(orchestrator, clock, 'de_t_1', ['usr_1', 'usr_2']);
  assert.equal(svc.eligibility('de_t_1', 'usr_1').can_sign, true);
  assert.deepEqual(svc.eligibility('de_t_1', 'usr_9'), { can_sign: false, reason: 'not_joined' });
  assert.deepEqual(svc.eligibility('de_t_missing', 'usr_1'), { can_sign: false, reason: 'no_session' });

  const r = await svc.sign({
    userId: 'usr_1', sessionId: 'de_t_1', docLang: 'zh', fields: FIELDS_ZH,
    signaturePng: PNG_B64, agreed: true, adult: true, signDevice: 'touch',
  });
  assert.equal(r.consent_id.startsWith('csn_'), true);
  assert.match(r.pdf_sha256, /^[0-9a-f]{64}$/);
  assert.equal(r.sign_device, 'touch');
  await assert.rejects(svc.sign({
    userId: 'usr_1', sessionId: 'de_t_1', docLang: 'zh', fields: FIELDS_ZH,
    signaturePng: PNG_B64, agreed: true, adult: true,
  }), /已授权/);
});

test('consent：未勾选同意/未成年/桌面签名（默认禁）均 400', async () => {
  const { clock, orchestrator, svc } = makeService();
  endedSession(orchestrator, clock, 'de_t_2', ['usr_a']);
  const base = {
    userId: 'usr_a', sessionId: 'de_t_2', docLang: 'zh', fields: FIELDS_ZH, signaturePng: PNG_B64,
  };
  await assert.rejects(svc.sign({ ...base, adult: true }), /已阅读/);
  await assert.rejects(svc.sign({ ...base, agreed: true }), /18 周岁/);
  await assert.rejects(
    svc.sign({ ...base, agreed: true, adult: true, signDevice: 'desktop' }),
    /手机/,
  );
});

test('consent：记录落盘可被新实例恢复；PDF 仅本人/运维可读', async () => {
  const { clock, orchestrator, svc, root } = makeService();
  endedSession(orchestrator, clock, 'de_t_3', ['usr_b', 'usr_c']);
  await svc.sign({
    userId: 'usr_b', sessionId: 'de_t_3', docLang: 'en',
    fields: { ...FIELDS_ZH, id_no: 'P999' }, signaturePng: PNG_B64, agreed: true, adult: true,
  });
  const reopened = new ConsentService({
    root, orchestrator, docs: DOCS, renderer: fakeRenderer,
  });
  assert.equal(reopened.eligibility('de_t_3', 'usr_b').reason, 'signed');
  assert.equal(reopened.listForUser('usr_b').length, 1);
  assert.equal(reopened.listForUser('usr_c').length, 0);
  assert.ok(reopened.getPdf('de_t_3', 'usr_b', 'usr_b', false));
  assert.equal(reopened.getPdf('de_t_3', 'usr_b', 'usr_c', false), null, '他人不可读');
  assert.ok(reopened.getPdf('de_t_3', 'usr_b', 'ops', true), '运维可读');
});

// ───────────────────────── HTTP 端到端 ─────────────────────────

test('consent API：注册→参会→结束→签署→查询→下载 全链路', async () => {
  const clock = new FakeClock(0);
  const orchestrator = new SessionOrchestrator({ clock });
  const store = new InMemoryObjectStore();
  const auth = new AuthService({ now: () => 1797220000000 });
  const meetings = new MeetingService({ orchestrator, now: () => 1797220000000 });
  const consent = new ConsentService({
    root: mkdtempSync(join(tmpdir(), 'consent-api-')),
    orchestrator, docs: DOCS, partyB: '某某科技', renderer: fakeRenderer,
  });
  const api = createApiServer({
    orchestrator, uploads: new ChunkUploadService({ store }),
    auth, meetings, consent, logger: silentLogger,
  });
  const { url } = await api.listen(0, '127.0.0.1');
  try {
    const reg = await (await fetch(`${url}/api/auth/register`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'csigner', password: 'abc12345', displayName: '张三', gender: 'male', ageGroup: '18-30', language: 'zh', environment: 'indoor' }),
    })).json();
    const H = { 'Content-Type': 'application/json', Authorization: `Bearer ${reg.token}` };

    const st = await (await fetch(`${url}/api/consent/status`, { headers: H })).json();
    assert.equal(st.ready, true);
    assert.equal(st.allow_desktop_sign, false);

    const doc = await (await fetch(`${url}/api/consent/doc?lang=zh`, { headers: H })).json();
    assert.equal(doc.lang, 'zh');
    assert.equal(doc.party_b, '某某科技');
    assert.ok(doc.doc.clauses.length >= 2);

    // 预定 + 入会 + 结束（主持人）
    const m = await (await fetch(`${url}/api/meetings`, {
      method: 'POST', headers: H,
      body: JSON.stringify({ topic: '授权链路', language: 'zh', durationMin: 15, startAt: Date.now() }),
    })).json();
    const identity = `u_${reg.user.user_id}_dev1`;
    const speakerId = `spk_${reg.user.user_id.replace(/^usr_/, '')}_dev1`;
    await fetch(`${url}/api/session/${m.session_id}/join`, {
      method: 'POST', headers: H, body: JSON.stringify({ identity, meta: { speakerId } }),
    });
    await fetch(`${url}/api/session/${m.session_id}/start`, { method: 'POST', headers: H, body: '{}' });
    clock.advance(120_000);   // 录 2 分钟再收
    const endRes = await fetch(`${url}/api/session/${m.session_id}/end`, {
      method: 'POST', headers: H, body: JSON.stringify({ reason: 'manual' }),
    });
    assert.equal(endRes.status, 200, await endRes.text());
    // 全员离开后关房（模拟尾块齐备的运维路径）
    await fetch(`${url}/api/session/${m.session_id}/leave`, {
      method: 'POST', headers: H, body: JSON.stringify({ identity }),
    });
    await fetch(`${url}/api/session/${m.session_id}/close`, {
      method: 'POST', headers: { ...H, 'X-Admin-Token': '' }, body: JSON.stringify({ reason: 'timeout' }),
    }).catch(() => {});

    const mine0 = await (await fetch(`${url}/api/consent/mine`, { headers: H })).json();
    assert.equal(mine0.eligibility[m.session_id]?.can_sign, true);

    const signRes = await fetch(`${url}/api/consent/sign`, {
      method: 'POST', headers: H,
      body: JSON.stringify({
        session_id: m.session_id, doc_lang: 'zh', fields: FIELDS_ZH,
        signature_png: PNG_B64, agreed: true, adult: true, sign_device: 'touch',
      }),
    });
    if (signRes.status !== 201) assert.fail(`签署失败 ${signRes.status}：${await signRes.text()}`);
    const signed = await signRes.json();

    const mine1 = await (await fetch(`${url}/api/consent/mine`, { headers: H })).json();
    assert.equal(mine1.items.length, 1);
    assert.equal(mine1.items[0].consent_id, signed.consent_id);
    assert.equal(mine1.eligibility[m.session_id].reason, 'signed');

    const pdf = await fetch(`${url}/api/consent/pdf/${m.session_id}`, { headers: H });
    assert.equal(pdf.status, 200);
    assert.equal(pdf.headers.get('content-type'), 'application/pdf');
    assert.match(Buffer.from(await pdf.arrayBuffer()).toString(), /fake-consent-pdf/);

    // 未登录 → 401
    assert.equal((await fetch(`${url}/api/consent/mine`)).status, 401);
  } finally {
    await api.close();
  }
});

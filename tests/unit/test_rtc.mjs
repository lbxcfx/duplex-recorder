/**
 * 会中实时收听（WebRTC / LiveKit）：令牌签发、令牌接口鉴权、WS 下行开关。
 * 录音链路不受影响（参考轨仍走 WS 上行）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';

import { createLiveKitToken, liveKitConfigFromEnv } from '../../src/server/rtc/livekit.js';
import { liveKitLevelToDb, RtcListener } from '../../src/client/net/rtc-listen.js';
import { AuthService } from '../../src/server/portal/auth.js';
import { MeetingService } from '../../src/server/portal/meetings.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { createApiServer } from '../../src/server/api/server.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore } from '../../src/server/upload/store.js';

const RTC = { url: 'wss://example.test', apiKey: 'APIkey', apiSecret: 'secret-secret-secret' };

function decode(token) {
  const [h, p, sig] = token.split('.');
  const parse = (s) => JSON.parse(Buffer.from(s, 'base64url').toString('utf8'));
  return { header: parse(h), payload: parse(p), sig, unsigned: `${h}.${p}` };
}

test('LiveKit 令牌：HS256 签名可验、授权限定本场房间与身份', () => {
  const tok = createLiveKitToken({ ...RTC, room: 'de_1', identity: 'u_usr_000001_ab_1', name: '张三', nowSec: 1000 });
  const { header, payload, sig, unsigned } = decode(tok);
  assert.equal(header.alg, 'HS256');
  assert.equal(sig, createHmac('sha256', RTC.apiSecret).update(unsigned).digest('base64url'));
  assert.equal(payload.iss, RTC.apiKey);
  assert.equal(payload.sub, 'u_usr_000001_ab_1');
  assert.equal(payload.name, '张三');
  assert.equal(payload.video.room, 'de_1');
  assert.equal(payload.video.roomJoin, true);
  assert.deepEqual(payload.video.canPublishSources, ['microphone'], '只能发布麦克风');
  assert.equal(payload.video.canPublishData, false);
  assert.ok(payload.exp > 1000 && payload.nbf < 1000);
  assert.throws(() => createLiveKitToken({ ...RTC, apiSecret: '', room: 'r', identity: 'i' }), /未配置/);
});

test('LiveKit 配置：三项齐全才启用', () => {
  assert.equal(liveKitConfigFromEnv({}), null);
  assert.equal(liveKitConfigFromEnv({ LIVEKIT_URL: 'wss://x', LIVEKIT_API_KEY: 'k' }), null);
  assert.deepEqual(
    liveKitConfigFromEnv({ LIVEKIT_URL: 'wss://x', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 's' }),
    { url: 'wss://x', apiKey: 'k', apiSecret: 's' },
  );
});

test('客户端：LiveKit 电平 → dBFS', () => {
  assert.equal(liveKitLevelToDb(0), -Infinity);
  assert.equal(liveKitLevelToDb(1), 0);
  assert.ok(Math.abs(liveKitLevelToDb(0.1) + 20) < 1e-9);
});

// ── HTTP：令牌接口 ──

async function makeServer(rtc) {
  const orchestrator = new SessionOrchestrator({ clock: new FakeClock() });
  const uploads = new ChunkUploadService({ store: new InMemoryObjectStore() });
  const auth = new AuthService();
  const meetings = new MeetingService({ orchestrator });
  const api = createApiServer({ orchestrator, uploads, auth, meetings, rtc, logger: { error: () => {} } });
  const { url } = await api.listen(0);
  return { api, url, orchestrator };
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

const REG = (u) => ({
  username: u, password: 'abc12345', displayName: '张三',
  gender: 'female', ageGroup: '18-30', language: 'de', environment: 'indoor',
});

async function setupMeeting(url) {
  const a = (await http(url, '/api/auth/register', { method: 'POST', body: REG('alice') })).body;
  const b = (await http(url, '/api/auth/register', { method: 'POST', body: REG('bob') })).body;
  const m = (await http(url, '/api/meetings', {
    method: 'POST', token: a.token, body: { topic: 't', language: 'de', durationMin: 30 },
  })).body;
  return { a, b, sid: m.session_id };
}

test('HTTP /rtc：在会、录制中、本人身份 → 签发令牌；其余拒绝', async () => {
  const { api, url } = await makeServer(RTC);
  try {
    const { a, b, sid } = await setupMeeting(url);
    const idA = `u_${a.user.user_id}_dev1_1`;
    const post = (token, identity) => http(url, `/api/session/${sid}/rtc`, { method: 'POST', token, body: { identity, name: '张三' } });

    assert.equal((await post(null, idA)).status, 401, '未登录');
    assert.equal((await post(b.token, idA)).status, 403, '不能替别人申请');
    assert.equal((await post(a.token, idA)).status, 409, '未开始录制');

    await http(url, `/api/session/${sid}/start`, { method: 'POST', token: a.token, body: {} });
    assert.equal((await post(a.token, idA)).status, 403, '不在会中');

    await http(url, `/api/session/${sid}/join`, { method: 'POST', token: a.token, body: { identity: idA, kind: 'standard' } });
    const ok = await post(a.token, idA);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.enabled, true);
    assert.equal(ok.body.url, RTC.url);
    const { payload } = decode(ok.body.token);
    assert.equal(payload.sub, idA);
    assert.equal(payload.video.room, sid);

    await http(url, `/api/session/${sid}/leave`, { method: 'POST', token: a.token, body: { identity: idA } });
    assert.equal((await post(a.token, idA)).status, 403, '离会后不再签发');
  } finally {
    await api.close();
  }
});

test('HTTP /rtc：未配置 LiveKit → enabled:false（客户端走 WS 收听）', async () => {
  const { api, url } = await makeServer(null);
  try {
    const { a, sid } = await setupMeeting(url);
    const r = await http(url, `/api/session/${sid}/rtc`, {
      method: 'POST', token: a.token, body: { identity: `u_${a.user.user_id}_d_1` },
    });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { enabled: false });
  } finally {
    await api.close();
  }
});

// ── 客户端 RtcListener（注入假 SDK） ──

function fakeSdk() {
  const handlers = new Map();
  const log = [];
  class Room {
    constructor(opts) { this.opts = opts; this.state = 'disconnected'; this.canPlaybackAudio = true; this.remoteParticipants = new Map(); Room.last = this; }

    on(ev, fn) { handlers.set(ev, fn); return this; }

    async connect(url, token) { log.push(['connect', url, token]); this.state = 'connected'; }

    async disconnect() { log.push(['disconnect']); this.state = 'disconnected'; }

    async startAudio() { log.push(['startAudio']); }

    async switchActiveDevice(kind, id) { log.push(['sink', kind, id]); }

    get localParticipant() {
      return {
        publishTrack: async (track, opts) => {
          log.push(['publish', track.enabled, opts.source, opts.dtx]);
          const pub = {
            track: { replaceTrack: async (t) => log.push(['replace', t.enabled]) },
            mute: async () => log.push(['mute']),
            unmute: async () => log.push(['unmute']),
          };
          return pub;
        },
      };
    }
  }
  const sdk = {
    Room,
    RoomEvent: {
      TrackSubscribed: 'ts', TrackUnsubscribed: 'tu', AudioPlaybackStatusChanged: 'ap',
      Reconnecting: 'rg', Reconnected: 'rd', Disconnected: 'dc',
    },
    Track: { Kind: { Audio: 'audio' }, Source: { Microphone: 'microphone' } },
    AudioPresets: { speech: {} },
  };
  return { sdk, handlers, log };
}

function fakeTrack() {
  const clones = [];
  return {
    clones,
    clone() {
      const c = { enabled: true, stopped: false, stop() { this.stopped = true; } };
      clones.push(c);
      return c;
    },
  };
}

test('RtcListener：发布克隆轨道（原轨道不动）；静音入会克隆先禁用并 mute', async () => {
  const { sdk, log } = fakeSdk();
  const mic = fakeTrack();
  const r = new RtcListener({ sdk });
  await r.connect({ url: 'wss://x', token: 't', micTrack: mic, muted: true, listening: true });
  assert.equal(mic.clones.length, 1, '发布的是克隆');
  assert.equal(mic.clones[0].enabled, false, '静音入会：克隆禁用，一帧不外发');
  assert.deepEqual(log.find((e) => e[0] === 'publish'), ['publish', false, 'microphone', true]);
  assert.ok(log.some((e) => e[0] === 'mute'));
  await r.setMuted(false);
  assert.ok(log.some((e) => e[0] === 'unmute'));
  await r.close();
  assert.equal(mic.clones[0].stopped, true, '离开时停止克隆轨道');
});

test('RtcListener：非主动断开 → onLost（回退 WS）；主动 close 不触发', async () => {
  const { sdk, handlers } = fakeSdk();
  let lost = null;
  const r = new RtcListener({ sdk, onLost: (i) => { lost = i; } });
  await r.connect({ url: 'wss://x', token: 't', micTrack: fakeTrack(), muted: false, listening: true });
  handlers.get('dc')('SIGNAL_CLOSE');
  assert.deepEqual(lost, { reason: 'SIGNAL_CLOSE' });

  const s2 = fakeSdk();
  let lost2 = null;
  const r2 = new RtcListener({ sdk: s2.sdk, onLost: (i) => { lost2 = i; } });
  await r2.connect({ url: 'wss://x', token: 't', micTrack: fakeTrack(), muted: false, listening: true });
  await r2.close();
  s2.handlers.get('dc')('CLIENT_INITIATED');
  assert.equal(lost2, null);
  await r.close();
});

test('RtcListener：换麦替换为新克隆并保持静音态', async () => {
  const { sdk, log } = fakeSdk();
  const r = new RtcListener({ sdk });
  const first = fakeTrack();
  await r.connect({ url: 'wss://x', token: 't', micTrack: first, muted: false, listening: true });
  await r.setMuted(true);
  const second = fakeTrack();
  await r.replaceMicTrack(second);
  assert.deepEqual(log.find((e) => e[0] === 'replace'), ['replace', false], '新克隆沿用静音态');
  assert.equal(first.clones[0].stopped, true, '旧克隆释放');
  await r.close();
});

/**
 * M10 浏览器接线（腾讯会议式门户外壳）：
 *   注册/登录 → 主页（预定/加入/快速会议）→ 会前设备检测 → 会中 → 上传结算。
 *
 * 全部采集业务规则复用既有模块（UiFlow / CaptureEngine / ChunkAssembler /
 * ChunkBuffer / ChunkUploader），本文件只做 DOM 与网络接线。
 * 隐私：姓名/账号仅门户与会中界面显示，buildSpeakerMeta() 不含任何身份字段
 * （方案 §5.1 L-d）；会议号只是 session 的别名，录制契约不变。
 */
import { A, BUFFER, SESSION, RTT } from '../contracts/index.js';
import { UiFlow, Stage } from '../src/client/ui/flow.js';
import {
  METER_SEGMENTS, rmsLevel, rmsToDbfs, dbToSegments, METER_MIN_DB,
  makeSpeakerTestTone, organizeDevices, clampVolume,
  MIC_VOICE_THRESHOLD_DB, MIC_VOICE_HOLD_MS,
  voiceBandRms, voiceLikeLevelDb, isVirtualAudioDevice, prejoinGate,
  SPEECH_INDICATOR_DB, SPEECH_INDICATOR_RELEASE_MS,
} from '../src/client/ui/devicetest.js';
import { CaptureEngine, CAPTURE_CONSTRAINTS } from '../src/client/capture/capture.js';
import { ChunkAssembler, ChunkBuffer } from '../src/client/chunker/buffer.js';
import { IndexedDbChunkStore } from '../src/client/chunker/store.js';
import { ChunkUploader } from '../src/client/chunker/uploader.js';

const $ = (id) => document.getElementById(id);

/**
 * 时钟跳变判定阈值（方案 §3.3.3 未给具体数值，工程取值）：
 * 墙上时钟与单调时钟的差值突变超过 500ms 视为跳变（用户改系统时间 / NTP 大幅校准）。
 */
const CLOCK_JUMP_THRESHOLD_MS = 500;

// ───────────────────────── 门户状态 ─────────────────────────

let authToken = localStorage.getItem('duplex.token') ?? null;
let authUser = null;   // {user_id, display_name, language, gender, age_group, environment}
/** 当前待入会/在会会议：{code, sessionId, topic, language} */
let pendingMeeting = null;

/**
 * 设备后缀：同一账号允许电脑 + 手机同时入会（各自独立说话人轨道）。
 * identity = u_<userId>_<deviceSuffix>，speakerId = spk_<num>_<deviceSuffix>。
 * 每浏览器实例持久化一份（localStorage），刷新/重进不变 → 断点续传与
 * 幂等重放仍命中同一 speaker；会议列表按 u_<userId> 前缀匹配不受影响。
 */
function deviceSuffix() {
  let s = localStorage.getItem('duplex.device');
  if (!s || !/^[a-z0-9]{4,8}$/.test(s)) {
    const buf = new Uint8Array(4);
    crypto.getRandomValues(buf);
    s = [...buf].map((b) => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('duplex.device', s);
  }
  return s;
}
const DEVICE_SUFFIX = deviceSuffix();

/**
 * 账号形态判定（与后端 auth.js identifierType 同一规则，单一真相源为契约校验语义）：
 * 11 位 1 开头 → 手机号；含 @ 与域名 → 邮箱；2–32 位字母/数字/_/- → 用户名。
 * @param {string} s
 * @returns {'username'|'phone'|'email'|null}
 */
function identifierTypeClient(s) {
  if (typeof s !== 'string') return null;
  const v = s.trim();
  if (/^1\d{10}$/.test(v)) return 'phone';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v)) return 'email';
  if (/^[A-Za-z0-9_-]{2,32}$/.test(v)) return 'username';
  return null;
}
/** 移动端判定（仅影响界面提示与默认名称后缀，不影响采集契约） */
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent)
  || (navigator.maxTouchPoints > 1 && /Macintosh/.test(navigator.userAgent));

// ───────────────────────── 采集状态（每场会议重置） ─────────────────────────

let flow = new UiFlow({ clock: { nowMs: () => performance.now() } });
/** @type {CaptureEngine|null} */
let capture = null;
/** @type {AudioContext|null} */
let audioCtx = null;
/** @type {WebSocket|null} */
let ws = null;
/** @type {ChunkAssembler|null} */
let assembler = null;
/** @type {ChunkBuffer|null} */
let buffer = null;
let sessionId = '';
let speakerId = '';
let identity = '';
let joinedAtMonoMs = 0;
let rttSamples = [];
/**
 * worklet 回报的权威边界事件（方案 §3.2 L-a）：
 * audio_sample_index 为权威边界，click_mono_ms 仅诊断用。
 */
let boundaryEvents = [];
let overflowEvents = [];
let pendingMuteClick = null;
let clockJumpDetected = false;
let clockBaseOffset = null;
let elapsedTimer = null;
let pingTimer = null;
let uploadTimer = null;
let settling = false;
/** @type {ChunkUploader|null} */
let activeUploader = null;
let bgUploading = false;
/** @type {WakeLockSentinel|null} */
let wakeLock = null;
let localRecordingStopped = false;
let overflowStartIndex = null;
let lastBoundarySeen = 0;
/** identity → 是否闭麦（会中成员头像角标） */
const mutedMap = new Map();
/** 入会时是否开麦（加入弹窗勾选项） */
let joinMicOn = true;
/** 会中展示名（加入弹窗可改） */
let roomDisplayName = '';

function resetAttempt() {
  flow = new UiFlow({ clock: { nowMs: () => performance.now() } });
  capture = null;
  audioCtx = null;
  ws = null;
  assembler = null;
  buffer = null;
  sessionId = '';
  speakerId = '';
  identity = '';
  joinedAtMonoMs = 0;
  rttSamples = [];
  boundaryEvents = [];
  overflowEvents = [];
  pendingMuteClick = null;
  clockJumpDetected = false;
  clockBaseOffset = null;
  clearInterval(elapsedTimer);
  clearInterval(pingTimer);
  clearInterval(uploadTimer);
  stopSpeechIndicator();
  settling = false;
  activeUploader = null;
  bgUploading = false;
  localRecordingStopped = false;
  overflowStartIndex = null;
  lastBoundarySeen = 0;
  mutedMap.clear();
  $('room-banner').hidden = true;
  $('room-banner').textContent = '';
  $('btn-mute').disabled = false;
  $('btn-end').disabled = false;
  $('members-panel').hidden = true;
}

// ───────────────────────── 视图与提示 ─────────────────────────

const VIEWS = ['view-auth', 'view-home', 'view-prejoin', 'view-room', 'view-uploading', 'view-done', 'view-failed'];
function showView(id) {
  for (const v of VIEWS) $(v).hidden = v !== id;
}
function openModal(id) { $(id).hidden = false; }
function closeModal(id) { $(id).hidden = true; }
for (const btn of document.querySelectorAll('.modal-close[data-close]')) {
  btn.addEventListener('click', () => closeModal(btn.dataset.close));
}

let toastTimer = null;
function toast(msg, ms = 2600) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}

function fail(reason) {
  $('failed-reason').textContent = reason;
  showView('view-failed');
  cleanupMedia();
}

function cleanupMedia() {
  clearInterval(elapsedTimer);
  clearInterval(pingTimer);
  clearInterval(uploadTimer);
  stopSpeechIndicator();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  capture?.stop().catch(() => {});
  capture = null;
  audioCtx?.close().catch(() => {});
  audioCtx = null;
  try { ws?.close(); } catch { /* 已关闭 */ }
  ws = null;
}

// ───────────────────────── 网络 ─────────────────────────

async function api(path, method = 'GET', body = undefined) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (authToken) headers.Authorization = `Bearer ${authToken}`;
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    const err = new Error('无法连接服务：请确认服务已启动（或刷新页面重试）');
    err.status = 0;
    throw err;
  }
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = text; }
  if (!res.ok) {
    if (res.status === 401 && authToken) {
      // 令牌过期：回登录页（采集中的结算请求除外——结算期令牌刚刷新过不会过期）
      authToken = null;
      localStorage.removeItem('duplex.token');
      showView('view-auth');
    }
    const err = new Error(json?.error?.message ?? `HTTP ${res.status}: ${text}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

/** 上传器专用 fetch 包装：注入 Authorization（分片 PUT / 续传 status 均需登录） */
function authFetch(url, opts = {}) {
  return fetch(url, {
    ...opts,
    headers: { ...(opts.headers ?? {}), ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}) },
  });
}

// ───────────────────────── 账号：注册 / 登录 ─────────────────────────

$('tab-login').addEventListener('click', () => {
  $('tab-login').classList.add('active');
  $('tab-register').classList.remove('active');
  $('form-login').hidden = false;
  $('form-register').hidden = true;
});
$('tab-register').addEventListener('click', () => {
  $('tab-register').classList.add('active');
  $('tab-login').classList.remove('active');
  $('form-register').hidden = false;
  $('form-login').hidden = true;
});

function onAuthed(token, user) {
  authToken = token;
  authUser = user;
  localStorage.setItem('duplex.token', token);
  enterHome();
}

$('form-login').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('login-error').textContent = '';
  $('btn-do-login').disabled = true;
  try {
    const r = await api('/api/auth/login', 'POST', {
      identifier: $('login-identifier').value.trim(),
      password: $('login-password').value,
    });
    onAuthed(r.token, r.user);
  } catch (e) {
    $('login-error').textContent = e.message;
  } finally {
    $('btn-do-login').disabled = false;
  }
});

$('form-register').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  $('register-error').textContent = '';
  const pw = $('reg-password').value;
  if (pw !== $('reg-password2').value) {
    $('register-error').textContent = '两次输入的密码不一致';
    return;
  }
  // 单输入框账号：按形态自动识别 用户名 / 手机号 / 邮箱（与登录同一判定规则）
  const identifier = $('reg-identifier').value.trim();
  const kind = identifierTypeClient(identifier);
  if (!kind) {
    $('register-error').textContent = '账号格式不正确：请输入用户名（2–32 位字母/数字/下划线/连字符）、11 位手机号或邮箱';
    return;
  }
  $('btn-do-register').disabled = true;
  try {
    const r = await api('/api/auth/register', 'POST', {
      [kind]: identifier,
      password: pw,
      displayName: $('reg-name').value.trim(),
      language: $('reg-language').value,
      gender: $('reg-gender').value,
      ageGroup: $('reg-age').value,
      environment: $('reg-env').value,
    });
    onAuthed(r.token, r.user);
    toast('注册成功，已自动登录');
  } catch (e) {
    $('register-error').textContent = e.message;
  } finally {
    $('btn-do-register').disabled = false;
  }
});

$('btn-logout').addEventListener('click', async () => {
  try { await api('/api/auth/logout', 'POST', {}); } catch { /* 忽略 */ }
  authToken = null;
  authUser = null;
  localStorage.removeItem('duplex.token');
  showView('view-auth');
});

// ───────────────────────── 主页 ─────────────────────────

function formatCode(code) {
  return String(code ?? '').replace(/(\d{3})(?=\d)/g, '$1 ');
}

function enterHome() {
  const now = new Date();
  $('home-date').textContent = `${now.getMonth() + 1}月${now.getDate()}日`;
  $('home-account').textContent = `${authUser.display_name} 已登录`;
  $('rail-avatar').textContent = authUser.display_name.slice(0, 1) || '🙂';
  $('rail-name').textContent = authUser.display_name;
  $('rail-name').title = authUser.display_name;
  showView('view-home');
  refreshMeetings();
}

const STATE_LABEL = {
  CREATED: '未开始', RECORDING: '进行中', CLOSING: '收尾中',
  UPLOADING: '上传中', CLOSED: '已结束', GONE: '已失效',
};

async function refreshMeetings() {
  const list = $('meeting-list');
  try {
    const { meetings } = await api('/api/meetings');
    if (!meetings.length) {
      list.innerHTML = '<div class="meeting-empty"><div class="empty-cup">☕</div>'
        + '<p>暂无会议</p><p class="empty-sub">点击上方「预定会议」创建，或「加入会议」凭会议号入会</p></div>';
      return;
    }
    list.replaceChildren(...meetings.map((m) => {
      const item = document.createElement('div');
      item.className = 'meeting-item';
      const t = new Date(m.start_at ?? m.created_at);
      const time = document.createElement('div');
      time.className = 'meeting-time';
      time.textContent = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}`
        + ` · ${m.duration_min}分钟`;
      const info = document.createElement('div');
      info.className = 'meeting-info';
      const title = document.createElement('div');
      title.className = 'meeting-title';
      title.textContent = m.topic;
      const meta = document.createElement('div');
      meta.className = 'meeting-meta';
      meta.textContent = `会议号 ${formatCode(m.meeting_code)}${m.is_owner ? ' · 我预定' : ''}`;
      info.append(title, meta);
      const state = document.createElement('span');
      state.className = 'meeting-state'
        + (m.state === 'RECORDING' ? ' recording' : (m.state === 'CLOSED' || m.state === 'GONE') ? ' closed' : '');
      state.textContent = STATE_LABEL[m.state] ?? m.state;
      const join = document.createElement('button');
      join.className = 'btn-ghost meeting-join';
      join.textContent = '入会';
      join.disabled = m.state === 'CLOSED' || m.state === 'GONE';
      join.addEventListener('click', () => startJoin(m.meeting_code));
      item.append(time, info, state, join);
      return item;
    }));
  } catch (e) {
    if (e.status !== 401) toast(`会议列表加载失败：${e.message}`);
  }
}

// ── 预定会议 ──

$('btn-open-schedule').addEventListener('click', () => {
  $('schedule-error').textContent = '';
  $('sch-topic').value = `${authUser.display_name}预定的会议`;
  const now = new Date(Date.now() + 5 * 60000);
  $('sch-date').value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  $('sch-time').value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  $('sch-language').value = authUser.language ?? 'de';
  openModal('modal-schedule');
});

async function doSchedule() {
  const dateStr = $('sch-date').value;
  const timeStr = $('sch-time').value || '00:00';
  const startAt = dateStr ? new Date(`${dateStr}T${timeStr}`).getTime() : Date.now();
  return api('/api/meetings', 'POST', {
    topic: $('sch-topic').value.trim(),
    language: $('sch-language').value,
    durationMin: Number($('sch-duration').value),
    description: $('sch-desc').value.trim(),
    startAt,
  });
}

$('btn-do-schedule').addEventListener('click', async () => {
  $('schedule-error').textContent = '';
  $('btn-do-schedule').disabled = true;
  try {
    const m = await doSchedule();
    closeModal('modal-schedule');
    showScheduled(m);
    refreshMeetings();
  } catch (e) {
    $('schedule-error').textContent = e.message;
  } finally {
    $('btn-do-schedule').disabled = false;
  }
});

function showScheduled(m) {
  pendingMeeting = { code: m.meeting_code, sessionId: m.session_id, topic: m.topic, language: m.language };
  $('scheduled-topic').textContent = m.topic;
  $('scheduled-code').textContent = formatCode(m.meeting_code);
  openModal('modal-scheduled');
}

$('btn-copy-code').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(pendingMeeting?.code ?? '');
    toast('会议号已复制');
  } catch {
    toast('复制失败，请手动记录会议号');
  }
});
$('btn-scheduled-later').addEventListener('click', () => closeModal('modal-scheduled'));
$('btn-scheduled-join').addEventListener('click', () => {
  closeModal('modal-scheduled');
  if (pendingMeeting) startJoin(pendingMeeting.code);
});

// ── 加入会议 ──

/** 会中默认展示名：移动端加设备标注，便于同账号双端入会时区分 */
function defaultRoomName() {
  const base = authUser?.display_name ?? '';
  return IS_MOBILE ? `${base}（手机）`.slice(0, 32) : base;
}

$('btn-open-join').addEventListener('click', () => {
  $('join-error').textContent = '';
  $('join-code').value = '';
  $('join-name').value = defaultRoomName();
  openModal('modal-join');
  $('join-code').focus();
});

$('btn-do-join').addEventListener('click', async () => {
  $('join-error').textContent = '';
  const code = $('join-code').value.replace(/[\s-]/g, '');
  if (!/^\d{9}$/.test(code)) {
    $('join-error').textContent = '请输入 9 位数字会议号';
    return;
  }
  await startJoin(code);
});

/**
 * 凭会议号入会：查会议 → 校验状态 → 进入会前设备检测。
 * @param {string} code
 */
async function startJoin(code) {
  $('join-error').textContent = '';
  try {
    const m = await api(`/api/meetings/${code}`);
    if (m.state !== 'CREATED' && m.state !== 'RECORDING') {
      throw new Error(`会议${STATE_LABEL[m.state] ?? m.state}，无法加入`);
    }
    pendingMeeting = { code: m.meeting_code, sessionId: m.session_id, topic: m.topic, language: m.language };
    roomDisplayName = ($('join-name').value.trim() || defaultRoomName()).slice(0, 32);
    joinMicOn = $('join-mic').checked;
    closeModal('modal-join');
    closeModal('modal-scheduled');
    beginPrejoin();
  } catch (e) {
    // 弹窗开着就在弹窗里报错，否则 toast
    if (!$('modal-join').hidden) $('join-error').textContent = e.message;
    else toast(e.message);
  }
}

// ───────────────────────── 会前设备检测 ─────────────────────────

function beginPrejoin() {
  resetAttempt();
  sessionId = pendingMeeting.sessionId;
  // 门户身份：usr_xxxxxx → identity u_usr_xxxxxx_<设备后缀> / speaker spk_xxxxxx_<设备后缀>
  // （假名，不含个人信息；设备后缀让同账号电脑+手机同时入会不撞 identity）
  identity = `u_${authUser.user_id}_${DEVICE_SUFFIX}`;
  speakerId = `spk_${authUser.user_id.replace(/^usr_/, '')}_${DEVICE_SUFFIX}`;
  flow.login({
    nickname: roomDisplayName || authUser.display_name,
    language: authUser.language ?? 'de',
    gender: authUser.gender ?? 'other',
    ageGroup: authUser.age_group ?? '18-30',
    environment: authUser.environment ?? 'indoor',
  });
  $('prejoin-meeting').textContent = `${pendingMeeting.topic} · 会议号 ${formatCode(pendingMeeting.code)}`;
  $('selfcheck-status').textContent = '';
  $('selfcheck-error').textContent = '';
  // 门控状态重置
  micHeardVoice = false;
  micVirtualDevice = false;
  speakerConfirmed = false;
  $('chk-speaker-ok').checked = false;
  setMicStatus('idle', '未检测');
  setSpeakerStatus('idle', '未确认');
  $('mic-hint').textContent = '正在自动打开麦克风……请对着麦克风正常说几句话，等级条会随音量高低跳动。';
  $('speaker-hint').textContent = '点击"测试扬声器"应能听到两声哔音，且等级条跳动。听不到请更换扬声器。';
  micEverTested = false;
  if (checkSecureContext()) updatePrejoinGate();
  showView('view-prejoin');
  refreshDeviceLists().then(() => {
    // 进入会前页自动开始检测（腾讯会议同款体验）：用户不必猜"要先点哪个按钮"。
    if (window.isSecureContext && !micTest) $('btn-mic-test').click();
  });
}

/**
 * 安全上下文守卫：getUserMedia / AudioWorklet 只在 HTTPS 或 localhost 可用。
 * 手机经局域网 IP 走 http 时 mediaDevices 为 undefined，必须提示改走 HTTPS。
 * @returns {boolean} 是否具备采集条件
 */
function checkSecureContext() {
  const ok = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
  $('btn-selfcheck').disabled = !ok;
  if (ok) return true;
  // 服务端默认 HTTPS_PORT = PORT + 1000（8080 → 8443）；自定义端口时请以启动日志为准
  const httpsUrl = `https://${location.hostname}:8443${location.pathname}`;
  $('selfcheck-error').textContent = '当前页面不是安全上下文，浏览器禁用了麦克风。'
    + (location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname)
      ? `请改用 HTTPS 访问：${httpsUrl}（首次打开需信任自签证书；端口以服务端启动日志为准）。`
      : '请使用 Chrome / Edge / Safari 并通过 HTTPS 或 localhost 访问。');
  return false;
}

$('btn-prejoin-back').addEventListener('click', async () => {
  await stopSpeakerTest();
  await stopMicTest();
  enterHome();
});

/** 所选麦克风 deviceId：贯穿设备检测与房间正式采集 */
let selectedMicId = null;
let spkTest = null;
let micTest = null;

// ── 会前检测门控状态（每次 beginPrejoin 重置） ──
/** 检测期间是否收到过声音（唯一麦克风判据：收到即通过） */
let micHeardVoice = false;
/** 当前所选输入是否为虚拟声卡（ToDesk 等）：仅给提示，不作拦截 */
let micVirtualDevice = false;
/** 用户是否亲耳确认听到扬声器测试音 */
let speakerConfirmed = false;
/** 是否真正点过/自动跑过麦克风检测（区分"没测"与"测了没声"） */
let micEverTested = false;

/** 麦克风状态徽标：实时反映信号，而非一次性假状态 */
function setMicStatus(cls, text) {
  const el = $('mic-status');
  el.className = `device-status ${cls}`;
  el.textContent = text;
}
function setSpeakerStatus(cls, text) {
  const el = $('speaker-status');
  el.className = `device-status ${cls}`;
  el.textContent = text;
}

/** 汇总门控：两项设备都 OK 才点亮"入会"，否则给出可操作提示 */
function updatePrejoinGate() {
  const gate = prejoinGate({
    heardVoice: micHeardVoice,
    speakerConfirmed,
  });
  const secure = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia;
  $('btn-selfcheck').disabled = !gate.ok || !secure;
  if (!secure) return;   // 非安全上下文的提示由 checkSecureContext 负责
  if (gate.ok) {
    $('selfcheck-status').textContent = '麦克风与扬声器均正常，可以入会';
    $('selfcheck-error').textContent = '';
    return;
  }
  // 还没测 / 正在测 → 用中性提示，不要一进页面就飘一条红字像"坏了"
  if (!micEverTested || (micTest && !micHeardVoice)) {
    $('selfcheck-error').textContent = '';
    $('selfcheck-status').textContent = micTest
      ? '正在检测麦克风：请对着麦克风正常说几句话，等级条随音量跳动后徽标变 ✓'
      : '请先点击"检测麦克风"，对着麦克风说话';
    return;
  }
  $('selfcheck-status').textContent = '';
  $('selfcheck-error').textContent = gate.reasons.join('；');
}

function buildMeter(el) {
  el.replaceChildren(...Array.from({ length: METER_SEGMENTS }, () => document.createElement('i')));
}
function renderMeter(el, db) {
  const lit = dbToSegments(db);
  const segs = el.children;
  for (let i = 0; i < segs.length; i += 1) {
    const on = i < lit;
    segs[i].className = on ? (i >= METER_SEGMENTS - 1 ? 'on clip' : i >= METER_SEGMENTS - 3 ? 'on hot' : 'on') : '';
  }
}
buildMeter($('meter-output'));
buildMeter($('meter-input'));

async function refreshDeviceLists() {
  try {
    const { inputs, outputs } = organizeDevices(await navigator.mediaDevices.enumerateDevices());
    const fill = (sel, items, keep) => {
      sel.replaceChildren(...items.map((d) => {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.virtual ? `${d.label}（虚拟设备）` : d.label;
        return opt;
      }));
      if (keep && items.some((d) => d.deviceId === keep)) sel.value = keep;
    };
    fill($('sel-input'), inputs, selectedMicId);
    fill($('sel-output'), outputs, $('sel-output').value);
    // 默认输入优先真实麦克风：虚拟声卡（ToDesk 等）通常收不到人声，
    // 只作兜底默认，并由"有没有声音"自然暴露问题。
    if (!selectedMicId && inputs.length) {
      const real = inputs.find((d) => !d.virtual);
      selectedMicId = (real ?? inputs[0]).deviceId;
      $('sel-input').value = selectedMicId;
      if (!real) {
        $('mic-hint').textContent = '未找到真实麦克风：当前只有虚拟声卡（ToDesk 等），它通常收不到你说的话；'
          + '请连接有线耳机或使用本机麦克风后，点"检测麦克风"重试。';
      }
    }
    if (!outputs.length) {
      $('sel-output').replaceChildren(Object.assign(document.createElement('option'), {
        value: '', textContent: '系统默认扬声器',
      }));
    }
  } catch (e) {
    $('mic-hint').textContent = `设备枚举失败：${e.message}`;
  }
}

async function stopSpeakerTest() {
  if (!spkTest) return;
  const t = spkTest;
  spkTest = null;
  clearInterval(t.timer);
  try { t.src.stop(); } catch { /* 已停止 */ }
  await t.ctx.close().catch(() => {});
  renderMeter($('meter-output'), -Infinity);
  $('btn-speaker-test').textContent = '测试扬声器';
}

$('btn-speaker-test').addEventListener('click', async () => {
  if (spkTest) { await stopSpeakerTest(); return; }
  $('speaker-hint').textContent = '正在播放测试音……应能听到两声哔音循环。';
  try {
    const ctx = new AudioContext();
    await ctx.resume();
    const tone = makeSpeakerTestTone(ctx.sampleRate);
    const buf = ctx.createBuffer(1, tone.length, ctx.sampleRate);
    buf.copyToChannel(tone, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = true;
    const gain = ctx.createGain();
    gain.gain.value = clampVolume($('vol-output').value);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    src.connect(gain).connect(analyser).connect(ctx.destination);
    const sinkId = $('sel-output').value;
    if (sinkId && typeof ctx.setSinkId === 'function') {
      await ctx.setSinkId(sinkId).catch((e) => {
        $('speaker-hint').textContent = `切换输出设备失败：${e.message}（已从默认扬声器播放）`;
      });
    } else if (sinkId) {
      $('speaker-hint').textContent = '当前浏览器不支持选择输出设备，已从系统默认扬声器播放。';
    }
    src.start();
    const data = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(data);
      renderMeter($('meter-output'), rmsToDbfs(rmsLevel(data, true)));
    }, 80);
    spkTest = { ctx, src, gain, timer };
    $('btn-speaker-test').textContent = '停止测试';
  } catch (e) {
    $('speaker-hint').textContent = `扬声器测试失败：${e.message}`;
    await stopSpeakerTest();
  }
});

$('vol-output').addEventListener('input', () => {
  if (spkTest) spkTest.gain.gain.value = clampVolume($('vol-output').value);
});

// 扬声器"亲耳确认"：输出等级条只证明信号在送，听得到与否须用户确认
$('chk-speaker-ok').addEventListener('change', () => {
  speakerConfirmed = $('chk-speaker-ok').checked;
  setSpeakerStatus(speakerConfirmed ? 'ok' : 'idle', speakerConfirmed ? '✓ 已确认' : '未确认');
  updatePrejoinGate();
});

async function stopMicTest() {
  if (!micTest) return;
  const t = micTest;
  micTest = null;
  cancelAnimationFrame(t.raf);
  for (const track of t.stream.getTracks()) track.stop();
  await t.ctx.close().catch(() => {});
  renderMeter($('meter-input'), -Infinity);
  if ($('mic-readout')) $('mic-readout').textContent = '电平 -- dBFS';
  $('btn-mic-test').textContent = '检测麦克风';
  // 停止后徽标保留结论：收到过声音即"正常"，否则"未检测到声音"
  if (micHeardVoice) setMicStatus('ok', '✓ 正常');
  else setMicStatus('idle', '未检测到声音');
}

$('btn-mic-test').addEventListener('click', async () => {
  if (micTest) { await stopMicTest(); updatePrejoinGate(); return; }
  $('mic-hint').textContent = '正在检测……请对着麦克风正常说几句话，等级条应随声音跳动。';
  setMicStatus('testing', '检测中');
  micEverTested = true;
  try {
    selectedMicId = $('sel-input').value || null;
    // 虚拟声卡（ToDesk/VB-Cable 等）不是物理麦克风：只做提示，不做拦截——
    // 能不能收到声音由等级条与门控直接判定，选错设备自然会"没声音"。
    const selLabel = $('sel-input').selectedOptions[0]?.textContent ?? '';
    micVirtualDevice = isVirtualAudioDevice(selLabel);
    if (micVirtualDevice) {
      $('mic-hint').textContent = '注意：当前选的是虚拟声卡（ToDesk 等），通常收不到你说的话；听不到声音就请改选真实麦克风。';
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { ...CAPTURE_CONSTRAINTS, ...(selectedMicId ? { deviceId: { ideal: selectedMicId } } : {}) },
    });
    // 诊断：浏览器**实际**生效的约束/设备（请求 ≠ 生效；Windows 音频增强
    // 可能在驱动层另行处理）。只打印设备技术信息，不含任何账号/姓名。
    const actual = stream.getAudioTracks()[0]?.getSettings?.() ?? {};
    console.info('[mic-test] 实际采集参数', {
      deviceId: actual.deviceId,
      sampleRate: actual.sampleRate,
      echoCancellation: actual.echoCancellation,
      noiseSuppression: actual.noiseSuppression,
      autoGainControl: actual.autoGainControl,
    });
    await refreshDeviceLists();
    const ctx = new AudioContext({ sampleRate: A.RAW_SAMPLE_RATE });
    await ctx.resume();
    const source = ctx.createMediaStreamSource(stream);
    const gain = ctx.createGain();
    gain.gain.value = clampVolume($('vol-input').value);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    // 末端接一个 0 增益节点到 destination：保证 Chrome 持续拉取该图
    // （离群节点在部分版本会被优化成不处理 → 分析器恒为 0，表现为"没信号"）。
    // 0 增益=不出声，不存在啸叫/回声。
    const silentSink = ctx.createGain();
    silentSink.gain.value = 0;
    source.connect(gain).connect(analyser).connect(silentSink).connect(ctx.destination);
    const data = new Float32Array(analyser.fftSize);
    // 电平口径：过零率闸（是不是人声）→ 人声频带（100–4000Hz）能量 → dBFS → 10 段。
    // 只保留"去直流/去极低频"与"过零率"两个必要判定：直流偏置、工频嗡声、
    // 无输入设备的低频大摆动都不是声音，若计入，没说话时等级条也会亮。
    // 没有底噪标定、没有包络、没有宽带/蓝牙检查。
    let liveSinceMs = null;
    let lastReadoutMs = 0;
    /** 帧计数：用于 8s 超时时区分"没人说话"与"设备只输出低频摆动" */
    let framesTotal = 0;
    let framesNonVoice = 0;
    const tick = () => {
      analyser.getFloatTimeDomainData(data);
      // 先判"像不像人声"（过零率），再算人声频带电平：没有输入信号的设备
      // 只会输出低频大摆动（能量可达 −18dBFS，但每秒仅过零几十次），
      // 过零率不够就回落到量程底 —— 等级条一格都不亮，读数显式报"无输入信号"。
      const db = voiceLikeLevelDb(data, ctx.sampleRate, true);
      framesTotal += 1;
      if (db <= METER_MIN_DB) {
        // 只有"带内能量明明越过门限、却过不了过零率"才算设备没交付人声；
        // 安静房间（能量本来就低）属于"没人说话"，不该冤枉设备。
        if (rmsToDbfs(voiceBandRms(data, ctx.sampleRate, true)) > MIC_VOICE_THRESHOLD_DB) {
          framesNonVoice += 1;
        }
      }
      renderMeter($('meter-input'), db);          // 条高严格跟随音量
      const now = performance.now();
      if (now - lastReadoutMs >= 200) {
        lastReadoutMs = now;
        const ro = $('mic-readout');
        if (ro) {
          ro.textContent = db <= METER_MIN_DB
            ? '无输入信号（该设备没有收到声音）'
            : `电平 ${db.toFixed(0)} dBFS`;
        }
      }
      // 收到声音（连续 150ms 越过门限）即算通过；之后条继续随音量变化
      if (db > MIC_VOICE_THRESHOLD_DB) {
        if (liveSinceMs === null) liveSinceMs = now;
        if (!micHeardVoice && now - liveSinceMs >= MIC_VOICE_HOLD_MS) {
          micHeardVoice = true;
          $('mic-hint').textContent = '已收到声音，麦克风正常。接下来点"测试扬声器"，听到哔音后勾选确认即可入会。';
          updatePrejoinGate();
        }
      } else {
        liveSinceMs = null;
      }
      setMicStatus(micHeardVoice ? 'ok' : 'testing', micHeardVoice ? '✓ 正常' : '等待说话');
      if (micTest) micTest.raf = requestAnimationFrame(tick);
    };
    micTest = { ctx, stream, analyser, gain, raf: 0, deviceId: selectedMicId };
    micTest.raf = requestAnimationFrame(tick);
    $('btn-mic-test').textContent = '停止检测';
    updatePrejoinGate();
    setTimeout(() => {
      if (!micTest || micHeardVoice) return;
      // 全程只有低频摆动（带内泄漏越门限、过零率却不达标）→ 这个设备压根
      // 没在交付人声，直接告诉用户"选错了设备"，别让他去调系统音量瞎折腾。
      // 阈值 0.5：实测无输入设备 66–69% 的帧属于这一类，正常麦克风仅 2–3%。
      const mostlyNonVoice = framesTotal > 0 && framesNonVoice / framesTotal > 0.5;
      $('mic-hint').textContent = mostlyNonVoice
        ? '这个设备没有交付人声信号（收到的只是低频摆动）：请改选正在使用的麦克风，'
          + '或确认系统"输入音量"不为 0；仍不行就在系统声音设置里换一个输入设备。'
        : '没有收到声音：请确认①下拉框选的是正在用的麦克风；'
          + '②Windows 设置→系统→声音→输入，输入音量不为 0 且说话时音量条会动；'
          + '③笔记本键盘上的麦克风静音键/隐私开关未打开；④换一个麦克风重试。';
      setMicStatus('bad', '✗ 无信号');
    }, 8000);
  } catch (e) {
    $('mic-hint').textContent = `麦克风检测失败：${e.message}`;
    setMicStatus('bad', '✗ 失败');
    await stopMicTest();
    $('selfcheck-status').textContent = '';
    $('selfcheck-error').textContent = `麦克风无法打开：${e.message}`;
  }
});

$('vol-input').addEventListener('input', () => {
  if (micTest) micTest.gain.gain.value = clampVolume($('vol-input').value);
});
$('sel-input').addEventListener('change', async () => {
  selectedMicId = $('sel-input').value || null;
  // 换麦克风 → 之前的检测结论作废，须重新检测
  const wasTesting = !!micTest;
  await stopMicTest();
  micHeardVoice = false;
  micVirtualDevice = false;
  setMicStatus('idle', '未检测');
  $('mic-hint').textContent = '已更换麦克风：请重新点击"检测麦克风"并对着它说话。';
  updatePrejoinGate();
  if (wasTesting) $('btn-mic-test').click();
});
$('sel-output').addEventListener('change', async () => {
  // 换扬声器 → 之前的"已确认"作废，须重新测试并确认
  speakerConfirmed = false;
  $('chk-speaker-ok').checked = false;
  setSpeakerStatus('idle', '未确认');
  $('speaker-hint').textContent = '已更换扬声器：请重新点击"测试扬声器"，听到哔音后勾选确认。';
  updatePrejoinGate();
  if (spkTest && typeof spkTest.ctx.setSinkId === 'function') {
    await spkTest.ctx.setSinkId($('sel-output').value).catch(() => {});
  }
});
navigator.mediaDevices?.addEventListener?.('devicechange', refreshDeviceLists);

// ── 入会（门控：麦克风收到过声音 + 扬声器亲耳确认） ──
// 不再做蓝牙/窄带频谱判定（用户决策：能收到声音即可入会）；设备异常时
// 提示更换设备重测，而不是带病入会。

$('btn-selfcheck').addEventListener('click', async () => {
  const gate = prejoinGate({
    heardVoice: micHeardVoice,
    speakerConfirmed,
  });
  if (!gate.ok) {
    $('selfcheck-error').textContent = gate.reasons.join('；');
    return;
  }
  await stopSpeakerTest();
  await stopMicTest();
  selectedMicId = $('sel-input').value || selectedMicId;
  $('selfcheck-error').textContent = '';
  $('selfcheck-status').textContent = '正在入会……';
  $('btn-selfcheck').disabled = true;
  // 界面状态机统一在此推进：beginPrejoin 已 login → SELFCHECK，
  // 门控通过即 applySelfCheck(passed) → ROOM（enterRoom 的前置阶段）。
  if (flow.stage === Stage.SELFCHECK) {
    flow.applySelfCheck({ passed: true, blockers: [], warnings: [], detail: {} });
  }
  try {
    await enterRoom();
  } catch (e) {
    $('selfcheck-error').textContent = e.message;
    $('selfcheck-status').textContent = '';
    updatePrejoinGate();
  }
});

// ───────────────────────── 会中 ─────────────────────────

const AVATAR_COLORS = ['#006eff', '#7b61ff', '#00b2a9', '#ff8800', '#f54a45', '#34c759', '#d4539e', '#5b6b8c'];
function avatarColor(id) {
  let h = 0;
  for (const ch of String(id)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function fmtClock(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

async function enterRoom() {
  let snap;
  try {
    snap = await api(`/api/session/${sessionId}`);
  } catch (e) {
    if (e.status === 404) {
      throw new Error(`会议 ${sessionId} 不存在（服务端数据可能已重置），请返回主页重新预定。`);
    }
    throw e;
  }
  // 首名成员负责开始录制（CREATED → RECORDING）；其余成员加入进行中的场次
  if (snap.state === 'CREATED') {
    await api(`/api/session/${sessionId}/start`, 'POST', {});
  } else if (snap.state !== 'RECORDING') {
    throw new Error(`会议状态 ${snap.state} 不可加入`);
  }

  const wsUrl = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`
    + `/api/ws?session=${encodeURIComponent(sessionId)}&identity=${encodeURIComponent(identity)}`
    + `&kind=standard&speaker=${encodeURIComponent(speakerId)}`
    + `&token=${encodeURIComponent(authToken ?? '')}&name=${encodeURIComponent(roomDisplayName)}`;
  ws = new WebSocket(wsUrl);
  ws.binaryType = 'arraybuffer';

  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve, { once: true });
    ws.addEventListener('error', () => reject(new Error('WebSocket 连接失败')), { once: true });
  });

  await new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.t === 'joined') {
        ws.removeEventListener('message', onMsg);
        joinedAtMonoMs = performance.now();
        resolve(msg);
      } else if (msg.t === 'error') {
        ws.removeEventListener('message', onMsg);
        reject(new Error(msg.message));
      }
    };
    ws.addEventListener('message', onMsg);
  });

  let lastPingAt = 0;
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data !== 'string') return;
    const msg = JSON.parse(ev.data);
    if (msg.t === 'state') {
      $('room-state').textContent = STATE_LABEL[msg.state] ?? msg.state;
      if (msg.state === 'UPLOADING' || msg.state === 'CLOSED') settle();
    } else if (msg.t === 't-end') {
      settle();
    } else if (msg.t === 'pong') {
      const rtt = performance.now() - lastPingAt;
      rttSamples.push(rtt);
      flow.setRtt(rtt);
      $('room-rtt').textContent = rtt.toFixed(0);
      $('room-net').classList.toggle('warn', rtt > RTT.WARN_MS);
    } else if (msg.t === 'peer-joined' || msg.t === 'peer-left') {
      refreshPeers();
    } else if (msg.t === 'track-muted' || msg.t === 'track-unmuted') {
      mutedMap.set(msg.identity, msg.t === 'track-muted');
      renderMembers();
    }
  });
  pingTimer = setInterval(() => {
    checkClockJump();   // 采集期时钟跳变检测（方案 §3.3.3）
    if (ws?.readyState === WebSocket.OPEN) {
      lastPingAt = performance.now();
      ws.send(JSON.stringify({ t: 'ping' }));
    }
  }, 2000);

  const info = await api(`/api/session/${sessionId}`);
  const me = info.participants.find((p) => p.identity === identity);
  if (me) joinedAtMonoMs = me.joined_at_mono_ms;
  flow.enterRoom({
    sessionId, speakerId, identity,
    topic: info.topic,
    aiTopicCards: info.ai_topic_cards ?? [],
    joinedAtMonoMs,
  });
  $('room-topic-title').textContent = info.topic;
  $('room-code').textContent = pendingMeeting ? `会议号 ${formatCode(pendingMeeting.code)}` : sessionId;
  $('room-state').textContent = STATE_LABEL[info.state] ?? info.state;
  $('room-timer').textContent = `00:00 / ${fmtClock(SESSION.MAX_SEC)}`;
  $('room-cards').replaceChildren(...(info.ai_topic_cards ?? []).map((c) => {
    const el = document.createElement('span');
    el.textContent = c;
    return el;
  }));
  renderMembersFrom(info.participants);
  showView('view-room');

  // 采集 → WS 媒体帧 + 本地分块
  audioCtx = new AudioContext({ sampleRate: A.RAW_SAMPLE_RATE });
  await audioCtx.resume();
  assertCaptureSampleRate(audioCtx);   // 方案 §5.2 B1：实际采样率必须为 48k
  assembler = new ChunkAssembler({ sampleRate: audioCtx.sampleRate });
  buffer = new ChunkBuffer({
    store: new IndexedDbChunkStore({ dbName: `duplex-${sessionId}-${speakerId}` }),
    onOverflow: (reason, bytes) => handleBufferOverflow(reason, bytes),
  });
  capture = new CaptureEngine({
    audioContext: audioCtx,
    mediaDevices: navigator.mediaDevices,
    workletUrl: '../src/client/capture/worklet.js',
    deviceId: selectedMicId,
    clock: { nowMs: () => performance.now() },
    onSamples: (samples, startSampleIndex) => {
      feedSpeechIndicator(samples);
      const open = capture?.openSegment;
      if (!open) return;
      for (const sealed of assembler.push(open.segmentId, samples, startSampleIndex)) {
        buffer.put(sealed).catch((e) => handleBufferOverflow(e.message, BUFFER.IDB_HARD_CAP_MB * 1024 * 1024));
      }
    },
    onMediaFrame: (frame) => {
      lastBoundarySeen = Math.max(lastBoundarySeen, frame.startSampleIndex + frame.samples.length);
      if (ws?.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({
        t: 'audio', seq: frame.seq, rtp_ts: frame.rtpTs,
        samples: frame.samples.length, plc: frame.plc,
      }));
      ws.send(frame.samples.buffer);
    },
    onBoundary: (b) => {
      // 方案 §3.2 L-a：边界以 worklet 回报的 audio_sample_index 为权威
      const click = pendingMuteClick;
      pendingMuteClick = null;
      boundaryEvents.push({
        muted: b.muted,
        audio_sample_index: b.sampleIndex,
        click_mono_ms: click?.click_mono_ms ?? null,
        reason: click?.reason ?? null,
      });
    },
    onSegmentEnd: (seg) => {
      const tail = assembler.flush(seg.segmentId);
      if (tail) buffer.put(tail).catch((e) => handleBufferOverflow(e.message, BUFFER.IDB_HARD_CAP_MB * 1024 * 1024));
    },
    onOverflow: (reason) => overflowEvents.push({ reason, at_mono_ms: performance.now() }),
  });
  await capture.start();
  startSpeechIndicator();
  checkClockJump();

  // 入会默认闭麦（加入弹窗未勾选"入会开启麦克风"）
  if (!joinMicOn) {
    const clickAt = performance.now();
    if (capture.setMuted(true)) {
      flow.setMuted(true);
      updateMuteButton(true);
      mutedMap.set(identity, true);
      ws?.send(JSON.stringify({ t: 'mute' }));
      pendingMuteClick = { muted: true, click_mono_ms: clickAt, reason: 'user' };
      renderMembers();
    }
  }

  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch { wakeLock = null; }

  // 后台持续上传（方案 §3.4.1：上传确认即删，不能等结算才传）
  activeUploader = new ChunkUploader({
    buffer, fetch: authFetch, baseUrl: location.origin,
    sessionId, speakerId,
  });
  uploadTimer = setInterval(async () => {
    if (bgUploading || settling || !buffer) return;
    bgUploading = true;
    try {
      await activeUploader.uploadAll({});
    } catch { /* 网络失败：块留在 IndexedDB，下一轮重试 */ }
    bgUploading = false;
  }, 5000);

  elapsedTimer = setInterval(() => {
    const idx = lastBoundarySeen;
    $('room-timer').textContent = `${fmtClock(idx / A.RAW_SAMPLE_RATE)} / ${fmtClock(SESSION.MAX_SEC)}`;
  }, 500);
}

// ── 成员渲染 ──

let lastParticipants = [];

function renderMembersFrom(participants) {
  lastParticipants = participants.filter((p) => p.kind === 'standard' && p.left_at_mono_ms === null);
  renderMembers();
}

function renderMembers() {
  const grid = $('member-grid');
  const list = $('members-list');
  $('member-count').textContent = String(lastParticipants.length);
  const tiles = [];
  const rows = [];
  for (const p of lastParticipants) {
    const name = p.display_name || p.identity;
    const isMe = p.identity === identity;
    const muted = isMe ? (capture?.muted ?? false) : (mutedMap.get(p.identity) ?? false);
    const color = avatarColor(p.identity);

    const tile = document.createElement('div');
    tile.className = 'member-tile';
    const avatar = document.createElement('div');
    avatar.className = 'member-avatar';
    avatar.style.background = color;
    avatar.textContent = name.slice(0, 1);
    const mic = document.createElement('span');
    mic.className = `member-mic${muted ? ' muted' : ''}`;
    mic.textContent = muted ? '🔇' : '🎤';
    avatar.appendChild(mic);
    const nameEl = document.createElement('div');
    nameEl.className = 'member-name';
    nameEl.textContent = name;
    if (isMe) {
      const tag = document.createElement('span');
      tag.className = 'me-tag';
      tag.textContent = '（我）';
      nameEl.appendChild(tag);
    }
    tile.append(avatar, nameEl);
    tiles.push(tile);

    const li = document.createElement('li');
    const mini = document.createElement('span');
    mini.className = 'mini-avatar';
    mini.style.background = color;
    mini.textContent = name.slice(0, 1);
    const rowName = document.createElement('span');
    rowName.className = 'member-row-name';
    rowName.textContent = `${name}${isMe ? '（我）' : ''}`;
    const rowMic = document.createElement('span');
    rowMic.className = 'member-row-mic';
    rowMic.textContent = muted ? '🔇' : '🎤';
    li.append(mini, rowName, rowMic);
    rows.push(li);
  }
  grid.classList.toggle('single', lastParticipants.length === 1);
  grid.replaceChildren(...tiles);
  list.replaceChildren(...rows);
}

async function refreshPeers() {
  try {
    const snap = await api(`/api/session/${sessionId}`);
    renderMembersFrom(snap.participants);
  } catch { /* 会话可能已关闭 */ }
}

// ── 本地缓冲硬上限（方案 §3.4.1） ──

function handleBufferOverflow(reason, bytes) {
  overflowEvents.push({
    reason, bytes,
    at_mono_ms: performance.now(),
    audio_sample_index_start: overflowStartIndex
      ?? capture?.openSegment?.audioSampleIndexStart ?? 0,
  });
  if (localRecordingStopped) return;
  localRecordingStopped = true;
  overflowStartIndex = capture?.openSegment?.audioSampleIndexStart ?? null;
  if (capture) {
    pendingMuteClick = {
      muted: true, click_mono_ms: performance.now(), reason: 'buffer_overflow',
    };
    capture.enterLocalOnly();
    flow.setMuted(true);
    updateMuteButton(true);
    $('mute-label').textContent = '本地已停';
  }
  $('btn-mute').disabled = true;
  $('room-banner').hidden = false;
  $('room-banner').textContent = `⚠ 本地缓冲已达硬上限（${Math.round(bytes / 1024 / 1024)}MB），`
    + '已停止本地录制；实时采集仍在继续，缺口将由参考轨热备补齐。请保持页面打开直到上传结算。';
}

// ── 工具栏 ──

// ── 会中"正在说话"指示 ──
//
// 与会前检测同一套口径（voiceLikeLevelDb：过零率闸 + 人声频带能量），
// 但门限更高（SPEECH_INDICATOR_DB）——指示器回答"我此刻在说话吗"，
// 环境底噪不该点亮。数据源是采集回调的真实音频：闭麦时 worklet 只推
// 静音帧、onSamples 不再触发，指示自然熄灭（静音态另由 muted 强制压暗）。
// 4096 点（85ms）比单帧 1024 稳得多：1024 窗口太短，音节内的电平起伏就能
// 让点在"亮/灭"之间来回跳，看着像在晃；85ms 窗口取的是"这一瞬间的声音"，
// 配合 600ms 保持，指示点只在开口/闭嘴时变化。
const SPEECH_WINDOW_SAMPLES = 4096;
const speechBuf = new Int16Array(SPEECH_WINDOW_SAMPLES);
let speechLen = 0;
let speechLastMs = 0;
let speechLastEvalMs = 0;
let speechTimer = null;

/** 喂入最新音频量子，维护"最近 1 秒内说过话"的时间戳。 */
function feedSpeechIndicator(samples) {
  if (!samples?.length) return;
  const keep = SPEECH_WINDOW_SAMPLES;
  if (samples.length >= keep) {
    speechBuf.set(samples.subarray(samples.length - keep));
    speechLen = keep;
  } else {
    if (speechLen + samples.length > keep) {
      speechBuf.copyWithin(0, speechLen + samples.length - keep, speechLen);
      speechLen = keep - samples.length;
    }
    speechBuf.set(samples, speechLen);
    speechLen += samples.length;
  }
  if (speechLen < keep) return;
  const now = performance.now();
  if (now - speechLastEvalMs < 80) return;   // ≈12 次/秒：指示器够用，又不烧 CPU
  speechLastEvalMs = now;
  const rate = audioCtx?.sampleRate || A.RAW_SAMPLE_RATE;
  if (voiceLikeLevelDb(speechBuf, rate, false) > SPEECH_INDICATOR_DB) speechLastMs = now;
}

/** 按"最近 600ms 内说过话"渲染指示点（含静音态压制）。只切颜色，不动尺寸。 */
function renderSpeechIndicator() {
  const dot = $('speech-dot');
  if (!dot) return;
  const muted = capture?.muted === true;
  const on = !muted && speechLastMs > 0
    && performance.now() - speechLastMs < SPEECH_INDICATOR_RELEASE_MS;
  dot.classList.toggle('on', on);
  const txt = $('speech-text');
  if (txt) txt.textContent = muted ? '已静音' : on ? '正在说话' : '未检测到说话';
}

function startSpeechIndicator() {
  stopSpeechIndicator();
  speechTimer = setInterval(renderSpeechIndicator, 100);
}

function stopSpeechIndicator() {
  if (speechTimer) clearInterval(speechTimer);
  speechTimer = null;
  speechLen = 0;
  speechLastMs = 0;
  speechLastEvalMs = 0;
  $('speech-dot')?.classList.remove('on');
}

function updateMuteButton(muted) {
  // 图标由 CSS 按 .muted 切换两套矢量图，这里只改文案
  $('mute-label').textContent = muted ? '解除静音' : '静音';
  $('btn-mute').classList.toggle('muted', muted);
}

$('btn-mute').addEventListener('click', () => {
  if (!capture) return;
  const next = !capture.muted;
  const clickAt = performance.now();
  const applied = capture.setMuted(next);
  if (!applied) { toast('操作过于频繁，请稍后再试'); return; }   // 500ms 防连点
  flow.setMuted(next);
  updateMuteButton(next);
  mutedMap.set(identity, next);
  renderMembers();
  ws?.send(JSON.stringify({ t: next ? 'mute' : 'unmute' }));
  pendingMuteClick = { muted: next, click_mono_ms: clickAt, reason: 'user' };
});

$('btn-members').addEventListener('click', () => {
  $('members-panel').hidden = !$('members-panel').hidden;
  refreshPeers();
});
$('btn-members-close').addEventListener('click', () => { $('members-panel').hidden = true; });

$('btn-invite').addEventListener('click', async () => {
  const code = pendingMeeting?.code ?? sessionId;
  try {
    await navigator.clipboard.writeText(code);
    toast(`会议号 ${formatCode(code)} 已复制，发给参会人即可加入`);
  } catch {
    toast(`会议号：${formatCode(code)}`);
  }
});

$('btn-devices').addEventListener('click', () => {
  toast('设备选择与检测在入会前完成；如需更换麦克风，请结束本场后重新入会。', 3600);
});

$('btn-end').addEventListener('click', async () => {
  if (!confirm('确定结束本场会议吗？结束后将进入数据上传结算，不可继续录制。')) return;
  $('btn-end').disabled = true;
  try {
    await api(`/api/session/${sessionId}/end`, 'POST', { reason: 'manual' });
    await settle();
  } catch (e) {
    toast(`结束失败：${e.message}`);
    $('btn-end').disabled = false;
  }
});

// ── 闭麦事件 / 时钟守卫（与采集契约相关，逻辑不变） ──

/**
 * 由边界事件配对生成 mute_events（附录 A 形态）。
 */
function buildMuteEvents(events, endIndex) {
  const out = [];
  let open = null;
  const pair = (a, b) => ({
    start: a.audio_sample_index / A.RAW_SAMPLE_RATE,
    end: b.audio_sample_index / A.RAW_SAMPLE_RATE,
    fill: 'digital_silence',
    audio_sample_index_start: a.audio_sample_index,
    audio_sample_index_end: b.audio_sample_index,
    click_mono_ms_start: a.click_mono_ms,
    click_mono_ms_end: b.click_mono_ms,
    reason: a.reason,
  });
  for (const e of events) {
    if (e.muted) {
      if (!open) open = e;
    } else if (open) {
      const ev = pair(open, e);
      if (ev.audio_sample_index_end > ev.audio_sample_index_start) out.push(ev);
      open = null;
    }
  }
  if (open) {
    const ev = pair(open, { audio_sample_index: endIndex, click_mono_ms: null });
    if (ev.audio_sample_index_end > ev.audio_sample_index_start) out.push(ev);
  }
  return out;
}

function checkClockJump() {
  const offset = Date.now() - performance.now();
  if (clockBaseOffset === null) {
    clockBaseOffset = offset;
    return;
  }
  if (Math.abs(offset - clockBaseOffset) > CLOCK_JUMP_THRESHOLD_MS) {
    clockJumpDetected = true;
  }
}

/** 采集域采样率守卫（方案 §5.2 B1） */
function assertCaptureSampleRate(ctx) {
  if (ctx.sampleRate !== A.RAW_SAMPLE_RATE) {
    throw new Error(`浏览器未按请求使用 ${A.RAW_SAMPLE_RATE}Hz（实际 ${ctx.sampleRate}Hz）。`
      + '方案 §5.2 B1：采集域必须为 48kHz，否则整条时间轴与分片索引全部错乱；'
      + '请改用 Chrome/Edge，或检查系统音频设备采样率后重试。');
  }
}

// ───────────────────────── 上传结算 ─────────────────────────

async function settle() {
  if (settling || flow.stage !== Stage.ROOM) return;
  settling = true;
  try {
    if (capture?.openSegment) {
      const open = capture.openSegment;
      await capture.stop();
      const tail = assembler.flush(open.segmentId);
      if (tail) await buffer.put(tail);
    } else {
      await capture?.stop();
    }
    for (const sealed of assembler.flushAll()) await buffer.put(sealed);
    clearInterval(elapsedTimer);
    clearInterval(pingTimer);
    stopSpeechIndicator();
    while (bgUploading) await new Promise((r) => setTimeout(r, 100));

    const segs = capture?.segments ?? [];
    const sorted = [...rttSamples].sort((a, b) => a - b);
    let leftAt = null;
    try {
      const snap = await api(`/api/session/${sessionId}`);
      const meNow = snap.participants.find((p) => p.identity === identity);
      leftAt = meNow?.left_at_mono_ms ?? snap.t_end_mono_ms ?? null;
      if (leftAt != null) leftAt = Math.max(0, Math.round(leftAt));
    } catch { /* 快照不可得时留空 */ }
    if (localRecordingStopped && overflowEvents.length) {
      const lastSeg = segs.at(-1);
      const overflowEnd = lastSeg?.audioSampleIndexEnd ?? overflowStartIndex ?? 0;
      const endIdx = Math.max(overflowEnd, lastBoundarySeen);
      const ev = overflowEvents[overflowEvents.length - 1];
      if (ev.audio_sample_index_end === undefined) {
        ev.audio_sample_index_end = endIdx;
        ev.duration_sec = Math.max(0, (endIdx - ev.audio_sample_index_start) / A.RAW_SAMPLE_RATE);
      }
    }
    const meta = flow.buildSpeakerMeta({
      joinedAtMonoMs: Math.max(0, Math.round(joinedAtMonoMs)),
      leftAtMonoMs: leftAt,
      recordingSegments: segs.map((s) => ({
        segment_id: s.segmentId,
        audio_sample_index_start: s.audioSampleIndexStart,
        audio_sample_index_end: s.audioSampleIndexEnd,
      })),
      muteEvents: buildMuteEvents(boundaryEvents, lastBoundarySeen),
      bufferOverflowEvents: overflowEvents,
      clockJumpDetected,
      rttMedianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      rttP95Ms: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null,
      device: navigator.userAgent,
    });
    await api(`/api/session/${sessionId}/speaker/${speakerId}/meta`, 'PUT', meta);

    flow.startSettlement();
    showView('view-uploading');
    clearInterval(uploadTimer);
    const uploader = activeUploader ?? new ChunkUploader({
      buffer, fetch: authFetch, baseUrl: location.origin,
      sessionId, speakerId,
    });
    const result = await uploader.uploadAll({
      onProgress: (done, total) => {
        flow.reportProgress(done, total);
        $('upload-bar').value = total ? done / total : 1;
        $('upload-done').textContent = String(done);
        $('upload-total').textContent = String(total);
      },
    });
    const finished = flow.finishUpload(result);
    if (finished.done) {
      $('upload-status').textContent = '全部分片已确认入库';
      showView('view-done');
      try { ws?.close(); } catch { /* 忽略 */ }
      audioCtx?.close().catch(() => {});
      wakeLock?.release().catch(() => {});
      wakeLock = null;
    } else {
      fail(`${result.failed.length} 个分片上传失败，可刷新页面重试（断点续传）`);
    }
  } catch (e) {
    fail(e.message);
  }
}

$('btn-back-home').addEventListener('click', () => { resetAttempt(); enterHome(); });
$('btn-retry').addEventListener('click', () => { resetAttempt(); enterHome(); });

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && flow.stage === Stage.ROOM && !wakeLock) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 降级 */ }
  }
});

window.addEventListener('beforeunload', (ev) => {
  if (flow.stage === Stage.ROOM || flow.stage === Stage.UPLOADING) {
    ev.preventDefault();
    ev.returnValue = '';
  }
  try { ws?.close(); } catch { /* 忽略 */ }
  stopSpeakerTest();
  stopMicTest();
});

// ───────────────────────── 启动 ─────────────────────────

(async function boot() {
  if (authToken) {
    try {
      const { user } = await api('/api/auth/me');
      authUser = user;
      enterHome();
      return;
    } catch { /* 令牌失效 → 登录页 */ }
  }
  showView('view-auth');
})();
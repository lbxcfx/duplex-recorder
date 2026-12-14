/**
 * M10 浏览器接线（腾讯会议式门户外壳）：
 *   注册/登录 → 主页（预定/加入/快速会议）→ 会前设备检测 → 会中 → 上传结算。
 *
 * 全部采集业务规则复用既有模块（UiFlow / CaptureEngine / ChunkAssembler /
 * ChunkBuffer / ChunkUploader），本文件只做 DOM 与网络接线。
 * 隐私：姓名/账号仅门户与会中界面显示，buildSpeakerMeta() 不含任何身份字段
 * （方案 §5.1 L-d）；会议号只是 session 的别名，录制契约不变。
 */
import { A, BUFFER, SESSION, RTT, LANGUAGES } from '../contracts/index.js';
import { UiFlow, Stage } from '../src/client/ui/flow.js';
import {
  METER_SEGMENTS, rmsLevel, rmsToDbfs, dbToSegments, METER_MIN_DB,
  makeSpeakerTestTone, organizeDevices, clampVolume,
  MIC_VOICE_THRESHOLD_DB, MIC_VOICE_HOLD_MS,
  voiceBandRms, voiceLikeLevelDb, isVirtualAudioDevice, prejoinGate,
  SPEECH_INDICATOR_DB, SPEECH_INDICATOR_RELEASE_MS,
} from '../src/client/ui/devicetest.js';
import { CaptureEngine, openMicStream } from '../src/client/capture/capture.js';
import { ChunkAssembler, ChunkBuffer, BufferOverflowError } from '../src/client/chunker/buffer.js';
import { IndexedDbChunkStore, InMemoryChunkStore } from '../src/client/chunker/store.js';
import {
  ChunkUploader, UploadAuthError, settleBackoffMs,
} from '../src/client/chunker/uploader.js';
import { snapshotSegments, resumeLeftover } from '../src/client/chunker/recovery.js';
import {
  newAttemptId, buildParticipantIds, dbNameFor, DB_REGISTRY_KEY,
  registryAdd, registryRemove, leftoverCandidates, STALE_MS,
} from '../src/client/session/attempt.js';
import { RoomSocket } from '../src/client/net/room-socket.js';
import { RtcListener } from '../src/client/net/rtc-listen.js';
import { parseDownlinkFrame, DOWNLINK } from '../src/client/playback/jitter.js';
import {
  micIconSvg, micLevelFromDb, MicLevelSmoother, MIC_SPEAKING_LEVEL,
} from '../src/client/ui/micicon.js';
import {
  t, translateMessage, applyDocumentLanguage, getLanguage, languageName, rememberLanguage, UI_LANGUAGES, LANGUAGE_INFO,
} from '../src/client/i18n/index.js';
import { consentText } from '../src/client/i18n/consent-strings.js';

const $ = (id) => document.getElementById(id);

// ───────────────────────── 界面语言 ─────────────────────────

/**
 * 录音语种默认值：非中文界面 → 界面语言（它本身就在录音语种列表里）；
 * 中文界面 → 德语（保持原有默认，避免中文运营人员漏改而把外语录音标成中文）。
 */
const DEFAULT_REC_LANGUAGE = getLanguage() !== 'zh' && LANGUAGES.includes(getLanguage()) ? getLanguage() : 'de';

/** 填充时长档位（预定会议）：顺序 = contracts SESSION.DURATION_CHOICES_MIN；标签不占翻译键 */
function fillDurationSelect(sel, value) {
  sel.textContent = '';
  for (const m of SESSION.DURATION_CHOICES_MIN) {
    sel.append(new Option(getLanguage() === 'zh' ? `${m}分钟` : `${m} min`, String(m)));
  }
  sel.value = SESSION.DURATION_CHOICES_MIN.includes(Number(value)) ? String(value) : '30';
}

/** 填充录音语种下拉框（注册 / 预定会议）：顺序 = contracts LANGUAGES。 */
function fillLanguageSelect(sel, value) {
  sel.textContent = '';
  for (const code of LANGUAGES) sel.append(new Option(languageName(code), code));
  // 老账号的语种已不在列表（如 nl/pl）：保留该选项，不悄悄改掉
  if (value && !LANGUAGES.includes(value)) sel.append(new Option(value, value));
  sel.value = value || DEFAULT_REC_LANGUAGE;
}

/** 多条提示的分隔符 */
const LIST_SEP = getLanguage() === 'zh' ? '；' : '; ';

/** 会中 / 上传中不允许切换（切换 = 整页刷新，会打断录音与上传）。 */
const LANG_SWITCH_VIEWS = new Set(['view-auth', 'view-home', 'view-done', 'view-failed']);

function setupLanguageUi() {
  applyDocumentLanguage();
  fillLanguageSelect($('reg-language'), DEFAULT_REC_LANGUAGE);
  fillLanguageSelect($('sch-language'), DEFAULT_REC_LANGUAGE);
  const sel = $('ui-lang');
  for (const code of UI_LANGUAGES) sel.append(new Option(LANGUAGE_INFO[code].native, code));
  sel.value = getLanguage();
  sel.addEventListener('change', () => {
    rememberLanguage(sel.value);
    location.reload();
  });
}
setupLanguageUi();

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
 * identity = u_<userId>_<deviceSuffix>_<attempt>，speakerId = spk_<num>_<deviceSuffix>_<attempt>。
 * 每次入会生成新 attempt（见 src/client/session/attempt.js）：刷新/重进不会与
 * 上一次的分片 key 冲突；上一次的残留数据由启动续传独立收尾。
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
/** @type {AudioContext|null} 采集上下文（48k；与播放上下文完全隔离） */
let audioCtx = null;
/** @type {RoomSocket|null} */
let roomSocket = null;
/** @type {ChunkAssembler|null} */
let assembler = null;
/** @type {ChunkBuffer|null} */
let buffer = null;
/** @type {any} 当前 attempt 的分片存储（IndexedDB；不可用时降级内存） */
let chunkStore = null;
let dbName = '';
let attemptId = '';
let sessionId = '';
let speakerId = '';
let identity = '';
/** 是否会议预定人（主持人）：仅主持人可"结束会议" */
let isOwner = false;
let joinedAtMonoMs = 0;
let rttSamples = [];
/**
 * worklet 回报的权威边界事件（方案 §3.2 L-a）：
 * audio_sample_index 为权威边界，click_mono_ms 仅诊断用。
 */
let boundaryEvents = [];
let overflowEvents = [];
/** 采集缺口（无输入 / 上下文挂起）：进元数据 capture_gap_events */
let captureGapEvents = [];
/** 会中更换麦克风（话筒菜单 / 自动重连到其他设备）：进元数据 device_switch_events */
let deviceSwitchEvents = [];
/** 入会时实际打开的麦克风名（仅进 manifest，不进交付物） */
let micLabelAtJoin = null;
/** @type {Map<string, {reason: string, audio_sample_index: number, wall_ms: number, pc: number}>} */
const openGaps = new Map();
let pendingMuteClick = null;
let clockJumpDetected = false;
let clockBaseOffset = null;
let elapsedTimer = null;
let pingTimer = null;
let uploadTimer = null;
let snapshotTimer = null;
let settling = false;
/** pagehide 已封口采集（bfcache 恢复时须整页重载） */
let unloadSealed = false;
/** @type {ChunkUploader|null} */
let activeUploader = null;
let bgUploading = false;
/** @type {WakeLockSentinel|null} */
let wakeLock = null;
let localRecordingStopped = false;
let overflowStartIndex = null;
let lastBoundarySeen = 0;
/** 未完成的分片落盘（结算前必须全部等待，审查 S3） */
const pendingPuts = new Set();
/** 收听他人：独立播放上下文，绝不接入采集链路 */
let playCtx = null;
let playNode = null;
let playGain = null;
let listening = true;
let selectedSinkId = '';
/** 会中收听通道：WebRTC（LiveKit）优先，失败/断开回退 WS 下行 */
/** @type {RtcListener|null} */
let rtc = null;
let rtcActive = false;
let rtcAutoplayBlocked = false;
let rtcRetryTimer = null;
/** 采集上下文实际采样率（≠48000 时 worklet 换算到 48k） */
let captureRateHz = A.RAW_SAMPLE_RATE;
/** @type {{pc: number}|null} 采集上下文挂起起点 */
let suspendedAt = null;
let restartingInput = false;
/** identity → 是否闭麦（会中成员头像角标） */
const mutedMap = new Map();
/** 会中横幅：key → 文案（多条并存） */
const banners = new Map();
/** 入会时是否开麦（加入弹窗勾选项） */
let joinMicOn = true;
/** 会中展示名（加入弹窗可改） */
let roomDisplayName = '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 释放本场所有资源（采集、WS、播放、定时器）。可重复调用。
 * WS 必须真正关闭——否则服务端仍判在线，旧连接的 t-end 还会误触发新一场的结算（审查 M1）。
 */
function teardownSession() {
  for (const tm of [elapsedTimer, pingTimer, uploadTimer, snapshotTimer]) clearInterval(tm);
  elapsedTimer = null;
  pingTimer = null;
  uploadTimer = null;
  snapshotTimer = null;
  stopSpeechIndicator();
  wakeLock?.release().catch(() => {});
  wakeLock = null;
  capture?.stop().catch(() => {});
  capture = null;
  if (audioCtx) {
    audioCtx.onstatechange = null;
    audioCtx.close().catch(() => {});
  }
  audioCtx = null;
  roomSocket?.close();
  roomSocket = null;
  stopPlayback();
}

function resetAttempt() {
  teardownSession();
  flow = new UiFlow({ clock: { nowMs: () => performance.now() } });
  assembler = null;
  buffer = null;
  chunkStore = null;
  dbName = '';
  attemptId = '';
  sessionId = '';
  speakerId = '';
  identity = '';
  joinedAtMonoMs = 0;
  rttSamples = [];
  boundaryEvents = [];
  overflowEvents = [];
  captureGapEvents = [];
  deviceSwitchEvents = [];
  micLabelAtJoin = null;
  openGaps.clear();
  pendingMuteClick = null;
  clockJumpDetected = false;
  clockBaseOffset = null;
  settling = false;
  activeUploader = null;
  bgUploading = false;
  localRecordingStopped = false;
  overflowStartIndex = null;
  lastBoundarySeen = 0;
  pendingPuts.clear();
  suspendedAt = null;
  restartingInput = false;
  captureRateHz = A.RAW_SAMPLE_RATE;
  mutedMap.clear();
  mutedEventAt.clear();
  banners.clear();
  renderBanner();
  $('btn-mute').disabled = false;
  $('btn-end').disabled = false;
  $('btn-leave').disabled = false;
  $('members-panel').hidden = true;
}

/** @param {string} key @param {string|null} text null 表示移除 */
function setBanner(key, text) {
  if (text) banners.set(key, text);
  else banners.delete(key);
  renderBanner();
}
function renderBanner() {
  const el = $('room-banner');
  el.hidden = banners.size === 0;
  el.textContent = [...banners.values()].join('\n');
}

// ───────────────────────── 视图与提示 ─────────────────────────

const VIEWS = ['view-auth', 'view-home', 'view-prejoin', 'view-room', 'view-uploading', 'view-done', 'view-failed'];
function showView(id) {
  for (const v of VIEWS) $(v).hidden = v !== id;
  $('lang-switch').hidden = !LANG_SWITCH_VIEWS.has(id);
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
  teardownSession();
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
    const err = new Error(t('无法连接服务：请确认服务已启动（或刷新页面重试）'));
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
    const err = new Error(json?.error?.message ? translateMessage(json.error.message) : `HTTP ${res.status}: ${text}`);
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
    $('register-error').textContent = t('两次输入的密码不一致');
    return;
  }
  // 单输入框账号：按形态自动识别 用户名 / 手机号 / 邮箱（与登录同一判定规则）
  const identifier = $('reg-identifier').value.trim();
  const kind = identifierTypeClient(identifier);
  if (!kind) {
    $('register-error').textContent = t('账号格式不正确：请输入用户名（2–32 位字母/数字/下划线/连字符）、11 位手机号或邮箱');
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
    toast(t('注册成功，已自动登录'));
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
  $('home-date').textContent = now.toLocaleDateString(document.documentElement.lang || undefined, { month: 'long', day: 'numeric' });
  $('home-account').textContent = t('{0} 已登录', authUser.display_name);
  $('rail-avatar').textContent = authUser.display_name.slice(0, 1) || '🙂';
  $('rail-name').textContent = authUser.display_name;
  $('rail-name').title = authUser.display_name;
  showView('view-home');
  refreshMeetings();
  // 续传上次未完成的录音（刷新/崩溃/结算中断）；稍后再扫一次，
  // 覆盖"刚刷新、旧快照心跳尚未过期"的情况
  resumeLeftovers();
  setTimeout(resumeLeftovers, STALE_MS + 5000);
}

const STATE_LABEL = {
  CREATED: t('未开始'), RECORDING: t('进行中'), CLOSING: t('收尾中'),
  UPLOADING: t('上传中'), CLOSED: t('已结束'), GONE: t('已失效'),
};

async function refreshMeetings() {
  const list = $('meeting-list');
  try {
    await refreshConsent();
    const { meetings } = await api('/api/meetings');
    if (!meetings.length) {
      list.innerHTML = '<div class="meeting-empty"><div class="empty-cup">☕</div><p></p><p class="empty-sub"></p></div>';
      list.querySelector('.meeting-empty p').textContent = t('暂无会议');
      list.querySelector('.empty-sub').textContent = t('点击上方「预定会议」创建，或「加入会议」凭会议号入会');
      return;
    }
    list.replaceChildren(...meetings.map((m) => {
      const item = document.createElement('div');
      item.className = 'meeting-item';
      const d0 = new Date(m.start_at ?? m.created_at);
      const time = document.createElement('div');
      time.className = 'meeting-time';
      time.textContent = t('{0}:{1} · {2}分钟', String(d0.getHours()).padStart(2, '0'), String(d0.getMinutes()).padStart(2, '0'), m.duration_min);
      const info = document.createElement('div');
      info.className = 'meeting-info';
      const title = document.createElement('div');
      title.className = 'meeting-title';
      title.textContent = m.topic;
      const meta = document.createElement('div');
      meta.className = 'meeting-meta';
      meta.textContent = t('会议号 {0}{1}', formatCode(m.meeting_code), m.is_owner ? t(' · 我预定') : '');
      info.append(title, meta);
      const state = document.createElement('span');
      state.className = 'meeting-state'
        + (m.state === 'RECORDING' ? ' recording' : (m.state === 'CLOSED' || m.state === 'GONE') ? ' closed' : '');
      state.textContent = STATE_LABEL[m.state] ?? m.state;
      const join = document.createElement('button');
      join.className = 'btn-ghost meeting-join';
      join.textContent = t('入会');
      join.disabled = m.state === 'CLOSED' || m.state === 'GONE';
      join.addEventListener('click', () => startJoin(m.meeting_code));
      item.append(time, info, state, join);
      // 数据采集授权：会议结束后未签 → [授权] 按钮；已签 → 徽标
      const el = consentMine?.eligibility?.[m.session_id];
      if (el?.can_sign) {
        const btn = document.createElement('button');
        btn.className = 'btn-ghost meeting-join consent-btn';
        btn.textContent = consentText(consentUiLang(), '授权');
        btn.addEventListener('click', () => openConsent(m));
        item.append(btn);
      } else if (el?.reason === 'signed') {
        const badge = document.createElement('span');
        badge.className = 'consent-done';
        badge.textContent = consentText(consentUiLang(), '✓ 已授权');
        item.append(badge);
      }
      return item;
    }));
  } catch (e) {
    if (e.status !== 401) toast(t('会议列表加载失败：{0}', e.message));
  }
}

// ───────────────────────── 数据采集授权协议 ─────────────────────────

let consentStatus = null;                 // /api/consent/status
let consentMine = { items: [], eligibility: {} };
const consentDocCache = {};               // lang → 协议文本
let consentMeeting = null;                // 当前签署的会议
let consentLang = 'zh';
let signCtx = null;
let signDirty = false;

/** 授权文案语言：列表按钮/徽标用"默认协议语言"（中文界面=中文，其余=英文） */
const consentUiLang = () => (getLanguage() === 'zh' ? 'zh' : 'en');
const ct = (lang, key, ...args) => consentText(lang, key, ...args);

async function refreshConsent() {
  try {
    consentStatus = await api('/api/consent/status');
    consentMine = consentStatus.ready ? await api('/api/consent/mine') : { items: [], eligibility: {} };
  } catch {
    consentStatus = null;
    consentMine = { items: [], eligibility: {} };
  }
}

const isTouchDevice = () => globalThis.matchMedia?.('(pointer: coarse)').matches
  || 'ontouchstart' in globalThis;

async function fetchConsentDoc(lang) {
  if (!consentDocCache[lang]) consentDocCache[lang] = (await api(`/api/consent/doc?lang=${lang}`)).doc;
  return consentDocCache[lang];
}

function renderConsentDoc(doc) {
  const box = $('consent-doc');
  box.textContent = '';
  const line = (text, cls = '') => {
    const p = document.createElement('p');
    if (cls) p.className = cls;
    p.textContent = text;
    box.append(p);
    return p;
  };
  line(doc.title, 'consent-title');
  // 阅读页把 {name} 等占位符渲染成空白填写位（提交后 PDF 才会填入实际值）
  for (const parts of doc.info_lines) {
    line(parts.map((s) => (s.startsWith('{') ? '＿＿＿＿＿＿＿' : s)).join(' '));
  }
  line(`${doc.party_b.prefix} ＿＿＿＿＿＿＿＿ ${doc.party_b.suffix}`);
  line(doc.intro);
  for (const c of doc.clauses) line(c);
  line(doc.note, 'consent-note');
  line(`${doc.sign_a}　${doc.date_label}＿＿＿＿＿＿`);
  line(`${doc.sign_b}　${doc.date_label}＿＿＿＿＿＿`);
  // 已滚到底才允许勾选"已阅读"；短文一屏可见时直接放开
  const read = $('consent-read');
  read.disabled = true;
  read.checked = false;
  requestAnimationFrame(() => {
    if (box.scrollHeight <= box.clientHeight + 8) read.disabled = false;
  });
}

$('consent-doc').addEventListener('scroll', () => {
  const box = $('consent-doc');
  if (box.scrollTop + box.clientHeight >= box.scrollHeight - 8) $('consent-read').disabled = false;
});

function setupSignCanvas() {
  const cv = $('consent-sign-canvas');
  const dpr = Math.min(2, globalThis.devicePixelRatio || 1);
  cv.width = Math.max(320, cv.clientWidth) * dpr;
  cv.height = 160 * dpr;
  signCtx = cv.getContext('2d');
  signCtx.scale(dpr, dpr);
  clearSignPad();
  let drawing = false;
  const pos = (e) => {
    const r = cv.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  };
  cv.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    // 捕获失败不影响绘制（只是收不到元素外的 move）；个别浏览器/合成事件会抛 NotFoundError
    try { cv.setPointerCapture(e.pointerId); } catch { /* 继续无捕获绘制 */ }
    drawing = true;
    const [x, y] = pos(e);
    signCtx.beginPath();
    signCtx.moveTo(x, y);
  });
  cv.addEventListener('pointermove', (e) => {
    if (!drawing) return;
    const [x, y] = pos(e);
    signCtx.lineTo(x, y);
    signCtx.strokeStyle = '#111';
    signCtx.lineWidth = 2.4;
    signCtx.lineCap = 'round';
    signCtx.lineJoin = 'round';
    signCtx.stroke();
    signDirty = true;
  });
  for (const ev of ['pointerup', 'pointercancel']) cv.addEventListener(ev, () => { drawing = false; });
}

function clearSignPad() {
  if (!signCtx) return;
  const cv = signCtx.canvas;
  signCtx.save();
  signCtx.setTransform(1, 0, 0, 1, 0, 0);
  signCtx.fillStyle = '#fff';
  signCtx.fillRect(0, 0, cv.width, cv.height);
  signCtx.restore();
  signDirty = false;
}

$('btn-sign-clear').addEventListener('click', clearSignPad);

async function openConsent(m) {
  consentMeeting = m;
  $('consent-error').textContent = '';
  // 文本语言：中文浏览器/中文界面默认中文版，其余默认英文版（可手动切换）
  const nav = (globalThis.navigator?.languages ?? [globalThis.navigator?.language ?? '']).join(',');
  consentLang = (getLanguage() === 'zh' || /zh[-_,]/i.test(nav)) ? 'zh' : 'en';
  const desktop = !isTouchDevice() && !consentStatus?.allow_desktop_sign;
  $('consent-sign-box').hidden = desktop;
  $('consent-desktop-note').hidden = !desktop;
  $('btn-consent-submit').disabled = desktop;
  for (const id of ['consent-name', 'consent-idno', 'consent-phone', 'consent-addr']) $(id).value = '';
  $('consent-adult').checked = false;
  openModal('modal-consent');
  await showConsentLang();
  if (!desktop) setupSignCanvas();
}

async function showConsentLang() {
  let doc;
  try {
    doc = await fetchConsentDoc(consentLang);
  } catch (e) {
    $('consent-error').textContent = ct(consentLang, e.message);
    return;
  }
  // 弹窗内所有静态标签跟随协议文本语言（仅中/英，见 i18n/consent-strings.js）
  for (const el of $('modal-consent').querySelectorAll('[data-ci]')) {
    el.textContent = ct(consentLang, el.dataset.ci);
  }
  $('consent-doc-info').textContent = ct(consentLang,
    '协议文本：{0}（版本 {1}）', consentLang === 'zh' ? '中文' : 'English',
    consentStatus?.doc_version ?? '',
  );
  $('btn-consent-lang').textContent = consentLang === 'zh' ? ct(consentLang, '切换为英文文本') : ct(consentLang, '切换为中文文本');
  renderConsentDoc(doc);
}

$('btn-consent-lang').addEventListener('click', async () => {
  consentLang = consentLang === 'zh' ? 'en' : 'zh';
  await showConsentLang();
});

$('btn-consent-submit').addEventListener('click', async () => {
  const err = $('consent-error');
  err.textContent = '';
  if (!$('consent-read').checked) { err.textContent = ct(consentLang, '请先阅读协议全文并勾选"已阅读并完全理解"'); return; }
  if (!$('consent-adult').checked) { err.textContent = ct(consentLang, '未满 18 周岁须由监护人线下签署，请联络采集方'); return; }
  const fields = {
    name: $('consent-name').value.trim(),
    id_no: $('consent-idno').value.trim(),
    phone: $('consent-phone').value.trim(),
    address: $('consent-addr').value.trim(),
  };
  for (const [k, v] of Object.entries(fields)) {
    if (!v) { err.textContent = ct(consentLang, '请填写{0}', { name: ct(consentLang, '姓名'), id_no: ct(consentLang, '身份证号'), phone: ct(consentLang, '联系电话'), address: ct(consentLang, '常住地址') }[k]); return; }
  }
  if (!signDirty) { err.textContent = ct(consentLang, '请先在签名框内手写签名'); return; }
  const png = $('consent-sign-canvas').toDataURL('image/png');
  $('btn-consent-submit').disabled = true;
  try {
    await api('/api/consent/sign', 'POST', {
      session_id: consentMeeting.session_id,
      doc_lang: consentLang,
      fields,
      signature_png: png,
      agreed: true,
      adult: true,
      sign_device: isTouchDevice() ? 'touch' : 'desktop',
    });
    closeModal('modal-consent');
    toast(ct(consentLang, '授权完成，感谢配合'));
    refreshMeetings();
  } catch (e) {
    err.textContent = ct(consentLang, e.message);
    $('btn-consent-submit').disabled = false;
  }
});

// ── 预定会议 ──

$('btn-open-schedule').addEventListener('click', () => {
  $('schedule-error').textContent = '';
  $('sch-topic').value = t('{0}预定的会议', authUser.display_name);
  const now = new Date(Date.now() + 5 * 60000);
  $('sch-date').value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  $('sch-time').value = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
  fillDurationSelect($('sch-duration'), 30);
  fillLanguageSelect($('sch-language'), authUser.language);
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
  pendingMeeting = {
    code: m.meeting_code, sessionId: m.session_id, topic: m.topic, language: m.language, isOwner: true,
  };
  $('scheduled-topic').textContent = m.topic;
  $('scheduled-code').textContent = formatCode(m.meeting_code);
  openModal('modal-scheduled');
}

$('btn-copy-code').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(pendingMeeting?.code ?? '');
    toast(t('会议号已复制'));
  } catch {
    toast(t('复制失败，请手动记录会议号'));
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
  return IS_MOBILE ? t('{0}（手机）', base).slice(0, 32) : base;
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
    $('join-error').textContent = t('请输入 9 位数字会议号');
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
      throw new Error(t('会议{0}，无法加入', STATE_LABEL[m.state] ?? m.state));
    }
    pendingMeeting = {
      code: m.meeting_code, sessionId: m.session_id, topic: m.topic, language: m.language,
      isOwner: m.is_owner === true,
    };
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

/**
 * 生成新的入会 attempt：identity / speakerId 带 attempt 后缀（假名，不含个人信息）。
 * 每次（重新）入会都换新 attempt，避免与上一次的分片/在线状态冲突（审查 C2）。
 */
function newAttempt() {
  attemptId = newAttemptId();
  ({ identity, speakerId } = buildParticipantIds(authUser.user_id, DEVICE_SUFFIX, attemptId));
}

function beginPrejoin() {
  resetAttempt();
  sessionId = pendingMeeting.sessionId;
  isOwner = pendingMeeting.isOwner === true;
  newAttempt();
  flow.login({
    nickname: roomDisplayName || authUser.display_name,
    language: authUser.language ?? DEFAULT_REC_LANGUAGE,
    gender: authUser.gender ?? 'other',
    ageGroup: authUser.age_group ?? '18-30',
    environment: authUser.environment ?? 'indoor',
  });
  $('prejoin-meeting').textContent = t('{0} · 会议号 {1}', pendingMeeting.topic, formatCode(pendingMeeting.code));
  $('selfcheck-status').textContent = '';
  $('selfcheck-error').textContent = '';
  // 门控状态重置
  micHeardVoice = false;
  micVirtualDevice = false;
  speakerConfirmed = false;
  $('chk-speaker-ok').checked = false;
  setMicStatus('idle', t('未检测'));
  setSpeakerStatus('idle', t('未确认'));
  $('mic-hint').textContent = t('正在自动打开麦克风……请对着麦克风正常说几句话，等级条会随音量高低跳动。');
  $('speaker-hint').textContent = t('点击"测试扬声器"应能听到两声哔音，且等级条跳动。听不到请更换扬声器。');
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
  $('selfcheck-error').textContent = t('当前页面不是安全上下文，浏览器禁用了麦克风。')
    + (location.protocol === 'http:' && !['localhost', '127.0.0.1'].includes(location.hostname)
      ? t('请改用 HTTPS 访问：{0}（首次打开需信任自签证书；端口以服务端启动日志为准）。', httpsUrl)
      : t('请使用 Chrome / Edge / Safari 并通过 HTTPS 或 localhost 访问。'));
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
    $('selfcheck-status').textContent = t('麦克风与扬声器均正常，可以入会');
    $('selfcheck-error').textContent = '';
    return;
  }
  // 还没测 / 正在测 → 用中性提示，不要一进页面就飘一条红字像"坏了"
  if (!micEverTested || (micTest && !micHeardVoice)) {
    $('selfcheck-error').textContent = '';
    $('selfcheck-status').textContent = micTest
      ? t('正在检测麦克风：请对着麦克风正常说几句话，等级条随音量跳动后徽标变 ✓')
      : t('请先点击"检测麦克风"，对着麦克风说话');
    return;
  }
  $('selfcheck-status').textContent = '';
  $('selfcheck-error').textContent = gate.reasons.join(LIST_SEP);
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
        opt.textContent = d.virtual ? t('{0}（虚拟设备）', d.label) : d.label;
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
        $('mic-hint').textContent = t('未找到真实麦克风：当前只有虚拟声卡（ToDesk 等），它通常收不到你说的话；请连接有线耳机或使用本机麦克风后，点"检测麦克风"重试。');
      }
    }
    if (!outputs.length) {
      $('sel-output').replaceChildren(Object.assign(document.createElement('option'), {
        value: '', textContent: t('系统默认扬声器'),
      }));
    }
  } catch (e) {
    $('mic-hint').textContent = t('设备枚举失败：{0}', e.message);
  }
}

async function stopSpeakerTest() {
  if (!spkTest) return;
  const st = spkTest;
  spkTest = null;
  clearInterval(st.timer);
  try { st.src.stop(); } catch { /* 已停止 */ }
  await st.ctx.close().catch(() => {});
  renderMeter($('meter-output'), -Infinity);
  $('btn-speaker-test').textContent = t('测试扬声器');
}

$('btn-speaker-test').addEventListener('click', async () => {
  if (spkTest) { await stopSpeakerTest(); return; }
  $('speaker-hint').textContent = t('正在播放测试音……应能听到两声哔音循环。');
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
        $('speaker-hint').textContent = t('切换输出设备失败：{0}（已从默认扬声器播放）', e.message);
      });
    } else if (sinkId) {
      $('speaker-hint').textContent = t('当前浏览器不支持选择输出设备，已从系统默认扬声器播放。');
    }
    src.start();
    const data = new Float32Array(analyser.fftSize);
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(data);
      renderMeter($('meter-output'), rmsToDbfs(rmsLevel(data, true)));
    }, 80);
    spkTest = { ctx, src, gain, timer };
    $('btn-speaker-test').textContent = t('停止测试');
  } catch (e) {
    $('speaker-hint').textContent = t('扬声器测试失败：{0}', e.message);
    await stopSpeakerTest();
  }
});

$('vol-output').addEventListener('input', () => {
  if (spkTest) spkTest.gain.gain.value = clampVolume($('vol-output').value);
});

// 扬声器"亲耳确认"：输出等级条只证明信号在送，听得到与否须用户确认
$('chk-speaker-ok').addEventListener('change', () => {
  speakerConfirmed = $('chk-speaker-ok').checked;
  setSpeakerStatus(speakerConfirmed ? 'ok' : 'idle', speakerConfirmed ? t('✓ 已确认') : t('未确认'));
  updatePrejoinGate();
});

async function stopMicTest() {
  if (!micTest) return;
  const mt = micTest;
  micTest = null;
  cancelAnimationFrame(mt.raf);
  for (const track of mt.stream.getTracks()) track.stop();
  await mt.ctx.close().catch(() => {});
  renderMeter($('meter-input'), -Infinity);
  if ($('mic-readout')) $('mic-readout').textContent = t('电平 -- dBFS');
  $('btn-mic-test').textContent = t('检测麦克风');
  // 停止后徽标保留结论：收到过声音即"正常"，否则"未检测到声音"
  if (micHeardVoice) setMicStatus('ok', t('✓ 正常'));
  else setMicStatus('idle', t('未检测到声音'));
}

$('btn-mic-test').addEventListener('click', async () => {
  if (micTest) { await stopMicTest(); updatePrejoinGate(); return; }
  $('mic-hint').textContent = t('正在检测……请对着麦克风正常说几句话，等级条应随声音跳动。');
  setMicStatus('testing', t('检测中'));
  micEverTested = true;
  try {
    selectedMicId = $('sel-input').value || null;
    // 虚拟声卡（ToDesk/VB-Cable 等）不是物理麦克风：只做提示，不做拦截——
    // 能不能收到声音由等级条与门控直接判定，选错设备自然会"没声音"。
    const selLabel = $('sel-input').selectedOptions[0]?.textContent ?? '';
    micVirtualDevice = isVirtualAudioDevice(selLabel);
    if (micVirtualDevice) {
      $('mic-hint').textContent = t('注意：当前选的是虚拟声卡（ToDesk 等），通常收不到你说的话；听不到声音就请改选真实麦克风。');
    }
    // exact 打开所选设备（ideal 会被浏览器"择优"换成别的设备，见 openMicStream）
    const stream = await openMicStream(navigator.mediaDevices, selectedMicId);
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
            ? t('无输入信号（该设备没有收到声音）')
            : t('电平 {0} dBFS', db.toFixed(0));
        }
      }
      // 收到声音（连续 150ms 越过门限）即算通过；之后条继续随音量变化
      if (db > MIC_VOICE_THRESHOLD_DB) {
        if (liveSinceMs === null) liveSinceMs = now;
        if (!micHeardVoice && now - liveSinceMs >= MIC_VOICE_HOLD_MS) {
          micHeardVoice = true;
          $('mic-hint').textContent = t('已收到声音，麦克风正常。接下来点"测试扬声器"，听到哔音后勾选确认即可入会。');
          updatePrejoinGate();
        }
      } else {
        liveSinceMs = null;
      }
      setMicStatus(micHeardVoice ? 'ok' : 'testing', micHeardVoice ? t('✓ 正常') : t('等待说话'));
      if (micTest) micTest.raf = requestAnimationFrame(tick);
    };
    micTest = { ctx, stream, analyser, gain, raf: 0, deviceId: selectedMicId };
    micTest.raf = requestAnimationFrame(tick);
    $('btn-mic-test').textContent = t('停止检测');
    updatePrejoinGate();
    setTimeout(() => {
      if (!micTest || micHeardVoice) return;
      // 全程只有低频摆动（带内泄漏越门限、过零率却不达标）→ 这个设备压根
      // 没在交付人声，直接告诉用户"选错了设备"，别让他去调系统音量瞎折腾。
      // 阈值 0.5：实测无输入设备 66–69% 的帧属于这一类，正常麦克风仅 2–3%。
      const mostlyNonVoice = framesTotal > 0 && framesNonVoice / framesTotal > 0.5;
      $('mic-hint').textContent = micVirtualDevice
        ? t('当前选的是远程桌面软件（ToDesk 等）的虚拟声卡，它收不到你说的话。请在你面前的电脑或手机上直接用浏览器打开本网站；若必须在远程电脑上使用，请先在远程软件里开启“麦克风重定向”，再重新检测。')
        : mostlyNonVoice
        ? t('这个设备没有交付人声信号（收到的只是低频摆动）：请改选正在使用的麦克风，或确认系统"输入音量"不为 0；仍不行就在系统声音设置里换一个输入设备。')
        : t('没有收到声音：请确认①下拉框选的是正在用的麦克风；②Windows 设置→系统→声音→输入，输入音量不为 0 且说话时音量条会动；③笔记本键盘上的麦克风静音键/隐私开关未打开；④换一个麦克风重试。');
      setMicStatus('bad', t('✗ 无信号'));
    }, 8000);
  } catch (e) {
    $('mic-hint').textContent = t('麦克风检测失败：{0}', e.message);
    setMicStatus('bad', t('✗ 失败'));
    await stopMicTest();
    $('selfcheck-status').textContent = '';
    $('selfcheck-error').textContent = t('麦克风无法打开：{0}', e.message);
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
  setMicStatus('idle', t('未检测'));
  $('mic-hint').textContent = t('已更换麦克风：请重新点击"检测麦克风"并对着它说话。');
  updatePrejoinGate();
  if (wasTesting) $('btn-mic-test').click();
});
$('sel-output').addEventListener('change', async () => {
  // 换扬声器 → 之前的"已确认"作废，须重新测试并确认
  speakerConfirmed = false;
  $('chk-speaker-ok').checked = false;
  setSpeakerStatus('idle', t('未确认'));
  $('speaker-hint').textContent = t('已更换扬声器：请重新点击"测试扬声器"，听到哔音后勾选确认。');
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
    $('selfcheck-error').textContent = gate.reasons.join(LIST_SEP);
    return;
  }
  // iOS/Safari：AudioContext 必须在用户手势的同步段内创建并 resume，
  // 否则多次 await 之后再创建可能永远处于 suspended（审查 S1）。
  const ctxs = createRoomContexts();
  selectedSinkId = $('sel-output').value || '';
  await stopSpeakerTest();
  await stopMicTest();
  selectedMicId = $('sel-input').value || selectedMicId;
  $('selfcheck-error').textContent = '';
  $('selfcheck-status').textContent = t('正在入会……');
  $('btn-selfcheck').disabled = true;
  // 界面状态机统一在此推进：beginPrejoin 已 login → SELFCHECK，
  // 门控通过即 applySelfCheck(passed) → ROOM（enterRoom 的前置阶段）。
  if (flow.stage === Stage.SELFCHECK) {
    flow.applySelfCheck({ passed: true, blockers: [], warnings: [], detail: {} });
  }
  try {
    await enterRoom(ctxs);
  } catch (e) {
    // 任何一步失败都完整回滚：关 WS（服务端判离场）、停麦克风、关上下文、清定时器，
    // 并丢弃尚无数据的本地库；换新 attempt，避免重试时撞上服务端尚未判离的旧 identity。
    teardownSession();
    try { ctxs.cap?.close(); } catch { /* 已关闭 */ }
    try { ctxs.play?.close(); } catch { /* 已关闭 */ }
    await discardEmptyAttemptStore();
    if (e?.status === 401) return;   // 令牌失效：api() 已切回登录页
    newAttempt();
    flow = new UiFlow({ clock: { nowMs: () => performance.now() } });
    flow.login({
      nickname: roomDisplayName || authUser.display_name,
      language: authUser.language ?? DEFAULT_REC_LANGUAGE,
      gender: authUser.gender ?? 'other',
      ageGroup: authUser.age_group ?? '18-30',
      environment: authUser.environment ?? 'indoor',
    });
    showView('view-prejoin');
    $('selfcheck-error').textContent = friendlyMediaError(e);
    $('selfcheck-status').textContent = '';
    updatePrejoinGate();
  }
});

/**
 * 在用户手势内同步创建采集/播放两个上下文。
 * @returns {{cap: AudioContext, play: AudioContext|null}}
 */
function createRoomContexts() {
  let cap;
  try {
    cap = new AudioContext({ sampleRate: A.RAW_SAMPLE_RATE, latencyHint: 'interactive' });
  } catch {
    cap = new AudioContext();   // 不支持指定采样率：由 worklet 换算到 48k
  }
  cap.resume().catch(() => {});
  let play = null;
  try {
    play = new AudioContext({ latencyHint: 'interactive' });
    play.resume().catch(() => {});
  } catch {
    play = null;   // 收听不可用不影响录制
  }
  return { cap, play };
}

/** 把 getUserMedia / 入会异常翻译成可操作的提示。 */
function friendlyMediaError(e) {
  switch (e?.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return t('麦克风权限被拒绝：请在浏览器地址栏允许使用麦克风后重试。');
    case 'NotFoundError':
    case 'OverconstrainedError':
      return t('找不到可用的麦克风：请连接麦克风后重新检测。');
    case 'NotReadableError':
      return t('麦克风被其他程序占用：请关闭占用麦克风的软件后重试。');
    default:
      return e?.message ?? String(e);
  }
}

// ───────────────────────── 会中 ─────────────────────────

const AVATAR_COLORS = ['#006eff', '#7b61ff', '#00b2a9', '#ff8800', '#f54a45', '#34c759', '#d4539e', '#5b6b8c'];
function avatarColor(id) {
  // FNV-1a + 末尾混合：相近的 identity（只差后缀）也能分到不同颜色
  let h = 0x811c9dc5;
  for (const ch of String(id)) h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
  h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d) >>> 0; h ^= h >>> 12;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function fmtClock(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

/**
 * 入会。顺序是稳健性的关键（审查 M1）：
 *   ① 查会议状态 → ② 打开本地存储 → ③ 打开麦克风/采集上下文（48k 或 worklet 换算）
 *   → ④ 收听上下文 → ⑤ 首名成员开始录制（并发 409 视为成功，审查 S4）
 *   → ⑥ WS 入会 → ⑦ 把本地采样原点对齐到房间时间轴 → ⑧ 进入会中界面。
 * 设备问题在 ③ 暴露时，服务端尚无任何状态变化；任一步失败由调用方整体回滚。
 * @param {{cap: AudioContext, play: AudioContext|null}} ctxs
 */
async function enterRoom({ cap, play }) {
  audioCtx = cap;
  let snap;
  try {
    snap = await api(`/api/session/${sessionId}`);
  } catch (e) {
    if (e.status === 404) {
      throw new Error(t('会议 {0} 不存在（服务端数据可能已重置），请返回主页重新预定。', sessionId));
    }
    throw e;
  }
  if (snap.state !== 'CREATED' && snap.state !== 'RECORDING') {
    throw new Error(t('会议{0}，无法加入', STATE_LABEL[snap.state] ?? snap.state));
  }

  // ② 本地存储（每个 attempt 一个库）
  await openAttemptStore();

  // ③ 采集（入会前即打开设备；原点未定前数据丢弃）
  await withTimeout(audioCtx.resume(), 4000).catch(() => {});
  if (audioCtx.state !== 'running') {
    throw new Error(t('音频设备未能启动：请点击页面任意位置后重新点击"入会"。'));
  }
  await startCapture();

  // ④ 收听他人（失败不影响录制）
  if (play) await startPlayback(play);

  // ⑤ 开始录制
  if (snap.state === 'CREATED') {
    try {
      await api(`/api/session/${sessionId}/start`, 'POST', {});
    } catch (e) {
      if (e.status !== 409) throw e;
      snap = await api(`/api/session/${sessionId}`);    // 他人已先开始
      if (snap.state !== 'RECORDING') throw new Error(t('会议状态 {0} 不可加入', snap.state));
    }
  }

  // ⑥ WS 入会（断线自动重连，见 RoomSocket）
  roomSocket = new RoomSocket({
    url: () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`
      + `/api/ws?session=${encodeURIComponent(sessionId)}&identity=${encodeURIComponent(identity)}`
      + `&kind=standard&speaker=${encodeURIComponent(speakerId)}`
      + `&token=${encodeURIComponent(authToken ?? '')}&name=${encodeURIComponent(roomDisplayName)}`
      + (rtcActive ? '&listen=0' : ''),
    onText: onRoomMessage,
    onBinary: onDownlink,
    onStatus: onSocketStatus,
    onJoined: onSocketJoined,
    onFatal: onSocketFatal,
    beforeReconnect: checkStillRecording,
  });
  try {
    await roomSocket.connect();
  } catch (e) {
    throw new Error(t('入会失败：{0}', e.message));
  }
  const joinedPc = performance.now();

  // ⑦ 原点：本地第一个有效采样在房间时间轴上的位置 = 服务端登记的入会时刻 − T0
  //    + 收到回执以来的本地流逝。离线对齐只在 ±200ms 内搜索，本地索引必须与房间域一致。
  const info = await api(`/api/session/${sessionId}`);
  const me = info.participants.find((p) => p.identity === identity && p.left_at_mono_ms == null);
  if (!me || info.t0_mono_ms == null) throw new Error(t('入会状态异常：服务端未登记本设备，请重试'));
  joinedAtMonoMs = me.joined_at_mono_ms;
  flow.enterRoom({
    sessionId, speakerId, identity,
    topic: info.topic,
    aiTopicCards: info.ai_topic_cards ?? [],
    joinedAtMonoMs,
  });
  if (!joinMicOn) {
    pendingMuteClick = { muted: true, click_mono_ms: performance.now(), reason: 'user' };
  }
  const originMs = (me.joined_at_mono_ms - info.t0_mono_ms) + (performance.now() - joinedPc);
  const origin = await withTimeout(
    capture.setOrigin(Math.max(0, Math.round((originMs * A.RAW_SAMPLE_RATE) / 1000))),
    4000,
  ).catch(() => null);
  if (origin === null) throw new Error(t('采集未启动（音频设备无响应），请重试'));
  lastBoundarySeen = origin;
  await persistSnapshot();

  // ⑧ 会中界面
  $('room-topic-title').textContent = info.topic;
  $('room-code').textContent = pendingMeeting ? t('会议号 {0}', formatCode(pendingMeeting.code)) : sessionId;
  $('room-state').textContent = STATE_LABEL[info.state] ?? info.state;
  $('room-state').dataset.state = info.state;
  $('room-timer').textContent = `00:00 / ${fmtClock(SESSION.MAX_SEC)}`;
  $('room-cards').replaceChildren(...(info.ai_topic_cards ?? []).map((c) => {
    const el = document.createElement('span');
    el.textContent = c;
    return el;
  }));
  // 角色：所有人可"离开会议"；仅主持人（预定人）可"结束会议"（对全员生效）
  $('btn-end').hidden = !isOwner;
  $('btn-leave').hidden = false;
  updateListenButton();
  if (!joinMicOn) {
    flow.setMuted(true);
    updateMuteButton(true);
    mutedMap.set(identity, true);
    roomSocket.sendJson({ t: 'mute' });
  }
  renderMembersFrom(info.participants);
  showView('view-room');
  startSpeechIndicator();
  startRtc();
  checkClockJump();

  try {
    wakeLock = await navigator.wakeLock?.request('screen');
  } catch { wakeLock = null; }

  let lastPingAt = 0;
  let pingTicks = 0;
  lastPongAt = performance.now();
  onPong = () => {
    lastPongAt = performance.now();
    const rtt = performance.now() - lastPingAt;
    rttSamples.push(rtt);
    if (rttSamples.length > 2000) rttSamples.splice(0, rttSamples.length - 2000);
    flow.setRtt(rtt);
    $('room-rtt').textContent = rtt.toFixed(0);
    $('room-net').classList.toggle('warn', rtt > RTT.WARN_MS);
  };
  pingTimer = setInterval(() => {
    checkClockJump();   // 采集期时钟跳变检测（方案 §3.3.3）
    const now = performance.now();
    // 连接假死：长时间收不到 pong（弱网 TCP 半开，看似在线实则收不到任何通知）→ 立即重连
    if (roomSocket?.isOpen && now - lastPongAt > PONG_TIMEOUT_MS) {
      console.warn(`[room] ${Math.round(now - lastPongAt)}ms 未收到心跳回应，主动重连`);
      lastPongAt = now;
      roomSocket.reconnectNow();
    }
    lastPingAt = now;
    roomSocket?.sendJson({ t: 'ping' });
    // 定期校对成员与静音状态：实时通知在弱网下可能丢失，这里保证几秒内自愈
    pingTicks += 1;
    if (pingTicks % 3 === 0) refreshPeers();
  }, 2000);

  // 后台持续上传（方案 §3.4.1：上传确认即删，不能等结算才传）。
  // 会中逐块串行上传（并发 1），避免突发大流量挤占实时语音的上行带宽。
  activeUploader = makeUploader(buffer, sessionId, speakerId, 1);
  provisionalMetaAt = 0;
  provisionalMetaDirty = true;
  putProvisionalMeta(true);
  uploadTimer = setInterval(async () => {
    if (bgUploading || settling || !buffer) return;
    bgUploading = true;
    try {
      const r = await activeUploader.uploadAll({});
      if (r.uploaded > 0) provisionalMetaDirty = true;
    } catch { /* 网络失败：块留在本地，下一轮重试 */ }
    try {
      await putProvisionalMeta();
    } catch { /* 已在内部处理 */ }
    bgUploading = false;
  }, 5000);
  // 元数据快照心跳：刷新/崩溃后可续传（审查 C3）
  // 每 5s：在录分片检查点 + 元数据快照（崩溃/刷新最多丢 ~5s 本地音频，而非整块 30s）
  snapshotTimer = setInterval(checkpointAndPersist, 5000);

  elapsedTimer = setInterval(() => {
    // 闭麦期间不上行媒体帧，lastBoundarySeen 不再前进：取音频时钟末端
    const idx = Math.max(lastBoundarySeen, capture?.audioClockEnd ?? 0);
    $('room-timer').textContent = `${fmtClock(idx / A.RAW_SAMPLE_RATE)} / ${fmtClock(SESSION.MAX_SEC)}`;
  }, 500);
}

/** @template T @param {Promise<T>} p @param {number} ms @returns {Promise<T>} */
function withTimeout(p, ms) {
  return new Promise((resolve, reject) => {
    const tm = setTimeout(() => reject(new Error(t('超时'))), ms);
    Promise.resolve(p).then((v) => { clearTimeout(tm); resolve(v); }, (e) => { clearTimeout(tm); reject(e); });
  });
}

/**
 * @param {ChunkBuffer} buf @param {string} sid @param {string} spk
 * @param {number} [concurrency] 会中后台上传用 1（逐块发送，不与实时语音抢上行带宽）；
 *   离会结算/续传用默认并发全速补传
 */
function makeUploader(buf, sid, spk, concurrency = undefined) {
  return new ChunkUploader({
    buffer: buf, fetch: authFetch, baseUrl: location.origin, sessionId: sid, speakerId: spk,
    ...(concurrency ? { concurrency } : {}),
  });
}

/** 会中临时元数据：最短提交间隔（只有几 KB，但没必要每 5s 发一次） */
const PROVISIONAL_META_INTERVAL_MS = 20000;
let provisionalMetaAt = 0;
let provisionalMetaDirty = true;

/**
 * 会中临时元数据（provisional）：入会即提交、之后随上传进度更新。
 * 参会者离会后直接关页面时，服务端据此保留其已上传的录音与标签（不整人丢弃）；
 * 正常离会仍提交终稿覆盖。失败无妨，下一轮再发。
 */
async function putProvisionalMeta(force = false) {
  if (settling || !sessionId || !speakerId || flow.stage !== Stage.ROOM) return;
  const now = Date.now();
  if (!force && (!provisionalMetaDirty || now - provisionalMetaAt < PROVISIONAL_META_INTERVAL_MS)) return;
  provisionalMetaAt = now;
  provisionalMetaDirty = false;
  try {
    const meta = buildMeta(false);
    meta.provisional = true;
    const open = capture?.openSegment;
    meta.open_segment = open
      ? { segment_id: open.segmentId, audio_sample_index_start: open.audioSampleIndexStart }
      : null;
    await api(`/api/session/${sessionId}/speaker/${speakerId}/meta`, 'PUT', meta);
  } catch (e) {
    provisionalMetaDirty = true;
    console.warn('[meta] 临时元数据提交失败（下一轮重试）', e?.message ?? e);
  }
}

// ── 采集 ──

/**
 * 打开麦克风并启动采集 worklet。
 * 上下文不是 48k（Safari 忽略请求）时由 worklet 换算到 48k；Firefox 在上下文采样率
 * 与设备不一致时 createMediaStreamSource 抛 NotSupportedError → 改用设备原生采样率重试。
 */
async function startCapture() {
  assembler = new ChunkAssembler({ sampleRate: A.RAW_SAMPLE_RATE });
  const workletUrl = await workletModuleUrl('capture');
  const make = (ctx) => new CaptureEngine({
    audioContext: ctx,
    mediaDevices: navigator.mediaDevices,
    workletUrl,
    workletFallbackUrl: WORKLET_BUNDLES.capture,
    deviceId: selectedMicId,
    deferOrigin: true,
    startMuted: !joinMicOn,
    clock: { nowMs: () => performance.now() },
    onSamples: (samples, startSampleIndex) => {
      feedSpeechIndicator(samples);
      const open = capture?.openSegment;
      if (!open || !assembler) return;
      for (const sealed of assembler.push(open.segmentId, samples, startSampleIndex)) trackPut(sealed);
    },
    onMediaFrame: (frame) => {
      // 载荷已抽取为 16k（320 采样），时间轴推进按 48k 帧末端计
      lastBoundarySeen = Math.max(lastBoundarySeen, frame.endSampleIndex);
      const header = {
        t: 'audio', seq: frame.seq, rtp_ts: frame.rtpTs,
        samples: frame.samples.length, plc: frame.plc,
      };
      // 闭麦期间整帧不上行；恢复上行的首帧告知服务端紧邻其前的闭麦帧数（记为数字静音）
      if (frame.mutedFrames > 0) header.muted_frames = frame.mutedFrames;
      roomSocket?.sendMedia(header, frame.samples.buffer);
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
      schedulePersist();
    },
    onSegmentEnd: (seg) => {
      const tail = assembler?.flush(seg.segmentId);
      if (tail) trackPut(tail);
      schedulePersist();
    },
    onOverflow: (reason) => overflowEvents.push({ reason, at_mono_ms: performance.now() }),
    onInputState: ({ present, sampleIndex }) => {
      if (present) {
        closeGap('no_input', sampleIndex);
        setBanner('input', null);
      } else {
        openGap('no_input', sampleIndex);
        setBanner('input', t('⚠ 麦克风没有输入信号（设备断开或被系统静音），正在等待恢复……'));
      }
    },
    onTrackEnded: () => { handleTrackEnded(); },
  });
  captureRateHz = audioCtx.sampleRate;
  capture = make(audioCtx);
  try {
    await capture.start();
  } catch (e) {
    if (e?.name !== 'NotSupportedError') throw e;
    audioCtx.onstatechange = null;
    await audioCtx.close().catch(() => {});
    audioCtx = new AudioContext({ latencyHint: 'interactive' });
    await withTimeout(audioCtx.resume(), 4000).catch(() => {});
    captureRateHz = audioCtx.sampleRate;
    capture = make(audioCtx);
    await capture.start();
  }
  micLabelAtJoin = capture.inputLabel || null;
  if (captureRateHz !== A.RAW_SAMPLE_RATE) {
    console.info(`[capture] 上下文采样率 ${captureRateHz}Hz，worklet 换算到 ${A.RAW_SAMPLE_RATE}Hz`);
  }
  audioCtx.onstatechange = onCaptureContextState;
}

/** 分片落盘：登记在途 promise（结算前全部等待）；只有硬上限才进入 localOnly（审查 M6）。 */
function trackPut(sealed) {
  if (!buffer) return;
  const p = buffer.put(sealed)
    .then(() => schedulePersist())
    .catch((e) => {
      if (e instanceof BufferOverflowError) handleBufferOverflow(e.message, e.bytes);
      else console.error('[buffer] 分片保存失败', e);
    });
  pendingPuts.add(p);
  p.finally(() => pendingPuts.delete(p));
}

/** @param {string} reason @param {number} sampleIndex */
function openGap(reason, sampleIndex) {
  if (openGaps.has(reason)) return;
  openGaps.set(reason, {
    reason, audio_sample_index: sampleIndex, wall_ms: Date.now(), pc: performance.now(),
  });
  schedulePersist();
}

/** @param {string} reason @param {number|null} [endIndex] */
function closeGap(reason, endIndex = null) {
  const g = openGaps.get(reason);
  if (!g) return;
  openGaps.delete(reason);
  captureGapEvents.push({
    reason: g.reason,
    audio_sample_index: g.audio_sample_index,
    ...(endIndex != null ? { audio_sample_index_end: endIndex } : {}),
    wall_ms: g.wall_ms,
    duration_ms: Math.round(performance.now() - g.pc),
  });
  schedulePersist();
}

function gapEventsForMeta() {
  return [
    ...captureGapEvents,
    ...[...openGaps.values()].map((g) => ({
      reason: g.reason,
      audio_sample_index: g.audio_sample_index,
      wall_ms: g.wall_ms,
      duration_ms: Math.round(performance.now() - g.pc),
      open: true,
    })),
  ];
}

/**
 * 采集上下文被挂起/中断（锁屏、来电、系统抢占）：渲染停止 → 本地索引停走。
 * 恢复后让 worklet 索引前跳等长区间，保持与房间时间轴一致，并记为采集缺口（审查 M3）。
 */
function onCaptureContextState() {
  if (!audioCtx || !capture || settling) return;
  const st = audioCtx.state;
  if (st === 'running') {
    if (suspendedAt) {
      const ms = performance.now() - suspendedAt.pc;
      suspendedAt = null;
      setBanner('ctx', null);
      capture.skipAhead(Math.round((ms * A.RAW_SAMPLE_RATE) / 1000))
        .then((idx) => {
          lastBoundarySeen = Math.max(lastBoundarySeen, idx);
          closeGap('context_suspended', idx);
        })
        .catch(() => {});
    }
    return;
  }
  if (st === 'closed') return;
  if (!suspendedAt) {
    suspendedAt = { pc: performance.now() };
    openGap('context_suspended', capture.audioClockEnd);
    setBanner('ctx', t('⚠ 音频被系统中断（锁屏/来电/切后台），恢复后自动继续；请尽量保持页面在前台。'));
  }
  audioCtx.resume().catch(() => {});
}

/** 尝试恢复被挂起的上下文（需要用户手势的浏览器在点击时生效）。 */
function resumeContexts() {
  if (rtcAutoplayBlocked) rtc?.startAudio();
  if (audioCtx && audioCtx.state !== 'running' && audioCtx.state !== 'closed') audioCtx.resume().catch(() => {});
  if (playCtx && playCtx.state !== 'running' && playCtx.state !== 'closed') playCtx.resume().catch(() => {});
}
document.addEventListener('pointerdown', resumeContexts, { passive: true });
// 网络恢复（切换 Wi-Fi / 网线重新插上）：立刻重连会议，不等退避计时；
// 若旧连接仍"看似在线"（换网后旧 TCP 已失效），先发一次心跳，由假死检测兜底。
window.addEventListener('online', () => {
  if (!roomSocket || settling) return;
  if (roomSocket.isOpen) roomSocket.sendJson({ t: 'ping' });
  else roomSocket.retryNow();
});

/** 麦克风轨道结束（拔出/蓝牙断开/被系统收回）：自动重新打开，worklet 期间补零。 */
async function handleTrackEnded() {
  if (restartingInput || settling) return;
  restartingInput = true;
  setBanner('track', t('⚠ 麦克风已断开，正在尝试重新连接……'));
  try {
    for (let i = 0; i < 10 && capture && !settling; i += 1) {
      try {
        const fromId = capture.inputDeviceId;
        const fromLabel = capture.inputLabel;
        const at = capture.audioClockEnd;
        await capture.restartInput({ deviceId: selectedMicId });
        rtc?.replaceMicTrack(capture.inputTrack).catch(() => {});
        // 原设备不在时 openMicStream 回退系统默认麦克风，同样算一次换麦
        if (capture.inputDeviceId && fromId && capture.inputDeviceId !== fromId) {
          recordDeviceSwitch(at, fromLabel, capture.inputLabel, 'auto_reconnect');
        }
        setBanner('track', null);
        toast(t('麦克风已恢复'));
        return;
      } catch { /* 设备暂不可用 */ }
      await sleep(2000);
    }
    if (!settling) setBanner('track', t('⚠ 麦克风无法恢复：请检查设备；可点击"离开会议"上传已录内容后重新入会。'));
  } finally {
    restartingInput = false;
  }
}
navigator.mediaDevices?.addEventListener?.('devicechange', () => {
  if (banners.has('track') && capture && !settling) handleTrackEnded();
});

// ── 会中 WS 事件 ──

/** @type {() => void} */
let onPong = () => {};
/** 最近一次收到 pong 的时刻（假死检测） */
let lastPongAt = 0;
/** 超过此时长收不到 pong 即判定连接假死（心跳 2s 一次 → 约 6 次未回） */
const PONG_TIMEOUT_MS = 12000;

function onRoomMessage(msg) {
  if (msg.t === 'state') {
    $('room-state').textContent = STATE_LABEL[msg.state] ?? msg.state;
    $('room-state').dataset.state = msg.state;
    if (msg.state === 'UPLOADING' || msg.state === 'CLOSED' || msg.state === 'CLOSING') settle('server-ended');
  } else if (msg.t === 't-end') {
    settle('server-ended');
  } else if (msg.t === 'pong') {
    onPong();
  } else if (msg.t === 'peer-joined' || msg.t === 'peer-left') {
    refreshPeers();
  } else if (msg.t === 'track-muted' || msg.t === 'track-unmuted') {
    mutedMap.set(msg.identity, msg.t === 'track-muted');
    mutedEventAt.set(msg.identity, performance.now());
    renderMembers();
  }
}

function onSocketStatus(s) {
  if (s.state === 'reconnecting') {
    setBanner('net', t('⚠ 网络中断，正在重连（第 {0} 次）……本地录音不受影响。', s.attempt));
  } else if (s.state === 'open') {
    setBanner('net', null);
  }
}

function onSocketJoined(msg, { reconnect }) {
  lastPongAt = performance.now();
  if (!reconnect) return;
  // 重连后同步本端静音态与成员列表
  if (capture?.muted) roomSocket?.sendJson({ t: 'mute' });
  refreshPeers();
  toast(t('已重新连接会议'));
}

function onSocketFatal(e) {
  setBanner('net', t('已与会议断开：{0}', e.message));
  settle('fatal');
}

/** 重连前确认会话仍在录制；已结束则直接进入结算。 */
async function checkStillRecording() {
  try {
    const s = await api(`/api/session/${sessionId}`);
    if (s.state === 'RECORDING') return true;
    settle('server-ended');
    return false;
  } catch (e) {
    if (e.status === 404) {
      settle('fatal');
      return false;
    }
    return true;   // 仍断网：继续重连
  }
}

// ── 收听他人（独立播放上下文） ──

/** @param {AudioContext} ctx */
async function startPlayback(ctx) {
  playCtx = ctx;
  try {
    await addWorkletModule(ctx, 'playback');
    playNode = new AudioWorkletNode(ctx, 'duplex-playback', {
      numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
    });
    playGain = ctx.createGain();
    playGain.gain.value = listening ? 1 : 0;
    playNode.connect(playGain).connect(ctx.destination);
    if (selectedSinkId && typeof ctx.setSinkId === 'function') {
      await ctx.setSinkId(selectedSinkId).catch(() => {});
    }
    playNode.port.postMessage({ type: 'enable', enabled: listening });
  } catch (e) {
    console.warn('[playback] 收听不可用', e);
    toast(t('收听功能不可用（不影响录制）'), 3600);
    stopPlayback();
  }
}

/** 收听诊断（运维排障 / E2E 断言）：向播放 worklet 查询统计。 */
function playbackStats() {
  if (!playNode) return Promise.resolve(null);
  return new Promise((resolve) => {
    const node = playNode;
    const tm = setTimeout(() => resolve(null), 1000);
    const prev = node.port.onmessage;
    node.port.onmessage = (ev) => {
      if (ev.data?.type !== 'stats') return;
      clearTimeout(tm);
      node.port.onmessage = prev;
      resolve(ev.data);
    };
    node.port.postMessage({ type: 'stats' });
  });
}
window.__duplexDebug = {
  playbackStats,
  // 上行诊断：因闭麦未上行的媒体帧数 / 因断线或背压丢弃的帧数
  uplinkStats: () => ({
    withheldFrames: capture?.withheldFramesTotal ?? 0,
    droppedFrames: roomSocket?.droppedMediaFrames ?? 0,
  }),
};

/** 关闭 WebRTC 收听（离会/重置）。 */
function stopRtc() {
  clearTimeout(rtcRetryTimer);
  rtcRetryTimer = null;
  const r = rtc;
  rtc = null;
  rtcActive = false;
  rtcAutoplayBlocked = false;
  r?.close().catch(() => {});
}

/** LiveKit 电平 → 成员"说话绿圈"（与 WS 路径同一显示口径）。 */
function feedRemoteLevelDb(sourceId, db) {
  if (sourceId === identity) return;
  const lvl = micLevelFromDb(db);
  const now = performance.now();
  const cur = remoteLevels.get(sourceId);
  if (!cur || lvl >= cur.lvl || now - cur.at > 100) remoteLevels.set(sourceId, { lvl, at: now });
}

function updateNetChannel() {
  $('room-net').title = rtcActive
    ? t('网络往返时延（录音通道）｜实时通话：WebRTC')
    : t('网络往返时延（录音通道）｜实时通话：备用通道');
  $('room-net').dataset.channel = rtcActive ? 'rtc' : 'ws';
}

/**
 * 会中收听改走 WebRTC（LiveKit）。任何一步失败都保持 WS 收听，不影响入会与录音。
 */
async function startRtc() {
  if (rtc || !capture || settling || !sessionId) return;
  rtcRetryTimer = null;
  let cfg;
  try {
    cfg = await api(`/api/session/${sessionId}/rtc`, 'POST', { identity, name: roomDisplayName });
  } catch (e) {
    console.warn('[rtc] 令牌申请失败，继续使用备用通道', e);
    return;
  }
  if (!cfg?.enabled || !capture || settling) return;
  const r = new RtcListener({
    onLevel: feedRemoteLevelDb,
    onLost: ({ reason }) => { if (rtc === r) fallbackToWs(reason); },
    onAutoplayBlocked: (blocked) => {
      rtcAutoplayBlocked = blocked;
      if (blocked) toast(t('点击页面任意位置，开启对方声音'), 4000);
    },
  });
  rtc = r;
  try {
    await r.connect({
      url: cfg.url, token: cfg.token, micTrack: capture.inputTrack,
      muted: capture.muted, listening, sinkId: selectedSinkId,
    });
    if (rtc !== r) { r.close().catch(() => {}); return; }   // 期间已离会
    rtcActive = true;
    roomSocket?.sendJson({ t: 'listen', on: false });       // 关闭 WS 下行，省带宽
    playNode?.port.postMessage({ type: 'enable', enabled: false });
    updateNetChannel();
    console.info('[rtc] 实时通话已切换到 WebRTC');
  } catch (e) {
    console.warn('[rtc] 连接失败，继续使用备用通道', e);
    if (rtc === r) rtc = null;
    r.close().catch(() => {});
    if (!settling) rtcRetryTimer = setTimeout(startRtc, 60000);
  }
}

/** WebRTC 断开：立即恢复 WS 收听，稍后重试 WebRTC。 */
function fallbackToWs(reason) {
  const wasActive = rtcActive;
  const r = rtc;
  rtc = null;
  rtcActive = false;
  rtcAutoplayBlocked = false;
  r?.close().catch(() => {});
  if (settling) return;
  roomSocket?.sendJson({ t: 'listen', on: true });
  playNode?.port.postMessage({ type: 'enable', enabled: listening });
  updateNetChannel();
  if (wasActive) toast(t('实时通话已切换到备用通道'), 3000);
  console.warn('[rtc] 已回退 WS 收听：', reason);
  rtcRetryTimer = setTimeout(startRtc, 30000);
}

function stopPlayback() {
  stopRtc();
  try { playNode?.disconnect(); } catch { /* 已断开 */ }
  playCtx?.close().catch(() => {});
  playCtx = null;
  playNode = null;
  playGain = null;
}

/** @param {ArrayBuffer} data */
function onDownlink(data) {
  if (!listening || rtcActive) return;
  const f = parseDownlinkFrame(data);
  if (!f || f.sourceId === identity) return;
  feedRemoteLevel(f.sourceId, f.pcm);
  if (!playNode) return;
  playNode.port.postMessage({ type: 'frame', sourceId: f.sourceId, seq: f.seq, pcm: f.pcm }, [f.pcm.buffer]);
}

function updateListenButton() {
  $('btn-listen').setAttribute('aria-pressed', String(listening));
  // 文案保持短（移动端工具栏一格放得下），开/关由图标颜色与 aria-pressed 表达
  $('listen-label').textContent = listening ? t('收听：开') : t('收听：关');
}

$('btn-listen').addEventListener('click', () => {
  listening = !listening;
  rtc?.setListening(listening);
  if (playGain) playGain.gain.value = listening ? 1 : 0;
  if (!rtcActive) playNode?.port.postMessage({ type: 'enable', enabled: listening });
  if (listening) resumeContexts();
  updateListenButton();
});

// ── 本地存储 / 元数据快照 / 断点续传 ──

function readRegistry() {
  try { return JSON.parse(localStorage.getItem(DB_REGISTRY_KEY) ?? '[]'); } catch { return []; }
}
function writeRegistry(list) {
  try { localStorage.setItem(DB_REGISTRY_KEY, JSON.stringify(list)); } catch { /* 忽略 */ }
}

async function openAttemptStore() {
  dbName = dbNameFor(sessionId, speakerId);
  try {
    const s = new IndexedDbChunkStore({ dbName });
    await s.getMeta();   // 真正打开：隐私模式/配额问题在此暴露
    chunkStore = s;
    writeRegistry(registryAdd(readRegistry(), dbName));
  } catch (e) {
    console.warn('[store] IndexedDB 不可用，降级内存', e);
    chunkStore = new InMemoryChunkStore();
    setBanner('storage', t('⚠ 浏览器本地存储不可用：录音暂存内存并持续上传，请勿刷新或关闭页面。'));
  }
  buffer = new ChunkBuffer({
    store: chunkStore,
    onStoreError: () => setBanner('storage', t('⚠ 本地存储写入失败：录音暂存内存并持续上传，请勿刷新或关闭页面。')),
  });
}

/** 入会失败回滚：本 attempt 没有任何分片时删除本地库。 */
async function discardEmptyAttemptStore() {
  const s = chunkStore;
  const name = dbName;
  chunkStore = null;
  buffer = null;
  if (!s) return;
  try {
    if ((await s.keys()).length === 0) {
      await s.destroy?.();
      writeRegistry(registryRemove(readRegistry(), name));
    }
  } catch { /* 留给启动续传 */ }
}

/** 结算成功：删除本地库。 */
async function finishAttemptStore() {
  const s = chunkStore;
  const name = dbName;
  chunkStore = null;
  try { await s?.destroy?.(); } catch { /* 忽略 */ }
  writeRegistry(registryRemove(readRegistry(), name));
}

/**
 * 构造说话人元数据。
 * recording_segments 只声明"已落盘或已上传"的连续数据（见 recovery.snapshotSegments），
 * 所以无论在哪个时刻崩溃，快照都与可交付分片严格等长。
 * @param {boolean} final 结算终稿（无未封口分段）
 * @param {number|null} [leftAt]
 */
function buildMeta(final, leftAt = null) {
  const segs = snapshotSegments({
    segments: capture?.segments ?? [],
    openSegment: final ? null : (capture?.openSegment ?? null),
    durableEnd: (id, st) => buffer?.durableEnd(id, st) ?? st,
  });
  const sorted = [...rttSamples].sort((a, b) => a - b);
  const meta = flow.buildSpeakerMeta({
    joinedAtMonoMs: Math.max(0, Math.round(joinedAtMonoMs)),
    leftAtMonoMs: leftAt,
    recordingSegments: segs,
    muteEvents: buildMuteEvents(boundaryEvents, capture?.audioClockEnd ?? lastBoundarySeen),
    bufferOverflowEvents: overflowEvents,
    clockJumpDetected,
    rttMedianMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
    rttP95Ms: sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] : null,
    device: navigator.userAgent,
  });
  meta.capture_gap_events = gapEventsForMeta();
  meta.capture_sample_rate_hz = captureRateHz;
  meta.mic_device_label = micLabelAtJoin;
  meta.device_switch_events = deviceSwitchEvents;
  return meta;
}

/** 检查点：把在录（未满 30s）分片写入本地库，随后写元数据快照（快照只声明已落盘数据）。 */
async function checkpointAndPersist() {
  if (assembler && buffer && !settling) {
    await Promise.allSettled(assembler.peekOpen().map((c) => buffer.putPartial(c)));
  }
  schedulePersist();
}

let persistBusy = false;
let persistDirty = false;
function schedulePersist() {
  persistDirty = true;
  if (!persistBusy) persistSnapshot();
}

/** 写元数据快照（带心跳时间戳；其他标签页据此判断本库是否仍在使用）。 */
async function persistSnapshot() {
  if (!chunkStore || !flow.room || !authUser) return;
  persistBusy = true;
  persistDirty = false;
  try {
    await chunkStore.putMeta({
      sessionId, speakerId, identity, attemptId,
      userId: authUser.user_id,
      meta: buildMeta(false),
      updatedAt: Date.now(),
    });
  } catch (e) {
    console.warn('[store] 元数据快照写入失败', e);
  } finally {
    persistBusy = false;
    if (persistDirty) setTimeout(() => { if (!persistBusy) persistSnapshot(); }, 200);
  }
}

let resumeRunning = false;
/**
 * 启动续传：收尾本机残留的未完成录音（刷新、崩溃、结算中断网后关页面）。
 * 只处理属于当前账号、且心跳已停止（无其他标签页在用）的库。
 */
async function resumeLeftovers() {
  if (resumeRunning || !authUser || !globalThis.indexedDB) return;
  resumeRunning = true;
  let done = 0;
  try {
    let dbs = [];
    try { dbs = (await indexedDB.databases?.()) ?? []; } catch { dbs = []; }
    const names = leftoverCandidates(readRegistry(), dbs, chunkStore ? dbName : null);
    for (const name of names) {
      try {
        const store = new IndexedDbChunkStore({ dbName: name });
        const r = await resumeLeftover({
          store,
          userId: authUser.user_id,
          getSessionState: async (sid) => {
            try {
              return (await api(`/api/session/${sid}`)).state;
            } catch (e) {
              if (e.status === 404) return null;
              throw e;
            }
          },
          makeBuffer: (st) => new ChunkBuffer({ store: st, includePartial: true }),
          makeUploader: (buf, rec) => makeUploader(buf, rec.sessionId, rec.speakerId),
          putMeta: async (rec) => {
            try {
              await api(`/api/session/${rec.sessionId}/speaker/${rec.speakerId}/meta`, 'PUT', rec.meta);
            } catch (e) {
              if (e.status !== 404) throw e;
            }
          },
        });
        if (r.action === 'resume' || r.action === 'drop' || r.action === 'destroy-empty') {
          writeRegistry(registryRemove(readRegistry(), name));
        }
        if (r.action === 'resume') done += 1;
        if (r.action === 'drop' && r.dropped) {
          console.warn(`[resume] ${name}：会议已结束或不存在，丢弃 ${r.dropped} 个本地分片`);
        }
      } catch (e) {
        console.warn(`[resume] ${name} 暂未完成：${e.message}`);
      }
    }
  } finally {
    resumeRunning = false;
  }
  if (done) toast(t('已自动上传 {0} 段上次未完成的录音', done), 4000);
}

// ── 成员渲染 ──

let lastParticipants = [];

function renderMembersFrom(participants, requestedAt = performance.now()) {
  lastParticipants = participants.filter((p) => p.kind === 'standard' && p.left_at_mono_ms === null);
  // 服务端快照带每人当前静音态：补齐丢失的 track-muted / track-unmuted 通知、后入会者看到已静音的人。
  // 快照请求发出后又收到过实时通知的，以实时通知为准。
  for (const p of lastParticipants) {
    if (p.identity === identity || typeof p.muted !== 'boolean') continue;
    if ((mutedEventAt.get(p.identity) ?? -Infinity) > requestedAt) continue;
    mutedMap.set(p.identity, p.muted);
  }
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
    mic.innerHTML = micIconSvg();
    mic.dataset.micId = p.identity;
    mic.title = muted ? t('已静音') : t('麦克风已开启');
    avatar.appendChild(mic);
    const nameEl = document.createElement('div');
    nameEl.className = 'member-name';
    nameEl.textContent = name;
    if (isMe) {
      const tag = document.createElement('span');
      tag.className = 'me-tag';
      tag.textContent = t('（我）');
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
    rowName.textContent = `${name}${isMe ? t('（我）') : ''}`;
    const rowMic = document.createElement('span');
    rowMic.className = `member-row-mic${muted ? ' muted' : ''}`;
    rowMic.innerHTML = micIconSvg();
    rowMic.dataset.micId = p.identity;
    li.append(mini, rowName, rowMic);
    rows.push(li);
  }
  const n = lastParticipants.length;
  grid.classList.toggle('single', n === 1);
  // 人数分档：移动端按档位放大卡片铺满屏幕（桌面沿用固定尺寸）
  grid.dataset.count = n <= 1 ? 'one' : n === 2 ? 'two' : n <= 4 ? 'few' : 'many';
  grid.replaceChildren(...tiles);
  list.replaceChildren(...rows);
}

let peersSeq = 0;
/** identity → 最近一次实时静音通知的时刻（比它旧的快照不覆盖静音态） */
const mutedEventAt = new Map();
async function refreshPeers() {
  const seq = ++peersSeq;
  const requestedAt = performance.now();
  try {
    const snap = await api(`/api/session/${sessionId}`);
    if (seq !== peersSeq) return;   // 已有更新的请求发出：丢弃迟到的旧结果
    renderMembersFrom(snap.participants, requestedAt);
  } catch { /* 弱网/会话已关闭：下一轮定期校对会再试 */ }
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
    $('mute-label').textContent = t('本地已停');
  }
  $('btn-mute').disabled = true;
  setBanner('overflow', t('⚠ 本地缓冲已达硬上限（{0}MB），已停止本地录制；实时采集仍在继续，缺口将由参考轨热备补齐。请保持页面打开直到上传结算。', Math.round(bytes / 1024 / 1024)));
}

// ── 工具栏 ──

// ── 会中麦克风电平指示（仿主流会议软件：话筒内绿色随音量涨落） ──
//
// 与会前检测同一套口径（voiceLikeLevelDb：过零率闸 + 人声频带能量）：
// 不像人声的信号（直流、低频嗡声、虚拟声卡恒定输出）一律记 0，绿色不涨。
// 数据源是采集回调的真实音频：闭麦时 worklet 只推静音帧、onSamples 不再
// 触发，电平自然回落（静音态另由 muted 强制归零并显示红色斜杠）。
// 4096 点（85ms）窗口每 80ms 评估一次；显示层瞬时起音、线性回落
// （MicLevelSmoother），绿色跟着说话起伏而不闪烁。
// 他人的电平取自下行实时语音（仅在"收听"开启时可得）。
const SPEECH_WINDOW_SAMPLES = 4096;
const speechBuf = new Int16Array(SPEECH_WINDOW_SAMPLES);
let speechLen = 0;
let speechLastMs = 0;
let speechLastEvalMs = 0;
let speechTimer = null;
/** 本人最近一次评估的目标电平 [0,1] 及时刻 */
let selfLevel = { lvl: 0, at: 0 };
/** identity → { lvl, at }：他人最近 100ms 内的峰值目标电平 */
const remoteLevels = new Map();
/** identity（含本人）→ 显示平滑器 */
const levelSmoothers = new Map();
/** 目标电平超过该时长未刷新即视为 0（数据断流时绿色回落） */
const LEVEL_STALE_MS = 200;

/** 喂入最新音频量子：维护本人电平与"最近说过话"的时间戳。 */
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
  if (now - speechLastEvalMs < 80) return;   // ≈12 次/秒：够用，又不烧 CPU
  speechLastEvalMs = now;
  const rate = audioCtx?.sampleRate || A.RAW_SAMPLE_RATE;
  const db = voiceLikeLevelDb(speechBuf, rate, false);
  selfLevel = { lvl: micLevelFromDb(db), at: now };
  if (db > SPEECH_INDICATOR_DB) speechLastMs = now;
}

/** 他人下行帧（20ms @16k）→ 目标电平（100ms 内取峰值，避免逐帧抖动）。 */
function feedRemoteLevel(sourceId, pcm) {
  const now = performance.now();
  const lvl = micLevelFromDb(voiceLikeLevelDb(pcm, DOWNLINK.RATE, false));
  const cur = remoteLevels.get(sourceId);
  if (!cur || lvl >= cur.lvl || now - cur.at > 100) remoteLevels.set(sourceId, { lvl, at: now });
}

function displayLevel(id, target, now) {
  let sm = levelSmoothers.get(id);
  if (!sm) { sm = new MicLevelSmoother(); levelSmoothers.set(id, sm); }
  return sm.step(target, now);
}

/** 每 50ms 刷新：工具栏话筒、成员卡片/列表话筒、说话绿圈。只改 CSS 变量与类名。 */
function renderSpeechIndicator() {
  const now = performance.now();
  const selfMuted = capture?.muted === true;
  const selfTarget = !selfMuted && now - selfLevel.at < LEVEL_STALE_MS ? selfLevel.lvl : 0;
  const mine = selfMuted ? 0 : displayLevel(identity, selfTarget, now);
  if (selfMuted) levelSmoothers.get(identity)?.reset();
  $('btn-mute').style.setProperty('--mic-level', mine.toFixed(3));

  for (const el of document.querySelectorAll('[data-mic-id]')) {
    const id = el.dataset.micId;
    const isMe = id === identity;
    const muted = isMe ? selfMuted : (mutedMap.get(id) ?? false);
    let lvl = 0;
    if (isMe) lvl = mine;
    else if (!muted) {
      const r = remoteLevels.get(id);
      lvl = displayLevel(id, r && now - r.at < LEVEL_STALE_MS ? r.lvl : 0, now);
    }
    el.style.setProperty('--mic-level', lvl.toFixed(3));
    el.closest('.member-avatar')?.classList.toggle('speaking', !muted && lvl > MIC_SPEAKING_LEVEL);
  }

  const on = !selfMuted && speechLastMs > 0
    && now - speechLastMs < SPEECH_INDICATOR_RELEASE_MS;
  const txt = $('speech-text');
  if (txt) txt.textContent = selfMuted ? t('已静音') : on ? t('正在说话') : t('未检测到说话');
}

function startSpeechIndicator() {
  stopSpeechIndicator();
  speechTimer = setInterval(renderSpeechIndicator, 50);
}

function stopSpeechIndicator() {
  if (speechTimer) clearInterval(speechTimer);
  speechTimer = null;
  speechLen = 0;
  speechLastMs = 0;
  speechLastEvalMs = 0;
  selfLevel = { lvl: 0, at: 0 };
  remoteLevels.clear();
  levelSmoothers.clear();
  $('btn-mute')?.style.setProperty('--mic-level', '0');
}

function updateMuteButton(muted) {
  // 图标由 CSS 按 .muted 切换两套矢量图，这里只改文案
  $('mute-label').textContent = muted ? t('解除静音') : t('静音');
  $('btn-mute').classList.toggle('muted', muted);
  $('btn-mute').title = muted ? t('麦克风已静音，点击解除') : t('麦克风已开启，点击静音');
}

$('btn-mute').addEventListener('click', () => {
  if (!capture) return;
  const next = !capture.muted;
  const clickAt = performance.now();
  const applied = capture.setMuted(next);
  if (!applied) { toast(t('操作过于频繁，请稍后再试')); return; }   // 500ms 防连点
  flow.setMuted(next);
  updateMuteButton(next);
  mutedMap.set(identity, next);
  renderMembers();
  roomSocket?.sendJson({ t: next ? 'mute' : 'unmute' });
  rtc?.setMuted(next).catch((e) => console.warn('[rtc] 静音同步失败', e));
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
    toast(t('会议号 {0} 已复制，发给参会人即可加入', formatCode(code)));
  } catch {
    toast(t('会议号：{0}', formatCode(code)));
  }
});

// ── 话筒菜单（^）：会中选择麦克风；"设备"按钮打开同一菜单 ──

function recordDeviceSwitch(at, fromLabel, toLabel, reason) {
  deviceSwitchEvents.push({
    audio_sample_index: at, wall_ms: Date.now(),
    from_label: fromLabel || null, to_label: toLabel || null, reason,
  });
  schedulePersist();
}

/** 关闭所有工具栏弹出菜单 */
function closePopMenus() {
  for (const [menu, btn] of [['mic-menu', 'btn-mic-menu'], ['more-menu', 'btn-more']]) {
    $(menu).hidden = true;
    $(btn)?.setAttribute('aria-expanded', 'false');
  }
}

async function openMicMenu() {
  const menu = $('mic-menu');
  const list = $('mic-menu-list');
  closePopMenus();
  list.replaceChildren(Object.assign(document.createElement('li'), {
    className: 'pop-empty', textContent: t('正在读取设备……'),
  }));
  menu.hidden = false;
  $('btn-mic-menu').setAttribute('aria-expanded', 'true');
  let inputs = [];
  try {
    ({ inputs } = organizeDevices(await navigator.mediaDevices.enumerateDevices()));
  } catch { /* 无权限或不支持 */ }
  const current = capture?.inputDeviceId ?? selectedMicId;
  if (!inputs.length) {
    list.replaceChildren(Object.assign(document.createElement('li'), {
      className: 'pop-empty', textContent: t('未找到可用的麦克风'),
    }));
    return;
  }
  list.replaceChildren(...inputs.map((d) => {
    const li = document.createElement('li');
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `pop-item${d.deviceId === current ? ' current' : ''}`;
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', String(d.deviceId === current));
    b.textContent = d.virtual ? t('{0}（虚拟设备）', d.label) : d.label;
    b.addEventListener('click', () => switchMic(d.deviceId));
    li.appendChild(b);
    return li;
  }));
}

async function switchMic(deviceId) {
  closePopMenus();
  if (!capture || settling || restartingInput) return;
  if (deviceId === capture.inputDeviceId) return;
  restartingInput = true;
  const fromLabel = capture.inputLabel;
  const at = capture.audioClockEnd;
  try {
    await capture.restartInput({ deviceId });
    rtc?.replaceMicTrack(capture.inputTrack).catch((e) => console.warn('[rtc] 换麦同步失败', e));
    selectedMicId = deviceId;
    recordDeviceSwitch(at, fromLabel, capture.inputLabel, 'user');
    toast(t('已切换到：{0}', capture.inputLabel || t('新麦克风')));
  } catch (e) {
    toast(t('切换麦克风失败：{0}', e?.message ?? e), 3600);
  } finally {
    restartingInput = false;
  }
}

$('btn-mic-menu').addEventListener('click', (e) => {
  e.stopPropagation();
  if ($('mic-menu').hidden) openMicMenu(); else closePopMenus();
});
$('btn-devices').addEventListener('click', (e) => { e.stopPropagation(); openMicMenu(); });
$('btn-more').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('more-menu').hidden;
  closePopMenus();
  $('more-menu').hidden = !open;
  $('btn-more').setAttribute('aria-expanded', String(open));
});
$('more-menu').addEventListener('click', (e) => {
  const proxy = e.target.closest('[data-proxy]')?.dataset.proxy;
  if (!proxy) return;
  e.stopPropagation();
  closePopMenus();
  if (proxy === 'btn-devices') openMicMenu(); else $(proxy).click();
});
for (const id of ['mic-menu', 'more-menu']) $(id).addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', closePopMenus);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closePopMenus(); });

// 主持人：结束会议（对全员生效）。/end 失败不阻断本人结算（审查 M4）。
$('btn-end').addEventListener('click', async () => {
  if (!confirm(t('确定结束会议吗？所有成员的录制都将停止并进入上传结算。'))) return;
  $('btn-end').disabled = true;
  $('btn-leave').disabled = true;
  let ended = false;
  for (let i = 0; i < 3 && !ended; i += 1) {
    try {
      await api(`/api/session/${sessionId}/end`, 'POST', { reason: 'manual' });
      ended = true;
    } catch (e) {
      if (e.status === 409) { ended = true; break; }     // 已在结束/结算中
      if (e.status && e.status < 500 && e.status !== 429) break;   // 无权限等：不重试
      await sleep(800 * (i + 1));
    }
  }
  if (!ended) toast(t('结束会议请求失败：已为你离开会议并上传本人录音，会议对其他成员仍在进行。'), 5000);
  settle(ended ? 'end' : 'leave');
});

// 所有参会人：离开会议（只结束本人录音，会议对其他人继续）
$('btn-leave').addEventListener('click', () => {
  if (!confirm(t('确定离开会议吗？离开后将上传你的录音；会议对其他成员继续进行。'))) return;
  $('btn-leave').disabled = true;
  $('btn-end').disabled = true;
  settle('leave');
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

// ───────────────────────── 上传结算 ─────────────────────────

/** 等待 ms，浏览器恢复联网（'online'）时提前返回。 */
function waitOrOnline(ms) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(tm);
      window.removeEventListener('online', done);
      resolve();
    };
    const tm = setTimeout(done, ms);
    window.addEventListener('online', done);
  });
}

/** 离场时刻：WS 关闭后服务端异步登记，短暂轮询；拿不到时用 T_end 或留空。 */
async function fetchLeftAt() {
  for (let i = 0; i < 4; i += 1) {
    try {
      const snap = await api(`/api/session/${sessionId}`);
      const meNow = snap.participants.find((p) => p.identity === identity);
      const v = meNow?.left_at_mono_ms ?? snap.t_end_mono_ms ?? null;
      if (v != null) return Math.max(0, Math.round(v));
    } catch { /* 网络抖动：重试 */ }
    await sleep(400);
  }
  return null;
}

/** 提交元数据：网络/服务端瞬时错误无限重试（封顶退避）；404 会话已不存在则放弃。 */
async function putMetaWithRetry(meta) {
  for (let round = 0; ; round += 1) {
    try {
      await api(`/api/session/${sessionId}/speaker/${speakerId}/meta`, 'PUT', meta);
      $('upload-wait').textContent = '';
      return true;
    } catch (e) {
      if (e.status === 404) return false;
      if (e.status === 401 || e.status === 403) throw new UploadAuthError(t('登录已失效，请重新登录后自动续传'));
      if (e.status && e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
      const delayMs = settleBackoffMs(round);
      $('upload-wait').textContent = t('网络异常，{0} 秒后自动重试提交……', Math.round(delayMs / 1000));
      await waitOrOnline(delayMs);
    }
  }
}

/**
 * 结算：停采集 → 等待全部分片落盘（S3）→ 离开房间 → 直到全部上传（M7）→ 提交元数据 → 清理本地。
 * 不依赖 T_end：离开会议时会话可能仍在录制，服务端在录制中同样接受分片与元数据。
 * 任一步失败，数据都留在本地并由下次启动续传。
 * @param {'leave'|'end'|'server-ended'|'fatal'} [reason]
 */
async function settle(reason = 'leave') {
  if (settling || flow.stage !== Stage.ROOM) return;
  settling = true;
  for (const tm of [elapsedTimer, pingTimer, uploadTimer, snapshotTimer]) clearInterval(tm);
  stopSpeechIndicator();
  showView('view-uploading');
  $('upload-status').textContent = reason === 'server-ended' ? t('会议已结束，正在保存录音……') : t('正在保存录音……');
  $('upload-wait').textContent = '';
  try {
    if (capture) await capture.stop();      // 封口分段 → onSegmentEnd 已把尾块交给 trackPut
    if (assembler) for (const sealed of assembler.flushAll()) trackPut(sealed);
    while (pendingPuts.size > 0) await Promise.allSettled([...pendingPuts]);
    while (bgUploading) await sleep(100);

    // 离开房间（服务端据此登记离场；他人不受影响）并释放音频设备
    roomSocket?.close();
    roomSocket = null;
    stopPlayback();
    if (audioCtx) {
      audioCtx.onstatechange = null;
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    for (const r of [...openGaps.keys()]) closeGap(r, capture?.audioClockEnd ?? null);

    if (localRecordingStopped && overflowEvents.length) {
      const lastSeg = capture?.segments.at(-1);
      const overflowEnd = lastSeg?.audioSampleIndexEnd ?? overflowStartIndex ?? 0;
      const endIdx = Math.max(overflowEnd, capture?.audioClockEnd ?? lastBoundarySeen);
      const ev = overflowEvents[overflowEvents.length - 1];
      if (ev.audio_sample_index_end === undefined) {
        ev.audio_sample_index_end = endIdx;
        ev.duration_sec = Math.max(0, (endIdx - ev.audio_sample_index_start) / A.RAW_SAMPLE_RATE);
      }
    }
    await persistSnapshot();   // 上传期间关页面/崩溃也能续传

    flow.startSettlement();
    $('upload-status').textContent = t('正在上传录音分片……');
    // 已离开房间：不再有实时语音，全速补传
    const uploader = makeUploader(buffer, sessionId, speakerId);
    const r = await uploader.uploadUntilDone({
      onProgress: (done, total) => {
        flow.reportProgress(done, total);
        $('upload-bar').value = total ? done / total : 1;
        $('upload-done').textContent = String(done);
        $('upload-total').textContent = String(total);
        $('upload-remaining').textContent = total > done
          ? t('还剩 {0} 块，请勿关闭页面', total - done) : t('即将完成……');
      },
      onWait: ({ delayMs }) => {
        $('upload-wait').textContent = t('网络异常，{0} 秒后自动重试（录音已保存在本机；也可关闭页面，下次打开时自动续传）', Math.round(delayMs / 1000));
      },
      wait: waitOrOnline,
    });
    $('upload-wait').textContent = '';

    $('upload-status').textContent = t('正在提交元数据……');
    const leftAt = await fetchLeftAt();
    const accepted = await putMetaWithRetry(buildMeta(true, leftAt));
    await finishAttemptStore();
    flow.finishUpload({ failed: [] });
    $('upload-remaining').textContent = '';
    $('upload-status').textContent = '';
    const notes = [];
    if (r.dropped.length) notes.push(t('{0} 个分片被服务端拒收（会议已关闭或数据冲突）', r.dropped.length));
    if (!accepted) notes.push(t('会议在服务端已不存在'));
    $('done-note').textContent = notes.join(LIST_SEP);
    showView('view-done');
    teardownSession();
  } catch (e) {
    const keep = t('录音已保存在本机，重新打开页面并登录后将自动续传。');
    fail(e instanceof UploadAuthError ? `${e.message}。${keep}` : `${e.message}。${keep}`);
  }
}

$('btn-back-home').addEventListener('click', () => { resetAttempt(); enterHome(); });
$('btn-retry').addEventListener('click', () => { resetAttempt(); enterHome(); });

document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState !== 'visible') {
    if (flow.stage === Stage.ROOM) schedulePersist();
    return;
  }
  resumeContexts();
  if (flow.stage === Stage.ROOM && !wakeLock) {
    try { wakeLock = await navigator.wakeLock?.request('screen'); } catch { /* 降级 */ }
  }
});

// 注意：不在 beforeunload 里关 WS——用户可能在确认框里选择"留下"。
// 页面真正卸载时浏览器会关闭连接，服务端据此登记离场。
window.addEventListener('beforeunload', (ev) => {
  if (flow.stage === Stage.ROOM || flow.stage === Stage.UPLOADING) {
    ev.preventDefault();
    ev.returnValue = '';
  }
});
window.addEventListener('pagehide', () => {
  if (flow.stage === Stage.ROOM && !settling) {
    // 刷新/关页/崩溃前尽力保住未满 30s 的尾块：同步封口分段并把尾块交给 IndexedDB。
    // capture.stop() 的封口在首个 await 之前同步完成 → onSegmentEnd → trackPut 同步发起事务，
    // 浏览器会为卸载前已创建的 IDB 事务尽量提交。元数据快照只声明已落盘的数据，
    // 尾块若未写成功也不会造成声明与分片不一致。
    unloadSealed = true;
    try { capture?.stop(); } catch { /* 尽力而为 */ }
    try { if (assembler) for (const sealed of assembler.flushAll()) trackPut(sealed); } catch { /* 同上 */ }
    schedulePersist();
  }
  stopSpeakerTest();
  stopMicTest();
});
// 从往返缓存（bfcache）恢复：采集已在 pagehide 停止，必须整页重载走续传与重新入会
window.addEventListener('pageshow', (ev) => {
  if (ev.persisted && unloadSealed) location.reload();
});

// ───────────────────────── 启动 ─────────────────────────

// ── AudioWorklet 模块预取 ──
// worklet 打包为单文件（scripts/gen-worklets.mjs），页面加载即预取为 Blob URL：
// 点"入会"时 addModule 不再走网络（国内经 Cloudflare 原先逐层串行拉取，入会要 18–37s）。
const WORKLET_BUNDLES = {
  capture: '/worklets/capture.worklet.js',
  playback: '/worklets/playback.worklet.js',
};
/** @type {Record<string, Promise<string>>} */
const workletUrlPromises = {};

/** 预取失败时退回原 URL（addModule 自己再拉一次，不影响功能）。 */
function workletModuleUrl(kind) {
  const url = WORKLET_BUNDLES[kind];
  workletUrlPromises[kind] ??= fetch(url, { credentials: 'same-origin' })
    .then((r) => {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.text();
    })
    .then((src) => URL.createObjectURL(new Blob([src], { type: 'text/javascript' })))
    .catch((e) => {
      console.warn('[worklet] 预取失败，入会时直接加载', url, e);
      delete workletUrlPromises[kind];
      return url;
    });
  return workletUrlPromises[kind];
}

/** Blob URL 在个别浏览器 addModule 失败时，回退到普通 URL 再试一次。 */
async function addWorkletModule(ctx, kind) {
  const url = await workletModuleUrl(kind);
  try {
    await ctx.audioWorklet.addModule(url);
  } catch (e) {
    if (url === WORKLET_BUNDLES[kind]) throw e;
    console.warn('[worklet] Blob 加载失败，改用 URL', e);
    await ctx.audioWorklet.addModule(WORKLET_BUNDLES[kind]);
  }
}

(async function boot() {
  try {
    if (authToken) {
      try {
        const { user } = await api('/api/auth/me');
        authUser = user;
        enterHome();
        return;
      } catch { /* 令牌失效 → 登录页 */ }
    }
    showView('view-auth');
  } finally {
    workletModuleUrl('capture');
    workletModuleUrl('playback');
    // 模块与事件绑定已就绪：解除启动遮罩（见 index.html #boot-note）
    document.body.classList.remove('booting');
  }
})();
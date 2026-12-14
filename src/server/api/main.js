/**
 * 生产入口：`npm run serve`。
 *
 * 装配真实时钟 + 本地文件系统存储 + 全部服务端模块。
 * 环境变量：PORT（默认 8080）、HOST（默认 0.0.0.0，局域网可访问）、
 *          HTTPS_PORT（默认 8443，手机浏览器安全上下文入口；0 关闭）、
 *          STORE_ROOT（默认 ./data）。
 *
 * 双端支持：电脑浏览器 http://localhost:8080；手机浏览器必须走
 * https://<局域网IP>:8443（getUserMedia/AudioWorklet 仅在安全上下文可用），
 * 自签证书由 scripts/gen-dev-cert.mjs 生成（SAN 含本机局域网 IP）。
 */
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { SystemMonotonicClock } from '../orchestrator/clock.js';
import { SessionOrchestrator } from '../orchestrator/session.js';
import { FileSystemObjectStore } from '../upload/store.js';
import { ChunkUploadService } from '../upload/chunks.js';
import { RecorderRegistry } from '../recorder/recorder.js';
import { LocalWebSocketTransport } from '../transport/local-websocket.js';
import { createApiServer } from './server.js';
import { StaticFileService } from './static.js';
import { SpeakerMetaStore } from './speaker-meta.js';
import { AuthService } from '../portal/auth.js';
import { MeetingService } from '../portal/meetings.js';
import { ConsentService, loadConsentDocs, createPythonRenderer } from '../portal/consent.js';
import { liveKitConfigFromEnv } from '../rtc/livekit.js';
import { ensureDevCert, localIPv4s } from '../../../scripts/gen-dev-cert.mjs';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');

const port = Number(process.env.PORT ?? 8080);
const host = process.env.HOST ?? '0.0.0.0';
const httpsPort = Number(process.env.HTTPS_PORT ?? 8443);
const storeRoot = resolve(process.env.STORE_ROOT ?? './data');

const clock = new SystemMonotonicClock();
const store = new FileSystemObjectStore(storeRoot);
const uploads = new ChunkUploadService({ store });
// 参考轨旧页落盘：每人常驻内存 ≤ 2 页（≈5.8MB），多会议并发不再随时长线性涨内存
const recorders = new RecorderRegistry({ store, clock, spoolRoot: join(storeRoot, 'spool') });

// 运维口令（manifest / 关房 / QA / 报表）与录制 Bot 接入口令；未配置时仅允许本机访问
const adminToken = process.env.ADMIN_TOKEN || null;
const recorderToken = process.env.RECORDER_TOKEN || null;

// 兜底：任何漏网异常都记录而不是静默崩溃（状态已由 WAL 落盘，进程管理器负责拉起）
process.on('unhandledRejection', (e) => console.error('[duplex-recorder] 未处理的 Promise 拒绝', e));
process.on('uncaughtException', (e) => {
  console.error('[duplex-recorder] 未捕获异常，进程退出由守护进程拉起', e);
  try { persistSessions(); persistSpeakerMeta(); } catch { /* 尽力而为 */ }
  process.exit(1);
});

// ── 会话预写日志（方案 §3.1：先落 CLOSING 再收尾；重启后恢复状态机） ──
const walPath = join(storeRoot, 'sessions.wal.json');
const metaWalPath = join(storeRoot, 'speaker-meta.wal.json');
const orchestrator = new SessionOrchestrator({
  clock,
  onClose: () => persistSessions(),
  onClosed: () => persistSessions(),
});

function persistSessions() {
  try {
    mkdirSync(storeRoot, { recursive: true });
    const tmp = `${walPath}.tmp`;
    // exportSnapshots() 返回 {clockAtPersistMs, snapshots}：
    // 进程内单调钟重启归零，恢复时据此重定基（见 session.js restoreSnapshots）
    writeFileSync(tmp, JSON.stringify(orchestrator.exportSnapshots()), 'utf8');
    renameSync(tmp, walPath);   // 原子替换，崩溃不会留下半截文件
  } catch (e) {
    console.error('[duplex-recorder] 会话预写日志落盘失败', e);
  }
}

function persistSpeakerMeta() {
  try {
    mkdirSync(storeRoot, { recursive: true });
    const all = {};
    for (const s of orchestrator.list()) {
      const list = speakerMeta.list(s.sessionId);
      if (list.length > 0) all[s.sessionId] = list;
    }
    const tmp = `${metaWalPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(all), 'utf8');
    renameSync(tmp, metaWalPath);
  } catch (e) {
    console.error('[duplex-recorder] 说话人元数据落盘失败', e);
  }
}

try {
  const snaps = JSON.parse(readFileSync(walPath, 'utf8'));
  const n = orchestrator.restoreSnapshots(snaps);
  if (n > 0) console.log(`[duplex-recorder] 已从预写日志恢复 ${n} 个会话`);
} catch { /* 首次启动无日志 */ }

// 说话人元数据恢复（manifest 的 recording_segments / mute_events 只能来自客户端上报）
const speakerMeta = new SpeakerMetaStore();
try {
  const all = JSON.parse(readFileSync(metaWalPath, 'utf8'));
  for (const [sessionId, list] of Object.entries(all)) {
    for (const meta of list) speakerMeta.put(sessionId, meta.speaker_id, meta);
  }
} catch { /* 首次启动无日志 */ }

// 建房 / 开始录制 / 进离房也持久化（T0 与参与者时间线是 manifest 输入）
const baseCreate = orchestrator.createSession.bind(orchestrator);
orchestrator.createSession = (input) => {
  const s = baseCreate(input);
  persistSessions();
  return s;
};
const baseStart = orchestrator.startRecording.bind(orchestrator);
orchestrator.startRecording = (sessionId) => {
  const t0 = baseStart(sessionId);
  persistSessions();
  return t0;
};
const baseJoin = orchestrator.join.bind(orchestrator);
orchestrator.join = (...args) => {
  const p = baseJoin(...args);
  persistSessions();
  return p;
};
const baseLeave = orchestrator.leave.bind(orchestrator);
orchestrator.leave = (...args) => {
  baseLeave(...args);
  persistSessions();
};
const baseMetaPut = speakerMeta.put.bind(speakerMeta);
speakerMeta.put = (...args) => {
  const meta = baseMetaPut(...args);
  persistSpeakerMeta();
  return meta;
};

// ── 门户：账号 + 会议号（腾讯会议式外壳；录制契约不变） ──
const authWalPath = join(storeRoot, 'auth.wal.json');
const meetingsWalPath = join(storeRoot, 'meetings.wal.json');

function persistJson(path, data) {
  try {
    mkdirSync(storeRoot, { recursive: true });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(data), 'utf8');
    renameSync(tmp, path);
  } catch (e) {
    console.error(`[duplex-recorder] 门户数据落盘失败：${path}`, e);
  }
}

const auth = new AuthService({ onChange: () => persistJson(authWalPath, auth.exportState()) });
try {
  const n = auth.importState(JSON.parse(readFileSync(authWalPath, 'utf8')));
  if (n > 0) console.log(`[duplex-recorder] 已恢复 ${n} 个门户账号`);
} catch { /* 首次启动无日志 */ }

const meetings = new MeetingService({
  orchestrator,
  onChange: () => persistJson(meetingsWalPath, meetings.exportState()),
});
try {
  const n = meetings.importState(JSON.parse(readFileSync(meetingsWalPath, 'utf8')));
  if (n > 0) console.log(`[duplex-recorder] 已恢复 ${n} 场预定会议`);
} catch { /* 首次启动无日志 */ }

// ── 数据采集授权协议（每场会议每人一份；存储与录音数据物理隔离） ──
const consentDocsPath = process.env.CONSENT_DOCS ?? resolve(PROJECT_ROOT, 'deploy/consent-docs.json');
const consent = new ConsentService({
  root: process.env.CONSENT_ROOT ?? join(storeRoot, 'consents'),
  orchestrator,
  docs: loadConsentDocs(consentDocsPath),
  partyB: process.env.CONSENT_PARTY_B ?? '',
  partyBEn: process.env.CONSENT_PARTY_B_EN ?? process.env.CONSENT_PARTY_B ?? '',
  renderer: createPythonRenderer({
    pythonBin: process.env.CONSENT_PYTHON ?? 'python3',
    scriptPath: resolve(PROJECT_ROOT, 'scripts/render_consent.py'),
  }),
});
if (!consent.ready) {
  console.log(`[duplex-recorder] 授权协议模板缺失（${consentDocsPath}）：签署功能未启用`
    + '——提取命令见 scripts/extract_consent_docs.py 头注');
}

const transport = new LocalWebSocketTransport({
  orchestrator, recorders, clock, auth, recorderToken,
});

// 浏览器直接加载 ESM 源码（无打包）：页面 + 客户端模块 + 契约常量
const staticFiles = new StaticFileService([
  { prefix: '/src/client', root: resolve(PROJECT_ROOT, 'src/client') },
  { prefix: '/contracts', root: resolve(PROJECT_ROOT, 'contracts') },
  { prefix: '', root: resolve(PROJECT_ROOT, 'public') },
]);

// 进程重启后恢复分片索引：断点续传与 manifest 汇总依赖它（幂等重放也靠它判 200/409）
const restored = await uploads.rehydrate();
if (restored > 0) console.log(`[duplex-recorder] 已从对象存储恢复 ${restored} 个分片索引`);

// 已落盘参考轨索引（.done.json）与报表数据源：重启后 manifest / 报表可直接产出
const refRestored = await recorders.rehydrate();
if (refRestored > 0) console.log(`[duplex-recorder] 已恢复 ${refRestored} 条参考轨索引`);

const rtc = liveKitConfigFromEnv(process.env);
const api = createApiServer({
  orchestrator, uploads, recorders, transport, staticFiles, speakerMeta,
  auth, meetings, consent, adminToken, store, rtc,
});
console.log(rtc
  ? `[duplex-recorder] 会中实时收听：WebRTC（LiveKit ${rtc.url}），失败时回退 WS`
  : '[duplex-recorder] 会中实时收听：WS（未配置 LIVEKIT_*）');
const reportsRestored = await api.rehydrateReports();
if (reportsRestored > 0) console.log(`[duplex-recorder] 已恢复 ${reportsRestored} 份 manifest（报表数据源）`);
if (!adminToken) console.log('[duplex-recorder] 未设置 ADMIN_TOKEN：运维接口仅允许本机访问');

const { url } = await api.listen(port, host);
console.log(`[duplex-recorder] HTTP 服务已启动：${url}`);
console.log(`[duplex-recorder] 对象存储根目录：${storeRoot}`);

// ── HTTPS 入口：手机浏览器（局域网 IP 非安全上下文，麦克风 API 需 HTTPS） ──
if (httpsPort > 0) {
  try {
    // 正式部署：TLS_CERT / TLS_KEY 指向正式证书；未配置时退回自签开发证书
    const tls = process.env.TLS_CERT && process.env.TLS_KEY
      ? { cert: readFileSync(process.env.TLS_CERT), key: readFileSync(process.env.TLS_KEY) }
      : ensureDevCert();   // SAN 已覆盖当前局域网 IP 时直接复用
    const tlsInfo = await api.listenTls(httpsPort, host, tls);
    console.log(`[duplex-recorder] HTTPS 服务已启动：${tlsInfo.url}`);
    for (const ip of localIPv4s()) {
      console.log(`[duplex-recorder] 手机浏览器请访问：https://${ip}:${tlsInfo.port}（首次需信任自签证书）`);
    }
  } catch (e) {
    console.error(`[duplex-recorder] HTTPS 启动失败（不影响 HTTP）：${e.message}`);
    console.error('[duplex-recorder] 可执行 node scripts/gen-dev-cert.mjs 检查 openssl 与证书');
  }
}

// 恢复的 UPLOADING 会话若在崩溃前已齐备尾块，此处补一次自动关房（否则要等 24h 超时）
const autoClosed = await api.autoClosePending();
if (autoClosed > 0) console.log(`[duplex-recorder] 启动补扫：${autoClosed} 个会话已自动关闭并产出 manifest`);

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, async () => {
    persistSessions();
    persistSpeakerMeta();
    await api.close();
    process.exit(0);
  });
}

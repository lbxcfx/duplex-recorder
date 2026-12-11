/**
 * 服务端压测：多场会议并发，每名参会人按实时节奏（20ms/帧）经 WS 上行 48k PCM。
 *
 * 测量：事件循环延迟（p50/p99/max）、进程 RSS、参考轨常驻页、下行实到率、
 * 结束后参考轨整场等长（manifest I3 前提）。
 *
 * 用法：
 *   node scripts/loadtest.mjs [--meetings 5] [--speakers 6] [--seconds 60] [--store <dir>]
 *
 * 客户端在子进程中运行（WS 走真实 TCP），事件循环延迟只反映服务端负载。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SystemMonotonicClock } from '../src/server/orchestrator/clock.js';
import { SessionOrchestrator, State } from '../src/server/orchestrator/session.js';
import { FileSystemObjectStore } from '../src/server/upload/store.js';
import { ChunkUploadService } from '../src/server/upload/chunks.js';
import { RecorderRegistry } from '../src/server/recorder/recorder.js';
import { LocalWebSocketTransport } from '../src/server/transport/local-websocket.js';
import { createApiServer } from '../src/server/api/server.js';
import { A } from '../contracts/index.js';

function arg(name, def) {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : def;
}
const MEETINGS = Number(arg('meetings', 5));
const SPEAKERS = Number(arg('speakers', 6));
const SECONDS = Number(arg('seconds', 60));
const FRAME = A.LIVE_FRAME_SAMPLES;   // 实时上行 16k（方案 v3.1）
const totalFrames = Math.round((SECONDS * 1000) / A.FRAME_MS);

/**
 * 客户端角色（子进程）：建立全部 WS 连接后按实时节奏上行，统计下行帧数后退出。
 * 与服务端分进程，保证事件循环延迟只反映服务端负载。
 */
async function runClients(port) {
  const clients = [];
  let downlinkFrames = 0;
  for (let m = 0; m < MEETINGS; m += 1) {
    for (let k = 0; k < SPEAKERS; k += 1) {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/api/ws?session=load_${m}&identity=u_${m}_${k}&kind=standard&speaker=spk_${m}_${k}&listen=${arg('listen', '1')}`,
      );
      ws.binaryType = 'arraybuffer';
      ws.onmessage = (ev) => { if (typeof ev.data !== 'string') downlinkFrames += 1; };
      await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
      clients.push({ ws, seq: 0 });
    }
  }
  process.send?.({ t: 'connected' });
  const pcm = new Int16Array(FRAME);
  for (let i = 0; i < FRAME; i += 1) pcm[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / A.LIVE_SAMPLE_RATE));
  const payload = Buffer.from(pcm.buffer);
  const t0 = performance.now();
  await new Promise((resolve) => {
    const timer = setInterval(() => {
      const due = Math.min(totalFrames, Math.floor((performance.now() - t0) / A.FRAME_MS));
      for (const c of clients) {
        while (c.seq < due) {
          c.ws.send(JSON.stringify({ t: 'audio', seq: c.seq, rtp_ts: c.seq * FRAME, samples: FRAME }));
          c.ws.send(payload);
          c.seq += 1;
        }
      }
      if (due >= totalFrames) {
        clearInterval(timer);
        resolve();
      }
    }, 10);
  });
  await new Promise((r) => setTimeout(r, 1000));   // 等最后的下行帧
  for (const c of clients) c.ws.close();
  process.send?.({ t: 'done', downlinkFrames });
  setTimeout(() => process.exit(0), 200);
}

if (process.argv.includes('--client')) {
  await runClients(Number(arg('port', 0)));
} else {
  await runServer();
}

async function runServer() {
const root = arg('store', null) ?? mkdtempSync(join(tmpdir(), 'dr-load-'));
const clock = new SystemMonotonicClock();
const store = new FileSystemObjectStore(root);
const orchestrator = new SessionOrchestrator({ clock });
const uploads = new ChunkUploadService({ store });
const recorders = new RecorderRegistry({ store, clock, spoolRoot: process.argv.includes('--nospill') ? null : join(root, 'spool') });
const transport = new LocalWebSocketTransport({ orchestrator, recorders, clock, logger: { error() {} } });
const api = createApiServer({ orchestrator, uploads, recorders, transport, logger: { error() {} } });
const { port } = await api.listen(0);

const lag = monitorEventLoopDelay({ resolution: 10 });
lag.enable();

for (let m = 0; m < MEETINGS; m += 1) {
  const sid = `load_${m}`;
  orchestrator.createSession({ sessionId: sid, topic: 'load', language: 'zh', recordTime: '20261210000000' });
  orchestrator.startRecording(sid);
}
const child = fork(fileURLToPath(import.meta.url), [
  '--client', '--port', String(port), '--meetings', String(MEETINGS),
  '--speakers', String(SPEAKERS), '--seconds', String(SECONDS), '--listen', arg('listen', '1'),
]);
let maxRss = 0;
let maxResident = 0;
const sampler = setInterval(() => {
  maxRss = Math.max(maxRss, process.memoryUsage().rss);
  maxResident = Math.max(maxResident, recorders.residentPages());
}, 100);
const downlinkFrames = await new Promise((resolve, reject) => {
  child.on('message', (msg) => {
    if (msg.t === 'connected') lag.reset();   // 连接建立阶段不计入
    if (msg.t === 'done') resolve(msg.downlinkFrames);
  });
  child.on('exit', (code) => { if (code) reject(new Error(`客户端进程退出码 ${code}`)); });
});
clearInterval(sampler);

const streamLag = {
  p50: +(lag.percentile(50) / 1e6).toFixed(1),
  p99: +(lag.percentile(99) / 1e6).toFixed(1),
  max: +(lag.max / 1e6).toFixed(1),
};
lag.reset();
await new Promise((r) => setTimeout(r, 300));   // 等服务端处理完断开
const finalizeStart = performance.now();
const checks = [];
for (let m = 0; m < MEETINGS; m += 1) {
  const sid = `load_${m}`;
  orchestrator.endRecording(sid, 'manual');
  const s = orchestrator.get(sid);
  const parts = await recorders.finalizeSession(sid, s.durationMs);
  const expect = Math.round((s.durationMs * A.RAW_SAMPLE_RATE) / 1000);
  for (const [spk, ps] of parts) {
    const sum = ps.reduce((a, p) => a + p.sample_count, 0);
    checks.push({ sid, spk, ok: sum === expect && s.state === State.UPLOADING });
  }
}
const finalizeMs = performance.now() - finalizeStart;
lag.disable();

const expectedDownlink = arg('listen', '1') === '0' ? 1 : MEETINGS * SPEAKERS * (SPEAKERS - 1) * totalFrames;
const report = {
  meetings: MEETINGS,
  speakers_per_meeting: SPEAKERS,
  seconds: SECONDS,
  uplink_frames_per_sec: MEETINGS * SPEAKERS * 50,
  event_loop_lag_ms_streaming: streamLag,
  event_loop_lag_ms_finalize: {
    p50: +(lag.percentile(50) / 1e6).toFixed(1),
    p99: +(lag.percentile(99) / 1e6).toFixed(1),
    max: +(lag.max / 1e6).toFixed(1),
  },
  max_rss_mb: Math.round(maxRss / 2 ** 20),
  max_resident_ref_pages: maxResident,
  downlink_delivery_ratio: +(downlinkFrames / expectedDownlink).toFixed(4),
  finalize_ms: Math.round(finalizeMs),
  ref_tracks_full_length: `${checks.filter((c) => c.ok).length}/${checks.length}`,
};
console.log(JSON.stringify(report, null, 2));
await api.close();
if (!arg('store', null)) rmSync(root, { recursive: true, force: true });
process.exit(checks.every((c) => c.ok) ? 0 : 1);
}

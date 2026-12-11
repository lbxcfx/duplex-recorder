/**
 * 全系统端到端联调（M1–M21）：真实 API + WS 服务 → WS 线协议媒体帧 +
 * HTTP PUT 本地分片 → 完整生命周期 → manifest → 子进程跑 Python CLI →
 * 三层验收交付物断言。含 UPLOADING 24h 超时截断路径（方案 §3.1）。
 *
 * 与 test_e2e.mjs（服务端到 manifest 为止）、test_pipeline_e2e.py
 * （对象存储到交付物为止）的区别：本文件打通**全链路**，媒体与分片
 * 只经线协议送达，流水线只认 manifest 文件，两端零内部调用。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createApiServer } from '../../src/server/api/server.js';
import { StaticFileService } from '../../src/server/api/static.js';
import { LocalWebSocketTransport } from '../../src/server/transport/local-websocket.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { FileSystemObjectStore, md5Hex } from '../../src/server/upload/store.js';
import { RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { fft, nextPow2 } from '../../src/client/ui/selfcheck.js';
import { Decimator3 } from '../../src/client/capture/decimate.js';
import {
  A, CHUNK, SESSION, HEAL, refSamples, targetSamples,
} from '../../contracts/index.js';

const SR = A.RAW_SAMPLE_RATE;          // 采集 / 本地分片 / 交付 48k
const LSR = A.LIVE_SAMPLE_RATE;        // v3.1 实时链路 / 参考轨 16k
const FRAME = A.LIVE_FRAME_SAMPLES;
const PROJECT_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const DURATION_SEC = 360;                       // ≥ SESSION.MIN_SEC(300)
const DURATION_MS = DURATION_SEC * 1000;
const TOTAL = targetSamples(DURATION_MS);    // 17,280,000 @48k
const TOTAL_REF = refSamples(DURATION_MS);   // 5,760,000 @16k

/** 与浏览器端相同的 48k → 16k 抽取（实时上行内容）。 */
const toLive = (content48) => new Decimator3().process(content48);

// ───────────────────────── 合成信号 ─────────────────────────

/** 可复现 LCG。 */
function lcg(seed) {
  let s = seed >>> 0;
  return () => {
    // 必须用 32 位整数乘法：浮点 s*1103515245 超出 2^53 精度会丢低位，
    // LCG 退化为短周期 → 不同 seed 的"独立"噪声变成同一序列的平移（串音 ≈ 0dB）。
    s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
    return s / 2147483648 - 0.5;
  };
}

/**
 * 分块带限白噪声（300–15000Hz，宽带，避开蓝牙硬拦截与 R1/R2 告警）。
 * 每 64k 块独立 FFT 滤波：块间白噪声本就不相关，无拼接伪影。
 */
function bandlimitedNoise(n, seed, amp = 8000) {
  const rng = lcg(seed);
  const out = new Int16Array(n);
  const B = 1 << 16;
  for (let off = 0; off < n; off += B) {
    const len = Math.min(B, n - off);
    const size = nextPow2(len);
    const re = new Float64Array(size);
    const im = new Float64Array(size);
    for (let i = 0; i < len; i += 1) re[i] = rng() * 2;
    fft(re, im);
    for (let k = 0; k < size; k += 1) {
      const f = (k <= size / 2 ? k : size - k) * SR / size;
      if (f < 300 || f > 15000) { re[k] = 0; im[k] = 0; }
    }
    for (let k = 0; k < size; k += 1) im[k] = -im[k];
    fft(re, im);
    let peak = 1e-9;
    for (let i = 0; i < len; i += 1) peak = Math.max(peak, Math.abs(re[i] / size));
    const g = amp / peak;
    for (let i = 0; i < len; i += 1) out[off + i] = Math.round((re[i] / size) * g);
  }
  return out;
}

/**
 * 会话内容：底噪 20 + 语音段宽带噪声。
 * spans 单位秒。
 */
function makeContent(spans, seed) {
  const rng = lcg(seed ^ 0x9e37);
  const x = new Int16Array(TOTAL);
  for (let i = 0; i < TOTAL; i += 1) x[i] = Math.round(rng() * 40);
  for (const [s, e] of spans) {
    const a = s * SR;
    const b = e * SR;
    x.set(bandlimitedNoise(b - a, seed + s), a);
  }
  return x;
}

/**
 * local[u] = content[segStart + u + offset + drift×(segStart+u)]
 * （本地领先 offset 采样；drift 单位 ppm，作用于会话绝对时刻）。
 */
function shiftWithDrift(content, segStart, n, offset, driftPpm) {
  const out = new Int16Array(n);
  for (let u = 0; u < n; u += 1) {
    const t = segStart + u;
    const src = t + offset + driftPpm * 1e-6 * t;
    const si = Math.min(Math.max(Math.floor(src), 0), content.length - 2);
    const fr = src - si;
    out[u] = Math.round(content[si] * (1 - fr) + content[si + 1] * fr);
  }
  return out;
}

// ───────────────────────── 系统脚手架 ─────────────────────────

async function withFullSystem(fn) {
  const root = await mkdtemp(join(tmpdir(), 'duplex-full-'));
  const storeRoot = join(root, 'store');
  const clock = new FakeClock(0);
  const store = new FileSystemObjectStore(storeRoot);
  const uploads = new ChunkUploadService({ store });
  const recorders = new RecorderRegistry({ store, clock });
  const orchestrator = new SessionOrchestrator({ clock });
  const transport = new LocalWebSocketTransport({
    orchestrator, recorders, clock, logger: { error: () => {} },
  });
  const staticFiles = new StaticFileService([
    { prefix: '/src/client', root: join(PROJECT_ROOT, 'src/client') },
    { prefix: '/contracts', root: join(PROJECT_ROOT, 'contracts') },
    { prefix: '', root: join(PROJECT_ROOT, 'public') },
  ]);
  const api = createApiServer({
    orchestrator, uploads, recorders, transport, staticFiles,
    logger: { error: () => {} },
  });
  const { url } = await api.listen(0, '127.0.0.1');
  const wsUrl = url.replace('http://', 'ws://');
  try {
    await fn({ root, storeRoot, url, wsUrl, api, clock, recorders, orchestrator });
  } finally {
    await transport.dispose();
    await api.close();
    await rm(root, { recursive: true, force: true });
  }
}

const post = (url, path, payload = {}) => fetch(url + path, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});
const putJson = (url, path, payload) => fetch(url + path, {
  method: 'PUT',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload),
});

async function until(pred, ms = 8000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('等待条件超时');
    // setImmediate：Windows 下 setTimeout(1) 实际粒度 ~15ms，
    // 逐帧等待 3 万帧会慢 80 倍；宏任务轮询既快又不饿死 I/O
    await new Promise((r) => setImmediate(r));
  }
}

function connect(wsUrl, query) {
  const ws = new WebSocket(`${wsUrl}/api/ws?${query}`);
  const msgs = [];
  ws.addEventListener('message', (ev) => {
    if (typeof ev.data === 'string') msgs.push(JSON.parse(ev.data));
  });
  return {
    ws,
    msgs,
    send: (o) => ws.send(JSON.stringify(o)),
    sendBin: (b) => ws.send(b),
    join: () => until(() => msgs.find((m) => m.t === 'joined')),
  };
}

/**
 * 经 WS 线协议逐帧送达参考轨（arrival 锚定：发送前把 FakeClock 拨到
 * 目标到达时刻，帧落点 = 会话绝对位置，确定可复现）。
 *
 * rtp_ts 加 baseRtp 偏移：多人交错发送时各自的 RTP 基准不同，
 * 服务端按 rtpDelta 定位，锚点由首帧到达时刻决定，偏移不影响落点。
 */
async function streamRef(c, rec, content, spanSec, clock, t0, baseRtp = 0) {
  const a = spanSec[0] * LSR;
  const b = spanSec[1] * LSR;
  for (let pos = a; pos < b; pos += FRAME) {
    clock.set(t0 + (pos * 1000) / LSR);
    const before = rec.framesWritten;
    c.send({
      t: 'audio', seq: pos / FRAME, rtp_ts: (baseRtp + pos) >>> 0,
      samples: FRAME, plc: false,
    });
    c.sendBin(Buffer.from(content.buffer, content.byteOffset + pos * 2, FRAME * 2));
    await until(() => rec.framesWritten === before + 1);
  }
}

/**
 * 按时间线交错送达多名说话人的媒体帧（FakeClock 单调，不能先送完
 * 一人再倒回送另一人）。同一时刻的帧按说话人顺序发送。
 */
async function streamInterleaved(clock, t0, streams) {
  // streams: [{ c, rec, content(16k), spans, baseRtp }]
  const cursors = streams.map((s) => ({
    ...s, idx: 0, pos: s.spans[0][0] * LSR,
  }));
  for (;;) {
    let next = null;
    for (const cur of cursors) {
      if (cur.idx >= cur.spans.length) continue;
      if (next === null || cur.pos < next.pos) next = cur;
    }
    if (next === null) return;
    clock.set(t0 + (next.pos * 1000) / LSR);
    const before = next.rec.framesWritten;
    next.c.send({
      t: 'audio', seq: next.pos / FRAME, rtp_ts: (next.baseRtp + next.pos) >>> 0,
      samples: FRAME, plc: false,
    });
    next.c.sendBin(Buffer.from(
      next.content.buffer, next.content.byteOffset + next.pos * 2, FRAME * 2,
    ));
    await until(() => next.rec.framesWritten === before + 1);
    next.pos += FRAME;
    if (next.pos >= next.spans[next.idx][1] * LSR) {
      next.idx += 1;
      next.pos = next.idx < next.spans.length ? next.spans[next.idx][0] * LSR : Infinity;
    }
  }
}

/** 经 HTTP PUT 送达本地分片（30s/块，契约 CHUNK.SAMPLES_RAW）。 */
async function uploadLocal(url, sessionId, speakerId, segmentId, segStart, samples) {
  let idx = 0;
  for (let off = 0; off < samples.length; off += CHUNK.SAMPLES_RAW) {
    const part = samples.subarray(off, Math.min(off + CHUNK.SAMPLES_RAW, samples.length));
    const body = Buffer.from(part.buffer, part.byteOffset, part.byteLength);
    const res = await fetch(
      `${url}/api/upload/${sessionId}/${speakerId}/${segmentId}/${idx}`,
      {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/octet-stream',
          'X-Sample-Rate': String(SR),
          'X-Sample-Count': String(part.length),
          'X-First-Sample-Index': String(segStart + off),
          'Content-MD5': md5Hex(body),
        },
        body,
      },
    );
    assert.equal(res.status, 201, `分片 ${segmentId}/${idx} 上传应 201`);
    idx += 1;
  }
}

/** 子进程跑 Python CLI（manifest 是唯一输入）。 */
function runPipeline(root, storeRoot, manifest, extraArgs = []) {
  const manifestPath = join(root, 'session-manifest.json');
  const outDir = join(root, 'delivery');
  return writeFile(manifestPath, JSON.stringify(manifest), 'utf8').then(() => {
    const proc = spawnSync(process.env.PYTHON ?? 'python', [
      '-m', 'src.pipeline.cli',
      '--manifest', manifestPath, '--store', storeRoot, '--out', outDir,
      ...extraArgs,
    ], { cwd: PROJECT_ROOT, encoding: 'utf8', timeout: 600_000 });
    return { proc, outDir };
  });
}

// ───────────────────────── 用例 ─────────────────────────

test('全链路：双说话人 360s 会话 → manifest → Python 流水线 → 三层验收交付物', async () => {
  await withFullSystem(async ({ root, storeRoot, url, wsUrl, clock, recorders }) => {
    const sessionId = 'de_20261210_100000_0001';
    // spk01：0–150s 与 210–360s 两段（中间闭麦 60s）；spk02：30–330s 单段
    const spansA = [[0, 150], [210, 360]];
    const spansB = [[30, 330]];
    const contentA = makeContent(spansA, 101);
    const contentB = makeContent(spansB, 202);

    const created = await post(url, '/api/session', {
      sessionId, topic: 'tech_talk', language: 'de', recordTime: '20261210_100000',
      aiTopicCards: ['人工智能', '远程办公'],
    });
    assert.equal(created.status, 201);

    const ca = connect(wsUrl, `session=${sessionId}&identity=u_spk01&kind=standard&speaker=spk01`);
    const cb = connect(wsUrl, `session=${sessionId}&identity=u_spk02&kind=standard&speaker=spk02`);
    await ca.join();
    await cb.join();
    const start = await post(url, `/api/session/${sessionId}/start`);
    assert.equal(start.status, 200);
    const t0 = (await start.json()).t0_mono_ms;

    // 媒体帧只经 WS 送达（按时间线交错，两人各自 RTP 基准）
    const recA = recorders.ensure(sessionId, 'spk01', t0);
    const recB = recorders.ensure(sessionId, 'spk02', t0);
    await streamInterleaved(clock, t0, [
      { c: ca, rec: recA, content: toLive(contentA), spans: spansA, baseRtp: 0 },
      { c: cb, rec: recB, content: toLive(contentB), spans: spansB, baseRtp: 1_000_000 },
    ]);

    // 本地分片只经 HTTP PUT 送达（带已知 offset/drift）
    const segsA = [
      { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 150 * SR },
      { segment_id: 2, audio_sample_index_start: 210 * SR, audio_sample_index_end: 360 * SR },
    ];
    const segsB = [
      { segment_id: 1, audio_sample_index_start: 30 * SR, audio_sample_index_end: 330 * SR },
    ];
    await uploadLocal(url, sessionId, 'spk01', 1, 0,
      shiftWithDrift(contentA, 0, 150 * SR, 480, 10));
    await uploadLocal(url, sessionId, 'spk01', 2, 210 * SR,
      shiftWithDrift(contentA, 210 * SR, 150 * SR, 480, 10));
    await uploadLocal(url, sessionId, 'spk02', 1, 30 * SR,
      shiftWithDrift(contentB, 30 * SR, 300 * SR, -240, -8));

    clock.set(t0 + DURATION_MS);
    const end = await post(url, `/api/session/${sessionId}/end`, { reason: 'manual' });
    assert.equal(end.status, 200);

    for (const [sid, identity, segs, rtt] of [
      ['spk01', 'u_spk01', segsA, 40], ['spk02', 'u_spk02', segsB, 120],
    ]) {
      const r = await putJson(url, `/api/session/${sessionId}/speaker/${sid}/meta`, {
        identity, gender: sid === 'spk01' ? 'female' : 'male',
        age_group: '18-30', environment: { type: 'indoor', detail: null },
        joined_at_mono_ms: t0, left_at_mono_ms: t0 + DURATION_MS,
        rtt_median_ms: rtt, rtt_p95_ms: rtt * 1.5,
        recording_segments: segs,
      });
      assert.equal(r.status, 200);
    }
    assert.equal((await post(url, `/api/session/${sessionId}/close`)).status, 200);

    const mres = await fetch(`${url}/api/session/${sessionId}/manifest`);
    assert.equal(mres.status, 200, JSON.stringify(await mres.clone().json()));
    const manifest = await mres.json();
    assert.equal(manifest.duration_ms, DURATION_MS);
    assert.equal(manifest.speakers.length, 2);
    for (const sp of manifest.speakers) {
      assert.ok(sp.ref_parts.length >= 1, '参考轨须已落盘');
      assert.equal(
        sp.ref_parts.reduce((n, p) => n + p.sample_count, 0), TOTAL_REF,
        '参考轨整场等长（I3，16k）',
      );
    }

    // ── Python 流水线（子进程，只认 manifest 文件与对象存储） ──
    const { proc, outDir } = await runPipeline(root, storeRoot, manifest);
    assert.equal(proc.status, 0, `流水线失败：\n${proc.stdout}\n${proc.stderr}`);
    const summary = JSON.parse(proc.stdout);
    assert.equal(summary.ok, true);

    // ── 交付物断言 ──
    const mapping = JSON.parse(await readFile(join(outDir, 'path_mapping', `${sessionId}.json`), 'utf8'));
    const tracks = mapping.filter((f) => f.file_type === 'track');
    assert.equal(tracks.length, 2);
    const mix = mapping.find((f) => f.file_type === 'mix');
    assert.ok(mix);
    // 等长：字节数 = 44 + 2N（第一层已在流水线内断言，此处独立复核）
    const nTarget = manifest.target_samples;
    assert.equal(nTarget, TOTAL, '交付 N = round(D×48000/1000)');
    assert.equal(manifest.schema_version, '2.0');
    assert.equal(manifest.ref_sample_rate, LSR);
    for (const f of [...tracks, mix]) {
      const buf = await readFile(join(outDir, f.relative_path));
      assert.equal(buf.length, 44 + nTarget * 2, `${f.relative_path} 等长`);
      assert.equal(buf.readUInt32LE(24), 48000, 'WAV 头采样率 48k（v3.1 交付）');
      assert.equal(md5Hex(buf), f.md5, `${f.relative_path} MD5 与映射一致`);
    }
    const ann = mapping.find((f) => f.file_type === 'annotation');
    const annotation = JSON.parse(await readFile(join(outDir, ann.relative_path), 'utf8'));
    assert.equal(annotation.qa.equal_length, true);
    assert.ok(annotation.qa.alignment_delta2_p95_ms < 10, '第二层 P95 < 10ms');
    assert.equal(annotation.qa.speaker_count, 2);
    assert.equal('valid_speaker_count' in annotation.qa, false, '流水线不跑 VAD，不产出有效人数');
    assert.ok(annotation.qa.crosstalk_db < -25, '串音门禁');
    assert.equal(annotation.qa.mix_clipping_samples, 0);
    for (const sp of annotation.speakers) {
      assert.equal('speech_duration_sec' in sp, false, '净语音时长留待离线 VAD 统计');
      assert.ok(sp.alignment, '对齐结果可用');
      assert.ok(['high', 'medium'].includes(sp.alignment.confidence));
      assert.equal(sp.alignment.drift_compensated, true);
      // 交付物不得含身份字段
      for (const forbidden of ['nickname', 'real_name', 'speaker_name']) {
        assert.equal(forbidden in sp, false);
      }
    }
    // 对齐参数应还原注入的 offset/drift（±1 采样 / ±2ppm 容差）
    const alA = annotation.speakers.find((s) => s.speaker_id === 'spk01').alignment;
    const alB = annotation.speakers.find((s) => s.speaker_id === 'spk02').alignment;
    assert.ok(Math.abs(alA.drift_ppm - 10) < 2, `spk01 drift≈10ppm，实际 ${alA.drift_ppm}`);
    assert.ok(Math.abs(alB.drift_ppm - (-8)) < 2, `spk02 drift≈-8ppm，实际 ${alB.drift_ppm}`);

    // ── QA 回传 → M5 报表（全链路闭环）：净语音时长由离线 VAD 另行统计后回传 ──
    const qa = {
      speakers: Object.fromEntries(annotation.speakers.map((s) => [
        s.speaker_id,
        { speech_duration_sec: 120, is_valid_speaker: true },
      ])),
    };
    assert.equal((await putJson(url, `/api/session/${sessionId}/qa`, qa)).status, 200);
    const report = await (await fetch(`${url}/api/report`)).json();
    assert.equal(report.totals.sessions, 1);
    assert.equal(report.totals.speakers, 2);
    const cell = report.byLanguageGenderAge['de|female|18-30'];
    assert.equal(cell.validSpeakers, 1);
    assert.ok(cell.netSpeechHours > 0);

    // ── M10 页面与浏览器模块经静态服务可达 ──
    for (const p of ['/', '/app.js', '/src/client/ui/flow.js', '/contracts/constants.json']) {
      assert.equal((await fetch(url + p)).status, 200, `${p} 应可加载`);
    }

    ca.ws.close();
    cb.ws.close();
  });
});

test('全链路：UPLOADING 24h 超时 → 截断 manifest → 热备兜底交付', async () => {
  await withFullSystem(async ({ root, storeRoot, url, wsUrl, clock, recorders, api }) => {
    const sessionId = 'de_20261210_110000_0002';
    const spansA = [[0, 360]];
    const contentA = makeContent(spansA, 303);

    await post(url, '/api/session', {
      sessionId, topic: 'daily', language: 'de', recordTime: '20261210_110000',
    });
    const ca = connect(wsUrl, `session=${sessionId}&identity=u_spk01&kind=standard&speaker=spk01`);
    await ca.join();
    // §3.4.3 ⑥：房间须有 ≥2 名在线真人，否则"在线人数跌破 2 人持续 >30s"
    // 会在第三层门禁把这场正确地拦下（本用例要验的是超时截断 + 热备兜底）。
    // 第二名真人只进房在线，不上报元数据 → 不满足自动关房条件，仍走 24h 超时路径。
    const cb = connect(wsUrl, `session=${sessionId}&identity=u_spk02&kind=standard&speaker=spk02`);
    await cb.join();
    const start = await post(url, `/api/session/${sessionId}/start`);
    const t0 = (await start.json()).t0_mono_ms;

    const recA = recorders.ensure(sessionId, 'spk01', t0);
    await streamRef(ca, recA, toLive(contentA), [0, 360], clock, t0);

    // 只上传前 330s（11 块）；末 30s 缺失（< HEAL.UNHEALABLE_BLOCK_SEC=60s，可兜底）
    const receivedSec = 330;
    await uploadLocal(url, sessionId, 'spk01', 1, 0,
      shiftWithDrift(contentA, 0, receivedSec * SR, 480, 10));

    clock.set(t0 + DURATION_MS);
    await post(url, `/api/session/${sessionId}/end`, { reason: 'manual' });
    await putJson(url, `/api/session/${sessionId}/speaker/spk01/meta`, {
      identity: 'u_spk01', gender: 'male', age_group: '31-45',
      environment: { type: 'indoor', detail: null },
      joined_at_mono_ms: t0, left_at_mono_ms: t0 + DURATION_MS,
      rtt_median_ms: 40, rtt_p95_ms: 60,
      recording_segments: [
        { segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: 360 * SR },
      ],
    });

    // 正常路径：缺块 → I4 拒绝
    assert.equal((await fetch(`${url}/api/session/${sessionId}/manifest`)).status, 409);

    // 24h 超时 → api.tick()（与生产定时器同一入口）自动 CLOSED(timeout)
    clock.advance(SESSION.UPLOAD_TIMEOUT_HOURS * 3_600_000);
    api.tick();
    const snap = await (await fetch(`${url}/api/session/${sessionId}`)).json();
    assert.equal(snap.state, 'CLOSED');
    assert.equal(snap.transitions.at(-1).reason, 'timeout');

    const mres = await fetch(`${url}/api/session/${sessionId}/manifest`);
    assert.equal(mres.status, 200, JSON.stringify(await mres.clone().json()));
    const manifest = await mres.json();
    const sp = manifest.speakers[0];
    assert.equal(sp.recording_segments.length, 1);
    assert.equal(sp.recording_segments[0].audio_sample_index_end, receivedSec * SR);
    assert.equal(sp.recording_segments[0].expected_audio_sample_index_end, 360 * SR);

    const { proc, outDir } = await runPipeline(
      root, storeRoot, manifest, ['--allow-missing-chunks'],
    );
    assert.equal(proc.status, 0, `超时收尾流水线失败：\n${proc.stdout}\n${proc.stderr}`);
    const ann = JSON.parse(await readFile(
      join(outDir, JSON.parse(proc.stdout).files.annotation), 'utf8',
    ));
    const s0 = ann.speakers[0];
    // 缺 30s / 360s ≈ 8.3%：低于告警门槛，热备兜底成功
    assert.ok(Math.abs(s0.healed_by_ref_sec - 30) < 1, `热备补 30s，实际 ${s0.healed_by_ref_sec}`);
    assert.ok(s0.healed_by_ref_ratio < HEAL.WARN_RATIO);
    assert.equal(ann.qa.equal_length, true);

    ca.ws.close();
    cb.ws.close();
  });
});

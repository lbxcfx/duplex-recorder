/**
 * 真浏览器端到端：headless Chromium（假麦克风喂不同的类语音 WAV）× 2 用户。
 *
 * 流程：启动生产入口 main.js → A 注册并预定会议 → A 入会 → B 注册并凭会议号入会
 *   → 双方录制（B 中途刷新页面并重新入会，验证断点续传与多次尝试）→ B 离开会议
 *   → A（主持人）结束会议 → 服务端自动关房 → 取 manifest 校验 → 跑离线流水线。
 *
 * 用法：
 *   PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core/index.mjs \
 *   PYTHON=/path/to/python node tests/e2e/browser_e2e.mjs [--seconds 40]
 *
 * 依赖：playwright-core + Chromium（PLAYWRIGHT_BROWSERS_PATH）、Python 流水线依赖。
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { chromium } = await import(process.env.PLAYWRIGHT_CORE ?? 'playwright-core');
const PYTHON = process.env.PYTHON ?? 'python';
const argi = process.argv.indexOf('--seconds');
// 默认 330s：交付门禁要求有效会话 ≥ 300s
const SECONDS = argi > 0 ? Number(process.argv[argi + 1]) : 330;
const work = mkdtempSync(join(tmpdir(), 'dr-e2e-'));
const store = join(work, 'data');
const PORT = 18000 + Math.floor(Math.random() * 1000);
const BASE = `http://localhost:${PORT}`;
const ADMIN = 'e2e-admin-token';

const log = (...a) => console.log(`[e2e ${new Date().toISOString().slice(11, 19)}]`, ...a);

/** 类语音测试信号：4Hz 音节包络 + 随机停顿的带限噪声，每个用户不同种子与基频。 */
function speechLikeWav(path, seed, f0, seconds = 120) {
  const sr = 48000;
  const n = sr * seconds;
  const pcm = new Int16Array(n);
  let s = seed >>> 0;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 2 ** 32; };
  let lp = 0;
  let talking = true;
  let nextSwitch = sr * (1 + rnd() * 3);
  for (let i = 0; i < n; i += 1) {
    if (i >= nextSwitch) {
      talking = !talking;
      nextSwitch = i + sr * (talking ? 2 + rnd() * 4 : 0.5 + rnd() * 1.5);
    }
    const env = talking ? 0.5 * (1 - Math.cos((2 * Math.PI * 4 * i) / sr)) : 0;
    lp += 0.25 * ((rnd() * 2 - 1) - lp);
    const voiced = Math.sin((2 * Math.PI * f0 * i) / sr) + 0.5 * Math.sin((2 * Math.PI * 2 * f0 * i) / sr);
    pcm[i] = Math.round(9000 * env * (0.6 * voiced + 0.8 * lp));
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0); header.writeUInt32LE(36 + n * 2, 4); header.write('WAVE', 8);
  header.write('fmt ', 12); header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(sr, 24); header.writeUInt32LE(sr * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34); header.write('data', 36);
  header.writeUInt32LE(n * 2, 40);
  writeFileSync(path, Buffer.concat([header, Buffer.from(pcm.buffer)]));
}

async function api(path, { method = 'GET', body } = {}) {
  const r = await fetch(`${BASE}${path}`, {
    method,
    headers: { 'X-Admin-Token': ADMIN, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

async function launch(wav) {
  return chromium.launch({
    headless: true,
    args: [
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wav}`,
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
}

async function openPage(browser, name, errors) {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`[${name}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${name}] console: ${m.text()}`); });
  page.on('dialog', (d) => d.accept());
  return page;
}

async function register(page, username, displayName) {
  await page.goto(BASE);
  await page.click('#tab-register');
  await page.fill('#reg-identifier', username);
  await page.fill('#reg-password', 'abc12345');
  await page.fill('#reg-password2', 'abc12345');
  await page.fill('#reg-name', displayName);
  for (const sel of ['#reg-language', '#reg-gender', '#reg-age', '#reg-env']) {
    const opts = await page.$$eval(`${sel} option`, (os) => os.map((o) => o.value).filter(Boolean));
    if (opts.length) await page.selectOption(sel, opts[0]);
  }
  await page.click('#btn-do-register');
  await page.waitForSelector('#view-home:not([hidden])', { timeout: 15000 });
}

/** 会前检测 → 入会。 */
async function passPrejoinAndEnter(page) {
  await page.waitForSelector('#view-prejoin:not([hidden])', { timeout: 15000 });
  await page.check('#chk-speaker-ok');
  await page.waitForFunction(() => !document.querySelector('#btn-selfcheck').disabled, null, { timeout: 30000 });
  await page.click('#btn-selfcheck');
  await page.waitForSelector('#view-room:not([hidden])', { timeout: 30000 });
}

async function joinByCode(page, code, { micOn = true } = {}) {
  await page.click('#btn-open-join');
  await page.fill('#join-code', code);
  if (!micOn) await page.uncheck('#join-mic');
  await page.click('#btn-do-join');
  await passPrejoinAndEnter(page);
}

const uplink = (page) => page.evaluate(() => window.__duplexDebug.uplinkStats());

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
const errors = [];
const browsers = [];
try {
  const wavA = join(work, 'a.wav');
  const wavB = join(work, 'b.wav');
  const wavC = join(work, 'c.wav');
  speechLikeWav(wavA, 12345, 140);
  speechLikeWav(wavB, 98765, 220);
  speechLikeWav(wavC, 55555, 180);

  server = spawn(process.execPath, [join(ROOT, 'src/server/api/main.js')], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(PORT), HTTPS_PORT: '0', STORE_ROOT: store, HOST: '127.0.0.1', ADMIN_TOKEN: ADMIN },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  server.stdout.on('data', (d) => { serverLog += d; });
  server.stderr.on('data', (d) => { serverLog += d; });
  for (let i = 0; i < 50 && !serverLog.includes('HTTP 服务已启动'); i += 1) await sleep(200);
  assert.ok(serverLog.includes('HTTP 服务已启动'), `服务未启动：\n${serverLog}`);
  log('服务已启动', BASE);

  const bA = await launch(wavA); browsers.push(bA);
  const bB = await launch(wavB); browsers.push(bB);
  const bC = await launch(wavC); browsers.push(bC);
  const pA = await openPage(bA, 'A', errors);
  const pB = await openPage(bB, 'B', errors);
  const pC = await openPage(bC, 'C', errors);

  await register(pA, 'host_a', '主持人甲');
  await register(pB, 'guest_b', '参会人乙');
  await register(pC, 'guest_c', '旁听丙');
  log('三名用户已注册');

  await pA.click('#btn-open-schedule');
  await pA.fill('#sch-topic', '技术分享 E2E');
  await pA.click('#btn-do-schedule');
  await pA.waitForSelector('#modal-scheduled:not([hidden])');
  const code = (await pA.textContent('#scheduled-code')).replace(/\D/g, '');
  assert.match(code, /^\d{9}$/);
  await pA.click('#btn-scheduled-join');
  await passPrejoinAndEnter(pA);
  log('A 已入会，会议号', code);

  const meeting = await (await fetch(`${BASE}/api/meetings/${code}`, {
    headers: { Authorization: `Bearer ${await pA.evaluate(() => localStorage.getItem('duplex.token') ?? Object.entries(localStorage).find(([k]) => /token/i.test(k))?.[1])}` },
  })).json();
  const sid = meeting.session_id;
  assert.ok(sid, `未取到 session_id：${JSON.stringify(meeting)}`);

  await joinByCode(pB, code);
  log('B 已入会');
  // C 闭麦入会且全程不开麦：不应上行任何媒体帧，也不应被录制
  await joinByCode(pC, code, { micOn: false });
  log('C 已闭麦入会');

  // 非主持人看不到"结束会议"
  assert.equal(await pB.isVisible('#btn-end'), false, '参会人不应看到结束会议');
  assert.equal(await pA.isVisible('#btn-end'), true, '主持人应看到结束会议');

  await sleep(Math.round(SECONDS * 200));
  // A 中途闭麦 8s 再开麦：闭麦期间整帧不上行
  const upA0 = await uplink(pA);
  await pA.click('#btn-mute');
  await sleep(8000);
  const upA1 = await uplink(pA);
  await pA.click('#btn-mute');
  log('A 闭麦 8s 期间扣下的上行帧', upA1.withheldFrames - upA0.withheldFrames);
  assert.ok(upA1.withheldFrames - upA0.withheldFrames > 300, 'A 闭麦期间应扣下 ~400 帧不上行');
  await sleep(Math.round(SECONDS * 250) - 8000);
  // 实时语音：双方都应收到并播放出对方的声音
  for (const [name, pg] of [['A', pA], ['B', pB]]) {
    const st = await pg.evaluate(() => window.__duplexDebug?.playbackStats?.() ?? null);
    log(`${name} 收听统计`, JSON.stringify(st));
    assert.ok(st && st.framesIn > 1000, `${name} 应收到对方下行音频帧`);
    assert.ok(st.audibleQuanta > 1000, `${name} 播放输出应有声音`);
  }

  // B 中途刷新：上一尝试的分片应在回到主页后续传，再以新尝试重新入会
  log('B 刷新页面（模拟崩溃/误刷新）');
  await pB.reload();
  await pB.waitForSelector('#view-home:not([hidden])', { timeout: 20000 });
  const leftover = await pB.evaluate(async () => {
    const out = [];
    for (const d of await indexedDB.databases()) {
      if (!d.name?.startsWith('duplex-')) continue;
      const db = await new Promise((res, rej) => { const r = indexedDB.open(d.name); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
      const counts = {};
      for (const st of db.objectStoreNames) {
        counts[st] = await new Promise((res) => { const r = db.transaction(st).objectStore(st).count(); r.onsuccess = () => res(r.result); r.onerror = () => res(-1); });
      }
      db.close();
      out.push({ name: d.name, counts });
    }
    return out;
  });
  log('B 刷新后本地残留库', JSON.stringify(leftover));
  assert.ok(leftover.some((d) => d.counts.chunks > 0), '检查点应保住刷新前未满 30s 的音频');
  // 立即重新入会（离场 < 30s，不触发 ⑥ 重录）；残留库心跳未过期，稍后回主页时续传
  await joinByCode(pB, code);
  log('B 已重新入会');
  await sleep(Math.round(SECONDS * 550));

  const upC = await uplink(pC);
  log('C 全程闭麦扣下的上行帧', upC.withheldFrames);
  assert.ok(upC.withheldFrames > 1000, 'C 全程闭麦，上行帧应全部扣下');
  await pC.click('#btn-leave');
  await pC.waitForSelector('#view-done:not([hidden])', { timeout: 120000 });
  log('C 已离开');

  await pB.click('#btn-leave');
  await pB.waitForSelector('#view-done:not([hidden])', { timeout: 120000 });
  log('B 已离开并完成上传');
  await sleep(21000);   // 让上一尝试的残留库心跳过期（20s）
  await pB.click('#btn-back-home');   // 回主页 → 扫描并续传上一尝试的残留数据
  await pB.waitForSelector('#view-home:not([hidden])', { timeout: 20000 });

  await pA.click('#btn-end');
  await pA.waitForSelector('#view-done:not([hidden])', { timeout: 120000 });
  log('A 已结束会议并完成上传');

  // 自动关房：全员元数据到齐 + 尾块齐备 → 服务端自动 CLOSED 并持久化 manifest
  const autoManifest = join(store, 'manifests', `${sid}.json`);
  for (let i = 0; i < 90 && !existsSync(autoManifest); i += 1) await sleep(1000);
  assert.ok(existsSync(autoManifest), '会议应自动关房并产出 manifest（续传完成后）');
  log('会议已自动关房');
  const man = await api(`/api/session/${sid}/manifest`);
  assert.equal(man.status, 200, `manifest 失败：${JSON.stringify(man.body)?.slice(0, 500)}`);
  const m = man.body;
  log('manifest：说话人', m.speakers.map((s) => `${s.speaker_id}(${s.person_id}) chunks=${s.local_chunks.length}`).join(', '));
  const persons = new Set(m.speakers.map((s) => s.person_id));
  assert.equal(persons.size, 2, '应归为 2 个人（全程闭麦的 C 不录制）');
  log('manifest：未录制', JSON.stringify(m.skipped_speakers));
  assert.equal(m.skipped_speakers.length, 1, 'C 应出现在 skipped_speakers');
  assert.equal(m.skipped_speakers[0].reason, 'never_unmuted');
  assert.equal(existsSync(join(store, 'ref', sid, `${m.skipped_speakers[0].speaker_id}_p1.pcm`)), false,
    'C 不应落参考轨');
  // A 的闭麦区间：参考轨应记为数字静音（mask=0），而非网络丢包（mask=1）
  // A 最先注册 → usr_000001（identity 形如 u_usr_000001_<后缀>）
  const spA = m.speakers.find((s) => /^u_usr_000001(_|$)/.test(s.identity));
  assert.ok(spA && spA.recording_segments.length >= 2, 'A 闭麦一次，应有 ≥2 个开麦分段');
  const segsA = [...spA.recording_segments].sort((x, y) => x.audio_sample_index_start - y.audio_sample_index_start);
  const gapLo = segsA[0].audio_sample_index_end;
  const gapHi = segsA[1].audio_sample_index_start;
  const maskA = readFileSync(join(store, spA.ref_parts[0].mask_object_key));
  // 分段索引是 48k 音频时钟；掩码每 20ms 一帧（参考轨 16k 时 = 320 采样），帧号 = idx48 / 960
  assert.equal(m.schema_version, '2.0');
  assert.equal(spA.ref_parts[0].sample_rate, 16000, 'v3.1：参考轨按实时链路 16k 保存');
  const f0 = Math.ceil(gapLo / 960) + 25;   // 两端各留 0.5s，避开到达锚定误差
  const f1 = Math.floor(gapHi / 960) - 25;
  assert.ok(f1 - f0 > 200, `闭麦区间过短：${(gapHi - gapLo) / 48000}s`);
  const lossInMute = [...maskA.subarray(f0, f1)].filter((v) => v !== 0).length;
  log(`A 闭麦区间 ${((gapHi - gapLo) / 48000).toFixed(1)}s，参考轨非 0 掩码帧`, lossInMute);
  assert.equal(lossInMute, 0, '闭麦区间应记为数字静音而非丢包');
  assert.ok(m.speakers.length >= 3, 'B 刷新重进应产生第二条 speaker（多次尝试）');
  for (const sp of m.speakers) {
    const segLen = sp.recording_segments.reduce((a, s) => a + s.audio_sample_index_end - s.audio_sample_index_start, 0);
    assert.ok(segLen > 48000 * 5, `${sp.speaker_id} 本地录音过短：${segLen}`);
  }

  const manPath = join(work, 'manifest.json');
  writeFileSync(manPath, JSON.stringify(m));
  const out = join(work, 'out');
  const py = spawnSync(PYTHON, ['-m', 'src.pipeline.cli', '--manifest', manPath, '--store', store, '--out', out], {
    cwd: ROOT, encoding: 'utf8', timeout: 600_000,
  });
  log('流水线退出码', py.status, (py.stdout || '').slice(-600));
  if (py.status !== 0) log((py.stderr || '').slice(-1500));
  assert.equal(py.status, 0, '离线流水线应成功产出交付物');
  const mapping = JSON.parse(readFileSync(join(out, 'path_mapping', `${sid}.json`), 'utf8'));
  for (const f of mapping.filter((x) => x.file_type === 'track' || x.file_type === 'mix')) {
    const hdr = readFileSync(join(out, f.relative_path)).subarray(0, 44);
    assert.equal(hdr.readUInt32LE(24), 48000, `${f.relative_path} 应为 48k 交付`);
  }
  log('交付轨', mapping.filter((x) => x.file_type === 'track').length, '条，均为 48k');

  const fatal = errors.filter((e) => !/favicon|net::ERR_ABORTED/.test(e));
  if (fatal.length) log('浏览器错误：\n' + fatal.join('\n'));
  assert.equal(fatal.length, 0, '浏览器不应出现未捕获错误');
  log('E2E 通过');
} finally {
  for (const b of browsers) await b.close().catch(() => {});
  server?.kill('SIGTERM');
  await sleep(500);
  if (!process.argv.includes('--keep')) rmSync(work, { recursive: true, force: true });
  else log('保留工作目录', work);
}

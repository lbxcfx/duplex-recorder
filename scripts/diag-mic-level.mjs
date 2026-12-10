/**
 * 诊断脚本：用真实录音校验电平口径与有声阈值是否匹配。
 * 用法：node scripts/diag-mic-level.mjs data/check/de982_spk01_local.wav
 */
import fs from 'node:fs';
import { acRmsLevel, voiceBandRms, rmsLevel } from '../src/client/ui/devicetest.js';

const file = process.argv[2];
if (!file) {
  console.error('用法：node scripts/diag-mic-level.mjs <16bit mono wav>');
  process.exit(2);
}
const buf = fs.readFileSync(file);
// 跳过 RIFF 头：找 data chunk
let off = 12;
while (off + 8 <= buf.length) {
  const id = buf.toString('ascii', off, off + 4);
  const size = buf.readUInt32LE(off + 4);
  if (id === 'data') { off += 8; break; }
  off += 8 + size + (size % 2);
}
const n = Math.floor((buf.length - off) / 2);
const pcm = new Int16Array(n);
for (let i = 0; i < n; i += 1) pcm[i] = buf.readInt16LE(off + i * 2);

const sr = 48000;
const win = 1024;
const rows = [];
for (let s = 0; s + win <= pcm.length; s += win) {
  const frame = pcm.subarray(s, s + win);
  const full = rmsLevel(frame);
  const ac = acRmsLevel(frame);
  const band = voiceBandRms(frame, sr, false);
  const db = (x) => (x > 0 ? 20 * Math.log10(x) : -Infinity);
  rows.push({ full: db(full), ac: db(ac), band: db(band) });
}
const pick = (key, p) => {
  const v = rows.map((r) => r[key]).filter(Number.isFinite).sort((a, b) => a - b);
  return v[Math.floor(v.length * p)];
};
console.log(`帧数 ${rows.length}（每帧 ${win} 点 = ${(win / sr * 1000).toFixed(1)}ms）`);
for (const key of ['full', 'ac', 'band']) {
  console.log(`${key.padEnd(4)}  p10 ${pick(key, 0.1).toFixed(1)}  p50 ${pick(key, 0.5).toFixed(1)}  p90 ${pick(key, 0.9).toFixed(1)}  max ${pick(key, 0.999).toFixed(1)} dBFS`);
}
const peakBand = pick('band', 0.999);
console.log('人声频带峰值电平', peakBand.toFixed(1), 'dBFS；旧阈值 −35 是否可达：', peakBand > -35 ? '可达' : '不可达');

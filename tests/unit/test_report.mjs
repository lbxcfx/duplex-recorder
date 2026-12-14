/**
 * M5 运营分布报表单测（§6.5：64 格 + 三套环境占比口径并列）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DistributionReport, REPORT_LANGUAGES, REPORT_GENDERS, REPORT_AGE_GROUPS,
  REPORT_ENVIRONMENTS,
} from '../../src/server/report/distribution.js';
import { SPEAKER } from '../../contracts/index.js';

function manifest(sessionId, language, speakers, durationMs = 600_000) {
  return {
    session_id: sessionId,
    language,
    duration_ms: durationMs,
    speakers,
  };
}

function spk(id, gender, age, env) {
  return {
    speaker_id: id, gender, age_group: age,
    environment: { type: env, detail: null },
  };
}

test('§6.5 64 格全量输出（空格补 0）', () => {
  const r = new DistributionReport();
  const out = r.export();
  const keys = Object.keys(out.byLanguageGenderAge);
  assert.equal(keys.length, REPORT_LANGUAGES.length * REPORT_GENDERS.length * REPORT_AGE_GROUPS.length);
  assert.equal(keys.length, 21 * 12); // 21 语种 × 3 性别 × 4 年龄（含 other）
  for (const k of keys) {
    assert.deepEqual(out.byLanguageGenderAge[k], {
      validSpeakers: 0, trackHours: 0, netSpeechHours: 0, ratio: 0,
    });
  }
});

test('§6.5 有效说话人与净语音按 QA 计入', () => {
  const r = new DistributionReport();
  r.add(manifest('s1', 'de', [spk('spk01', 'female', '18-30', 'indoor')]), {
    speakers: { spk01: { speech_duration_sec: 300, is_valid_speaker: true } },
  });
  const out = r.export();
  const cell = out.byLanguageGenderAge['de|female|18-30'];
  assert.equal(cell.validSpeakers, 1);
  assert.equal(cell.trackHours, 600_000 / 3_600_000);
  assert.equal(cell.netSpeechHours, 300 / 3600);
  assert.ok(Math.abs(cell.ratio - 0.5) < 1e-9);
});

test('§6.5 三套环境占比口径并列且可不同（M7）', () => {
  const r = new DistributionReport();
  // session A：1 人 indoor；session B：3 人 vehicle → 三口径明显不同
  r.add(manifest('sA', 'de', [spk('a1', 'female', '18-30', 'indoor')]));
  r.add(manifest('sB', 'en', [
    spk('b1', 'male', '31-45', 'vehicle'),
    spk('b2', 'male', '31-45', 'vehicle'),
    spk('b3', 'female', '46-60', 'vehicle'),
  ]));
  const out = r.export();
  const v = out.environmentShare.vehicle;
  assert.equal(v.bySession, 0.5);      // 2 session 中 1 个
  assert.equal(v.bySpeaker, 0.75);     // 4 人中 3 人
  assert.equal(v.byTrackHours, 0.75);  // 等长 session → 与人数口径同
  assert.ok(Math.abs(v.bySession - v.bySpeaker) > 0.2, '三口径必须真实并列，不得只报一套');
  // 各口径合计为 1
  for (const field of ['bySession', 'bySpeaker', 'byTrackHours']) {
    const sum = REPORT_ENVIRONMENTS.reduce((a, e) => a + out.environmentShare[e][field], 0);
    assert.ok(Math.abs(sum - 1) < 1e-9, field);
  }
});

test('语种×环境格与未知标签兜底', () => {
  const r = new DistributionReport();
  r.add(manifest('s1', 'fr', [
    spk('x1', 'unknown-gender', '99-120', 'mars'),
  ]));
  const out = r.export();
  // 未知性别 → other；未知年龄 → 60+；未知环境 → other
  assert.equal(out.byLanguageGenderAge['fr|other|60+'].trackHours, 600_000 / 3_600_000);
  assert.equal(out.byLanguageEnvironment['fr|other'].trackHours, 600_000 / 3_600_000);
});

test('重复 add 同一 session 拒绝', () => {
  const r = new DistributionReport();
  const m = manifest('s1', 'de', [spk('a', 'female', '18-30', 'indoor')]);
  r.add(m);
  assert.throws(() => r.add(m), /已计入/);
});

test('无 QA 时净语音为 0、有效说话人为 0（不虚构）', () => {
  const r = new DistributionReport();
  r.add(manifest('s1', 'de', [spk('a', 'female', '18-30', 'indoor')]));
  const cell = r.export().byLanguageGenderAge['de|female|18-30'];
  assert.equal(cell.netSpeechHours, 0);
  assert.equal(cell.validSpeakers, 0);
  assert.equal(cell.ratio, 0);
  assert.equal(r.export().validSpeakerMinSec, SPEAKER.VALID_MIN_SEC);
});

// ───────────────────────── HTTP 装配（M5 × M7） ─────────────────────────

import { createApiServer } from '../../src/server/api/server.js';
import { SessionOrchestrator } from '../../src/server/orchestrator/session.js';
import { FakeClock } from '../../src/server/orchestrator/clock.js';
import { ChunkUploadService } from '../../src/server/upload/chunks.js';
import { InMemoryObjectStore, md5Hex } from '../../src/server/upload/store.js';
import { RecorderRegistry } from '../../src/server/recorder/recorder.js';
import { A, refSamples } from '../../contracts/index.js';

const silentLogger = { error: () => {} };
const jsonReq = (method, payload) => ({
  method, headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(payload ?? {}),
});

/** 起真实 API → 建 1s 会话 → 上传全量分片 + 参考帧 → 产出 manifest。 */
async function withManifestSession(fn, sessionId = 's1') {
  const clock = new FakeClock(0);
  const store = new InMemoryObjectStore();
  const uploads = new ChunkUploadService({ store });
  const recorders = new RecorderRegistry({ store, clock });
  const orchestrator = new SessionOrchestrator({ clock });
  const api = createApiServer({ orchestrator, uploads, recorders, logger: silentLogger });
  const { url } = await api.listen(0, '127.0.0.1');
  try {
    const durationMs = 1000;
    const total = refSamples(durationMs);
    await fetch(url + '/api/session', jsonReq('POST', {
      sessionId, topic: 't', language: 'de', recordTime: 'rt',
    }));
    await fetch(url + `/api/session/${sessionId}/join`, jsonReq('POST', { identity: 'u1' }));
    await fetch(url + `/api/session/${sessionId}/start`, jsonReq('POST'));
    const rec = recorders.ensure(sessionId, 'spk01', 0);
    let rtp = 0;
    for (let i = 0; i < 10; i += 1) {
      rec.write({
        speakerId: 'spk01', seq: i, rtpTs: rtp,
        samples: new Int16Array(A.LIVE_FRAME_SAMPLES).fill(1000),
        plc: false, arrivalMonoMs: i * 20,
      });
      rtp += A.LIVE_FRAME_SAMPLES;
    }
    const samples = new Int16Array(total).fill(7);
    const body = Buffer.from(samples.buffer);
    await fetch(url + `/api/upload/${sessionId}/spk01/1/0`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Sample-Rate': String(A.RAW_SAMPLE_RATE),
        'X-Sample-Count': String(total),
        'X-First-Sample-Index': '0',
        'Content-MD5': md5Hex(body),
      },
      body,
    });
    clock.advance(durationMs);
    await fetch(url + `/api/session/${sessionId}/end`, jsonReq('POST', { reason: 'manual' }));
    await fetch(url + `/api/session/${sessionId}/speaker/spk01/meta`, jsonReq('PUT', {
      identity: 'u1', gender: 'female', age_group: '18-30',
      environment: { type: 'indoor', detail: null },
      joined_at_mono_ms: 0, left_at_mono_ms: durationMs,
      recording_segments: [{
        segment_id: 1, audio_sample_index_start: 0, audio_sample_index_end: total,
      }],
    }));
    await fetch(url + `/api/session/${sessionId}/close`, jsonReq('POST'));
    const mr = await fetch(url + `/api/session/${sessionId}/manifest`);
    assert.equal(mr.status, 200);
    await fn(url);
  } finally {
    await api.close();
  }
}

test('§6.5 GET /api/report：无会话 → 全零但格子齐全', async () => {
  const clock = new FakeClock(0);
  const api = createApiServer({
    orchestrator: new SessionOrchestrator({ clock }),
    uploads: new ChunkUploadService({ store: new InMemoryObjectStore() }),
    logger: silentLogger,
  });
  const { url } = await api.listen(0, '127.0.0.1');
  try {
    const res = await fetch(url + '/api/report');
    assert.equal(res.status, 200);
    const out = await res.json();
    assert.equal(out.totals.sessions, 0);
    assert.equal(Object.keys(out.byLanguageGenderAge).length, 21 * 12);
  } finally {
    await api.close();
  }
});

test('§6.5 manifest 产出后计入报表；QA 回传后净语音更新', async () => {
  await withManifestSession(async (url) => {
    // 无 QA：trackHours 计入，净语音为 0
    let out = await (await fetch(url + '/api/report')).json();
    assert.equal(out.totals.sessions, 1);
    assert.equal(out.totals.speakers, 1);
    let cell = out.byLanguageGenderAge['de|female|18-30'];
    assert.ok(Math.abs(cell.trackHours - 1000 / 3_600_000) < 1e-12);
    assert.equal(cell.netSpeechHours, 0);
    assert.equal(cell.validSpeakers, 0);

    // QA 回传
    const put = await fetch(url + '/api/session/s1/qa', jsonReq('PUT', {
      speakers: { spk01: { speech_duration_sec: 0.5, is_valid_speaker: true } },
    }));
    assert.equal(put.status, 200);

    out = await (await fetch(url + '/api/report')).json();
    cell = out.byLanguageGenderAge['de|female|18-30'];
    assert.equal(cell.validSpeakers, 1);
    assert.ok(Math.abs(cell.netSpeechHours - 0.5 / 3600) < 1e-12);
    assert.ok(cell.ratio > 0);
    // 三口径并列
    assert.deepEqual(Object.keys(out.environmentShare.indoor).sort(),
      ['bySession', 'bySpeaker', 'byTrackHours']);
    assert.equal(out.environmentShare.indoor.bySession, 1);
  });
});

test('QA 回传：未知 session → 404；speakers 非对象 → 400', async () => {
  await withManifestSession(async (url) => {
    const nf = await fetch(url + '/api/session/nope/qa', jsonReq('PUT', { speakers: {} }));
    assert.equal(nf.status, 404);
    for (const bad of [{}, { speakers: [] }, { speakers: 'x' }]) {
      const r = await fetch(url + '/api/session/s1/qa', jsonReq('PUT', bad));
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  });
});

test('重复请求 manifest 不重复计入报表（幂等）', async () => {
  await withManifestSession(async (url) => {
    await fetch(url + '/api/session/s1/manifest');
    await fetch(url + '/api/session/s1/manifest');
    const out = await (await fetch(url + '/api/report')).json();
    assert.equal(out.totals.sessions, 1);
    assert.equal(out.totals.speakers, 1);
  });
});

/**
 * 前端多语言：键清单最新、每种语言包完整、语言列表各处一致。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { LANGUAGES } from '../../contracts/index.js';
import {
  t, pickLanguage, normalizeText, LANGUAGE_INFO, UI_LANGUAGES, getLanguage, translateMessage,
} from '../../src/client/i18n/index.js';
import { LANGUAGES as FLOW_LANGUAGES } from '../../src/client/ui/flow.js';
import { DistributionReport, REPORT_LANGUAGES } from '../../src/server/report/distribution.js';
import { checkLocale } from '../../scripts/i18n-check.mjs';

const ROOT = new URL('../../', import.meta.url);

test('i18n：keys.json 是最新的（新增/修改界面文案后须重跑 scripts/i18n-extract.mjs）', () => {
  execFileSync(process.execPath, [new URL('scripts/i18n-extract.mjs', ROOT).pathname, '--check']);
});

test('i18n：21 种语言 = 录音语种 = 界面语言；每种都有名称与书写方向', () => {
  assert.equal(LANGUAGES.length, 21);
  assert.deepEqual([...UI_LANGUAGES], [...LANGUAGES]);
  assert.deepEqual([...FLOW_LANGUAGES], [...LANGUAGES]);
  assert.deepEqual([...REPORT_LANGUAGES], [...LANGUAGES]);
  for (const c of LANGUAGES) {
    assert.ok(LANGUAGE_INFO[c]?.native && LANGUAGE_INFO[c]?.zh, c);
    assert.ok(['ltr', 'rtl'].includes(LANGUAGE_INFO[c].dir), c);
  }
  assert.equal(LANGUAGE_INFO.fa.dir, 'rtl');
  assert.equal(LANGUAGE_INFO.ur.dir, 'rtl');
});

test('i18n：index.html 内联预载脚本的语言列表与 contracts 一致', () => {
  const html = readFileSync(new URL('public/index.html', ROOT), 'utf8');
  const m = html.match(/var L = (\[[^\]]+\]);/);
  assert.ok(m, '找不到内联语言列表');
  assert.deepEqual(JSON.parse(m[1].replace(/'/g, '"')), [...LANGUAGES]);
});

for (const code of LANGUAGES.filter((c) => c !== 'zh')) {
  test(`i18n：语言包 ${code} 覆盖全部键、占位符一致`, async () => {
    assert.deepEqual(await checkLocale(code), []);
  });
}

test('i18n：浏览器语言 → 界面语言', () => {
  assert.equal(pickLanguage(['zh-CN', 'en']), 'zh');
  assert.equal(pickLanguage(['pt-BR']), 'pt');
  assert.equal(pickLanguage(['fil-PH']), 'tl');
  assert.equal(pickLanguage(['in']), 'id');
  assert.equal(pickLanguage(['ko-KR', 'ja']), 'ja');
  assert.equal(pickLanguage(['ko-KR']), 'en');
  assert.equal(pickLanguage([]), 'en');
});

test('i18n：Node 环境为中文界面；t() 替换占位符，normalizeText 合并空白', () => {
  assert.equal(getLanguage(), 'zh');
  assert.equal(t('还剩 {0} 块，请勿关闭页面', 3), '还剩 3 块，请勿关闭页面');
  assert.equal(t('{0} · 会议号 {1}', 'A', '123'), 'A · 会议号 123');
  assert.equal(t('未翻译的 {0}'), '未翻译的 {0}');
  assert.equal(normalizeText('  外放也可以使用，\n      但佩戴耳机 '), '外放也可以使用， 但佩戴耳机');
  assert.equal(translateMessage('会议号不存在：123'), '会议号不存在：123');
});

test('报表：语种格子按 21 种输出；历史数据里的旧语种（如 nl）追加，不丢数', () => {
  const r = new DistributionReport();
  r.add({
    session_id: 's1', language: 'nl', duration_ms: 3_600_000,
    speakers: [{ speaker_id: 'a', gender: 'male', age_group: '18-30', environment: { type: 'indoor' } }],
  });
  const out = r.export();
  assert.equal(Object.keys(out.byLanguageGenderAge).length, 22 * 12);
  assert.equal(out.byLanguageGenderAge['nl|male|18-30'].trackHours, 1);
  assert.ok('zh|female|60+' in out.byLanguageGenderAge);
});

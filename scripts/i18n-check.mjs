/**
 * 校验界面语言包：每种语言须覆盖 keys.json 全部键、无多余键、占位符 {0}{1}… 集合与原文一致、译文非空。
 *
 * 用法：
 *   node scripts/i18n-check.mjs            # 校验全部非中文界面语言
 *   node scripts/i18n-check.mjs ja de      # 只校验指定语言
 * 退出码：0 通过；1 有问题（逐条打印）。
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const LANGUAGES = JSON.parse(readFileSync(join(ROOT, 'contracts/constants.json'), 'utf8')).LANGUAGES;

const placeholders = (s) => (String(s).match(/\{\d+\}/g) ?? []).sort().join(',');

/**
 * @param {string} code
 * @returns {Promise<string[]>} 问题列表（空 = 通过）
 */
export async function checkLocale(code) {
  const keys = Object.keys(JSON.parse(readFileSync(join(ROOT, 'src/client/i18n/keys.json'), 'utf8')));
  const problems = [];
  let dict;
  try {
    dict = (await import(pathToFileURL(join(ROOT, `src/client/i18n/locales/${code}.js`)).href)).default;
  } catch (e) {
    return [`${code}: 语言包无法加载：${e.message}`];
  }
  for (const k of keys) {
    if (!(k in dict)) { problems.push(`${code}: 缺少键 ${JSON.stringify(k)}`); continue; }
    const v = dict[k];
    if (typeof v !== 'string' || !v.trim()) problems.push(`${code}: 译文为空 ${JSON.stringify(k)}`);
    else if (placeholders(v) !== placeholders(k)) {
      problems.push(`${code}: 占位符不一致 ${JSON.stringify(k)} → ${JSON.stringify(v)}`);
    }
  }
  for (const k of Object.keys(dict)) {
    if (!keys.includes(k)) problems.push(`${code}: 多余的键 ${JSON.stringify(k)}`);
  }
  return problems;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const codes = process.argv.slice(2).length ? process.argv.slice(2) : LANGUAGES.filter((c) => c !== 'zh');
  let bad = 0;
  for (const code of codes) {
    const p = await checkLocale(code);
    bad += p.length;
    for (const line of p.slice(0, 50)) console.error(line);
    console.log(`${code}: ${p.length ? `${p.length} 个问题` : 'ok'}`);
  }
  process.exit(bad ? 1 : 0);
}

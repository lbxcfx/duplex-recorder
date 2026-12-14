/**
 * 前端多语言：提取全部待翻译文案 → src/client/i18n/keys.json（{ 中文原文: "出处文件" }）。
 *
 * 来源（与运行时查表口径一致，见 src/client/i18n/index.js）：
 *   1. 前端代码里 t('…') 的第一个参数（public/app.js、src/client/**）；
 *   2. public/index.html 的文本节点、<title> 与 placeholder/title/aria-label/alt 属性
 *      （按 normalizeText 规范化、解码 HTML 实体；跳过 <script>/<style>/注释）；
 *   3. 服务端返回给页面显示的错误文案：src/server/portal/*.js 与 src/server/api/server.js 中
 *      含中文的 HttpError 消息（模板串里的 ${…} 记为 {0}{1}…，客户端按模式匹配翻译）。
 *
 * 用法：
 *   node scripts/i18n-extract.mjs          # 重写 keys.json
 *   node scripts/i18n-extract.mjs --check  # 仅校验是否最新（单测调用；过期退出码 1）
 */
import { readFileSync, writeFileSync, readdirSync, statSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'src/client/i18n/keys.json');
const CJK = /[\u3400-\u9fff]/;   // 至少含一个汉字（纯符号如「＋」不需要翻译）

/** 与 src/client/i18n/index.js normalizeText 一致 */
const normalizeText = (s) => String(s).replace(/\s+/g, ' ').trim();

/** 服务端动态拼接、无法从源码静态还原的文案（手工登记） */
const EXTRA = {
  '该用户名已被注册': 'src/server/portal/auth.js（模板展开）',
  '该手机号已被注册': 'src/server/portal/auth.js（模板展开）',
  '该邮箱已被注册': 'src/server/portal/auth.js（模板展开）',
  '服务器内部错误': 'src/server/api/server.js',
};

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

/**
 * 简易 JS 词法：产出（非注释的）字符串 / 模板字面量，
 * 模板的 ${…} 记为 {0}{1}…（嵌套字面量另行产出）。
 * @returns {{start:number, end:number, quote:string, value:string, line:number}[]}
 */
function jsLiterals(src) {
  const out = [];
  const cook = (raw, q) => {
    try {
      return q === '`' ? Function(`return \`${raw}\``)() : Function(`return ${q}${raw}${q}`)();
    } catch {
      return raw;
    }
  };
  const lineOf = (i) => src.slice(0, i).split('\n').length;
  function scan(from, to) {
    let i = from;
    while (i < to) {
      const c = src[i];
      const n = src[i + 1];
      if (c === '/' && n === '/') { const e = src.indexOf('\n', i); i = e < 0 ? to : e; continue; }
      if (c === '/' && n === '*') { i = src.indexOf('*/', i) + 2; continue; }
      if (c === "'" || c === '"' || c === '`') { i = literal(i); continue; }
      i++;
    }
  }
  function literal(start) {
    const q = src[start];
    let j = start + 1;
    let value = '';
    let partStart = j;
    let k = 0;
    while (j < src.length) {
      if (src[j] === '\\') { j += 2; continue; }
      if (q === '`' && src[j] === '$' && src[j + 1] === '{') {
        value += cook(src.slice(partStart, j), q) + `{${k++}}`;
        let depth = 1;
        let m = j + 2;
        const exprStart = m;
        while (m < src.length && depth) {
          const ch = src[m];
          if (ch === "'" || ch === '"' || ch === '`') { m = skipLiteral(m); continue; }
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          m++;
        }
        scan(exprStart, m - 1);
        j = m;
        partStart = j;
        continue;
      }
      if (src[j] === q) break;
      j++;
    }
    value += cook(src.slice(partStart, j), q);
    out.push({ start, end: j + 1, quote: q, value, line: lineOf(start) });
    return j + 1;
  }
  function skipLiteral(start) {
    const q = src[start];
    let j = start + 1;
    while (j < src.length && src[j] !== q) {
      if (src[j] === '\\') j++;
      else if (q === '`' && src[j] === '$' && src[j + 1] === '{') {
        let depth = 1;
        j += 2;
        while (j < src.length && depth) {
          const ch = src[j];
          if (ch === "'" || ch === '"' || ch === '`') { j = skipLiteral(j); continue; }
          if (ch === '{') depth++;
          else if (ch === '}') depth--;
          j++;
        }
        continue;
      }
      j++;
    }
    return j + 1;
  }
  scan(0, src.length);
  return out.sort((a, b) => a.start - b.start);
}

/** 1. 前端 t('…') */
function fromClientCode(keys) {
  const files = [join(ROOT, 'public/app.js'), ...walk(join(ROOT, 'src/client'))]
    .filter((f) => !f.includes(`${join('src', 'client', 'i18n')}`));
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const lit of jsLiterals(src)) {
      if (!/(^|[^\w$.])t\(\s*$/.test(src.slice(Math.max(0, lit.start - 12), lit.start))) continue;
      if (lit.quote === '`') throw new Error(`${relative(ROOT, f)}:${lit.line} t() 的键须为普通字符串（占位符写 {0}）`);
      add(keys, lit.value, relative(ROOT, f));
    }
  }
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return ENTITIES[e.toLowerCase()] ?? m;
});

/** 2. index.html 文本节点与属性 */
function fromHtml(keys) {
  const file = join(ROOT, 'public/index.html');
  const html = readFileSync(file, 'utf8');
  const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
  let i = 0;
  while (i < html.length) {
    if (html.startsWith('<!--', i)) { i = html.indexOf('-->', i) + 3; continue; }
    if (html[i] === '<') {
      const end = html.indexOf('>', i);
      const tag = html.slice(i, end + 1);
      const name = (tag.match(/^<\s*([a-zA-Z0-9-]+)/) ?? [])[1]?.toLowerCase();
      for (const m of tag.matchAll(/([a-zA-Z-]+)\s*=\s*"([^"]*)"/g)) {
        if (ATTRS.includes(m[1].toLowerCase())) add(keys, decode(m[2]), 'public/index.html');
      }
      if (name === 'script' || name === 'style') {
        i = html.toLowerCase().indexOf(`</${name}`, end);
        continue;
      }
      i = end + 1;
      continue;
    }
    const next = html.indexOf('<', i);
    const text = html.slice(i, next < 0 ? html.length : next);
    add(keys, decode(text), 'public/index.html');
    i = next < 0 ? html.length : next;
  }
}

/** 3. 服务端会显示在页面上的错误文案 */
function fromServer(keys) {
  // portal/consent.js 除外：授权流程文案仅中/英两种、跟随协议文本语言渲染（consent-strings.js），
  // 不进界面主键清单
  const files = [...walk(join(ROOT, 'src/server/portal'))
    .filter((f) => !f.endsWith('consent.js')), join(ROOT, 'src/server/api/server.js')];
  for (const f of files) {
    const src = readFileSync(f, 'utf8');
    for (const lit of jsLiterals(src)) {
      if (!/HttpError\(\s*\d+\s*,\s*$/.test(src.slice(Math.max(0, lit.start - 24), lit.start))) continue;
      if (/\{0\}\]/.test(lit.value) || /^\{\d+\}[^一-鿿]*$/.test(lit.value)) continue;
      if (lit.value.startsWith('该{0}')) continue;   // 见 EXTRA
      add(keys, lit.value, relative(ROOT, f));
    }
  }
}

function add(keys, raw, where) {
  const k = normalizeText(raw);
  if (!k || !CJK.test(k)) return;
  if (!(k in keys)) keys[k] = where;
}

export function extractKeys() {
  const keys = {};
  fromClientCode(keys);
  fromHtml(keys);
  fromServer(keys);
  for (const [k, v] of Object.entries(EXTRA)) add(keys, k, v);
  return keys;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const text = `${JSON.stringify(extractKeys(), null, 2)}\n`;
  if (process.argv.includes('--check')) {
    let cur = '';
    try { cur = readFileSync(OUT, 'utf8'); } catch { /* 不存在 */ }
    if (cur !== text) {
      console.error('keys.json 已过期：请运行 node scripts/i18n-extract.mjs');
      process.exit(1);
    }
  } else {
    writeFileSync(OUT, text);
    console.log(`${relative(ROOT, OUT)}: ${Object.keys(JSON.parse(text)).length} 条`);
  }
}

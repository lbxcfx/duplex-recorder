/**
 * 前端多语言（界面语言 = 录音语种列表，见 languages.js）。
 *
 * 设计：
 *   - 以现有**中文文案为键**：中文界面不需要翻译表；其他语言一种语言一个文件
 *     locales/<code>.js（`export default { '中文原文': '译文' }`）。
 *   - 代码里的动态文案写成 t('还剩 {0} 块，请勿关闭页面', n)；占位符 {0}{1}… 按位置替换。
 *   - index.html 的静态文案不改动源码：translateDom() 遍历文本节点与 placeholder/title/
 *     aria-label 属性，按"去首尾空白、合并连续空白"后的中文原文查表替换。
 *   - 缺译回退：当前语言 → 英文 → 中文原文（绝不显示空白）。
 *   - 语言包用顶层 await 在本模块求值时加载完成，所以任何模块（包括模块顶层常量）
 *     调用 t() 时译文都已就绪。
 *   - 切换语言 = 记住选择后整页刷新（会中/上传中不允许切换，见 app.js）。
 *
 * 键清单：scripts/i18n-extract.mjs 生成 keys.json；单测保证每种语言覆盖全部键、占位符一致。
 */
import { LANGUAGES } from '../../../contracts/index.js';
import { LANGUAGE_INFO } from './languages.js';

export { LANGUAGE_INFO };
export const UI_LANGUAGES = LANGUAGES;
const STORAGE_KEY = 'duplex.uiLang';
const SOURCE_LANG = 'zh';
const FALLBACK_LANG = 'en';

/** 规范化：去首尾空白、合并连续空白（与 i18n-extract 一致） */
export function normalizeText(s) {
  return String(s).replace(/\s+/g, ' ').trim();
}

/** 浏览器偏好语言 → 支持的界面语言（zh-CN→zh、pt-BR→pt、fil→tl、in→id）；都不匹配 → en */
export function pickLanguage(preferred = []) {
  const alias = { fil: 'tl', in: 'id', iw: 'he' };
  for (const raw of preferred) {
    if (!raw) continue;
    let base = String(raw).toLowerCase().split(/[-_]/)[0];
    base = alias[base] ?? base;
    if (UI_LANGUAGES.includes(base)) return base;
  }
  return FALLBACK_LANG;
}

function readStored() {
  try { return globalThis.localStorage?.getItem(STORAGE_KEY) ?? null; } catch { return null; }
}

/** 本次页面使用的界面语言（已存选择 → 浏览器偏好 → 英文；无浏览器环境（单测）→ 中文） */
export function detectLanguage() {
  const stored = readStored();
  if (stored && UI_LANGUAGES.includes(stored)) return stored;
  const nav = globalThis.navigator;
  if (!nav || !globalThis.document) return SOURCE_LANG;
  return pickLanguage(nav.languages?.length ? nav.languages : [nav.language]);
}

export function rememberLanguage(code) {
  if (!UI_LANGUAGES.includes(code)) return;
  try { globalThis.localStorage?.setItem(STORAGE_KEY, code); } catch { /* 隐私模式：只本次生效 */ }
}

async function loadDict(code) {
  if (code === SOURCE_LANG) return null;
  try {
    return (await import(`./locales/${code}.js`)).default;
  } catch (e) {
    console.warn(`[i18n] 语言包 ${code} 加载失败`, e);
    return null;
  }
}

let currentLang = detectLanguage();
let dict = null;
let fallbackDict = null;
{
  const [d, f] = await Promise.all([
    loadDict(currentLang),
    currentLang !== FALLBACK_LANG && currentLang !== SOURCE_LANG ? loadDict(FALLBACK_LANG) : null,
  ]);
  dict = d;
  fallbackDict = currentLang === FALLBACK_LANG ? d : f;
  if (currentLang !== SOURCE_LANG && !dict) currentLang = fallbackDict ? FALLBACK_LANG : SOURCE_LANG;
}

export function getLanguage() {
  return currentLang;
}

export function languageDir(code = currentLang) {
  return LANGUAGE_INFO[code]?.dir ?? 'ltr';
}

/** 仅查表（不替换占位符）；未收录 → 原文 */
export function lookup(key) {
  if (currentLang === SOURCE_LANG || key == null) return key;
  const k = normalizeText(key);
  return dict?.[k] ?? fallbackDict?.[k] ?? key;
}

/**
 * 翻译并替换占位符：t('还剩 {0} 块', 3)。
 * @param {string} key 中文原文
 * @param {...any} args 依次替换 {0} {1} …
 */
export function t(key, ...args) {
  const s = lookup(key);
  if (!args.length) return s;
  return s.replace(/\{(\d+)\}/g, (m, i) => (args[i] !== undefined ? String(args[i]) : m));
}

/** @type {{re: RegExp, key: string}[] | null} 含占位符的键 → 匹配用正则（懒构建） */
let patterns = null;

/**
 * 翻译服务端返回的错误文案：先整句查表；查不到再按含 {0}{1}… 的键做模式匹配
 * （如「会议号不存在：123456789」→ 键「会议号不存在：{0}」）；都不中 → 原文。
 * @param {string} msg
 */
export function translateMessage(msg) {
  if (currentLang === SOURCE_LANG || typeof msg !== 'string') return msg;
  const k = normalizeText(msg);
  const direct = lookup(k);
  if (direct !== k) return direct;
  if (!patterns) {
    patterns = [];
    for (const key of new Set([...Object.keys(fallbackDict ?? {}), ...Object.keys(dict ?? {})])) {
      if (!/\{\d+\}/.test(key)) continue;
      const parts = key.split(/\{(\d+)\}/);
      let src = '^';
      const order = [];
      parts.forEach((p, i) => {
        if (i % 2) { src += '(.+?)'; order.push(Number(p)); } else src += p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      });
      patterns.push({ re: new RegExp(`${src}$`, 's'), key, order });
    }
  }
  for (const { re, key, order } of patterns) {
    const m = k.match(re);
    if (!m) continue;
    const args = [];
    order.forEach((idx, i) => { args[idx] = m[i + 1]; });
    return t(key, ...args);
  }
  return msg;
}

/** 语种名称：中文界面显示中文名，其他界面显示该语种自称 + 代码 */
export function languageName(code) {
  const info = LANGUAGE_INFO[code];
  if (!info) return code;
  return currentLang === SOURCE_LANG ? `${info.zh} ${code}` : `${info.native} (${code})`;
}

/** 词与词之间用空格分隔的界面语言（中文、日文、缅甸文、高棉文、老挝文不用） */
const SPACED = !['zh', 'ja', 'my', 'km', 'lo'].includes(currentLang);

const ATTRS = ['placeholder', 'title', 'aria-label', 'alt'];
const CJK = /[㐀-鿿＀-￯]/;
/** @type {WeakMap<Node, string>} 文本节点原文（重复翻译时以原文查表） */
const original = new WeakMap();

/** 翻译 DOM 子树中的静态中文文案（文本节点 + 常见属性）。 */
export function translateDom(root = globalThis.document?.body) {
  if (!root || currentLang === SOURCE_LANG) return;
  const doc = root.ownerDocument ?? root;
  const walker = doc.createTreeWalker(root, 4 /* NodeFilter.SHOW_TEXT */);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const p = n.parentNode;
    if (p && (p.nodeName === 'SCRIPT' || p.nodeName === 'STYLE')) continue;
    const src = original.get(n) ?? n.nodeValue;
    if (!CJK.test(src)) continue;
    const key = normalizeText(src);
    const tr = lookup(key);
    if (tr === key) continue;
    original.set(n, src);
    let lead = src.match(/^\s*/)[0];
    let tail = src.match(/\s*$/)[0];
    // 中文原文与相邻行内元素（<strong>/<em>…）之间没有空格；用空格分词的语言要补上，
    // 否则拼成 "wearingwired headphones"
    if (SPACED) {
      if (!lead && n.previousSibling?.nodeType === 1 && !/^[\s.,;:!?)\]،؛।။។]/.test(tr)) lead = ' ';
      if (!tail && n.nextSibling?.nodeType === 1 && !/[\s(\[]$/.test(tr)) tail = ' ';
    }
    n.nodeValue = lead + tr + tail;
  }
  const els = root.querySelectorAll ? [root, ...root.querySelectorAll('*')] : [];
  for (const el of els) {
    if (!el.getAttribute) continue;
    for (const a of ATTRS) {
      const v = el.getAttribute(a);
      if (v && CJK.test(v)) {
        const tr = lookup(normalizeText(v));
        if (tr !== normalizeText(v)) el.setAttribute(a, tr);
      }
    }
  }
}

/** 页面级设置：<html lang/dir>、<title>、静态文案。 */
export function applyDocumentLanguage(doc = globalThis.document) {
  if (!doc) return;
  doc.documentElement.lang = currentLang === 'zh' ? 'zh-CN' : currentLang;
  doc.documentElement.dir = languageDir();
  if (doc.title && CJK.test(doc.title)) doc.title = lookup(normalizeText(doc.title));
  translateDom(doc.body);
}

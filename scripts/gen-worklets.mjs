/**
 * 把 AudioWorklet 模块打包成无 import 的单文件：public/worklets/*.worklet.js。
 *
 * 背景：`audioWorklet.addModule()` 只能在点"入会"之后（有了 AudioContext）调用，
 * 且 worklet 作用域不吃页面的 modulepreload —— 浏览器要逐层发现 import：
 * worklet.js → worklet-protocol/pcm/resample，playback-worklet.js → jitter → resample，
 * 每层一轮串行往返。国内经 Cloudflare 每轮 2–16s，实测点"入会"后 18–37s 才进会。
 * 打包成单文件后，页面加载时即可预取为 Blob URL（见 app.js workletModuleUrl），
 * 入会时 addModule 不再走网络。
 *
 * 打包方式：按依赖拓扑序拼接源码，去掉相对 import 行与 `export ` 前缀。
 * 仅支持本仓库 worklet 依赖里用到的写法（具名 `export const/function/class`），
 * 遇到其他 import/export 形式或顶层重名直接报错，避免静默产出错误代码。
 *
 * 用法：
 *   node scripts/gen-worklets.mjs          # 重新生成
 *   node scripts/gen-worklets.mjs --check  # 仅校验是否最新（单测调用；过期退出码 1）
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { resolve, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'public', 'worklets');

/** 产物名 → 入口源码 */
export const WORKLET_ENTRIES = {
  'capture.worklet.js': join(ROOT, 'src/client/capture/worklet.js'),
  'playback.worklet.js': join(ROOT, 'src/client/playback/playback-worklet.js'),
};

const IMPORT_LINE = /^\s*import\s*\{[^}]*\}\s*from\s*['"](\.[^'"]+)['"];?\s*$/gm;
const ANY_IMPORT = /^\s*import\b/m;
const EXPORT_DECL = /^export\s+(?=(?:const|let|function|class|async\s+function)\b)/gm;
const ANY_EXPORT = /^\s*export\b/m;
const TOP_DECL = /^(?:const|let|var|function|class|async\s+function)\s+([A-Za-z_$][\w$]*)/gm;

/**
 * 依赖拓扑序（深度优先后序：被依赖者在前）。
 * @param {string} entry 绝对路径
 */
function topoOrder(entry) {
  const order = [];
  const seen = new Set();
  const visit = (file, stack) => {
    if (stack.includes(file)) throw new Error(`循环依赖：${[...stack, file].join(' → ')}`);
    if (seen.has(file)) return;
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(IMPORT_LINE)) visit(resolve(dirname(file), m[1]), [...stack, file]);
    seen.add(file);
    order.push(file);
  };
  visit(entry, []);
  return order;
}

/** @param {string} name 产物名 */
export function bundleWorklet(name) {
  const entry = WORKLET_ENTRIES[name];
  if (!entry) throw new Error(`未知 worklet：${name}`);
  const declared = new Map();
  const parts = topoOrder(entry).map((file) => {
    const rel = relative(ROOT, file);
    let src = readFileSync(file, 'utf8').replace(IMPORT_LINE, '').replace(EXPORT_DECL, '');
    if (ANY_IMPORT.test(src)) throw new Error(`${rel}：不支持的 import 写法`);
    if (ANY_EXPORT.test(src)) throw new Error(`${rel}：不支持的 export 写法`);
    for (const m of src.matchAll(TOP_DECL)) {
      if (declared.has(m[1])) throw new Error(`顶层重名 ${m[1]}：${declared.get(m[1])} 与 ${rel}`);
      declared.set(m[1], rel);
    }
    return `// ── ${rel} ──\n${src.trim()}\n`;
  });
  return '// 由 scripts/gen-worklets.mjs 生成，勿手改；源码见各段标注的文件。\n'
    + parts.join('\n');
}

/** @returns {string[]} 过期（或缺失）的产物名 */
export function staleWorklets() {
  return Object.keys(WORKLET_ENTRIES).filter((name) => {
    const out = join(OUT_DIR, name);
    return !existsSync(out) || readFileSync(out, 'utf8') !== bundleWorklet(name);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    const stale = staleWorklets();
    if (stale.length) {
      console.error(`worklet 打包产物已过期：${stale.join(', ')}；请运行 node scripts/gen-worklets.mjs`);
      process.exit(1);
    }
    console.log('worklet 打包产物为最新');
  } else {
    mkdirSync(OUT_DIR, { recursive: true });
    for (const name of Object.keys(WORKLET_ENTRIES)) {
      writeFileSync(join(OUT_DIR, name), bundleWorklet(name));
      console.log(`已生成 public/worklets/${name}`);
    }
  }
}

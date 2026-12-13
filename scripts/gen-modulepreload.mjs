/**
 * 生成 public/index.html 的 <link rel="modulepreload"> 清单。
 *
 * 背景：页面是无打包的原生 ES 模块，浏览器要逐层发现 import —— app.js → 十几个模块
 * → 再下一层 → contracts/constants.json，共 4–5 轮串行往返。手机 4G 经跨境链路时
 * 每轮往返很慢，实测 23s 才能交互（期间点"注册"没有任何反应）。
 * modulepreload 让浏览器在解析 HTML 时**一轮并行**拉取全部模块。
 *
 * 用法：
 *   node scripts/gen-modulepreload.mjs          # 重写 index.html 标记区间
 *   node scripts/gen-modulepreload.mjs --check  # 仅校验是否最新（单测调用；过期退出码 1）
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const INDEX = join(ROOT, 'public', 'index.html');
const BEGIN = '<!-- modulepreload:begin（由 scripts/gen-modulepreload.mjs 生成，勿手改） -->';
const END = '<!-- modulepreload:end -->';

/** 与 src/server/api/main.js 的静态挂载一致：URL 前缀 → 磁盘目录 */
const MOUNTS = [
  { prefix: '/src/client/', root: join(ROOT, 'src/client') },
  { prefix: '/contracts/', root: join(ROOT, 'contracts') },
  { prefix: '/', root: join(ROOT, 'public') },
];

/** @param {string} urlPath */
function diskPath(urlPath) {
  for (const m of MOUNTS) {
    if (urlPath.startsWith(m.prefix)) return join(m.root, urlPath.slice(m.prefix.length));
  }
  throw new Error(`无挂载：${urlPath}`);
}

/** 只收静态 import（import ... from '...' / import '...'）；动态 import() 与 worklet 不预载。 */
const STATIC_IMPORT = /^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;

/** @returns {string[]} 按发现顺序的模块 URL（不含入口本身） */
export function moduleGraph(entry = '/app.js') {
  const seen = new Set([entry]);
  const order = [];
  const queue = [entry];
  while (queue.length) {
    const url = queue.shift();
    const src = readFileSync(diskPath(url), 'utf8');
    for (const m of src.matchAll(STATIC_IMPORT)) {
      const spec = m[1] ?? m[2];
      if (!spec.startsWith('.') && !spec.startsWith('/')) continue;
      const next = new URL(spec, `https://x${url}`).pathname;
      if (seen.has(next)) continue;
      seen.add(next);
      order.push(next);
      queue.push(next);
    }
  }
  return order;
}

export function renderBlock() {
  const lines = moduleGraph().map((u) => `<link rel="modulepreload" href="${u}">`);
  // contracts/index.js 在浏览器里 fetch 常量表（同源、credentials 默认 same-origin ↔ crossorigin=anonymous）
  lines.push('<link rel="preload" href="/contracts/constants.json" as="fetch" crossorigin="anonymous">');
  return `${BEGIN}\n${lines.join('\n')}\n${END}`;
}

export function isUpToDate() {
  const html = readFileSync(INDEX, 'utf8');
  return html.includes(renderBlock());
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    if (!isUpToDate()) {
      console.error('index.html 的 modulepreload 清单已过期：请运行 node scripts/gen-modulepreload.mjs');
      process.exit(1);
    }
    console.log('modulepreload 清单是最新的');
  } else {
    let html = readFileSync(INDEX, 'utf8');
    const block = renderBlock();
    const a = html.indexOf(BEGIN.slice(0, 30));
    const b = html.indexOf(END);
    if (a >= 0 && b > a) {
      html = html.slice(0, a) + block + html.slice(b + END.length);
    } else {
      html = html.replace('<link rel="stylesheet" href="./style.css">', `<link rel="stylesheet" href="./style.css">\n${block}`);
    }
    writeFileSync(INDEX, html);
    console.log(`已写入 ${moduleGraph().length} 个模块预载`);
  }
}

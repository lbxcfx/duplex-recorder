/**
 * M7 静态文件服务（客户端页面 + 浏览器可加载的源码模块）。
 *
 * 架构 §3 M7：HTTP 路由 + WS 升级 + **静态文件（客户端）**，仅做装配。
 *
 * 安全约束：
 *   - 只允许 GET / HEAD；
 *   - 路径规范化后必须仍位于某个挂载根之内（防 `..` / 编码越界）；
 *   - 拒绝符号链接逃逸（realpath 复核）；
 *   - MIME 白名单之外一律 application/octet-stream（不猜测执行类型）。
 *
 * 浏览器直接加载 src/client 与 contracts 的 ESM 源码（无打包步骤）：
 * 契约单一真相源（方案 §2.1）在浏览器侧同样成立——contracts/index.js
 * 在浏览器环境用 fetch 读取同一份 constants.json。
 */
import { createReadStream } from 'node:fs';
import { stat, realpath } from 'node:fs/promises';
import { resolve, join, extname, sep } from 'node:path';

/** @type {Record<string, string>} */
const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.map': 'application/json; charset=utf-8',
});

/**
 * @typedef {Object} StaticMount
 * @property {string} prefix URL 前缀（'' 表示站点根）
 * @property {string} root  磁盘目录（绝对路径）
 */

export class StaticFileService {
  /**
   * @param {Array<StaticMount>} mounts 按前缀长度降序匹配（长者先）
   */
  constructor(mounts) {
    if (!Array.isArray(mounts) || mounts.length === 0) {
      throw new Error('mounts 不能为空');
    }
    this._mounts = mounts
      .map((m) => ({ prefix: m.prefix.replace(/\/+$/, ''), root: resolve(m.root) }))
      .sort((a, b) => b.prefix.length - a.prefix.length);
  }

  /**
   * 尝试以静态文件响应请求。
   *
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} pathname 已解析的 URL pathname（未解码）
   * @returns {Promise<boolean>} 是否已处理（false = 未命中挂载，交回路由）
   */
  async handle(req, res, pathname) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return false;

    // 解码失败（非法 % 序列）直接拒绝，不做任何文件系统访问
    let decoded;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('路径编码非法');
      return true;
    }
    if (decoded.includes('\0')) {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('路径含非法字符');
      return true;
    }

    for (const mount of this._mounts) {
      if (mount.prefix !== '' && decoded !== mount.prefix
          && !decoded.startsWith(mount.prefix + '/')) continue;

      let rel = mount.prefix === '' ? decoded : decoded.slice(mount.prefix.length);
      if (rel === '' || rel === '/') rel = '/index.html';
      // 规范化 + 越界防护：resolve 后必须仍在 root 内
      const abs = resolve(join(mount.root, rel));
      if (abs !== mount.root && !abs.startsWith(mount.root + sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('路径越界');
        return true;
      }

      let st;
      try {
        st = await stat(abs);
      } catch {
        continue;   // 该挂载下不存在 → 尝试下一挂载 / 交回路由
      }
      if (st.isDirectory()) {
        const idx = join(abs, 'index.html');
        try {
          st = await stat(idx);
        } catch {
          continue;
        }
        return this._send(req, res, idx, st, mount.root);
      }
      if (!st.isFile()) continue;
      return this._send(req, res, abs, st, mount.root);
    }
    return false;
  }

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {string} abs
   * @param {import('node:fs').Stats} st
   * @param {string} root
   */
  async _send(req, res, abs, st, root) {
    // 符号链接逃逸复核：realpath 仍须在 root 内
    try {
      const real = await realpath(abs);
      const realRoot = await realpath(root);
      if (real !== realRoot && !real.startsWith(realRoot + sep)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('路径越界');
        return true;
      }
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('文件不存在');
      return true;
    }

    const type = MIME[extname(abs).toLowerCase()] ?? 'application/octet-stream';
    // 可缓存但每次校验（no-cache + ETag）：文件未变时回 304，手机重复打开页面
    // 不必重新下载全部模块；部署更新后 ETag 变化，立即生效（不会用到旧代码）。
    const etag = `W/"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
    // 文件名带版本号的第三方库（public/vendor/*-x.y.z.*）内容永不变：长期缓存
    const immutable = /[\\/]vendor[\\/][^\\/]+-\d+\.\d+\.\d+[^\\/]*$/.test(abs);
    const cacheControl = immutable ? 'public, max-age=31536000, immutable' : 'private, no-cache';
    const inm = req.headers['if-none-match'];
    if (inm && inm.split(/\s*,\s*/).includes(etag)) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cacheControl });
      res.end();
      return true;
    }
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': st.size,
      // private：不让 Cloudflare 把浏览器缓存改写成 4 小时（否则发布后用户拿到旧代码）
      'Cache-Control': cacheControl,
      ETag: etag,
    });
    if (req.method === 'HEAD') {
      res.end();
      return true;
    }
    await new Promise((resolvePromise) => {
      const stream = createReadStream(abs);
      stream.on('error', () => {
        res.destroy();
        resolvePromise();
      });
      stream.on('end', resolvePromise);
      stream.pipe(res);
    });
    return true;
  }
}
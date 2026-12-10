/**
 * 极简路由：按方法 + 路径模板匹配，区分 404（路径不存在）与 405（方法不允许）。
 *
 * 不引入第三方框架——本项目服务端保持零依赖（架构 §1.2「无构建步骤」）。
 */

/** @typedef {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, params: Record<string,string>, ctx: any) => Promise<void>|void} RouteHandler */

export class Router {
  constructor() {
    /** @type {Array<{method: string, pattern: string, segs: string[], handler: RouteHandler}>} */
    this._routes = [];
  }

  /**
   * @param {string} method
   * @param {string} pattern 形如 `/api/upload/:sessionId/:speakerId/status`
   * @param {RouteHandler} handler
   */
  add(method, pattern, handler) {
    this._routes.push({
      method: method.toUpperCase(),
      pattern,
      segs: pattern.split('/').filter(Boolean),
      handler,
    });
    return this;
  }

  /**
   * @param {string} method
   * @param {string} pathname
   * @returns {{route: any, params: Record<string,string>}|{notFound: true}|{methodNotAllowed: true, allow: string[]}}
   */
  match(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    /** @type {string[]} */
    const allow = [];

    for (const r of this._routes) {
      if (r.segs.length !== parts.length) continue;
      /** @type {Record<string,string>} */
      const params = {};
      let ok = true;
      for (let i = 0; i < r.segs.length; i += 1) {
        const s = r.segs[i];
        if (s.startsWith(':')) {
          try {
            params[s.slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            ok = false;      // 非法百分号编码 → 视为不匹配，交由 404 处理
            break;
          }
        } else if (s !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (!ok) continue;
      if (r.method === method.toUpperCase()) return { route: r, params };
      if (!allow.includes(r.method)) allow.push(r.method);
    }

    if (allow.length > 0) return { methodNotAllowed: true, allow: allow.sort() };
    return { notFound: true };
  }
}

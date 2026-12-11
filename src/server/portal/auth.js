/**
 * 门户账号服务：注册 / 登录 / 令牌。
 *
 * 门户外壳（对标腾讯会议客户端的账号层），不触碰录制契约：
 *   - 登录标识三选一：用户名 / 手机号 / 邮箱（注册时至少提供其一）；
 *   - 密码 scrypt 加盐哈希（node:crypto，零依赖原则不变）；
 *   - 令牌为随机 32 字节 hex，服务端内存 + WAL 持久化，重启后仍有效；
 *   - 账号数据（手机号/邮箱/姓名）仅存在于门户层，**禁止**进入 manifest /
 *     speaker meta / 交付物（方案 §5.1 L-d / §6.3 隐私红线的延伸）。
 *
 * 所有阈值取自 contracts PORTAL 组（方案 §2.1 单一真相源）。
 */
import {
  randomBytes, scrypt, scryptSync, timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { PORTAL } from '../../../contracts/index.js';
import { HttpError } from '../common/input.js';

/** 用户名：字母数字下划线连字符，2–32 字符。 */
const USERNAME_RE = /^[A-Za-z0-9_-]{2,32}$/;
/** 中国大陆手机号（11 位，1 开头）。 */
const PHONE_RE = /^1\d{10}$/;
/** 邮箱：宽松但实用的形态校验（不做 RFC 全量）。 */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/**
 * scrypt 参数（OWASP 建议量级）。单次约 75ms CPU：HTTP 路由一律走异步版本
 * （libuv 线程池），否则开会高峰批量登录会阻塞事件循环，卡住所有人的实时语音与上传。
 */
const SCRYPT = Object.freeze({ N: 16384, r: 8, p: 1, keylen: 32 });
const scryptAsync = promisify(scrypt);

/** 登录失败节流：同一账号标识在窗口内失败达到上限即锁定一段时间（防暴力破解 / 防 CPU 耗尽）。 */
export const LOGIN_THROTTLE = Object.freeze({ MAX_FAILURES: 5, WINDOW_MS: 15 * 60_000, LOCK_MS: 15 * 60_000 });

/** 未知账号也跑一次等价哈希，避免通过响应耗时探测账号是否存在 */
const DUMMY_STORED = { salt: '00'.repeat(16), hash: '00'.repeat(SCRYPT.keylen) };

/**
 * 判断登录标识的形态。
 * @param {string} identifier
 * @returns {'username'|'phone'|'email'|null}
 */
export function identifierType(identifier) {
  if (typeof identifier !== 'string') return null;
  const s = identifier.trim();
  if (PHONE_RE.test(s)) return 'phone';
  if (EMAIL_RE.test(s)) return 'email';
  if (USERNAME_RE.test(s)) return 'username';
  return null;
}

/**
 * @param {string} password
 * @returns {{salt: string, hash: string}} hex
 */
export function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = scryptSync(password, salt, SCRYPT.keylen, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  });
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

/**
 * @param {string} password
 * @param {{salt: string, hash: string}} stored
 * @returns {boolean}
 */
export function verifyPassword(password, stored) {
  const expected = Buffer.from(stored.hash, 'hex');
  const actual = scryptSync(password, Buffer.from(stored.salt, 'hex'), expected.length, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  });
  return timingSafeEqual(expected, actual);
}

/** @param {string} password @returns {Promise<{salt: string, hash: string}>} */
export async function hashPasswordAsync(password) {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return { salt: salt.toString('hex'), hash: hash.toString('hex') };
}

/** @param {string} password @param {{salt: string, hash: string}} stored @returns {Promise<boolean>} */
export async function verifyPasswordAsync(password, stored) {
  const expected = Buffer.from(stored.hash, 'hex');
  const actual = await scryptAsync(password, Buffer.from(stored.salt, 'hex'), expected.length, {
    N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p,
  });
  return timingSafeEqual(expected, actual);
}

/**
 * 校验注册入参并归一化。抛 HttpError(400)。
 * @param {object} input {username?, phone?, email?, password, displayName, gender, ageGroup, language, environment}
 * @returns {object} 归一化后的账号字段（不含密码明文）
 */
export function validateRegistration(input) {
  if (input == null || typeof input !== 'object') {
    throw new HttpError(400, '注册请求体必须是对象');
  }
  const out = {
    username: null, phone: null, email: null,
    displayName: '', password: '',
    gender: input.gender, ageGroup: input.ageGroup,
    language: input.language, environment: input.environment,
  };
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  const phone = typeof input.phone === 'string' ? input.phone.trim() : '';
  const email = typeof input.email === 'string' ? input.email.trim().toLowerCase() : '';
  if (!username && !phone && !email) {
    throw new HttpError(400, '用户名 / 手机号 / 邮箱至少填写一项');
  }
  if (username) {
    if (!USERNAME_RE.test(username)) {
      throw new HttpError(400, '用户名须为 2–32 位字母/数字/下划线/连字符');
    }
    out.username = username;
  }
  if (phone) {
    if (!PHONE_RE.test(phone)) throw new HttpError(400, '手机号须为 11 位大陆手机号');
    out.phone = phone;
  }
  if (email) {
    if (!EMAIL_RE.test(email) || email.length > 128) {
      throw new HttpError(400, '邮箱格式不正确');
    }
    out.email = email;
  }
  if (typeof input.password !== 'string'
      || input.password.length < PORTAL.PASSWORD_MIN_LEN
      || input.password.length > PORTAL.PASSWORD_MAX_LEN) {
    throw new HttpError(400,
      `密码长度须为 ${PORTAL.PASSWORD_MIN_LEN}–${PORTAL.PASSWORD_MAX_LEN} 位`);
  }
  out.password = input.password;
  const name = typeof input.displayName === 'string' ? input.displayName.trim() : '';
  if (!name || name.length > PORTAL.DISPLAY_NAME_MAX_LEN) {
    throw new HttpError(400,
      `姓名不能为空且不超过 ${PORTAL.DISPLAY_NAME_MAX_LEN} 字符`);
  }
  out.displayName = name;
  return out;
}

/**
 * 账号存储 + 会话令牌。
 *
 * 持久化：调用方注入 onChange（预写日志），任何变更（注册/登录发令牌/登出）
 * 后触发；exportState()/importState() 与 sessions WAL 同款 tmp+rename 由调用方实现。
 */
export class AuthService {
  /**
   * @param {Object} [opts]
   * @param {() => void} [opts.onChange] 状态变更回调（WAL 落盘）
   * @param {() => number} [opts.now] 墙钟毫秒（令牌过期用；账号层无单调钟需求）
   */
  constructor({ onChange = () => {}, now = () => Date.now() } = {}) {
    this._onChange = onChange;
    this._now = now;
    /** @type {Map<string, object>} userId → 账号 */
    this._users = new Map();
    /** @type {Map<string, string>} 唯一索引：`username:x` / `phone:x` / `email:x` → userId */
    this._index = new Map();
    /** @type {Map<string, {userId: string, expiresAt: number}>} token → 会话 */
    this._tokens = new Map();
    this._seq = 0;
    /** @type {Map<string, {count: number, firstAt: number, lockedUntil: number}>} 登录失败计数 */
    this._failures = new Map();
  }

  /** @param {string} key */
  _assertNotLocked(key) {
    const f = this._failures.get(key);
    if (f && f.lockedUntil > this._now()) {
      const min = Math.ceil((f.lockedUntil - this._now()) / 60_000);
      throw new HttpError(429, `登录失败次数过多，请 ${min} 分钟后再试`);
    }
  }

  /** @param {string} key */
  _recordFailure(key) {
    const now = this._now();
    let f = this._failures.get(key);
    if (!f || now - f.firstAt > LOGIN_THROTTLE.WINDOW_MS) f = { count: 0, firstAt: now, lockedUntil: 0 };
    f.count += 1;
    if (f.count >= LOGIN_THROTTLE.MAX_FAILURES) f.lockedUntil = now + LOGIN_THROTTLE.LOCK_MS;
    this._failures.set(key, f);
    // 防止失败计数表被大量随机标识撑大
    if (this._failures.size > 10_000) {
      for (const [k, v] of this._failures) {
        if (now - v.firstAt > LOGIN_THROTTLE.WINDOW_MS && v.lockedUntil <= now) this._failures.delete(k);
      }
    }
  }

  /**
   * 为已验证身份的用户签发令牌。
   * @param {string} userId
   * @returns {{token: string, user: object}}
   */
  issueToken(userId) {
    const user = this._users.get(userId);
    if (!user) throw new HttpError(404, '账号不存在');
    this._gcTokens();
    const token = randomBytes(32).toString('hex');
    this._tokens.set(token, {
      userId,
      expiresAt: this._now() + PORTAL.TOKEN_TTL_HOURS * 3_600_000,
    });
    this._onChange();
    return { token, user: this.publicProfile(user) };
  }

  /**
   * 异步注册（HTTP 路由使用）：密码哈希在线程池计算，不阻塞事件循环。
   * @param {object} input
   * @returns {Promise<object>} 公开账号信息
   */
  async registerAsync(input) {
    const v = validateRegistration(input);
    const assertFree = () => {
      for (const [type, value] of [['username', v.username], ['phone', v.phone], ['email', v.email]]) {
        if (value && this._index.has(`${type}:${value.toLowerCase()}`)) {
          throw new HttpError(409, `该${{ username: '用户名', phone: '手机号', email: '邮箱' }[type]}已被注册`);
        }
      }
    };
    assertFree();
    const { salt, hash } = await hashPasswordAsync(v.password);
    assertFree();   // 哈希期间可能有并发注册抢占同一标识
    return this._insertUser(v, salt, hash);
  }

  /**
   * 异步登录（HTTP 路由使用）：失败节流 + 线程池哈希 + 统一耗时。
   * @param {string} identifier
   * @param {string} password
   * @returns {Promise<{token: string, user: object}>}
   */
  async loginAsync(identifier, password) {
    const type = identifierType(identifier);
    if (!type || typeof password !== 'string' || password.length === 0) {
      throw new HttpError(400, '请输入用户名/手机号/邮箱和密码');
    }
    const key = `${type}:${identifier.trim().toLowerCase()}`;
    this._assertNotLocked(key);
    const userId = this._index.get(key);
    const user = userId ? this._users.get(userId) : null;
    const ok = await verifyPasswordAsync(password, user ?? DUMMY_STORED);
    if (!user || !ok) {
      this._recordFailure(key);
      throw new HttpError(401, '账号或密码不正确');
    }
    this._failures.delete(key);
    return this.issueToken(userId);
  }

  _allocUserId() {
    this._seq += 1;
    return `usr_${String(this._seq).padStart(6, '0')}`;
  }

  /**
   * 注册。任一标识重复 → 409。
   * @param {object} input 见 validateRegistration
   * @returns {object} 公开账号信息（不含哈希）
   */
  register(input) {
    const v = validateRegistration(input);
    for (const [type, value] of [['username', v.username], ['phone', v.phone], ['email', v.email]]) {
      if (value && this._index.has(`${type}:${value.toLowerCase()}`)) {
        throw new HttpError(409, `该${{ username: '用户名', phone: '手机号', email: '邮箱' }[type]}已被注册`);
      }
    }
    const { salt, hash } = hashPassword(v.password);
    return this._insertUser(v, salt, hash);
  }

  _insertUser(v, salt, hash) {
    const userId = this._allocUserId();
    const user = {
      userId,
      username: v.username,
      phone: v.phone,
      email: v.email,
      displayName: v.displayName,
      gender: v.gender ?? null,
      ageGroup: v.ageGroup ?? null,
      language: v.language ?? null,
      environment: v.environment ?? null,
      salt, hash,
      createdAt: this._now(),
    };
    this._users.set(userId, user);
    this._reindex(user);
    this._onChange();
    return this.publicProfile(user);
  }

  _reindex(user) {
    if (user.username) this._index.set(`username:${user.username.toLowerCase()}`, user.userId);
    if (user.phone) this._index.set(`phone:${user.phone}`, user.userId);
    if (user.email) this._index.set(`email:${user.email.toLowerCase()}`, user.userId);
  }

  /**
   * 登录：标识（用户名/手机/邮箱任一）+ 密码。
   * @param {string} identifier
   * @param {string} password
   * @returns {{token: string, user: object}}
   */
  login(identifier, password) {
    const type = identifierType(identifier);
    if (!type || typeof password !== 'string' || password.length === 0) {
      throw new HttpError(400, '请输入用户名/手机号/邮箱和密码');
    }
    const key = `${type}:${identifier.trim().toLowerCase()}`;
    const userId = this._index.get(key);
    const user = userId ? this._users.get(userId) : null;
    // 统一错误文案：不泄露"账号是否存在"
    if (!user || !verifyPassword(password, user)) {
      throw new HttpError(401, '账号或密码不正确');
    }
    this._gcTokens();
    const token = randomBytes(32).toString('hex');
    this._tokens.set(token, {
      userId,
      expiresAt: this._now() + PORTAL.TOKEN_TTL_HOURS * 3_600_000,
    });
    this._onChange();
    return { token, user: this.publicProfile(user) };
  }

  /**
   * 令牌 → 账号。无效/过期 → null（由路由层转 401）。
   * @param {string|null|undefined} token
   * @returns {object|null}
   */
  userForToken(token) {
    if (typeof token !== 'string' || token.length === 0) return null;
    const sess = this._tokens.get(token);
    if (!sess) return null;
    if (sess.expiresAt <= this._now()) {
      this._tokens.delete(token);
      return null;
    }
    const user = this._users.get(sess.userId);
    return user ? this.publicProfile(user) : null;
  }

  /**
   * 从请求头提取令牌（Authorization: Bearer xxx 或 X-Auth-Token）。
   * @param {import('node:http').IncomingHttpHeaders} headers
   * @returns {string|null}
   */
  static tokenFromHeaders(headers) {
    const auth = headers.authorization;
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      return auth.slice(7).trim() || null;
    }
    const x = headers['x-auth-token'];
    return typeof x === 'string' && x.length > 0 ? x : null;
  }

  /** @param {string} token */
  logout(token) {
    if (this._tokens.delete(token)) this._onChange();
  }

  _gcTokens() {
    const now = this._now();
    for (const [t, s] of this._tokens) {
      if (s.expiresAt <= now) this._tokens.delete(t);
    }
  }

  /**
   * 公开账号信息。**只输出展示名与标签**，手机号/邮箱不回传列表接口。
   * @param {object} user
   */
  publicProfile(user) {
    return {
      user_id: user.userId,
      username: user.username,
      display_name: user.displayName,
      gender: user.gender,
      age_group: user.ageGroup,
      language: user.language,
      environment: user.environment,
      created_at: user.createdAt,
    };
  }

  /** 完整导出（含哈希与令牌，仅落盘用，绝不经 HTTP 输出）。 */
  exportState() {
    return {
      seq: this._seq,
      users: [...this._users.values()].map((u) => ({ ...u })),
      tokens: [...this._tokens.entries()].map(([token, s]) => ({ token, ...s })),
    };
  }

  /**
   * 恢复。过期令牌直接丢弃。
   * @param {object} state
   * @returns {number} 恢复的账号数
   */
  importState(state) {
    if (!state || !Array.isArray(state.users)) return 0;
    const now = this._now();
    let n = 0;
    for (const u of state.users) {
      if (!u?.userId || this._users.has(u.userId)) continue;
      this._users.set(u.userId, { ...u });
      this._reindex(u);
      n += 1;
    }
    this._seq = Math.max(Number(state.seq) || 0, this._seq);
    for (const t of state.tokens ?? []) {
      if (t?.token && t.expiresAt > now && this._users.has(t.userId)) {
        this._tokens.set(t.token, { userId: t.userId, expiresAt: t.expiresAt });
      }
    }
    return n;
  }
}
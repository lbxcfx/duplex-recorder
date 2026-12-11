/**
 * 入会"尝试"（attempt）身份与本地库命名（纯逻辑，可 Node 单测）。
 *
 * 为什么每次入会都要新 attempt（审查 C2）：
 *   采集原点、segmentId、chunkIndex 都随每次入会从头开始。若刷新/重进沿用同一
 *   speakerId，新分片 key 与旧分片撞车——本地未传的旧块被覆盖、已传的块 md5 不符
 *   被服务端 409 拒绝，整条轨道损坏。每次入会生成新 attempt 后缀，旧 attempt 的
 *   残留数据由启动续传独立收尾，两者永不冲突。
 *
 * 服务端契约（门户鉴权开启时）：
 *   identity  必须以 `u_<user_id>_` 开头；
 *   speakerId 必须以 `spk_<user_id 去掉 usr_>_` 开头；只接受本人上传/写元数据。
 */

export const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 本地分片库名前缀（每个 attempt 一个库） */
export const DB_PREFIX = 'duplex-';
/** 本地库登记表（localStorage key）：databases() 不可用时的枚举兜底 */
export const DB_REGISTRY_KEY = 'duplex.dbs';
/** 元数据快照心跳超过此时长未更新 → 视为无人使用的残留（可续传） */
export const STALE_MS = 20_000;

/**
 * 生成 attempt 后缀：8 位小写十六进制。
 * @param {(n: number) => Uint8Array} [randomBytes]
 * @returns {string}
 */
export function newAttemptId(randomBytes = defaultRandomBytes) {
  return [...randomBytes(4)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function defaultRandomBytes(n) {
  const buf = new Uint8Array(n);
  globalThis.crypto.getRandomValues(buf);
  return buf;
}

/**
 * @param {string} userId 门户 user_id（形如 usr_000001）
 * @param {string} deviceSuffix
 * @param {string} attemptId
 * @returns {{identity: string, speakerId: string}}
 */
export function buildParticipantIds(userId, deviceSuffix, attemptId) {
  const identity = `${identityPrefix(userId)}${deviceSuffix}_${attemptId}`;
  const speakerId = `${speakerPrefix(userId)}${deviceSuffix}_${attemptId}`;
  for (const [name, v] of [['identity', identity], ['speakerId', speakerId]]) {
    if (!ID_RE.test(v)) throw new Error(`${name} 非法（仅字母/数字/_/-，≤64 字符）：${v}`);
  }
  return { identity, speakerId };
}

/** @param {string} userId */
export function identityPrefix(userId) {
  return `u_${userId}_`;
}

/** @param {string} userId */
export function speakerPrefix(userId) {
  return `spk_${String(userId).replace(/^usr_/, '')}_`;
}

/**
 * @param {string} sessionId
 * @param {string} speakerId
 * @returns {string}
 */
export function dbNameFor(sessionId, speakerId) {
  return `${DB_PREFIX}${sessionId}-${speakerId}`;
}

/**
 * 残留快照是否属于该用户（只续传自己的数据：服务端也只接受本人上传）。
 * @param {{speakerId?: string}|null} record
 * @param {string} userId
 */
export function belongsToUser(record, userId) {
  return !!record && typeof record.speakerId === 'string'
    && record.speakerId.startsWith(speakerPrefix(userId));
}

/**
 * 快照是否已"无人维护"（另一个标签页仍在录制时心跳会持续刷新）。
 * @param {{updatedAt?: number}|null} record
 * @param {number} nowMs 墙钟
 * @param {number} [staleMs]
 */
export function isStale(record, nowMs, staleMs = STALE_MS) {
  if (!record || !Number.isFinite(record.updatedAt)) return true;
  return nowMs - record.updatedAt > staleMs;
}

/**
 * 登记表增删（纯函数，返回新数组）。
 * @param {unknown} list
 * @param {string} name
 */
export function registryAdd(list, name) {
  const arr = Array.isArray(list) ? list.filter((x) => typeof x === 'string') : [];
  return arr.includes(name) ? arr : [...arr, name];
}

/** @param {unknown} list @param {string} name */
export function registryRemove(list, name) {
  return (Array.isArray(list) ? list : []).filter((x) => x !== name);
}

/**
 * 合并"登记表 + indexedDB.databases()"得到候选残留库（去重、只取本系统前缀）。
 * @param {string[]} registry
 * @param {Array<{name?: string}>} databases
 * @param {string|null} [exclude] 当前正在使用的库
 * @returns {string[]}
 */
export function leftoverCandidates(registry, databases, exclude = null) {
  const out = new Set();
  for (const n of registry ?? []) if (typeof n === 'string') out.add(n);
  for (const d of databases ?? []) if (typeof d?.name === 'string') out.add(d.name);
  return [...out].filter((n) => n.startsWith(DB_PREFIX) && n !== exclude).sort();
}

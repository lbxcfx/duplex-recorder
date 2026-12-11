/**
 * 账号 ↔ 会中身份的绑定规则（门户启用时强制）。
 *
 *   identity  = u_<user_id>            或 u_<user_id>_<任意后缀>
 *   speakerId = spk_<user_id 去掉 usr_>_<任意后缀>
 *
 * 客户端每次入会使用新的后缀（设备 + 尝试序号），因此同一账号刷新重进
 * 不会与上一次尝试的分片 key 冲突；服务端只校验前缀归属。
 */
import { HttpError } from './input.js';

/** @param {string} userId */
export function identityPrefixOf(userId) {
  return `u_${userId}`;
}

/** @param {string} userId */
export function speakerPrefixOf(userId) {
  return `spk_${String(userId).replace(/^usr_/, '')}_`;
}

/**
 * @param {string} identity
 * @param {string} userId
 * @returns {boolean}
 */
export function isIdentityOwnedBy(identity, userId) {
  const base = identityPrefixOf(userId);
  return identity === base || identity.startsWith(`${base}_`);
}

/**
 * @param {string} speakerId
 * @param {string} userId
 * @returns {boolean}
 */
export function isSpeakerOwnedBy(speakerId, userId) {
  const p = speakerPrefixOf(userId);
  return speakerId.startsWith(p) && speakerId.length > p.length;
}

export function assertIdentityOwnedBy(identity, userId) {
  if (!isIdentityOwnedBy(identity, userId)) {
    throw new HttpError(403, `identity 不属于当前账号：${identity}`);
  }
}

export function assertSpeakerOwnedBy(speakerId, userId) {
  if (!isSpeakerOwnedBy(speakerId, userId)) {
    throw new HttpError(403, `speakerId 不属于当前账号：${speakerId}`);
  }
}

/** @param {string|undefined} addr */
export function isLoopback(addr) {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}

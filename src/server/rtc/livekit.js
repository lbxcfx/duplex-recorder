/**
 * 会中实时收听（WebRTC）：为浏览器签发 LiveKit 访问令牌。
 *
 * 分工（录音契约不变）：
 *   - 录音：本地 48k 分片上传 + WS 上行 16k 参考轨（服务端落盘），与本模块无关；
 *   - 收听：参会人把**克隆**的麦克风轨道发布到 LiveKit SFU（Opus / UDP），
 *     订阅他人音频直接用 <audio> 播放（浏览器原生抖动缓冲、丢包隐藏、回声消除参考）。
 *   - LiveKit 不可用时客户端自动回退到原 WS 下行收听。
 *
 * 令牌是 HS256 JWT（LiveKit 访问令牌格式），只用 Node 内置 crypto，不引入依赖：
 *   iss = API Key，sub = 参会 identity，video 授权限定在本场 sessionId 房间。
 */
import { createHmac, randomBytes } from 'node:crypto';

/** 令牌有效期（秒）：覆盖单场最长时长 + 余量；断线重连时客户端会重新申请 */
export const RTC_TOKEN_TTL_SEC = 6 * 3600;

/** @param {Buffer|string} b */
function b64url(b) {
  return Buffer.from(b).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

/**
 * 签发 LiveKit 访问令牌。
 * @param {Object} o
 * @param {string} o.apiKey
 * @param {string} o.apiSecret
 * @param {string} o.room 房间名（= sessionId）
 * @param {string} o.identity 参会 identity（与录音链路同一身份，便于对应成员卡片）
 * @param {string} [o.name] 会中显示名
 * @param {number} [o.ttlSec]
 * @param {number} [o.nowSec] 测试注入
 * @returns {string}
 */
export function createLiveKitToken({
  apiKey, apiSecret, room, identity, name = '', ttlSec = RTC_TOKEN_TTL_SEC,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  if (!apiKey || !apiSecret) throw new Error('LiveKit API Key/Secret 未配置');
  if (!room || !identity) throw new Error('room / identity 不能为空');
  const header = { alg: 'HS256', typ: 'JWT' };
  const payload = {
    iss: apiKey,
    sub: identity,
    name,
    nbf: nowSec - 10,
    exp: nowSec + ttlSec,
    jti: randomBytes(8).toString('hex'),
    video: {
      room,
      roomJoin: true,
      canPublish: true,
      canSubscribe: true,
      canPublishData: false,
      canPublishSources: ['microphone'],
    },
  };
  const unsigned = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const sig = createHmac('sha256', apiSecret).update(unsigned).digest();
  return `${unsigned}.${b64url(sig)}`;
}

/**
 * 从环境变量读取 LiveKit 配置；三项缺一即视为未启用（客户端走 WS 收听）。
 * @param {Record<string, string|undefined>} env
 * @returns {{url: string, apiKey: string, apiSecret: string}|null}
 */
export function liveKitConfigFromEnv(env) {
  const url = env.LIVEKIT_URL;
  const apiKey = env.LIVEKIT_API_KEY;
  const apiSecret = env.LIVEKIT_API_SECRET;
  if (!url || !apiKey || !apiSecret) return null;
  return { url, apiKey, apiSecret };
}

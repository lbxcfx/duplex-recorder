/**
 * 实时语音下行（"能互相听见"）。
 *
 * 采集契约不受影响：本模块只服务于**监听**。客户端上行即为 16k 媒体帧
 * （方案 v3.1：实时链路 16k 省流量），服务端原样转发给同房间其他真人；
 * 本地分片与交付轨仍是 48k。
 *
 * 下行二进制消息格式（服务端 → 客户端，WS binary）：
 *   [u8 version=1][u8 idLen][idLen 字节 来源 identity（UTF-8）][u32 LE seq][Int16 LE PCM × 320]
 *   PCM = 20ms @16kHz 单声道。
 */

export const DOWNLINK_VERSION = 1;
export const DOWNLINK_RATE = 16000;
export const DOWNLINK_FRAME_SAMPLES = 320;
/** 接收端套接字积压超过该字节数即丢弃下行帧（实时语音宁丢勿延迟） */
export const DOWNLINK_MAX_BUFFERED_BYTES = 64 * 1024;

// 抽取器已移到客户端（实时上行在客户端降到 16k）；此处再导出保持既有引用路径
export { Decimator3 } from '../../client/capture/decimate.js';

/**
 * @param {string} identity
 * @param {number} seq
 * @param {Int16Array} pcm16k
 * @returns {Buffer}
 */
export function encodeDownlink(identity, seq, pcm16k) {
  const id = Buffer.from(identity, 'utf8');
  if (id.length > 255) throw new Error('identity 过长');
  // allocUnsafe 走 Node 8KB 预分配池（<4KB 的小缓冲），每秒数万帧时显著降低 GC 压力；
  // 下面逐字节写满全部内容，不会泄漏旧内存
  const buf = Buffer.allocUnsafe(2 + id.length + 4 + pcm16k.length * 2);
  buf.writeUInt8(DOWNLINK_VERSION, 0);
  buf.writeUInt8(id.length, 1);
  id.copy(buf, 2);
  buf.writeUInt32LE(seq >>> 0, 2 + id.length);
  const off = 2 + id.length + 4;
  for (let i = 0; i < pcm16k.length; i += 1) buf.writeInt16LE(pcm16k[i], off + i * 2);
  return buf;
}

/**
 * @param {Buffer|Uint8Array} payload
 * @returns {{identity: string, seq: number, pcm: Int16Array}}
 */
export function decodeDownlink(payload) {
  const b = Buffer.from(payload.buffer, payload.byteOffset, payload.byteLength);
  if (b.length < 6 || b.readUInt8(0) !== DOWNLINK_VERSION) throw new Error('下行帧版本不符');
  const idLen = b.readUInt8(1);
  const identity = b.toString('utf8', 2, 2 + idLen);
  const seq = b.readUInt32LE(2 + idLen);
  const off = 2 + idLen + 4;
  const n = (b.length - off) / 2;
  const pcm = new Int16Array(n);
  for (let i = 0; i < n; i += 1) pcm[i] = b.readInt16LE(off + i * 2);
  return { identity, seq, pcm };
}

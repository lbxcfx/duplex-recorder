/**
 * 纯 JS MD5（浏览器端无内置 MD5，`crypto.subtle` 也不支持）。
 *
 * 服务端用 `Content-MD5` 校验分片（方案 §2.4），两端必须逐字节一致。
 * 本实现须通过 `tests/unit/test_client.mjs` 中与 Node `crypto` 的逐字节比对。
 */

const S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);

/** K[i] = floor(|sin(i+1)| × 2^32) */
const K = new Uint32Array(64);
for (let i = 0; i < 64; i += 1) {
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
}

/**
 * @param {number} x
 * @param {number} c
 * @returns {number}
 */
function rotl(x, c) {
  return ((x << c) | (x >>> (32 - c))) >>> 0;
}

const HEX = '0123456789abcdef';

/**
 * 计算 MD5（hex，小写）。
 *
 * @param {Uint8Array|Int16Array} input 字节序列；Int16Array 按小端字节序解释
 * @returns {string} 32 位十六进制
 */
export function md5Hex(input) {
  /** @type {Uint8Array} */
  let bytes;
  if (input instanceof Int16Array) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (input instanceof Uint8Array) {
    bytes = input;
  } else {
    throw new TypeError('md5Hex 仅接受 Uint8Array 或 Int16Array');
  }

  const len = bytes.length;
  // 填充：消息 + 0x80 + 0x00… 使长度 ≡ 56 (mod 64)，再接 8 字节小端比特长度
  const padLen = ((56 - ((len + 1) % 64)) + 64) % 64;
  const total = len + 1 + padLen + 8;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;

  const dv = new DataView(buf.buffer);
  // 比特长度 = len × 8，拆成低/高 32 位
  dv.setUint32(total - 8, (len << 3) >>> 0, true);
  dv.setUint32(total - 4, Math.floor(len / 0x20000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i += 1) M[i] = dv.getUint32(off + i * 4, true);

    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;

    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      f = (f + a + K[i] + M[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + rotl(f, S[i])) >>> 0;
    }

    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }

  let out = '';
  for (const v of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i += 1) {
      const byte = (v >>> (i * 8)) & 0xff;
      out += HEX[byte >>> 4] + HEX[byte & 0x0f];
    }
  }
  return out;
}

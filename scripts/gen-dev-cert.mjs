/**
 * 开发用自签 TLS 证书生成（手机浏览器入会必需）。
 *
 * 背景：浏览器只在"安全上下文"（HTTPS 或 localhost）下暴露
 * getUserMedia / AudioWorklet。手机通过局域网 IP 访问 http://<ip>:8080
 * 属非安全上下文，麦克风 API 直接不存在 → 必须提供 HTTPS 入口。
 *
 * 本脚本用系统 openssl 生成 ECDSA P-256 自签证书，SAN 覆盖：
 *   localhost / 127.0.0.1 / ::1 / 本机全部非回环 IPv4（换网后重跑即可）。
 * 产物：data/certs/dev-cert.pem + dev-key.pem（git 忽略；仅局域网开发用，
 * 手机首次访问需手动信任一次；生产环境应换正式证书或可信 CA 签发）。
 *
 * 用法：node scripts/gen-dev-cert.mjs
 */
import { execFileSync } from 'node:child_process';
import { networkInterfaces } from 'node:os';
import { mkdirSync, existsSync, readFileSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CERT_DIR = resolve(process.env.CERT_DIR ?? join(PROJECT_ROOT, 'data', 'certs'));
const CERT_PATH = join(CERT_DIR, 'dev-cert.pem');
const KEY_PATH = join(CERT_DIR, 'dev-key.pem');

/** 本机全部非回环 IPv4（局域网地址；换 Wi-Fi 后需重跑本脚本刷新 SAN）。 */
export function localIPv4s() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === 'IPv4' && !ni.internal) out.push(ni.address);
    }
  }
  return [...new Set(out)];
}

/**
 * 证书 SAN 是否已覆盖全部当前局域网 IP（避免每次启动都重签）。
 * @param {string[]} ips
 * @returns {boolean}
 */
export function certCovers(ips) {
  if (!existsSync(CERT_PATH) || !existsSync(KEY_PATH)) return false;
  try {
    const text = execFileSync('openssl', ['x509', '-in', CERT_PATH, '-noout', '-text'], { encoding: 'utf8' });
    return ips.every((ip) => text.includes(`IP Address:${ip}`));
  } catch {
    return false;
  }
}

/**
 * 生成（或复用）开发证书。openssl 不可用时返回 null，由调用方降级为仅 HTTP。
 * @returns {{cert: string, key: string}|null} PEM 内容
 */
export function ensureDevCert({ force = false } = {}) {
  const ips = localIPv4s();
  if (!force && certCovers(ips)) {
    return { cert: readFileSync(CERT_PATH, 'utf8'), key: readFileSync(KEY_PATH, 'utf8') };
  }
  const san = ['DNS:localhost', 'IP:127.0.0.1', 'IP:::1', ...ips.map((ip) => `IP:${ip}`)].join(',');
  mkdirSync(CERT_DIR, { recursive: true });
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256',
    '-keyout', KEY_PATH, '-out', CERT_PATH,
    '-days', '825', '-nodes',
    '-subj', '/CN=duplex-recorder-dev',
    '-addext', `subjectAltName=${san}`,
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=digitalSignature,keyEncipherment',
    '-addext', 'extendedKeyUsage=serverAuth',
  ], { stdio: 'pipe' });
  return { cert: readFileSync(CERT_PATH, 'utf8'), key: readFileSync(KEY_PATH, 'utf8') };
}

// 直接执行时生成并打印结果
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    ensureDevCert({ force: process.argv.includes('--force') });
    console.log(`[gen-dev-cert] 证书就绪：${CERT_PATH}`);
    console.log(`[gen-dev-cert] SAN 覆盖：localhost, 127.0.0.1, ::1, ${localIPv4s().join(', ') || '(无局域网 IP)'}`);
  } catch (e) {
    console.error(`[gen-dev-cert] 生成失败（openssl 不可用？）：${e.message}`);
    process.exit(1);
  }
}
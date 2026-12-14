/**
 * 会议数据采集授权协议（consent）。
 *
 * 规则（需求方 2026-12-14 确认）：
 *   - **每场会议每位参会人签一份**；会议进入 CLOSING/UPLOADING/CLOSED 后方可签署；
 *   - 个人信息（姓名/身份证号/联系电话/常住地址）**全部手动填写**，不从账号带出；
 *   - 手写签名**必须在手机上完成**（触屏设备）；桌面端可由 CONSENT.ALLOW_DESKTOP_SIGN 放开，
 *     服务端只记录客户端申报的 sign_device，复核在运营侧；
 *   - 文本二选一：中国大陆 → 中文版，其他 → 英文版（客户端探测 + 服务端记录）；
 *   - 签署即合成 PDF（个人信息 + 签名图 + 日期填入法务模板固定位置），
 *     连同 SHA-256 存证；重复签署 → 409。
 *
 * 存储（与录音数据物理隔离，不进 delivery / 数据集归档前缀）：
 *   <root>/<sessionId>/<userId>.json      签署记录（含字段原文、存证哈希、IP/UA/时间）
 *   <root>/<sessionId>/<userId>.pdf       合成协议
 *   <root>/<sessionId>/<userId>.sign.png  签名图原件
 * 权限：目录 0700（部署文档要求属主即服务账号）。
 *
 * 文本模板：deploy/consent-docs.json（scripts/extract_consent_docs.py 从法务 docx 逐字提取，
 * docx 与生成的 JSON 均不入库——公开仓库禁止放法律文件原件）。模板缺失时功能整体禁用。
 */
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, readdirSync, statSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { CONSENT } from '../../../contracts/index.js';
import { HttpError } from '../common/input.js';

/** PDF 下载 404 文案：以常量导出，避免进入界面主键清单（授权流程仅中/英，见 consent-strings.js） */
export const CONSENT_ERR_NOT_FOUND = '授权协议不存在';
export const CONSENT_ERR_NO_TEMPLATE = '授权协议模板未安装，暂不可签署';

const ID_RE = /^[A-Za-z0-9_\-]{1,64}$/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** 可签署的会议状态：录制结束（含收尾/上传中）之后 */
const SIGNABLE_STATES = new Set(['CLOSING', 'UPLOADING', 'CLOSED']);

/**
 * 中国大陆 18 位身份证号校验（GB 11643）：前 17 位数字 + 校验位。
 * @param {string} s
 * @returns {boolean}
 */
export function isValidCnIdNo(s) {
  if (!/^\d{17}[\dXx]$/.test(s)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const checkMap = '10X98765432';
  let sum = 0;
  for (let i = 0; i < 17; i += 1) sum += Number(s[i]) * weights[i];
  return checkMap[sum % 11] === s[17].toUpperCase();
}

/**
 * 校验并归一化个人信息字段（全部手动填写）。抛 HttpError(400)。
 * @param {'zh'|'en'} lang 协议文本版本（决定身份证号校验严格度）
 * @param {object} fields
 * @returns {{name:string, id_no:string, phone:string, address:string}}
 */
export function validateConsentFields(lang, fields) {
  if (fields == null || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new HttpError(400, 'fields 必须是对象');
  }
  const str = (k, max, min = 1) => {
    const v = typeof fields[k] === 'string' ? fields[k].trim() : '';
    if (!v) throw new HttpError(400, `${k} 必填`);
    if (v.length < min || v.length > max) {
      throw new HttpError(400, `${k} 长度须为 ${min}–${max} 字符`);
    }
    return v;
  };
  const name = str('name', CONSENT.NAME_MAX_LEN, 2);
  const idNo = str('id_no', CONSENT.ID_NO_MAX_LEN, 2);
  if (lang === 'zh' && !isValidCnIdNo(idNo)) {
    throw new HttpError(400, '身份证号格式不正确（须为 18 位大陆身份证号）');
  }
  if (lang !== 'zh' && !/^[\x20-\x7e]{2,32}$/.test(idNo)) {
    throw new HttpError(400, 'ID No. 须为 2–32 位可打印字符');
  }
  const phone = str('phone', CONSENT.PHONE_MAX_LEN);
  if (!/^\+?[0-9][0-9 \-]{3,19}$/.test(phone)) {
    throw new HttpError(400, '联系电话格式不正确');
  }
  const address = str('address', CONSENT.ADDR_MAX_LEN, CONSENT.ADDR_MIN_LEN);
  return { name, id_no: idNo, phone, address };
}

/**
 * 校验签名图（PNG，≤ CONSENT.MAX_SIGNATURE_BYTES）。返回 Buffer。抛 HttpError(400)。
 * @param {string} b64 base64（可带 data:image/png;base64, 前缀）
 */
export function decodeSignaturePng(b64) {
  if (typeof b64 !== 'string' || !b64) throw new HttpError(400, 'signature_png 必填');
  const raw = b64.startsWith('data:') ? b64.slice(b64.indexOf(',') + 1) : b64;
  let buf;
  try { buf = Buffer.from(raw, 'base64'); } catch { throw new HttpError(400, 'signature_png 不是合法 base64'); }
  if (!buf.length || buf.length > CONSENT.MAX_SIGNATURE_BYTES) {
    throw new HttpError(400, `签名图须为 1–${CONSENT.MAX_SIGNATURE_BYTES} 字节`);
  }
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) throw new HttpError(400, '签名图须为 PNG');
  // 粗查非全空画布：PNG 至少要有 IHDR 声明尺寸
  const w = buf.readUInt32BE(16); const h = buf.readUInt32BE(20);
  if (!(w >= 40 && w <= 4000 && h >= 40 && h <= 4000)) {
    throw new HttpError(400, `签名图尺寸异常：${w}x${h}`);
  }
  return buf;
}

/**
 * 从法务 docx 提取出的模板 JSON（结构见 scripts/extract_consent_docs.py 头注）。
 * @param {string} path
 * @returns {{zh: object, en: object}|null} 文件不存在 → null（功能禁用）
 */
export function loadConsentDocs(path) {
  try {
    const docs = JSON.parse(readFileSync(path, 'utf8'));
    if (!docs?.zh?.clauses?.length || !docs?.en?.clauses?.length) return null;
    return docs;
  } catch {
    return null;
  }
}

/** 默认渲染器：调 .venv 的 python 执行 scripts/render_consent.py */
export function createPythonRenderer({ pythonBin, scriptPath }) {
  return ({ specPath }) => new Promise((resolve, reject) => {
    const p = spawn(pythonBin, [scriptPath, '--spec', specPath], { stdio: ['ignore', 'ignore', 'pipe'] });
    let err = '';
    p.stderr.on('data', (d) => { err += d; if (err.length > 8000) err = err.slice(-8000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`render_consent.py 退出码 ${code}：${err}`))));
  });
}

export class ConsentService {
  /**
   * @param {Object} deps
   * @param {string} deps.root 存储根目录（与录音数据隔离）
   * @param {import('../orchestrator/session.js').SessionOrchestrator} deps.orchestrator
   * @param {{zh:object,en:object}|null} deps.docs 协议模板文本
   * @param {string} deps.partyB 乙方（采集方）名称
   * @param {(spec:{specPath:string}) => Promise<void>} [deps.renderer] PDF 渲染（注入以便测试）
   * @param {() => number} [deps.now] 墙钟毫秒
   * @param {() => string} [deps.newId] 存证编号生成
   */
  constructor({ root, orchestrator, docs, partyB = '', partyBEn = '', renderer = null, now = () => Date.now(), newId = null }) {
    this._root = root;
    this._orchestrator = orchestrator;
    this._docs = docs;
    this._partyB = partyB;
    this._partyBEn = partyBEn || partyB;
    this._renderer = renderer;
    this._now = now;
    this._newId = newId ?? (() => `csn_${randomUUID().slice(0, 8)}`);
    /** @type {Map<string, object>} `${sessionId}|${userId}` → 记录 */
    this._byKey = new Map();
    this._loadExisting();
  }

  /** 模板与渲染器就绪才能开通签署 */
  get ready() {
    return Boolean(this._docs && this._renderer);
  }

  get docs() { return this._docs; }

  get partyB() { return this._partyB; }

  /** 乙方名称随协议文本语言：中文版用注册全称，英文版用英文名 */
  partyBFor(lang) { return lang === 'en' ? this._partyBEn : this._partyB; }

  /** 会议是否已对该用户开放签署（供 /api/meetings 徽标） */
  eligibility(sessionId, userId) {
    if (!this.ready) return { can_sign: false, reason: 'unavailable' };
    const key = `${sessionId}|${userId}`;
    if (this._byKey.has(key)) return { can_sign: false, reason: 'signed' };
    if (!this._orchestrator.has(sessionId)) return { can_sign: false, reason: 'no_session' };
    const s = this._orchestrator.get(sessionId);
    if (!SIGNABLE_STATES.has(s.state)) return { can_sign: false, reason: 'not_ended' };
    const base = `u_${userId}`;
    const joined = [...s.participants.values()].some(
      (p) => p.kind === 'standard' && (p.identity === base || p.identity.startsWith(`${base}_`)),
    );
    return joined ? { can_sign: true, reason: null } : { can_sign: false, reason: 'not_joined' };
  }

  /** 本人全部签署记录（摘要，不含身份证号/住址明文） */
  listForUser(userId) {
    const out = [];
    for (const [key, r] of this._byKey) {
      if (!key.endsWith(`|${userId}`)) continue;
      out.push({
        session_id: r.session_id, consent_id: r.consent_id, doc_lang: r.doc_lang,
        doc_version: r.doc_version, signed_at_ms: r.signed_at_ms,
      });
    }
    return out;
  }

  /** 启动扫描既有记录（目录即数据库；单场目录损坏不阻断其他会议） */
  _loadExisting() {
    let sessions;
    try { sessions = readdirSync(this._root); } catch { return; }
    for (const sid of sessions) {
      if (!ID_RE.test(sid) || !statSync(join(this._root, sid)).isDirectory()) continue;
      let files;
      try { files = readdirSync(join(this._root, sid)); } catch { continue; }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        try {
          const r = JSON.parse(readFileSync(join(this._root, sid, f), 'utf8'));
          if (r?.session_id && r?.user_id) this._byKey.set(`${r.session_id}|${r.user_id}`, r);
        } catch { /* 半截文件忽略：重签即可恢复 */ }
      }
    }
  }

  /**
   * 签署：校验 → 落签名图 → 渲染 PDF → 落记录（原子写）。
   * @param {object} input
   * @param {string} input.userId
   * @param {string} input.sessionId
   * @param {'zh'|'en'} input.docLang
   * @param {object} input.fields 姓名/身份证号/电话/住址
   * @param {string} input.signaturePng base64 PNG
   * @param {boolean} input.agreed 已阅读全文并同意
   * @param {boolean} input.adult 已确认年满 18 周岁
   * @param {string} [input.signDevice] 客户端申报的签署设备（touch/desktop）
   * @param {string|null} [input.ip]
   * @param {string} [input.userAgent]
   * @returns {Promise<object>} 记录摘要
   */
  async sign(input) {
    if (!this.ready) throw new HttpError(503, CONSENT_ERR_NO_TEMPLATE);
    const sessionId = String(input.sessionId ?? '');
    if (!ID_RE.test(sessionId)) throw new HttpError(400, 'session_id 非法');
    const userId = String(input.userId ?? '');
    if (!ID_RE.test(userId)) throw new HttpError(400, 'user_id 非法');
    const lang = input.docLang === 'zh' ? 'zh' : input.docLang === 'en' ? 'en' : null;
    if (!lang) throw new HttpError(400, 'doc_lang 必须为 zh | en');
    if (input.agreed !== true) throw new HttpError(400, '须勾选"已阅读并同意"');
    if (input.adult !== true) throw new HttpError(400, '未满 18 周岁须由监护人线下签署，请联络采集方');
    const el = this.eligibility(sessionId, userId);
    if (!el.can_sign) {
      const msg = {
        signed: '该会议你已授权，请勿重复签署',
        not_ended: '会议尚未结束，结束后方可签署授权',
        not_joined: '你没有参加过该会议，无法签署',
        no_session: '会议不存在或已清理',
        unavailable: '授权协议模板未安装，暂不可签署',
      }[el.reason] ?? '当前不可签署';
      throw new HttpError(el.reason === 'signed' ? 409 : 403, msg);
    }
    const fields = validateConsentFields(lang, input.fields);
    const png = decodeSignaturePng(input.signaturePng);
    const signDevice = input.signDevice === 'desktop' ? 'desktop' : 'touch';
    if (signDevice === 'desktop' && !CONSENT.ALLOW_DESKTOP_SIGN) {
      throw new HttpError(400, '签名须在手机上完成，请用手机打开本站签署');
    }

    const dir = join(this._root, sessionId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const base = join(dir, userId);
    const pngPath = `${base}.sign.png`;
    const pdfPath = `${base}.pdf`;
    writeFileSync(pngPath, png);

    const signedAtMs = this._now();
    const consentId = this._newId();
    const specPath = `${base}.spec.json`;
    writeFileSync(specPath, JSON.stringify({
      consent_id: consentId,
      doc_lang: lang,
      doc_version: CONSENT.DOC_VERSION,
      party_b: this.partyBFor(lang),
      fields,
      signed_at_ms: signedAtMs,
      signature_png: pngPath,
      out_pdf: pdfPath,
    }), 'utf8');
    try {
      await this._renderer({ specPath });
    } catch (e) {
      throw new HttpError(500, `协议合成失败，请稍后重试：${e.message}`);
    } finally {
      try { rmSync(specPath, { force: true }); } catch { /* 尽力 */ }
    }
    if (!existsSync(pdfPath)) throw new HttpError(500, '协议合成失败：未产出 PDF');

    const pdf = readFileSync(pdfPath);
    const record = {
      consent_id: consentId,
      session_id: sessionId,
      user_id: userId,
      doc_lang: lang,
      doc_version: CONSENT.DOC_VERSION,
      party_b: this.partyBFor(lang),
      fields,
      signed_at_ms: signedAtMs,
      sign_device: signDevice,
      ip: input.ip ?? null,
      user_agent: typeof input.userAgent === 'string' ? input.userAgent.slice(0, 256) : '',
      pdf_sha256: createHash('sha256').update(pdf).digest('hex'),
      pdf_bytes: pdf.length,
      png_sha256: createHash('sha256').update(png).digest('hex'),
      png_bytes: png.length,
    };
    const jsonPath = `${base}.json`;
    const tmp = `${jsonPath}.tmp`;
    writeFileSync(tmp, JSON.stringify(record, null, 1), { mode: 0o600 });
    renameSync(tmp, jsonPath);
    this._byKey.set(`${sessionId}|${userId}`, record);
    return record;
  }

  /**
   * 取协议 PDF 字节（仅本人或运维）。
   * @returns {Buffer|null}
   */
  getPdf(sessionId, userId, requesterUserId, isAdmin) {
    if (!ID_RE.test(sessionId) || !ID_RE.test(userId)) return null;
    if (!isAdmin && requesterUserId !== userId) return null;
    const r = this._byKey.get(`${sessionId}|${userId}`);
    if (!r) return null;
    try { return readFileSync(join(this._root, sessionId, `${userId}.pdf`)); } catch { return null; }
  }

  /** 运维：全量记录（含字段原文，接口受 X-Admin-Token 保护） */
  listAll() {
    return [...this._byKey.values()].sort((a, b) => b.signed_at_ms - a.signed_at_ms);
  }
}

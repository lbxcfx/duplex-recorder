/**
 * M7 HTTP 服务装配。
 *
 * 架构 §3 M7：HTTP 路由（上传 / manifest / 会话生命周期 / 健康）+ WS 升级钩子。
 * **本层只做装配，不含业务逻辑**：所有规则都在 M1–M4 内，这里只负责
 * 解析请求 → 调用模块 → 映射状态码。
 *
 * 契约（方案 §2.4）：
 *   PUT /api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex
 *     → 201 首次 / 200 幂等重放 / 409 同 key 异 md5 / 400 头缺失或长度不符 / 413 超块上限
 *   GET /api/upload/:sessionId/:speakerId/status → 断点续传
 */
import { createServer } from 'node:http';
import { createServer as createTlsServer } from 'node:https';
import { SESSION, CONSENT, assertConstantsConsistent } from '../../../contracts/index.js';
import { SessionStateError, State } from '../orchestrator/session.js';
import { ChunkUploadError } from '../upload/chunks.js';
import {
  ManifestBuilder, ManifestInvariantError, hasOpenedMic, resolveMetasForTimeout,
} from '../manifest/builder.js';
import {
  HttpError, MAX_CHUNK_BODY_BYTES, readBody, readJsonBody,
  requireId, requireStr, requirePathInt, requireIntHeader, requireMd5Header,
  sendJson, sendError,
} from './http.js';
import { Router } from './router.js';
import { SpeakerMetaStore } from './speaker-meta.js';
import { CONSENT_ERR_NOT_FOUND, CONSENT_ERR_NO_TEMPLATE } from '../portal/consent.js';
import { DistributionReport } from '../report/distribution.js';
import { AuthService } from '../portal/auth.js';
import { createLiveKitToken } from '../rtc/livekit.js';
import {
  assertIdentityOwnedBy, assertSpeakerOwnedBy, isLoopback,
} from '../common/identity.js';

const END_REASONS = new Set(['manual', 'all-left', 'timeout']);
const CLOSE_REASONS = new Set(['all-chunks-confirmed', 'timeout']);
const KINDS = new Set(['standard', 'recorder']);

/**
 * @param {import('../orchestrator/session.js').Session} s
 * @returns {object}
 */
function snapshot(s) {
  const floor = typeof s.onlineFloorStats === 'function'
    ? s.onlineFloorStats()
    : { totalMs: 0, maxStreakMs: 0 };
  return {
    session_id: s.sessionId,
    topic: s.topic,
    topic_prompt: s.topicPrompt,
    ai_topic_cards: s.aiTopicCards,
    language: s.language,
    record_time: s.recordTime,
    state: s.state,
    t0_mono_ms: s.t0MonoMs,
    t_end_mono_ms: s.tEndMonoMs,
    duration_ms: s.durationMs,
    target_samples: s.targetSamples,
    close_reason: s.closeReason,
    online_speaker_count: s.onlineSpeakerCount,
    /** §3.4.3 ⑥：录制期在线真人跌破 2 人的时长（连续值为判据，累计值仅诊断） */
    below_floor_ms: floor.totalMs,
    below_floor_max_streak_ms: floor.maxStreakMs,
    participants: [...s.participants.values()].map((p) => ({
      identity: p.identity,
      kind: p.kind,
      joined_at_mono_ms: p.joinedAtMonoMs,
      left_at_mono_ms: p.leftAtMonoMs,
      // 门户入会时登记的展示名（仅会中界面用；不进 manifest / 交付物）
      display_name: typeof p.meta?.displayName === 'string' ? p.meta.displayName : null,
      speaker_id: typeof p.meta?.speakerId === 'string' ? p.meta.speakerId : null,
    })),
    transitions: s.transitions,
  };
}

/**
 * 把模块异常映射为 HTTP 状态码。
 * @param {unknown} e
 * @returns {{status: number, message: string, code: string|null, details: unknown}}
 */
function mapError(e) {
  if (e instanceof HttpError) {
    return { status: e.status, message: e.message, code: e.code, details: e.details };
  }
  if (e instanceof ChunkUploadError) {
    return { status: e.status, message: e.message, code: null, details: null };
  }
  if (e instanceof ManifestInvariantError) {
    // 不变量违反 = 当前数据状态不允许产出 manifest
    return { status: 409, message: e.message, code: e.invariant, details: null };
  }
  if (e instanceof SessionStateError) {
    return { status: 409, message: e.message, code: null, details: null };
  }
  return { status: 500, message: '服务器内部错误', code: null, details: null };
}

/**
 * @param {Object} deps
 * @param {import('../orchestrator/session.js').SessionOrchestrator} deps.orchestrator
 * @param {import('../upload/chunks.js').ChunkUploadService} deps.uploads
 * @param {import('../recorder/recorder.js').RecorderRegistry} [deps.recorders]
 * @param {import('../manifest/builder.js').ManifestBuilder} [deps.manifestBuilder]
 * @param {SpeakerMetaStore} [deps.speakerMeta]
 * @param {{error: (msg: string, e?: unknown) => void}} [deps.logger]
 * @param {import('../transport/local-websocket.js').LocalWebSocketTransport} [deps.transport] M6 媒体传输
 * @param {(req: any, socket: any, head: any) => void} [deps.onUpgrade] 覆盖 WS 升级处理
 * @param {import('./static.js').StaticFileService} [deps.staticFiles] M7 静态文件（客户端页面）
 * @param {import('../portal/auth.js').AuthService} [deps.auth] 门户账号（注册/登录）
 * @param {import('../portal/meetings.js').MeetingService} [deps.meetings] 会议预定（会议号）
 * @param {import('../portal/consent.js').ConsentService} [deps.consent] 数据采集授权协议（签署/存证）
 * @param {string|null} [deps.adminToken] 运维口令（门户启用时 close/manifest/qa/report 须携带
 *   `X-Admin-Token`；未配置则仅允许本机回环访问）
 * @param {import('../upload/store.js').ObjectStore|null} [deps.store] 持久化 manifest / QA（报表重启不丢）
 * @param {{url: string, apiKey: string, apiSecret: string}|null} [deps.rtc] 会中实时收听（LiveKit）；
 *   未配置时客户端走 WS 下行收听
 */
export function createApiServer({
  orchestrator,
  uploads,
  recorders = null,
  manifestBuilder = null,
  speakerMeta = new SpeakerMetaStore(),
  logger = console,
  transport = null,
  onUpgrade = null,
  staticFiles = null,
  auth = null,
  meetings = null,
  consent = null,
  adminToken = null,
  store = null,
  rtc = null,
}) {
  // 启动即自检契约，防止常量被误改后带着错误前提运行（方案 §2.1）
  assertConstantsConsistent();

  const builder = manifestBuilder ?? new ManifestBuilder({ uploads, recorders });

  /** @type {Map<string, Promise<unknown>>} sessionId → 参考轨落盘 promise */
  const finalizing = new Map();

  /** @type {Map<string, object>} sessionId → 最近一次成功产出的 manifest（M5 报表数据源） */
  const manifests = new Map();
  /** @type {Map<string, object>} sessionId → 离线流水线回传的 QA 摘要（可缺省） */
  const qaSummaries = new Map();

  /**
   * 冻结 T_end 后把参考轨按整场等长落盘（幂等：同一 session 只跑一次）。
   * @param {import('../orchestrator/session.js').Session} session
   */
  function scheduleFinalize(session, speakerIds = null) {
    if (!recorders) return null;
    if (session.t0MonoMs === null || session.tEndMonoMs === null) return null;
    let p = finalizing.get(session.sessionId);
    // 带说话人列表的调用（manifest / 自动关房）总是再跑一次：registry 内部串行且按说话人幂等，
    // 只补齐尚未 finalize 的说话人（进程重启丢失的、从未发过媒体帧的）。
    if (!p || speakerIds) {
      p = recorders.finalizeSession(session.sessionId, session.durationMs, speakerIds ?? []);
      p.catch(() => {});   // 标记为已处理，避免 unhandledRejection；manifest 仍 await 原 promise 取错
      finalizing.set(session.sessionId, p);
    }
    return p;
  }

  /**
   * 需要落参考轨的说话人：只含开过麦的人。全程闭麦的参会人不录制，
   * 不为其生成整场全零参考轨（90 分钟 ≈ 520MB/人）。
   * @param {string} sessionId
   * @param {Array<object>} metas
   * @returns {string[]}
   */
  function recordedSpeakerIds(sessionId, metas) {
    return metas
      .filter((m) => hasOpenedMic(m, uploads.getStatus(sessionId, m.speaker_id).chunks ?? []))
      .map((m) => m.speaker_id);
  }

  /**
   * 记录一次成功产出的 manifest（报表数据源），并持久化（进程重启后报表不丢）。
   * @param {string} sessionId
   * @param {object} manifest
   */
  async function rememberManifest(sessionId, manifest) {
    manifests.set(sessionId, manifest);
    if (store) {
      await store.put(`manifests/${sessionId}.json`, Buffer.from(JSON.stringify(manifest), 'utf8'));
    }
  }

  /**
   * 某说话人声明的开麦分段是否已被全部分片覆盖（尾块齐备）。
   * @param {string} sessionId
   * @param {object} meta speakerMeta 条目
   * @returns {boolean}
   */
  function isSpeakerComplete(sessionId, meta) {
    // 会中临时元数据只说明"到目前为止"的情况：尾块与终稿未到，不能据此收尾
    if (meta.provisional) return false;
    const segs = meta.recording_segments ?? [];
    const status = uploads.getStatus(sessionId, meta.speaker_id);
    const chunks = status.chunks ?? [];
    if (segs.length === 0) {
      // 全程未开麦 = 没有任何分片才算齐备。若存在分片却没有声明分段，
      // 说明客户端元数据与数据不一致（旧版本 bug），绝不能当成"齐备"放行
      // ——否则会在 manifest 阶段撞 I5（分片引用不存在的 segment_id）。
      return chunks.length === 0;
    }
    /** @type {Map<number, any[]>} */
    const bySeg = new Map();
    for (const c of chunks) {
      if (!bySeg.has(c.segment_id)) bySeg.set(c.segment_id, []);
      bySeg.get(c.segment_id).push(c);
    }
    // 反向一致性：分片引用的 segment_id 必须都被声明过，否则 manifest I5 必炸
    const declared = new Set(segs.map((s) => s.segment_id));
    for (const sid of bySeg.keys()) {
      if (!declared.has(sid)) return false;
    }
    for (const seg of segs) {
      const cs = (bySeg.get(seg.segment_id) ?? [])
        .sort((a, b) => a.chunk_index - b.chunk_index);
      let cursor = seg.audio_sample_index_start;
      for (const c of cs) {
        if (c.first_sample_index !== cursor) return false;   // 仍有空洞
        cursor += c.sample_count;
      }
      if (cursor !== seg.audio_sample_index_end) return false;   // 尾块未到
    }
    return true;
  }

  /**
   * 全员尾块确认齐备（方案 §3.1：CLOSED 的进入条件之一）。
   * 要求每个真人参与者都已上报元数据，且其声明分段被分片完整覆盖。
   * @param {import('../orchestrator/session.js').Session} session
   * @returns {boolean}
   */
  function isAllSpeakersConfirmed(session) {
    const participants = [...session.participants.values()].filter((p) => p.kind === 'standard');
    if (participants.length === 0) return false;
    const metas = speakerMeta.list(session.sessionId);
    for (const p of participants) {
      const meta = metas.find((m) => m.identity === p.identity);
      if (!meta) return false;
      if (!isSpeakerComplete(session.sessionId, meta)) return false;
    }
    return true;
  }

  /**
   * 尾块齐备 → 自动 CLOSED + manifest 落盘（触发流水线）。
   *
   * 顺序遵循方案 §3.1：CLOSED 的进入条件是"尾块齐备 / 24h 超时"，manifest 是
   * 派生动作。故先关房再产出 manifest；产出失败只记日志、不阻断关闭
   * （数据已定格，运维可随时 `GET /api/session/:id/manifest` 重试）。
   * 数据自相矛盾（分片无对应分段、参考轨缺失等）的会话在
   * `isSpeakerComplete` 就会被判为"未齐备"，不会走到这里被误关。
   *
   * 幂等：仅在 UPLOADING 状态且确认齐备时生效。
   * @param {import('../orchestrator/session.js').Session} session
   * @returns {Promise<boolean>} 是否本次关闭
   */
  async function tryAutoClose(session) {
    if (session.state !== State.UPLOADING) return false;
    if (!isAllSpeakersConfirmed(session)) return false;
    // 同步段内完成状态检查→迁移，Node 单线程下不会被并发请求插入
    orchestrator.close(session.sessionId, 'all-chunks-confirmed');
    try {
      const meta = speakerMeta.list(session.sessionId);
      const p = scheduleFinalize(session, recordedSpeakerIds(session.sessionId, meta));
      if (p) await p;
      const manifest = builder.build(session, meta, { truncateToReceived: false });
      await rememberManifest(session.sessionId, manifest);   // M5 报表数据源
    } catch (e) {
      logger.error?.(
        `[api] 自动关房后产出 manifest 失败（session=${session.sessionId}），`
        + '可通过 GET /manifest 重试', e,
      );
    }
    return true;
  }

  /**
   * @param {string} sessionId
   * @returns {import('../orchestrator/session.js').Session}
   */
  function requireSession(sessionId) {
    if (!orchestrator.has(sessionId)) {
      throw new HttpError(404, `session 不存在：${sessionId}`);
    }
    return orchestrator.get(sessionId);
  }

  /**
   * 分片只允许在录制中或尾块宽限期内上传（方案 §3.4.1）。
   * @param {import('../orchestrator/session.js').Session} session
   */
  function assertUploadAllowed(session, alreadyUploaded = false) {
    if (session.state === State.CREATED) {
      throw new HttpError(409, 'session 尚未开始录制，拒绝上传');
    }
    if (session.state === State.CLOSED && !alreadyUploaded) {
      throw new HttpError(409, 'session 已关闭，拒绝上传（manifest 已产出）');
    }
  }

  const ctx = { orchestrator, uploads, recorders, speakerMeta, scheduleFinalize };
  const router = new Router();

  // ───────────────────────── 门户：账号 + 会议号 ─────────────────────────
  // 门户外壳对标腾讯会议客户端（注册/登录 → 主页 → 预定/加入 → 会中）。
  // 录制契约不变：会议号只是 session 的别名；账号信息不进 manifest。
  // 兼容策略：未注入 auth 的部署（既有测试 / API 直连客户端）不启用鉴权。

  /**
   * 取当前登录用户；启用了门户但未带有效令牌 → 401。
   * @param {import('node:http').IncomingMessage} req
   * @returns {object|null}
   */
  function currentUser(req) {
    if (!auth) return null;
    const user = auth.userForToken(AuthService.tokenFromHeaders(req.headers));
    if (!user) throw new HttpError(401, '未登录或登录已过期，请重新登录');
    return user;
  }

  /**
   * 运维接口鉴权（关房 / manifest / QA 回传 / 报表 / 读说话人元数据）。
   * 未启用门户（API 直连部署、测试）时放行；启用时须带 `X-Admin-Token`，
   * 未配置口令则只允许本机回环访问（离线流水线通常与服务同机）。
   * @param {import('node:http').IncomingMessage} req
   */
  function requireOps(req) {
    if (!auth) return;
    const given = req.headers['x-admin-token'];
    const ok = adminToken ? given === adminToken : isLoopback(req.socket?.remoteAddress);
    if (!ok) throw new HttpError(403, '需要运维权限（X-Admin-Token）');
  }

  /**
   * 门户启用时：说话人数据只允许其所属账号写入/查询。
   * @param {object|null} user
   * @param {string} speakerId
   */
  function requireSpeakerOwner(user, speakerId) {
    if (user) assertSpeakerOwnedBy(speakerId, user.user_id);
  }

  if (auth) {
    router.add('POST', '/api/auth/register', async (req, res) => {
      const body = await readJsonBody(req);
      const user = await auth.registerAsync(body);
      // 注册即发令牌（注册完成后直接登录；不再重复计算一次密码哈希）
      const { token } = auth.issueToken(user.user_id);
      sendJson(res, 201, { user, token });
    });

    router.add('POST', '/api/auth/login', async (req, res) => {
      const body = await readJsonBody(req);
      const { token, user } = await auth.loginAsync(body.identifier, body.password);
      sendJson(res, 200, { token, user });
    });

    router.add('POST', '/api/auth/logout', (req, res) => {
      auth.logout(AuthService.tokenFromHeaders(req.headers) ?? '');
      sendJson(res, 200, { ok: true });
    });

    router.add('GET', '/api/auth/me', (req, res) => {
      sendJson(res, 200, { user: currentUser(req) });
    });
  }

  if (auth && meetings) {
    router.add('POST', '/api/meetings', async (req, res) => {
      const user = currentUser(req);
      const body = await readJsonBody(req);
      const m = meetings.schedule({
        ownerUserId: user.user_id,
        topic: body.topic,
        language: body.language ?? user.language ?? 'de',
        durationMin: body.durationMin ?? 30,
        description: body.description,
        startAt: body.startAt,
      });
      sendJson(res, 201, { ...m, is_owner: true });
    });

    router.add('GET', '/api/meetings', (req, res) => {
      const user = currentUser(req);
      sendJson(res, 200, { meetings: meetings.listForUser(user.user_id) });
    });

    router.add('GET', '/api/meetings/:code', (req, res, params) => {
      const user = currentUser(req);
      const m = meetings.byCode(params.code);
      sendJson(res, 200, { ...m, is_owner: meetings.ownerOfSession(m.session_id) === user.user_id });
    });
  }

  // ───────────────────────── 数据采集授权协议 ─────────────────────────
  // 每场会议每位参会人签一份：阅读文本 → 手填个人信息 → 手机手写签名 → 服务端合成 PDF 存证。
  // 存储与录音数据物理隔离（见 portal/consent.js 头注）；未注入服务时整组路由 404。

  if (auth && consent) {
    /** 客户端申报 IP：优先 Cloudflare 回源头 */
    const clientIp = (req) => String(
      req.headers['cf-connecting-ip'] ?? req.socket?.remoteAddress ?? '',
    ).slice(0, 64) || null;

    router.add('GET', '/api/consent/status', (req, res) => {
      currentUser(req);
      sendJson(res, 200, {
        ready: consent.ready,
        doc_version: CONSENT.DOC_VERSION,
        allow_desktop_sign: CONSENT.ALLOW_DESKTOP_SIGN,
      });
    });

    // 协议全文（供页面阅读展示；文本来自法务模板提取件）
    router.add('GET', '/api/consent/doc', (req, res) => {
      currentUser(req);
      if (!consent.ready) throw new HttpError(503, CONSENT_ERR_NO_TEMPLATE);
      const q = new URL(req.url ?? '/', 'http://localhost').searchParams.get('lang');
      const lang = q === 'zh' || q === 'en' ? q : 'en';
      sendJson(res, 200, {
        lang,
        doc_version: CONSENT.DOC_VERSION,
        party_b: consent.partyBFor(lang) ?? '',
        doc: consent.docs[lang],
      });
    });

    // 我的签署记录 + 各会议可签状态（会议列表徽标用）
    router.add('GET', '/api/consent/mine', (req, res) => {
      const user = currentUser(req);
      const items = consent.listForUser(user.user_id);
      const eligibility = {};
      for (const s of orchestrator.list()) {
        const el = consent.eligibility(s.sessionId, user.user_id);
        if (el.can_sign || el.reason === 'signed') eligibility[s.sessionId] = el;
      }
      sendJson(res, 200, { items, eligibility });
    });

    router.add('POST', '/api/consent/sign', async (req, res) => {
      const user = currentUser(req);
      const body = await readJsonBody(req);
      const record = await consent.sign({
        userId: user.user_id,
        sessionId: body.session_id,
        docLang: body.doc_lang,
        fields: body.fields,
        signaturePng: body.signature_png,
        agreed: body.agreed,
        adult: body.adult,
        signDevice: body.sign_device,
        ip: clientIp(req),
        userAgent: String(req.headers['user-agent'] ?? ''),
      });
      sendJson(res, 201, {
        consent_id: record.consent_id,
        session_id: record.session_id,
        doc_lang: record.doc_lang,
        signed_at_ms: record.signed_at_ms,
        pdf_sha256: record.pdf_sha256,
      });
    });

    // 本人下载已签协议（运维走 /api/consent/list + 本机文件）
    router.add('GET', '/api/consent/pdf/:sessionId', (req, res, params) => {
      const user = currentUser(req);
      const sessionId = requireId(params.sessionId, 'sessionId');
      const pdf = consent.getPdf(sessionId, user.user_id, user.user_id, false);
      if (!pdf) throw new HttpError(404, CONSENT_ERR_NOT_FOUND);
      res.writeHead(200, {
        'Content-Type': 'application/pdf',
        'Content-Length': String(pdf.length),
        'Content-Disposition': `attachment; filename="consent-${sessionId}.pdf"`,
        'Cache-Control': 'no-store',
      });
      res.end(pdf);
    });
  }

  // 运维：全量签署记录（含身份信息字段原文，务必仅经 X-Admin-Token 暴露）
  router.add('GET', '/api/consent/list', (req, res) => {
    requireOps(req);
    if (!consent) {
      sendJson(res, 200, { items: [] });
      return;
    }
    sendJson(res, 200, { items: consent.listAll() });
  });

  // ───────────────────────── 健康 ─────────────────────────

  router.add('GET', '/health', (req, res) => {
    sendJson(res, 200, {
      status: 'ok',
      sessions: orchestrator.list().length,
    });
  });

  // ───────────────────────── 会话生命周期 ─────────────────────────

  router.add('POST', '/api/session', async (req, res) => {
    const body = await readJsonBody(req);
    const sessionId = requireId(body.sessionId, 'sessionId');
    if (body.aiTopicCards !== undefined && !Array.isArray(body.aiTopicCards)) {
      throw new HttpError(400, 'aiTopicCards 必须是数组');
    }
    currentUser(req);   // 启用门户时须登录（未启用则放行，兼容 API 直连）
    const s = orchestrator.createSession({
      sessionId,
      topic: requireStr(body.topic, 'topic'),
      topicPrompt: typeof body.topicPrompt === 'string' ? body.topicPrompt : '',
      aiTopicCards: body.aiTopicCards ?? [],
      language: requireStr(body.language, 'language'),
      recordTime: requireStr(body.recordTime, 'recordTime'),
    });
    sendJson(res, 201, snapshot(s));
  });

  router.add('GET', '/api/session/:sessionId', (req, res, params) => {
    currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const snap = snapshot(requireSession(sessionId));
    // 会中界面状态校对：附上每人当前静音态与连接态（客户端定期拉取，补齐丢失的实时事件）
    if (transport) {
      const live = new Map(transport.participants(sessionId).map((m) => [m.identity, m]));
      for (const p of snap.participants) {
        const m = live.get(p.identity);
        p.muted = m ? m.muted === true : null;
        p.connected = !!m;
      }
    }
    sendJson(res, 200, snap);
  });

  router.add('POST', '/api/session/:sessionId/join', async (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    requireSession(sessionId);
    const body = await readJsonBody(req);
    const identity = requireId(body.identity, 'identity');
    const kind = body.kind ?? 'standard';
    if (!KINDS.has(kind)) {
      throw new HttpError(400, `kind 必须为 ${[...KINDS].join(' | ')}：${String(kind)}`);
    }
    if (user) {
      // 录制 Bot 只能走内网 WS 接入；门户用户只能以自己名下的身份入会
      if (kind !== 'standard') throw new HttpError(403, '门户用户只能以 standard 身份入会');
      assertIdentityOwnedBy(identity, user.user_id);
      if (typeof body.meta?.speakerId === 'string') assertSpeakerOwnedBy(body.meta.speakerId, user.user_id);
    }
    const p = orchestrator.join(sessionId, identity, kind, body.meta);
    const s = orchestrator.get(sessionId);
    sendJson(res, 200, {
      identity: p.identity,
      kind: p.kind,
      joined_at_mono_ms: p.joinedAtMonoMs,
      state: s.state,
      t0_mono_ms: s.t0MonoMs,
      max_participants: SESSION.MAX_PARTICIPANTS,
    });
  });

  // 会中实时收听（WebRTC / LiveKit）令牌：只发给本账号名下、当前在房的录制中参会人
  router.add('POST', '/api/session/:sessionId/rtc', async (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const session = requireSession(sessionId);
    const body = await readJsonBody(req);
    const identity = requireId(body.identity, 'identity');
    if (user) assertIdentityOwnedBy(identity, user.user_id);
    if (!rtc) {
      sendJson(res, 200, { enabled: false });
      return;
    }
    if (session.state !== State.RECORDING) throw new HttpError(409, '会议未在录制中');
    const p = session.participants.get(identity);
    if (!p || p.leftAtMonoMs !== null) throw new HttpError(403, '当前设备不在会议中');
    const name = typeof body.name === 'string' ? body.name.slice(0, 32) : '';
    sendJson(res, 200, {
      enabled: true,
      url: rtc.url,
      token: createLiveKitToken({
        apiKey: rtc.apiKey, apiSecret: rtc.apiSecret, room: sessionId, identity, name,
      }),
    });
  });

  router.add('POST', '/api/session/:sessionId/leave', async (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    requireSession(sessionId);
    const body = await readJsonBody(req);
    const identity = requireId(body.identity, 'identity');
    if (user) assertIdentityOwnedBy(identity, user.user_id);
    orchestrator.leave(sessionId, identity);
    sendJson(res, 200, snapshot(orchestrator.get(sessionId)));
  });

  router.add('POST', '/api/session/:sessionId/start', (req, res, params) => {
    currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    requireSession(sessionId);
    const t0 = orchestrator.startRecording(sessionId);
    sendJson(res, 200, { session_id: sessionId, state: State.RECORDING, t0_mono_ms: t0 });
  });

  router.add('POST', '/api/session/:sessionId/end', async (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const session = requireSession(sessionId);
    // 会议号预定的会议：只有预定人（主持人）能"结束会议"；其他人只能离开
    const owner = meetings?.ownerOfSession(sessionId) ?? null;
    if (user && owner && owner !== user.user_id) {
      throw new HttpError(403, '只有主持人可以结束会议；参会人请使用"离开会议"');
    }
    const body = await readJsonBody(req);
    const reason = body.reason ?? 'manual';
    if (!END_REASONS.has(reason)) {
      throw new HttpError(400, `reason 必须为 ${[...END_REASONS].join(' | ')}：${String(reason)}`);
    }
    const tEnd = orchestrator.endRecording(sessionId, reason);
    scheduleFinalize(session);
    // 若客户端在录制期就把分片与元数据全部送达（或重启前已齐备），
    // 冻结 T_end 后立即满足 CLOSED 条件 —— 不能只在 meta/chunk PUT 里检查，
    // 否则这类会话会白等 24h 超时收尾（交付被延迟一天）。
    const autoClosed = await tryAutoClose(session);
    sendJson(res, 200, {
      session_id: sessionId,
      state: session.state,
      t_end_mono_ms: tEnd,
      duration_ms: session.durationMs,
      target_samples: session.targetSamples,
      auto_closed: autoClosed,
    });
  });

  router.add('POST', '/api/session/:sessionId/close', async (req, res, params) => {
    requireOps(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const session = requireSession(sessionId);
    const body = await readJsonBody(req);
    const reason = body.reason ?? 'all-chunks-confirmed';
    if (!CLOSE_REASONS.has(reason)) {
      throw new HttpError(400, `reason 必须为 ${[...CLOSE_REASONS].join(' | ')}：${String(reason)}`);
    }
    // 幂等：尾块齐备时服务端已自动 CLOSED（§3.1），客户端/运维重复调用不再 409。
    // 状态机本身仍严格（CLOSED 不可再迁移），此处只把"已关闭"当作成功返回。
    if (session.state === State.CLOSED) {
      sendJson(res, 200, {
        session_id: sessionId, state: session.state, already_closed: true,
      });
      return;
    }
    orchestrator.close(sessionId, reason);
    sendJson(res, 200, { session_id: sessionId, state: session.state, already_closed: false });
  });

  // ───────────────────────── 说话人元数据 ─────────────────────────

  router.add('PUT', '/api/session/:sessionId/speaker/:speakerId/meta', async (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const speakerId = requireId(params.speakerId, 'speakerId');
    requireSpeakerOwner(user, speakerId);
    const session = requireSession(sessionId);
    const body = await readJsonBody(req);
    if (user && typeof body.identity === 'string') assertIdentityOwnedBy(body.identity, user.user_id);
    const meta = speakerMeta.put(sessionId, speakerId, body);
    if (!meta.ignored) session.touchUpload();
    // 元数据到齐后若尾块也已齐备 → 自动 CLOSED + manifest 落盘（方案 §3.1）
    const autoClosed = await tryAutoClose(session);
    sendJson(res, 200, {
      session_id: sessionId,
      speaker_id: speakerId,
      segments: meta.recording_segments.length,
      provisional: Boolean(meta.provisional),
      ignored: Boolean(meta.ignored),
      session_state: session.state,
      auto_closed: autoClosed,
    });
  });

  router.add('GET', '/api/session/:sessionId/speaker/:speakerId/meta', (req, res, params) => {
    requireOps(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const speakerId = requireId(params.speakerId, 'speakerId');
    const meta = speakerMeta.get(sessionId, speakerId);
    if (!meta) throw new HttpError(404, `说话人元数据不存在：${speakerId}`);
    sendJson(res, 200, meta);
  });

  // ───────────────────────── manifest ─────────────────────────

  router.add('GET', '/api/session/:sessionId/manifest', async (req, res, params) => {
    requireOps(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const session = requireSession(sessionId);
    if (session.t0MonoMs === null || session.tEndMonoMs === null) {
      throw new HttpError(409, 'session 尚未冻结 T_end，不能产出 manifest');
    }
    // 超时收尾（UPLOADING 24h 超时 / 上传空闲超时自动 CLOSED，或手动 close reason=timeout）：
    // 按实际到账分片重建连续前缀段，缺块后缀写 expected_audio_sample_index_end；
    // 离会后直接关页面的参会者：用会中临时元数据，或按到账分片推定元数据（不整人丢弃）
    const lastTransition = session.transitions[session.transitions.length - 1];
    const uploadTimedOut = session.state === State.CLOSED
      && lastTransition?.to === State.CLOSED && lastTransition?.reason === 'timeout';
    const meta = uploadTimedOut
      ? resolveMetasForTimeout(session, speakerMeta.list(sessionId), uploads.listBySession(sessionId))
      : speakerMeta.list(sessionId);
    if (meta.length === 0) {
      throw new HttpError(409, '尚无说话人元数据，不能产出 manifest');
    }
    const p = scheduleFinalize(session, recordedSpeakerIds(sessionId, meta));
    if (p) await p;
    const manifest = builder.build(session, meta, { truncateToReceived: uploadTimedOut });
    await rememberManifest(sessionId, manifest);   // M5 报表数据源（最近一次成功产出）
    sendJson(res, 200, manifest);
  });

  // ───────────────────────── QA 回传 + 分布报表（M5） ─────────────────────────

  router.add('PUT', '/api/session/:sessionId/qa', async (req, res, params) => {
    requireOps(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    requireSession(sessionId);
    const body = await readJsonBody(req);
    // 形如 { speakers: { spk01: { speech_duration_sec, is_valid_speaker, ... } } }
    if (body.speakers == null || typeof body.speakers !== 'object' || Array.isArray(body.speakers)) {
      throw new HttpError(400, 'qa.speakers 必须是对象（speaker_id → QA 摘要）');
    }
    qaSummaries.set(sessionId, body);
    if (store) await store.put(`qa/${sessionId}.json`, Buffer.from(JSON.stringify(body), 'utf8'));
    sendJson(res, 200, { session_id: sessionId, speakers: Object.keys(body.speakers).length });
  });

  router.add('GET', '/api/report', (req, res) => {
    requireOps(req);
    // 每次全量重建：manifests 为 Map，同 session 重复计入天然不可能（方案 §6.5）
    const report = new DistributionReport();
    for (const [sessionId, manifest] of manifests) {
      report.add(manifest, qaSummaries.get(sessionId) ?? null);
    }
    sendJson(res, 200, report.export());
  });

  // ───────────────────────── 分片上传 ─────────────────────────

  router.add('PUT', '/api/upload/:sessionId/:speakerId/:segmentId/:chunkIndex', async (req, res, params) => {
    const sessionId = requireId(params.sessionId, 'sessionId');
    const speakerId = requireId(params.speakerId, 'speakerId');
    const segmentId = requirePathInt(params.segmentId, 'segmentId');
    const chunkIndex = requirePathInt(params.chunkIndex, 'chunkIndex');

    // 启用门户时上传也须携带令牌（浏览器 fetch 包装器统一注入），且只能写自己名下的说话人
    requireSpeakerOwner(currentUser(req), speakerId);
    // 幂等重放：自动关房后，客户端对"已到账分片"的重试仍须返回 200 duplicate，
    // 否则最后一个尾块响应丢失就会把客户端推进死循环重试（方案 §2.4）。
    const session0 = requireSession(sessionId);
    const replayable = session0.state === State.CLOSED
      && (uploads.getStatus(sessionId, speakerId).chunks ?? [])
        .some((c) => c.segment_id === segmentId && c.chunk_index === chunkIndex);
    assertUploadAllowed(session0, replayable);

    // 先校验请求头再读请求体：头缺失的请求不必缓冲 2.88MB
    const sampleRate = requireIntHeader(req.headers, 'X-Sample-Rate');
    const sampleCount = requireIntHeader(req.headers, 'X-Sample-Count');
    const firstSampleIndex = requireIntHeader(req.headers, 'X-First-Sample-Index');
    const md5 = requireMd5Header(req.headers, 'Content-MD5');

    const body = await readBody(req, MAX_CHUNK_BODY_BYTES);

    const r = await uploads.putChunk({
      sessionId, speakerId, segmentId, chunkIndex,
      sampleRate, sampleCount, firstSampleIndex, md5, body,
    });
    // 最后一个尾块到账 → 若全员齐备则自动 CLOSED（方案 §3.1）
    const session = requireSession(sessionId);
    if (!r.duplicate) session.touchUpload();
    const autoClosed = await tryAutoClose(session);
    sendJson(res, r.status, {
      object_key: r.objectKey,
      duplicate: r.duplicate,
      session_state: session.state,
      auto_closed: autoClosed,
    });
  });

  router.add('GET', '/api/upload/:sessionId/:speakerId/status', (req, res, params) => {
    const user = currentUser(req);
    const sessionId = requireId(params.sessionId, 'sessionId');
    const speakerId = requireId(params.speakerId, 'speakerId');
    requireSpeakerOwner(user, speakerId);
    requireSession(sessionId);
    sendJson(res, 200, uploads.getStatus(sessionId, speakerId));
  });

  // ───────────────────────── 请求分发 ─────────────────────────

  /**
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   */
  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      sendError(res, 400, `请求 URL 非法：${req.url}`);
      return;
    }

    const m = router.match(req.method ?? 'GET', url.pathname);
    if (m.notFound) {
      // API 未命中 → 尝试静态文件（客户端页面 / 浏览器 ESM 模块）
      if (staticFiles && await staticFiles.handle(req, res, url.pathname)) return;
      sendError(res, 404, `路由不存在：${req.method} ${url.pathname}`);
      return;
    }
    if (m.methodNotAllowed) {
      sendError(res, 405, `方法不允许：${req.method} ${url.pathname}`, {
        headers: { Allow: m.allow.join(', ') },
      });
      return;
    }

    try {
      await m.route.handler(req, res, m.params, ctx);
    } catch (e) {
      const { status, message, code, details } = mapError(e);
      if (status >= 500) logger.error(`[api] ${req.method} ${url.pathname} 处理失败`, e);
      // 不设 Connection: close、不销毁请求流：Node 会在响应结束后自动丢弃
      // 未消费的请求体，客户端才能干净读到错误响应而不是 ECONNRESET。
      sendError(res, status, message, { code, details });
    }
  }

  const onRequest = (req, res) => {
    handle(req, res).catch((e) => {
      logger.error('[api] 未捕获异常', e);
      sendError(res, 500, '服务器内部错误');
    });
  };
  const server = createServer(onRequest);

  // WS 升级交由 M6 媒体传输层；未接入时直接断开，避免挂起连接
  const upgradeHandler = onUpgrade
    ?? (transport ? (req, socket, head) => transport.handleUpgrade(req, socket, head) : null);
  const onUpgradeEvent = (req, socket, head) => {
    if (upgradeHandler) {
      try {
        upgradeHandler(req, socket, head);
      } catch (e) {
        logger.error('[api] WS 升级失败', e);
        socket.destroy();
      }
    } else {
      socket.destroy();
    }
  };
  server.on('upgrade', onUpgradeEvent);

  /**
   * HTTPS 孪生服务器（手机浏览器入会必需）：
   * 浏览器仅在安全上下文（HTTPS / localhost）暴露 getUserMedia 与
   * AudioWorklet，局域网 IP + http 下麦克风 API 不存在。TLS 入口与 HTTP
   * 共用同一套路由 / WS 升级 / 时钟 tick，业务零分叉。
   * @type {import('node:https').Server|null}
   */
  let tlsServer = null;

  // ───────────────────────── 时钟驱动 ─────────────────────────

  /**
   * 单次周期检查：推进状态机 + 为已冻结 T_end 的 session 落盘参考轨。
   * 覆盖所有关闭路径（手动 end / 超时 / 全员离开）。
   */
  function tick() {
    orchestrator.tick();
    // 只为 UPLOADING 会话落盘参考轨；CLOSED 会话已在关房/产出 manifest 时完成，
    // 重启后对大量历史 CLOSED 会话逐个重跑 finalize 没有意义
    for (const s of orchestrator.list()) {
      if (s.state === State.UPLOADING) scheduleFinalize(s);
    }
    // 媒体传输层与编排器同源时钟驱动，负责向客户端广播 state / t-end
    transport?.sync();
  }

  function safeTick() {
    try {
      tick();
    } catch (e) {
      // 定时器回调抛错会终止进程；此处必须兜住并记录
      logger.error('[api] tick 失败', e);
    }
  }

  /** @type {NodeJS.Timeout|null} */
  let ticker = null;

  return {
    server,
    router,
    tick,
    speakerMeta,

    /**
     * 启动/恢复后补一次自动关房扫描。
     *
     * 进程重启会把 UPLOADING 会话原样恢复，但恢复过程不产生 meta/chunk PUT，
     * 若这些会话在崩溃前就已齐备，光靠事件驱动将永远等不到自动关房，
     * 只能掉进 24h 超时收尾（交付被延迟一天）。此处在 listen 后补扫一次。
     * @returns {Promise<number>} 本次自动关闭的会话数
     */
    /**
     * 从对象存储恢复报表数据源（manifest / QA 摘要）。进程重启后 /api/report 不丢历史。
     * @returns {Promise<number>} 恢复的 manifest 数
     */
    async rehydrateReports() {
      if (!store) return 0;
      let n = 0;
      for (const key of await store.list('manifests/')) {
        const m = /^manifests\/([^/]+)\.json$/.exec(key);
        if (!m) continue;
        try {
          manifests.set(m[1], JSON.parse((await store.get(key)).toString('utf8')));
          n += 1;
        } catch (e) {
          logger.error?.(`[api] 恢复 manifest 失败：${key}`, e);
        }
      }
      for (const key of await store.list('qa/')) {
        const m = /^qa\/([^/]+)\.json$/.exec(key);
        if (!m) continue;
        try {
          qaSummaries.set(m[1], JSON.parse((await store.get(key)).toString('utf8')));
        } catch (e) {
          logger.error?.(`[api] 恢复 QA 摘要失败：${key}`, e);
        }
      }
      return n;
    },

    async autoClosePending() {
      let n = 0;
      for (const s of orchestrator.list()) {
        if (s.state !== State.UPLOADING) continue;
        try {
          if (await tryAutoClose(s)) n += 1;
        } catch (e) {
          logger.error?.(`[api] 启动补扫自动关房失败（session=${s.sessionId}）`, e);
        }
      }
      return n;
    },

    /**
     * @param {number} [port] 0 表示由系统分配
     * @param {string} [host]
     * @returns {Promise<{port: number, host: string, url: string}>}
     */
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = (e) => reject(e);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.removeListener('error', onError);
          this._ensureTicker();
          const a = server.address();
          resolve({ port: a.port, host: a.address, url: `http://${host}:${a.port}` });
        });
      });
    },

    /**
     * HTTPS 入口（与 listen 共用路由/WS/tick；手机浏览器安全上下文用）。
     * @param {number} [port] 0 表示由系统分配
     * @param {string} [host]
     * @param {{cert: string|Buffer, key: string|Buffer}} tls PEM
     * @returns {Promise<{port: number, host: string, url: string}>}
     */
    listenTls(port = 0, host = '0.0.0.0', tls) {
      if (!tls?.cert || !tls?.key) {
        return Promise.reject(new Error('listenTls 需要 {cert, key}'));
      }
      tlsServer = createTlsServer({ cert: tls.cert, key: tls.key }, onRequest);
      tlsServer.on('upgrade', onUpgradeEvent);
      return new Promise((resolve, reject) => {
        const onError = (e) => reject(e);
        tlsServer.once('error', onError);
        tlsServer.listen(port, host, () => {
          tlsServer.removeListener('error', onError);
          this._ensureTicker();
          const a = tlsServer.address();
          resolve({ port: a.port, host: a.address, url: `https://${host}:${a.port}` });
        });
      });
    },

    /** tick 只装一次（HTTP / HTTPS 谁先 listen 谁装）。 */
    _ensureTicker() {
      if (!ticker) {
        ticker = setInterval(safeTick, SESSION.TICK_INTERVAL_MS);
        ticker.unref?.();
      }
    },

    /** @returns {Promise<void>} */
    close() {
      if (ticker) {
        clearInterval(ticker);
        ticker = null;
      }
      const closeOne = (srv) => new Promise((resolve) => {
        if (!srv) return resolve();
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      });
      return Promise.all([closeOne(server), closeOne(tlsServer)]).then(() => {
        tlsServer = null;
      });
    },
  };
}

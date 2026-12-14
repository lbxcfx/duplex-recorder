/**
 * 断点续传：元数据快照 + 启动时收尾残留数据（审查 C3）。
 *
 * 快照只声明"崩溃后仍可恢复"的数据：每个分段的末端取
 * min(声明末端, 从首块起连续已落盘/已上传的末端)。这样即使在两次快照之间
 * 崩溃、内存里未封口的尾巴（≤30s）丢失，续传时 recording_segments 也与
 * 实际能交付的分片严格等长（服务端尾块确认、manifest I4/I5 均成立）。
 */
import { belongsToUser, isStale } from '../session/attempt.js';
import { t } from '../i18n/index.js';

/**
 * 由分段与可恢复账本生成 recording_segments（快照/结算共用）。
 *
 * @param {Object} p
 * @param {Array<{segmentId: number, audioSampleIndexStart: number, audioSampleIndexEnd: number}>} p.segments 已封口分段
 * @param {{segmentId: number, audioSampleIndexStart: number}|null} [p.openSegment] 未封口分段
 * @param {(segmentId: number, segStart: number) => number} p.durableEnd
 * @returns {Array<{segment_id: number, audio_sample_index_start: number, audio_sample_index_end: number}>}
 */
export function snapshotSegments({ segments, openSegment = null, durableEnd }) {
  const all = [...segments];
  if (openSegment) all.push({ ...openSegment, audioSampleIndexEnd: Infinity });
  const out = [];
  for (const s of all.sort((a, b) => a.segmentId - b.segmentId)) {
    const end = Math.min(s.audioSampleIndexEnd, durableEnd(s.segmentId, s.audioSampleIndexStart));
    if (end > s.audioSampleIndexStart) {
      out.push({
        segment_id: s.segmentId,
        audio_sample_index_start: s.audioSampleIndexStart,
        audio_sample_index_end: end,
      });
    }
  }
  return out;
}

/**
 * 续传决策（纯函数）。
 * @param {object|null} record 快照记录 {sessionId, speakerId, meta, updatedAt}
 * @param {{userId: string, nowMs: number, chunkCount: number, sessionState: string|null}} ctx
 *   sessionState：服务端会话状态；null=会话不存在（404）；undefined=未查询
 * @returns {'skip-foreign'|'skip-active'|'skip-legacy'|'destroy-empty'|'drop'|'resume'}
 */
export function planResume(record, { userId, nowMs, chunkCount, sessionState }) {
  if (!record) return chunkCount > 0 ? 'skip-legacy' : 'destroy-empty';
  if (!belongsToUser(record, userId)) return 'skip-foreign';
  if (!isStale(record, nowMs)) return 'skip-active';
  // 会话不存在 / 已关闭（manifest 已产出，追加元数据会破坏其一致性）→ 无处可交
  if (sessionState === null || sessionState === 'CLOSED') return 'drop';
  return 'resume';
}

/**
 * 收尾一个残留库：上传分片 → 写元数据 → 删除本地库。
 *
 * @param {Object} deps
 * @param {import('./store.js').ChunkStore & {destroy: () => Promise<void>}} deps.store
 * @param {string} deps.userId
 * @param {() => number} [deps.now] 墙钟
 * @param {(sessionId: string) => Promise<string|null>} deps.getSessionState 404 → null
 * @param {(buffer: any, record: object) => any} deps.makeUploader 返回 ChunkUploader
 * @param {(record: object) => Promise<void>} deps.putMeta 失败抛错（含 status）
 * @param {(buffer: any) => any} deps.makeBuffer
 * @param {number} [deps.maxRounds] 启动续传不无限等待：网络不通就留待下次
 * @returns {Promise<{action: string, uploaded?: number, dropped?: number}>}
 */
export async function resumeLeftover({
  store, userId, now = () => Date.now(), getSessionState, makeUploader, putMeta, makeBuffer,
  maxRounds = 3,
}) {
  const record = await store.getMeta();
  const chunkCount = (await store.keys()).length;
  let sessionState;
  if (record && belongsToUser(record, userId) && isStale(record, now())) {
    sessionState = await getSessionState(record.sessionId);
  }
  const action = planResume(record, { userId, nowMs: now(), chunkCount, sessionState });
  if (action === 'destroy-empty' || action === 'drop') {
    await store.destroy();
    return { action, dropped: chunkCount };
  }
  if (action !== 'resume') return { action };

  const buffer = makeBuffer(store);
  const uploader = makeUploader(buffer, record);
  let rounds = 0;
  const r = await uploader.uploadUntilDone({
    wait: async (ms) => {
      rounds += 1;
      if (rounds >= maxRounds) {
        const e = new Error(t('网络不可用，留待下次续传'));
        e.deferred = true;
        throw e;
      }
      await new Promise((res) => setTimeout(res, Math.min(ms, 5000)));
    },
  });
  // 元数据：分片已全部入库后再写（服务端据此判定尾块齐备 → 自动关房）
  await putMeta(record);
  await store.destroy();
  return { action, uploaded: r.uploaded + r.skipped, dropped: r.dropped.length };
}

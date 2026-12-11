/**
 * 服务端参考轨录制器。
 *
 * 方案 v3.0 §3.3：
 *   - 按 **RTP timestamp 增量** 定位写盘（不按到达时刻、不用定时器盲写），
 *     彻底避免网络抖动导致的重复帧/丢帧；
 *   - 同步输出**四态 loss_mask**：0 正常 / 1 网络丢包补零 / 2 PLC 合成 / 3 录制器空窗；
 *   - 参考轨整场等长（跨 part 合计 == round(D × 16000 / 1000)），未进房/闭麦补零；
 *   - 方案 v3.1：参考轨来自实时上行，按 **16kHz 原样**保存（不升采样，节省 2/3 存储）；
 *     离线流水线补洞/对齐时再升到 48k，标注中以 source=ref 标明来源；
 *   - 主备切换：Leader 登记 last_written_rtp_ts，Standby 接管时比对，
 *     **重叠丢弃、空洞标 loss、空窗标 3**。
 *
 * 锚定方式（§3.3.3）：
 *   - `arrival`（默认）：以首帧到达服务端单调时钟锚定起始位置；
 *   - `abs_capture_time`：以首帧的客户端采集时刻锚定（需 SFU 透传该扩展头，
 *     M1 P7 第一项门禁验证；本地参考传输不提供该扩展，仅在合成帧测试中覆盖）。
 */
import {
  mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync, renameSync,
} from 'node:fs';
import { writeFile, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import {
  A, RECORDER, SESSION, maskLength, refSamples,
} from '../../../contracts/index.js';
import { md5Hex } from '../upload/store.js';

/** 参考轨帧长：20ms @16k（方案 v3.1：实时链路与参考轨均为 16k） */
const FRAME = A.LIVE_FRAME_SAMPLES;
const UINT32 = 0x1_0000_0000;

/**
 * 计算 uint32 RTP 时间戳差（处理回绕）。
 * @param {number} a
 * @param {number} b
 * @returns {number} a − b，按有符号 32 位回绕语义
 */
export function rtpDelta(a, b) {
  let d = (a - b) % UINT32;
  if (d > UINT32 / 2) d -= UINT32;
  if (d < -UINT32 / 2) d += UINT32;
  return d;
}

/**
 * 页缓冲复用池（进程级）。落盘完成的页归还池中供新页复用：避免每 30s 每人
 * 分配/释放 2.88MB 外部内存，降低 V8 major GC 频率（实测与下行转发叠加时
 * 会造成数百毫秒的事件循环停顿）。池上限 32 页 ≈ 92MB。
 */
const PAGE_POOL_MAX = 32;
/** @type {Map<number, Int16Array[]>} pageSamples → 空闲页 */
const pagePool = new Map();

function takePage(pageSamples) {
  const free = pagePool.get(pageSamples);
  const page = free?.pop();
  if (page) {
    page.fill(0);
    return page;
  }
  return new Int16Array(pageSamples);
}

function returnPage(page) {
  let free = pagePool.get(page.length);
  if (!free) {
    free = [];
    pagePool.set(page.length, free);
  }
  if (free.length < PAGE_POOL_MAX) free.push(page);
}

/**
 * 分页可增长 Int16 缓冲（避免一次性分配整场内存）。
 *
 * 可选**落盘溢出**（spillDir）：已写完的旧页写入磁盘并释放内存，读取时按需回读。
 * 45 分钟 × 15 人的参考轨（16k）若全驻内存约 1.3GB/场；溢出后每人常驻 ≤ 2 页（≈5.8MB）。
 * 溢出文件同时是进程崩溃后的恢复来源（见 ReferenceRecorder 构造）。
 */
class PagedInt16 {
  /**
   * @param {number} [pageSamples]
   * @param {string|null} [spillDir]
   */
  constructor(pageSamples = 1_440_000, spillDir = null) {
    this._pageSamples = pageSamples;
    /** @type {Array<Int16Array|undefined>} */
    this._pages = [];
    this._length = 0;
    this._spillDir = spillDir;
    /** @type {Set<number>} 已落盘（不在内存）的页号 */
    this._spilled = new Set();
    /**
     * @type {Map<number, Int16Array>} 正在异步写盘的页（写完前读取仍走内存副本）。
     * 落盘必须异步：同一会议所有人共享 T0、同一时刻跨页，同步写 N×2.88MB 会让
     * 事件循环停顿数百毫秒，所有会议的实时语音一起卡顿。
     */
    this._spilling = new Map();
    /** @type {Set<Promise<void>>} 未完成的写盘任务 */
    this._pending = new Set();
  }

  /** @returns {number} */
  get length() {
    return this._length;
  }

  /** @returns {number} */
  get pageSamples() {
    return this._pageSamples;
  }

  /** @returns {number} 当前驻留内存的页数（诊断/测试用） */
  get residentPages() {
    return this._pages.filter((p) => p !== undefined).length;
  }

  _pageFile(idx) {
    return join(this._spillDir, `p${idx}.pcm`);
  }

  /** @param {number} idx @returns {Int16Array} 从磁盘读回的页（独立拷贝） */
  _readSpilled(idx) {
    const b = readFileSync(this._pageFile(idx));
    const out = new Int16Array(this._pageSamples);
    out.set(new Int16Array(b.buffer, b.byteOffset, Math.min(b.byteLength >> 1, this._pageSamples)));
    return out;
  }

  /**
   * 取页用于写入：已落盘的页读回并重新驻留（迟到帧罕见，代价可接受）。
   * @param {number} idx
   * @returns {Int16Array}
   */
  _pageForWrite(idx) {
    while (idx >= this._pages.length) this._pages.push(undefined);
    let page = this._pages[idx];
    if (page === undefined) {
      if (this._spilling.has(idx)) {
        // 写盘途中又来迟到帧：收回内存副本继续写；写盘完成回调见页已驻留则不标记落盘
        page = this._spilling.get(idx);
      } else {
        page = this._spilled.has(idx) ? this._readSpilled(idx) : takePage(this._pageSamples);
      }
      this._spilled.delete(idx);
      this._pages[idx] = page;
    }
    return page;
  }

  /** @param {number} idx @returns {Int16Array|null} 只读取页；从未写过的页返回 null */
  _pageForRead(idx) {
    const page = this._pages[idx];
    if (page !== undefined) return page;
    const inflight = this._spilling.get(idx);
    if (inflight) return inflight;
    if (this._spilled.has(idx)) return this._readSpilled(idx);
    return null;
  }

  /** 异步读回落盘页（独立拷贝）。 */
  async _readSpilledAsync(idx) {
    const b = await readFile(this._pageFile(idx));
    const out = new Int16Array(this._pageSamples);
    out.set(new Int16Array(b.buffer, b.byteOffset, Math.min(b.byteLength >> 1, this._pageSamples)));
    return out;
  }

  /**
   * sliceRange 的异步版本：落盘页用异步 IO 读回，并在页之间让出事件循环。
   * @param {number} start
   * @param {number} end
   * @returns {Promise<Int16Array>}
   */
  async sliceRangeAsync(start, end) {
    const out = new Int16Array(Math.max(0, end - start));
    let pos = Math.max(0, start);
    while (pos < end) {
      const pageIdx = Math.floor(pos / this._pageSamples);
      const next = Math.min((pageIdx + 1) * this._pageSamples, end);
      // 内存页（含在途写盘页）必须同步拷贝：await 期间写盘完成会把页归还复用池并被他处改写
      let page = this._pages[pageIdx] ?? this._spilling.get(pageIdx) ?? null;
      if (!page && this._spilled.has(pageIdx)) page = await this._readSpilledAsync(pageIdx);
      if (page) {
        const off = pos % this._pageSamples;
        out.set(page.subarray(off, off + (next - pos)), pos - start);
      }
      pos = next;
      await new Promise((r) => setImmediate(r));
    }
    return out;
  }

  /**
   * 扩容到至少 n 个采样（新增部分视为 0；不预分配内存）。
   * @param {number} n
   */
  ensure(n) {
    if (n > this._length) this._length = n;
  }

  /**
   * @param {number} pos
   * @param {Int16Array} src
   */
  set(pos, src) {
    if (!Number.isInteger(pos) || pos < 0) {
      throw new Error(`PagedInt16.set 位置必须为非负整数：${pos}`);
    }
    let written = 0;
    while (written < src.length) {
      const abs = pos + written;
      const pageIdx = Math.floor(abs / this._pageSamples);
      const off = abs % this._pageSamples;
      const page = this._pageForWrite(pageIdx);
      const n = Math.min(src.length - written, this._pageSamples - off);
      page.set(src.subarray(written, written + n), off);
      written += n;
    }
    if (pos + src.length > this._length) this._length = pos + src.length;
  }

  /**
   * @param {number} pos
   * @returns {number}
   */
  get(pos) {
    if (pos < 0) return 0;
    const page = this._pageForRead(Math.floor(pos / this._pageSamples));
    return page ? page[pos % this._pageSamples] : 0;
  }

  /** @returns {Int16Array} 连续视图（拷贝） */
  toArray() {
    return this.sliceRange(0, this._length);
  }

  /**
   * 把 [start, end) 区间拷出为独立数组：未写入/越界部分补零。
   * 不物化整场缓冲：落盘页逐页回读。
   *
   * @param {number} start
   * @param {number} end 不含
   * @returns {Int16Array} 长度恰为 max(0, end - start)
   */
  sliceRange(start, end) {
    const out = new Int16Array(Math.max(0, end - start));
    let pos = Math.max(0, start);
    while (pos < end) {
      const pageIdx = Math.floor(pos / this._pageSamples);
      const next = Math.min((pageIdx + 1) * this._pageSamples, end);
      const page = this._pageForRead(pageIdx);
      if (page) {
        const off = pos % this._pageSamples;
        out.set(page.subarray(off, off + (next - pos)), pos - start);
      }
      pos = next;
    }
    return out;
  }

  /**
   * 把页号 < limit 的驻留页写盘并释放（无 spillDir 时不做任何事）。
   * @param {number} limit
   * @returns {number} 本次落盘页数
   */
  spillBelow(limit) {
    if (!this._spillDir) return 0;
    let n = 0;
    for (let i = 0; i < Math.min(limit, this._pages.length); i += 1) {
      const page = this._pages[i];
      if (page === undefined || this._spilling.has(i)) continue;
      mkdirSync(this._spillDir, { recursive: true });
      this._pages[i] = undefined;
      this._spilling.set(i, page);
      const file = this._pageFile(i);
      const tmp = `${file}.tmp`;
      const job = writeFile(tmp, Buffer.from(page.buffer, page.byteOffset, page.byteLength))
        .then(() => rename(tmp, file))
        .then(() => {
          // 写盘期间若被迟到帧收回驻留，则内存副本为准，不标记落盘
          if (this._pages[i] === undefined) {
            this._spilled.add(i);
            this._spilling.delete(i);
            returnPage(page);   // 已安全落盘：缓冲归还复用池
          }
        })
        .catch(() => {
          // 写盘失败：页退回内存（宁可多占内存也不丢音频）
          if (this._pages[i] === undefined) this._pages[i] = page;
        })
        .finally(() => {
          this._spilling.delete(i);
          this._pending.delete(job);
        });
      this._pending.add(job);
      n += 1;
    }
    return n;
  }

  /** 等待全部在途写盘完成。 */
  async drain() {
    while (this._pending.size > 0) await Promise.all([...this._pending]);
  }

  /** 从 spillDir 登记已有落盘页（进程重启恢复）。 @returns {number} 页数 */
  adoptSpilled() {
    if (!this._spillDir || !existsSync(this._spillDir)) return 0;
    let n = 0;
    for (const name of readdirSync(this._spillDir)) {
      const m = /^p(\d+)\.pcm$/.exec(name);
      if (!m) continue;
      const idx = Number(m[1]);
      if (this._pages[idx] !== undefined) continue;
      this._spilled.add(idx);
      this._length = Math.max(this._length, (idx + 1) * this._pageSamples);
      n += 1;
    }
    return n;
  }

  /** 释放全部内存与落盘文件（调用方须先 await drain()，否则在途写盘可能重建文件）。 */
  release() {
    this._pages = [];
    this._spilled.clear();
    this._spilling.clear();
    if (this._spillDir) rmSync(this._spillDir, { recursive: true, force: true });
  }
}

export class ReferenceRecorder {
  /**
   * @param {Object} opts
   * @param {string} opts.sessionId
   * @param {string} opts.speakerId
   * @param {number} opts.sampleRate
   * @param {import('../upload/store.js').ObjectStore} opts.store
   * @param {import('../orchestrator/clock.js').MonotonicClock} opts.clock
   * @param {number} opts.t0MonoMs 会话 T0（单调时钟）
   * @param {'arrival'|'abs_capture_time'} [opts.anchorMode]
   * @param {number} [opts.partNo]
   * @param {string|null} [opts.spillDir] 旧页落盘目录（null = 全驻内存，测试默认）
   */
  constructor({
    sessionId, speakerId, sampleRate, store, clock, t0MonoMs,
    anchorMode = 'arrival', partNo = 1, spillDir = null,
  }) {
    this.sessionId = sessionId;
    this.speakerId = speakerId;
    this.sampleRate = sampleRate;
    this._store = store;
    this._clock = clock;
    this._t0MonoMs = t0MonoMs;
    this.anchorMode = anchorMode;
    this.partNo = partNo;

    /** @type {Int16Array|null} */
    this._pcm = null;
    this._spillDir = spillDir;
    this._buf = new PagedInt16(undefined, spillDir);
    /** @type {Uint8Array|null} */
    this._mask = null;
    this._maskLen = 0;
    /** 下一次检查落盘的页号（写入头每跨过一页检查一次） */
    this._spillCheckPage = 0;
    /** @type {number} 从落盘目录恢复的页数（>0 表示进程重启后接续录制） */
    this.restoredPages = this._buf.adoptSpilled();
    if (this.restoredPages > 0) this._restoreMask();

    /** @type {number|null} 首帧 RTP 时间戳 */
    this._firstRtpTs = null;
    /** @type {number|null} 首帧在会话原始域的采样位置（锚点） */
    this._anchorSample = null;
    /** @type {number|null} 上一帧 RTP 时间戳 */
    this._lastRtpTs = null;
    /** @type {number|null} 上一帧序列号 */
    this._lastSeq = null;
    /** @type {number|null} 已写入的最大会话采样位置（用于连续性校验） */
    this._lastWrittenPos = null;
    /** @type {number|null} */
    this.lastWrittenRtpTs = null;
    /** @type {number|null} 主备切换后待标记 recorder_gap 的起点 */
    this._pendingGapFrom = null;

    /** @type {Array<{part:number, leader:string, startedMonoMs:number}>} */
    this.parts = [{ part: partNo, leader: null, startedMonoMs: clock.nowMs() }];
    /** @type {Array<{atMonoMs:number, fromPart:number, toPart:number, gapSamples:number}>} */
    this.switchovers = [];
    /** @type {number} */
    this.framesWritten = 0;
    /** @type {number} */
    this.lossFrames = 0;
    /** @type {number} */
    this.plcFrames = 0;
    /** @type {number} 客户端因闭麦未上行、按数字静音记入的帧数 */
    this.mutedFrames = 0;
    /** @type {boolean} */
    this._finalized = false;
  }

  /**
   * 会话原始域采样位置 ← 单调时钟毫秒。
   * @param {number} monoMs
   * @returns {number}
   */
  _sessionSample(monoMs) {
    return Math.round(((monoMs - this._t0MonoMs) * this.sampleRate) / 1000);
  }

  /**
   * 写入一帧。唯一写盘入口。
   *
   * @param {import('../../../contracts/protocol.js').MediaFrame} frame
   * @returns {{placed: number, skipped: boolean, reason?: string}}
   */
  write(frame) {
    if (this._finalized) throw new Error('录制器已 finalize，拒绝写入');
    if (!Number.isInteger(frame.rtpTs) || frame.rtpTs < 0) {
      throw new Error(`rtpTs 必须为非负整数：${frame.rtpTs}`);
    }
    if (!Number.isInteger(frame.seq) || frame.seq < 0) {
      throw new Error(`seq 必须为非负整数：${frame.seq}`);
    }
    if (!(frame.samples instanceof Int16Array) || frame.samples.length === 0) {
      throw new Error('samples 必须为非空 Int16Array');
    }
    if (frame.samples.length !== FRAME) {
      throw new Error(`帧采样点数必须为 ${FRAME}（20ms @${this.sampleRate}），实际 ${frame.samples.length}`);
    }

    // ── 首帧：确定锚点 ──
    if (this._firstRtpTs === null) {
      this._firstRtpTs = frame.rtpTs;
      this._anchorSample = this._computeAnchor(frame);
      this._lastRtpTs = frame.rtpTs;
      this._lastSeq = frame.seq;
    }

    // ── 按 RTP 时间戳增量定位（不按到达时刻） ──
    const relSamples = rtpDelta(frame.rtpTs, this._firstRtpTs);
    const pos = this._anchorSample + relSamples;

    // ── 连续性：丢弃与已写入区间完全重叠的帧（Standby 接管场景） ──
    if (this._lastWrittenPos !== null && pos + FRAME <= this._lastWrittenPos) {
      return { placed: pos, skipped: true, reason: 'overlap' };
    }

    // ── 越过会话硬上限的帧：丢弃。防止异常/恶意 rtpTs 跳变把缓冲撑到数 GB ──
    const maxPos = Math.ceil(((SESSION.MAX_SEC * 1000 + SESSION.CLOSE_TOLERANCE_MS) * this.sampleRate) / 1000);
    if (pos > maxPos) {
      return { placed: pos, skipped: true, reason: 'beyond_max' };
    }

    // ── 整帧早于 T0：丢弃（不写盘、不标掩码），仅推进 RTP/seq 跟踪 ──
    if (pos + FRAME <= 0) {
      this._lastRtpTs = frame.rtpTs;
      this._lastSeq = frame.seq;
      return { placed: pos, skipped: true, reason: 'before_t0' };
    }

    // ── 主备切换后的空窗：新 part 首帧落点之前全部标 recorder_gap ──
    // 延迟到首帧到达才标记：切换时刻无法预知 Standby 首个包的位置。
    let justSwitched = false;
    if (this._pendingGapFrom !== null) {
      const gapSamples = pos - this._pendingGapFrom;
      if (gapSamples > 0) {
        this._markGap(this._pendingGapFrom, gapSamples, RECORDER.MASK_RECORDER_GAP);
      }
      this._pendingGapFrom = null;
      justSwitched = true;
    }

    // ── 序列号缺口 → 空洞标 loss（补零） ──
    // 切换后的首帧不按 seq 缺口标 loss：空窗已由 recorder_gap 覆盖，
    // 否则同一段空洞会被 recorder_gap 与 loss 重复标注。
    //
    // 闭麦不上行：客户端在恢复上行的首帧声明 mutedFrames（紧邻本帧之前因闭麦而
    // 未发送的帧数）。这部分是**数字静音**而非丢包：音频保持零、掩码记 MASK_OK，
    // 与此前客户端发送全零帧时的参考轨逐位一致。缺口中更早的部分仍按 loss 处理
    // （mutedFrames 只能解释紧邻本帧的那一段，钳到 seq 缺口之内，防伪造）。
    if (this._lastSeq !== null && !justSwitched) {
      const seqGap = frame.seq - this._lastSeq;
      if (seqGap > 1) {
        const declared = Number.isInteger(frame.mutedFrames) && frame.mutedFrames > 0
          ? frame.mutedFrames : 0;
        const muted = Math.min(declared, seqGap - 1);
        if (muted > 0) {
          this._markRange(pos - muted * FRAME, muted * FRAME, RECORDER.MASK_OK);
          this.mutedFrames += muted;
        }
        const lost = seqGap - 1 - muted;
        if (lost > 0) {
          const gapFrames = Math.min(lost, RECORDER.MAX_SEQ_GAP_FRAMES);
          const lossEnd = pos - muted * FRAME;
          this._markGap(lossEnd - gapFrames * FRAME, gapFrames * FRAME, RECORDER.MASK_LOSS);
          this.lossFrames += gapFrames;
        }
      }
    }

    // ── 写入音频（早于 T0 的部分裁掉） ──
    const srcOffset = pos < 0 ? -pos : 0;
    const dstPos = pos < 0 ? 0 : pos;
    const n = FRAME - srcOffset;
    this._buf.ensure(dstPos + n);
    this._buf.set(dstPos, srcOffset === 0 ? frame.samples : frame.samples.subarray(srcOffset));

    // ── 写入掩码 ──
    const maskVal = frame.plc ? RECORDER.MASK_PLC : RECORDER.MASK_OK;
    this._markRange(dstPos, n, maskVal);
    if (frame.plc) this.plcFrames += 1;

    this._lastRtpTs = frame.rtpTs;
    this._lastSeq = frame.seq;
    this._lastWrittenPos = Math.max(this._lastWrittenPos ?? 0, dstPos + n);
    this.lastWrittenRtpTs = frame.rtpTs;
    this.framesWritten += 1;
    this._maybeSpill(dstPos);
    return { placed: pos, skipped: false };
  }

  /**
   * 写入头跨页时，把"当前页之前 1 页"以前的旧页落盘（保留 2 页供迟到帧 / 主备重叠）。
   * @param {number} headPos
   */
  _maybeSpill(headPos) {
    if (!this._spillDir) return;
    const page = Math.floor(headPos / this._buf.pageSamples);
    if (page < this._spillCheckPage) return;
    this._spillCheckPage = page + 1;
    if (this._buf.spillBelow(page - 1) > 0) {
      // 掩码快照必须在页数据落盘**之后**写：否则崩溃时掩码标 OK 而页文件缺失，
      // 恢复出的是"标记正常的静音"——比标 loss 更糟（验收无法识别）
      // 且只覆盖**已落盘的页**：内存中的页崩溃即丢，其掩码若被持久化为 OK 同样会误导验收
      const limitFrames = Math.floor(((page - 1) * this._buf.pageSamples) / FRAME);
      const jobs = [...this._buf._pending];
      Promise.all(jobs).then(() => this._persistMask(limitFrames)).catch(() => {});
    }
  }

  _maskFile() {
    return join(this._spillDir, 'mask.bin');
  }

  /** 掩码随落盘页一起持久化（很小：45 分钟 ≈ 135KB），供崩溃恢复。 */
  _persistMask(limitFrames = this._maskLen) {
    if (!this._mask || this._released) return;
    mkdirSync(this._spillDir, { recursive: true });
    const tmp = `${this._maskFile()}.tmp`;
    const n = Math.min(this._maskLen, limitFrames);
    writeFileSync(tmp, Buffer.from(this._mask.buffer, this._mask.byteOffset, n));
    renameSync(tmp, this._maskFile());
  }

  _restoreMask() {
    try {
      const b = readFileSync(this._maskFile());
      this._mask = new Uint8Array(b);
      this._maskLen = b.length;
      // 掩码之后的区间（崩溃前仍在内存、未落盘）默认 loss：由 _markRange 扩容时填充
    } catch {
      // 无掩码快照：落盘页内容保留，但区间按 loss 处理（默认值）
    }
  }

  /**
   * 计算锚点（会话原始域采样位置）。
   * @param {object} frame
   * @returns {number}
   */
  _computeAnchor(frame) {
    if (this.anchorMode === 'abs_capture_time' && frame.absCaptureTimeNtp) {
      // 客户端采集时刻（NTP）→ 需要服务端 NTP 映射；本地参考传输不提供，
      // 此分支仅在合成帧测试中覆盖。生产实现须先验证 SFU 透传（M1 P7 第一项门禁）。
      const { seconds, fraction } = frame.absCaptureTimeNtp;
      const captureMs = seconds * 1000 + (fraction / 0x1_0000_0000) * 1000;
      return this._sessionSample(captureMs);
    }
    // 默认：首帧到达服务端单调时钟（方案 §3.3.1）
    return this._sessionSample(frame.arrivalMonoMs);
  }

  /**
   * 标记一段区间的掩码。
   * @param {number} pos 起始采样位置
   * @param {number} samples 采样数
   * @param {number} value 掩码值
   */
  _markRange(pos, samples, value) {
    if (pos < 0) {
      samples += pos;
      pos = 0;
    }
    if (samples <= 0) return;
    const end = pos + samples;
    const needLen = Math.ceil(end / FRAME);
    if (needLen > this._maskLen) {
      const grown = new Uint8Array(Math.max(needLen, Math.ceil(this._maskLen * 1.5) || 1024));
      if (this._mask) grown.set(this._mask.subarray(0, this._maskLen));
      // 未覆盖的帧默认为 loss（1）：参考轨中既无音频也无标记的区间不可信
      grown.fill(RECORDER.MASK_LOSS, this._maskLen);
      this._mask = grown;
      this._maskLen = needLen;
    }
    const f0 = Math.floor(pos / FRAME);
    const f1 = Math.ceil(end / FRAME);
    for (let f = f0; f < f1; f += 1) this._mask[f] = value;
  }

  /**
   * 标记空洞（不写音频，只写掩码）。
   * @param {number} pos
   * @param {number} samples
   * @param {number} value
   */
  _markGap(pos, samples, value) {
    this._markRange(pos, samples, value);
  }

  /**
   * 主备切换：结束当前 part，开启新 part，空窗标 MASK_RECORDER_GAP。
   *
   * 连续性校验（方案 §3.3.1）：
   *   - 客户端 RTP 时间戳与序列号在整场连续，切换后**不得重新锚定**；
   *   - Standby 收到与 Leader 重叠的帧 → 丢弃（write() 内处理）；
   *   - Leader 末端到 Standby 首帧之间的空窗 → 标 recorder_gap（延迟标记）。
   *
   * @param {Object} [opts]
   * @param {string} [opts.leaderIdentity]
   * @param {number} [opts.lastWrittenRtpTs] Leader 崩溃前最后写入的 RTP 时间戳
   * @returns {{fromPart:number, toPart:number, atMonoMs:number, gapSamples:number}}
   */
  switchover({ leaderIdentity = null, lastWrittenRtpTs = null } = {}) {
    if (this._finalized) throw new Error('录制器已 finalize，拒绝切换');
    const fromPart = this.partNo;
    const toPart = fromPart + 1;
    const atMonoMs = this._clock.nowMs();

    // 若已知 Leader 最后写入的 RTP 时间戳，据此校正"已写入末端"，
    // 供后续 write() 的重叠判定使用（锚点沿用本 part，不重新锚定）
    if (lastWrittenRtpTs !== null && this._firstRtpTs !== null) {
      const rel = rtpDelta(lastWrittenRtpTs, this._firstRtpTs);
      const leaderEnd = this._anchorSample + rel + FRAME;
      this._lastWrittenPos = Math.max(this._lastWrittenPos ?? 0, leaderEnd);
      this.lastWrittenRtpTs = lastWrittenRtpTs;
    }

    // 空窗起点 = Leader 已写入末端；终点待 Standby 首帧到达后再确定
    const gapStart = this._lastWrittenPos ?? 0;
    this._pendingGapFrom = gapStart;
    const gapEnd = this._sessionSample(atMonoMs);
    const gapSamples = Math.max(0, gapEnd - gapStart);

    this.parts.push({ part: toPart, leader: leaderIdentity, startedMonoMs: atMonoMs });
    this.switchovers.push({ atMonoMs, fromPart, toPart, gapSamples });
    this.partNo = toPart;
    // 不重置 _firstRtpTs / _anchorSample / _lastRtpTs / _lastSeq：
    // 客户端 RTP 时间戳与序列号在整场连续，主备切换不改变定位基准
    return { fromPart, toPart, atMonoMs, gapSamples };
  }

  /**
   * 结束并落盘**单个** part：把缓冲裁剪/补零到该 part 的区间长度，写入对象存储。
   *
   * @param {Object} opts
   * @param {number} opts.partStartSample 本 part 在会话原始域的起始位置
   * @param {number} opts.partEndSample 本 part 在会话原始域的结束位置（不含）
   * @returns {Promise<object>} RefPartMeta
   */
  async finalizePart({ partStartSample, partEndSample }) {
    if (this._finalized) throw new Error('录制器已 finalize');
    const meta = await this._writePart({
      partNo: this.partNo, partStartSample, partEndSample,
    });
    this._finalized = true;
    return meta;
  }

  /**
   * 结束并落盘**整场**：按 `RECORDER.MAX_SAMPLES_PER_PART` 切成多个 part。
   *
   * 为什么必须切分：45 分钟会话的参考轨为 129,600,000 采样（≈247MB）。整场当作
   * 单个 part 落盘时，`finalizePart` 需**一次连续分配**整场缓冲，在内存受限的宿主上
   * 会直接分配失败。切分后单次分配降到 ≤ MAX_SAMPLES_PER_PART（≈27.5MB）。
   *
   * 注意：峰值并不等于"一个 part"。V8 不会及时回收大 ArrayBuffer，实测 45 分钟会话
   * 峰值约 3 个 part（≈82MB arrayBuffers）。不要为了压低峰值而复用输出缓冲——
   * `pcmBytes` 是该缓冲的视图，若存储实现异步持有它，复用会静默损坏已落盘数据。
   *
   * 各 part 的 `sample_count` 之和严格等于 `totalSamples`（参考轨整场等长，
   * 方案 §2.2 不变量 3），最后一个 part 吸收余数。
   *
   * @param {Object} opts
   * @param {number} opts.totalSamples 会话原始域总采样点数
   * @returns {Promise<Array<object>>} RefPartMeta[]，按 part 号升序
   */
  async finalizeAll({ totalSamples }) {
    if (this._finalized) throw new Error('录制器已 finalize');
    if (!Number.isInteger(totalSamples) || totalSamples <= 0) {
      throw new Error(`totalSamples 必须为正整数：${totalSamples}`);
    }
    const max = RECORDER.MAX_SAMPLES_PER_PART;
    /** @type {Array<object>} */
    const out = [];
    // part 号从当前 partNo 起接续：主备切换已消耗的 part 号不复用
    let partNo = this.partNo;
    let start = 0;
    while (start < totalSamples) {
      const end = Math.min(start + max, totalSamples);
      out.push(await this._writePart({ partNo, partStartSample: start, partEndSample: end }));
      start = end;
      partNo += 1;
    }
    this._finalized = true;
    await this.release();
    return out;
  }

  /** 释放缓冲（内存 + 落盘文件）。finalize 后调用；多会议长期运行防内存泄漏。 */
  async release() {
    await this._buf.drain();
    this._released = true;
    this._buf.release();
    this._mask = null;
    this._maskLen = 0;
  }

  /**
   * 落盘一个 part（不改变 finalized 标志，供 finalizePart / finalizeAll 共用）。
   *
   * @param {Object} opts
   * @param {number} opts.partNo
   * @param {number} opts.partStartSample
   * @param {number} opts.partEndSample
   * @returns {Promise<object>} RefPartMeta
   */
  async _writePart({ partNo, partStartSample, partEndSample }) {
    if (partEndSample <= partStartSample) {
      throw new Error(`part 区间非法：[${partStartSample}, ${partEndSample})`);
    }
    const partLen = partEndSample - partStartSample;

    // 只拷出本 part 区间（超出区间截断、不足补零），不物化整场缓冲；异步读盘不阻塞事件循环
    const out = await this._buf.sliceRangeAsync(partStartSample, partEndSample);

    // 掩码：按 part 区间裁剪，长度 = ceil(partLen / FRAME)
    const mLen = maskLength(partLen);
    const mask = new Uint8Array(mLen).fill(RECORDER.MASK_LOSS);
    if (this._mask) {
      const f0 = Math.floor(partStartSample / FRAME);
      const f1 = Math.min(this._maskLen, f0 + mLen);
      if (f1 > f0) mask.set(this._mask.subarray(f0, f1), 0);
    }

    const pcmBytes = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
    const maskBytes = Buffer.from(mask.buffer, mask.byteOffset, mask.byteLength);
    const objectKey = `ref/${this.sessionId}/${this.speakerId}_p${partNo}.pcm`;
    const maskObjectKey = `ref/${this.sessionId}/${this.speakerId}_p${partNo}.mask`;

    const pcmMd5 = md5Hex(pcmBytes);
    const maskMd5 = md5Hex(maskBytes);
    await this._store.put(objectKey, pcmBytes, {
      'sample-rate': String(this.sampleRate),
      'sample-count': String(partLen),
      part: String(partNo),
      md5: pcmMd5,
    });
    await this._store.put(maskObjectKey, maskBytes, {
      'mask-length': String(mLen),
      part: String(partNo),
      md5: maskMd5,
    });

    return {
      part: partNo,
      object_key: objectKey,
      mask_object_key: maskObjectKey,
      sample_rate: this.sampleRate,
      sample_count: partLen,
      mask_length: mLen,
      t0_offset_ms: Math.round((partStartSample * 1000) / this.sampleRate),
      md5: pcmMd5,
      mask_md5: maskMd5,
    };
  }

  /** 统计信息（诊断用）。 */
  stats() {
    return {
      partNo: this.partNo,
      framesWritten: this.framesWritten,
      lossFrames: this.lossFrames,
      plcFrames: this.plcFrames,
      mutedFrames: this.mutedFrames,
      anchorMode: this.anchorMode,
      anchorSample: this._anchorSample,
      bufferedSamples: this._buf.length,
      maskLength: this._maskLen,
    };
  }
}

/**
 * 录制器注册表：管理一个 session 内所有说话人的录制器与主备切换。
 */
export class RecorderRegistry {
  /**
   * @param {Object} deps
   * @param {import('../upload/store.js').ObjectStore} deps.store
   * @param {import('../orchestrator/clock.js').MonotonicClock} deps.clock
   * @param {string|null} [deps.spoolRoot] 参考轨旧页落盘根目录（生产必配；null = 全驻内存）
   */
  constructor({ store, clock, spoolRoot = null }) {
    this._store = store;
    this._clock = clock;
    this._spoolRoot = spoolRoot;
    /** @type {Map<string, Promise<unknown>>} sessionId → finalize 串行链 */
    this._finalizeChain = new Map();
    /** @type {Map<string, Map<string, ReferenceRecorder>>} sessionId → speakerId → recorder */
    this._bySession = new Map();
    /** @type {Map<string, object>} sessionId → recorderInfo */
    this._info = new Map();
    /** @type {Map<string, Array<object>>} sessionId → finalized parts per speaker */
    this._finalized = new Map();
  }

  /**
   * @param {string} sessionId
   * @param {string} speakerId
   * @param {number} t0MonoMs
   * @param {'arrival'|'abs_capture_time'} [anchorMode]
   * @returns {ReferenceRecorder}
   */
  ensure(sessionId, speakerId, t0MonoMs, anchorMode = 'arrival') {
    if (!this._bySession.has(sessionId)) this._bySession.set(sessionId, new Map());
    const m = this._bySession.get(sessionId);
    if (!m.has(speakerId)) {
      if (this._finalized.get(sessionId)?.has(speakerId)) {
        throw new Error(`参考轨已 finalize，拒绝写入：${sessionId}/${speakerId}`);
      }
      m.set(speakerId, this._newRecorder(sessionId, speakerId, t0MonoMs, anchorMode));
    }
    return m.get(speakerId);
  }

  /**
   * @param {string} sessionId
   * @param {string} speakerId
   * @returns {ReferenceRecorder|null}
   */
  get(sessionId, speakerId) {
    return this._bySession.get(sessionId)?.get(speakerId) ?? null;
  }

  /**
   * 某 session 已建立录制器的说话人列表（升序）。
   * @param {string} sessionId
   * @returns {string[]}
   */
  speakersOf(sessionId) {
    const m = this._bySession.get(sessionId);
    return m ? [...m.keys()].sort() : [];
  }

  /**
   * 设定当前 Leader，**不产生新的 part**。
   *
   * 仅用于 Leader 首次就位。领导权**变更**必须走 `switchoverAll`，
   * 否则会漏掉 part 边界与 `loss_mask=3` 的空窗标注（方案 §3.3.1）。
   *
   * @param {string} sessionId
   * @param {string|null} identity
   */
  setLeader(sessionId, identity) {
    this._infoFor(sessionId).leader_identity = identity;
  }

  /**
   * 全部说话人主备切换。
   * @param {string} sessionId
   * @param {string} leaderIdentity
   * @param {Map<string, number>} [lastWrittenRtpTs] speakerId → Leader 最后写入的 rtpTs
   */
  switchoverAll(sessionId, leaderIdentity, lastWrittenRtpTs = new Map()) {
    const m = this._bySession.get(sessionId);
    if (!m) return;
    for (const [speakerId, rec] of m.entries()) {
      rec.switchover({
        leaderIdentity,
        lastWrittenRtpTs: lastWrittenRtpTs.get(speakerId) ?? null,
      });
    }
    const info = this._infoFor(sessionId);
    info.leader_identity = leaderIdentity;
  }

  /**
   * 结束 session：把所有录制器按 part 区间落盘。
   *
   * 参考轨整场等长：各 part 的 `sample_count` 之和 == round(D × 16000 / 1000)
   * （方案 §2.2 不变量 3）。长会话按 `RECORDER.MAX_SAMPLES_PER_PART` 切成多个 part。
   *
   * @param {string} sessionId
   * @param {number} durationMs
   * @returns {Promise<Map<string, Array<object>>>} speakerId → RefPartMeta[]
   */
  async finalizeSession(sessionId, durationMs, speakerIds = []) {
    // 同一 session 的 finalize 串行执行：tick / end / manifest / 自动关房可能并发触发
    const prev = this._finalizeChain.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(() => this._finalizeNow(sessionId, durationMs, speakerIds));
    this._finalizeChain.set(sessionId, next);
    return next;
  }

  /**
   * 幂等 finalize：已 finalize 的说话人跳过；内存中无录制器的说话人
   * （进程重启丢失 / 从未发送媒体帧）从落盘页恢复，或产出整场"全 loss"参考轨，
   * 保证 manifest 不变量 I3（参考轨整场等长）对每名说话人都成立。
   */
  async _finalizeNow(sessionId, durationMs, speakerIds) {
    const totalSamples = refSamples(durationMs);
    const done = this._finalized.get(sessionId) ?? new Map();
    this._finalized.set(sessionId, done);
    const m = this._bySession.get(sessionId) ?? new Map();
    const ids = new Set([...m.keys(), ...speakerIds, ...this._spooledSpeakers(sessionId)]);
    // 领导权时间线在录制器释放前固化
    this.recorderInfo(sessionId);
    for (const speakerId of [...ids].sort()) {
      if (done.has(speakerId)) continue;
      const rec = m.get(speakerId) ?? this._newRecorder(sessionId, speakerId, 0, 'arrival');
      const parts = await rec.finalizeAll({ totalSamples });
      await this._store.put(
        `ref/${sessionId}/${speakerId}.done.json`,
        Buffer.from(JSON.stringify({ total_samples: totalSamples, parts }), 'utf8'),
      );
      done.set(speakerId, parts);
      m.delete(speakerId);
    }
    this._bySession.delete(sessionId);
    await this._store.put(
      `ref/${sessionId}/recorder.json`,
      Buffer.from(JSON.stringify(this._infoFor(sessionId)), 'utf8'),
    );
    if (this._spoolRoot) rmSync(join(this._spoolRoot, sessionId), { recursive: true, force: true });
    return new Map(done);
  }

  /**
   * 进程启动时从对象存储恢复已 finalize 的参考轨索引与领导权时间线。
   * 只认 `.done.json` 完成标记：finalize 中途崩溃的说话人不会被误认为完整。
   * @returns {Promise<number>} 恢复的说话人数
   */
  async rehydrate() {
    let n = 0;
    for (const key of await this._store.list('ref/')) {
      const mm = /^ref\/([^/]+)\/([^/]+)\.done\.json$/.exec(key);
      const mi = /^ref\/([^/]+)\/recorder\.json$/.exec(key);
      try {
        if (mm) {
          const { parts } = JSON.parse((await this._store.get(key)).toString('utf8'));
          if (!this._finalized.has(mm[1])) this._finalized.set(mm[1], new Map());
          this._finalized.get(mm[1]).set(mm[2], parts);
          n += 1;
        } else if (mi) {
          this._info.set(mi[1], JSON.parse((await this._store.get(key)).toString('utf8')));
        }
      } catch {
        // 损坏的标记文件：忽略，该说话人将在下次 finalize 时重新落盘
      }
    }
    return n;
  }

  /** @returns {string[]} 落盘目录里存在的说话人（进程重启前在录） */
  _spooledSpeakers(sessionId) {
    if (!this._spoolRoot) return [];
    const dir = join(this._spoolRoot, sessionId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  }

  _newRecorder(sessionId, speakerId, t0MonoMs, anchorMode) {
    return new ReferenceRecorder({
      sessionId, speakerId, sampleRate: A.LIVE_SAMPLE_RATE,
      store: this._store, clock: this._clock, t0MonoMs, anchorMode,
      spillDir: this._spoolRoot ? join(this._spoolRoot, sessionId, speakerId) : null,
    });
  }

  /** 诊断：当前驻留内存的参考轨页数（各会话合计）。 */
  residentPages() {
    let n = 0;
    for (const m of this._bySession.values()) {
      for (const r of m.values()) n += r._buf.residentPages;
    }
    return n;
  }

  /**
   * @param {string} sessionId
   * @param {string} speakerId
   * @returns {Array<object>}
   */
  partsFor(sessionId, speakerId) {
    return this._finalized.get(sessionId)?.get(speakerId) ?? [];
  }

  /**
   * session 级录制器信息（manifest 的 `recorder` 字段）。
   *
   * `parts` / `switchovers` 描述**主备领导权时间线**；每名说话人的存储分片见
   * manifest 的 `speakers[].ref_parts`。两者各自独立编号，勿混用。
   *
   * @param {string} sessionId
   * @returns {{leader_identity: string|null, parts: Array<object>, switchovers: Array<object>}}
   */
  recorderInfo(sessionId) {
    const info = this._infoFor(sessionId);
    // switchoverAll 保证同一 session 内所有录制器同步切换，故任取其一即可代表领导权时间线
    const first = this._bySession.get(sessionId)?.values().next().value;
    if (first) {
      // 转成 §2.2 manifest 约定的 snake_case 字段名
      info.parts = first.parts.map((p) => ({
        part: p.part,
        leader: p.leader,
        started_mono_ms: p.startedMonoMs,
      }));
      info.switchovers = first.switchovers.map((s) => ({
        at_mono_ms: s.atMonoMs,
        from_part: s.fromPart,
        to_part: s.toPart,
        // gap_samples 超出 §2.2 示例字段，用于诊断 loss_mask=3 的空窗长度
        gap_samples: s.gapSamples,
      }));
    }
    return info;
  }

  /** @param {string} sessionId */
  _infoFor(sessionId) {
    if (!this._info.has(sessionId)) {
      this._info.set(sessionId, { leader_identity: null, parts: [], switchovers: [] });
    }
    return this._info.get(sessionId);
  }
}

export { PagedInt16 };

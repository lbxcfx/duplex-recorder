/**
 * 服务端参考轨录制器。
 *
 * 方案 v3.0 §3.3：
 *   - 按 **RTP timestamp 增量** 定位写盘（不按到达时刻、不用定时器盲写），
 *     彻底避免网络抖动导致的重复帧/丢帧；
 *   - 同步输出**四态 loss_mask**：0 正常 / 1 网络丢包补零 / 2 PLC 合成 / 3 录制器空窗；
 *   - 参考轨整场等长（跨 part 合计 == round(D × 48000 / 1000)），未进房/闭麦补零；
 *   - 主备切换：Leader 登记 last_written_rtp_ts，Standby 接管时比对，
 *     **重叠丢弃、空洞标 loss、空窗标 3**。
 *
 * 锚定方式（§3.3.3）：
 *   - `arrival`（默认）：以首帧到达服务端单调时钟锚定起始位置；
 *   - `abs_capture_time`：以首帧的客户端采集时刻锚定（需 SFU 透传该扩展头，
 *     M1 P7 第一项门禁验证；本地参考传输不提供该扩展，仅在合成帧测试中覆盖）。
 */
import { A, RECORDER, maskLength } from '../../../contracts/index.js';
import { md5Hex } from '../upload/store.js';

const FRAME = A.FRAME_SAMPLES_RAW;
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
 * 分页可增长 Int16 缓冲（避免一次性分配整场内存）。
 */
class PagedInt16 {
  /** @param {number} pageSamples */
  constructor(pageSamples = 1_440_000) {
    this._pageSamples = pageSamples;
    /** @type {Int16Array[]} */
    this._pages = [];
    this._length = 0;
  }

  /** @returns {number} */
  get length() {
    return this._length;
  }

  /**
   * 扩容到至少 n 个采样（新增部分填 0）。
   * @param {number} n
   */
  ensure(n) {
    while (this._length < n) {
      const pageIdx = Math.floor(this._length / this._pageSamples);
      if (pageIdx >= this._pages.length) {
        this._pages.push(new Int16Array(this._pageSamples));
      }
      this._length = Math.min(n, (pageIdx + 1) * this._pageSamples);
    }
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
      while (pageIdx >= this._pages.length) this._pages.push(new Int16Array(this._pageSamples));
      const page = this._pages[pageIdx];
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
    const pageIdx = Math.floor(pos / this._pageSamples);
    if (pageIdx >= this._pages.length) return 0;
    return this._pages[pageIdx][pos % this._pageSamples];
  }

  /** @returns {Int16Array} 连续视图（拷贝） */
  toArray() {
    const out = new Int16Array(this._length);
    let off = 0;
    for (const p of this._pages) {
      const n = Math.min(p.length, this._length - off);
      if (n <= 0) break;
      out.set(p.subarray(0, n), off);
      off += n;
    }
    return out;
  }

  /**
   * 把 [start, end) 区间拷出为独立数组：未分配/越界部分补零。
   *
   * 与 `toArray().subarray()` 的区别：**不物化整场缓冲**。45 分钟会话的整场
   * 缓冲为 129,600,000 采样（≈259MB），按 part 落盘时只需一次拷出一个 part。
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
      const page = this._pages[pageIdx];
      if (page === undefined) {
        // 该页从未分配 → 保持 0，直接跳到下一页边界
        pos = Math.min((pageIdx + 1) * this._pageSamples, end);
        continue;
      }
      const off = pos % this._pageSamples;
      const n = Math.min(end - pos, this._pageSamples - off);
      out.set(page.subarray(off, off + n), pos - start);
      pos += n;
    }
    return out;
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
   */
  constructor({
    sessionId, speakerId, sampleRate, store, clock, t0MonoMs,
    anchorMode = 'arrival', partNo = 1,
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
    this._buf = new PagedInt16();
    /** @type {Uint8Array|null} */
    this._mask = null;
    this._maskLen = 0;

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
    if (this._lastSeq !== null && !justSwitched) {
      const seqGap = frame.seq - this._lastSeq;
      if (seqGap > 1) {
        const gapFrames = Math.min(seqGap - 1, RECORDER.MAX_SEQ_GAP_FRAMES);
        this._markGap(pos - gapFrames * FRAME, gapFrames * FRAME, RECORDER.MASK_LOSS);
        this.lossFrames += gapFrames;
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
    return { placed: pos, skipped: false };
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
    return out;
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

    // 只拷出本 part 区间（超出区间截断、不足补零），不物化整场缓冲
    const out = this._buf.sliceRange(partStartSample, partEndSample);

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

    await this._store.put(objectKey, pcmBytes, {
      'sample-rate': String(this.sampleRate),
      'sample-count': String(partLen),
      part: String(partNo),
      md5: md5Hex(pcmBytes),
    });
    await this._store.put(maskObjectKey, maskBytes, {
      'mask-length': String(mLen),
      part: String(partNo),
      md5: md5Hex(maskBytes),
    });

    return {
      part: partNo,
      object_key: objectKey,
      mask_object_key: maskObjectKey,
      sample_rate: this.sampleRate,
      sample_count: partLen,
      mask_length: mLen,
      t0_offset_ms: Math.round((partStartSample * 1000) / this.sampleRate),
      md5: md5Hex(pcmBytes),
      mask_md5: md5Hex(maskBytes),
    };
  }

  /** 统计信息（诊断用）。 */
  stats() {
    return {
      partNo: this.partNo,
      framesWritten: this.framesWritten,
      lossFrames: this.lossFrames,
      plcFrames: this.plcFrames,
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
   */
  constructor({ store, clock }) {
    this._store = store;
    this._clock = clock;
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
      m.set(speakerId, new ReferenceRecorder({
        sessionId, speakerId, sampleRate: A.RAW_SAMPLE_RATE,
        store: this._store, clock: this._clock, t0MonoMs, anchorMode,
      }));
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
   * 参考轨整场等长：各 part 的 `sample_count` 之和 == round(D × 48000 / 1000)
   * （方案 §2.2 不变量 3）。长会话按 `RECORDER.MAX_SAMPLES_PER_PART` 切成多个 part。
   *
   * @param {string} sessionId
   * @param {number} durationMs
   * @returns {Promise<Map<string, Array<object>>>} speakerId → RefPartMeta[]
   */
  async finalizeSession(sessionId, durationMs) {
    const m = this._bySession.get(sessionId);
    if (!m) return new Map();
    const totalSamples = Math.round((durationMs * A.RAW_SAMPLE_RATE) / 1000);
    /** @type {Map<string, Array<object>>} */
    const out = new Map();
    for (const [speakerId, rec] of m.entries()) {
      out.set(speakerId, await rec.finalizeAll({ totalSamples }));
    }
    this._finalized.set(sessionId, out);
    return out;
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

/**
 * M8 采集引擎：AudioWorklet 采集 + 闭麦分段 + 媒体帧组装。
 *
 * 方案 §3.2 / §5.3：
 *   - 四项音频处理（回声消除/降噪/自动增益/语音隔离）**全部关闭**
 *   - `stopMicTrackOnMute: false`：闭麦不释放底层轨道 → 开麦零延迟、零 getUserMedia、采样率恒定
 *   - 闭麦边界以 worklet 回报的 `audio_sample_index` 为**权威**，`click_mono_ms` 仅诊断用
 *   - 闭麦不录：闭麦期间不产出本地分片数据，但**继续发布全零静音帧**——
 *     等价 LiveKit `dtx:false` + `stopMicTrackOnMute:false`，参考轨保持连续
 *     （§3.2 明示的设计依赖：若闭麦断流，参考轨会留下真实缺口被标 loss）
 *
 * 输出三条流：
 *   - `onSamples(samples, startSampleIndex)`  每个音频量子，供 M9 分块
 *   - `onMediaFrame(frame)`                   每 960 采样一帧，供 M6 传输
 *   - `onSegmentStart/End(segment)`           开麦分段，供 manifest
 */
import { A, CAPTURE, MUTE } from '../../../contracts/index.js';
import { WORKLET_MSG } from './worklet-protocol.js';

/**
 * getUserMedia 约束：四项处理必须全关（方案 §5.3）。
 * 取值来自契约层，禁止在此硬编码。
 */
export const CAPTURE_CONSTRAINTS = Object.freeze({
  echoCancellation: CAPTURE.ECHO_CANCELLATION,
  noiseSuppression: CAPTURE.NOISE_SUPPRESSION,
  autoGainControl: CAPTURE.AUTO_GAIN_CONTROL,
  voiceIsolation: CAPTURE.VOICE_ISOLATION,
  channelCount: CAPTURE.CHANNEL_COUNT,
  sampleRate: CAPTURE.SAMPLE_RATE,
});

/**
 * @typedef {Object} Segment
 * @property {number} segmentId
 * @property {number} audioSampleIndexStart 本地原始域采样索引（权威）
 * @property {number} audioSampleIndexEnd
 * @property {number} clickMonoMsStart 仅诊断用
 * @property {number} clickMonoMsEnd
 */

export class CaptureEngine {
  /**
   * @param {Object} opts
   * @param {AudioContext} opts.audioContext
   * @param {{getUserMedia: Function}} opts.mediaDevices
   * @param {string} opts.workletUrl
   * @param {(samples: Int16Array, startSampleIndex: number) => void} [opts.onSamples]
   * @param {(frame: object) => void} [opts.onMediaFrame]
   * @param {(segment: Segment) => void} [opts.onSegmentStart]
   * @param {(segment: Segment) => void} [opts.onSegmentEnd]
   * @param {(b: {muted: boolean, sampleIndex: number, atMonoMs: number}) => void} [opts.onBoundary]
   *   worklet 回报的权威边界（方案 §3.2 L-a：audio_sample_index 为准，click_mono_ms 仅诊断）
   * @param {(reason: string) => void} [opts.onOverflow]
   * @param {{nowMs: () => number}} [opts.clock] 诊断时刻来源（click_mono_ms）
   * @param {number} [opts.baseSeq] 媒体帧 seq 起点
   * @param {number} [opts.baseRtpTs] 媒体帧 rtpTs 起点（uint32）
   * @param {Function} [opts.audioWorkletNodeCtor] AudioWorkletNode 构造器（单测可注入）
   * @param {string|null} [opts.deviceId] 指定输入设备（设备自测页选择；ideal 约束，失效回退默认）
   * @param {MediaStream|null} [opts.stream] 注入**已打开**的音频流（会前检测复用同一条流，
   *   避免二次 getUserMedia 打开不同设备/被系统占用）。注入时不再申请麦克风，
   *   stop() 也**不释放**该流（所有权归调用方）；约束合规由调用方保证（§5.3）。
   * @param {boolean} [opts.localOnly] 仅本地录制：闭麦时**仍发媒体帧**（参考轨兜底）。
   *   用于本地缓冲硬上限（方案 §3.4.1：>320MB 停止本地录制，但实时通话不受影响，
   *   缺口由参考轨热备补齐）。默认 false = 正常闭麦不录（§3.2）。
   */
  constructor({
    audioContext,
    mediaDevices,
    workletUrl,
    deviceId = null,
    stream = null,
    localOnly = false,
    onSamples = () => {},
    onMediaFrame = () => {},
    onSegmentStart = () => {},
    onSegmentEnd = () => {},
    onBoundary = () => {},
    onOverflow = () => {},
    clock = { nowMs: () => 0 },
    baseSeq = 0,
    baseRtpTs = 0,
    audioWorkletNodeCtor = globalThis.AudioWorkletNode,
  }) {
    if (!audioContext) throw new Error('audioContext 缺失');
    if (!mediaDevices?.getUserMedia) throw new Error('mediaDevices.getUserMedia 缺失');
    if (!workletUrl) throw new Error('workletUrl 缺失');
    if (typeof audioWorkletNodeCtor !== 'function') {
      throw new Error('AudioWorkletNode 构造器缺失');
    }

    this._ctx = audioContext;
    this._mediaDevices = mediaDevices;
    this._workletUrl = workletUrl;
    this._audioWorkletNodeCtor = audioWorkletNodeCtor;
    this._onSamples = onSamples;
    this._onMediaFrame = onMediaFrame;
    this._onSegmentStart = onSegmentStart;
    this._onSegmentEnd = onSegmentEnd;
    this._onBoundary = onBoundary;
    this._onOverflow = onOverflow;
    this._clock = clock;
    this._baseSeq = baseSeq;
    this._baseRtpTs = baseRtpTs >>> 0;
    this._deviceId = deviceId || null;
    this._injectedStream = stream || null;
    this._localOnly = localOnly === true;

    /** @type {MediaStream|null} */
    this._stream = null;
    /** @type {AudioWorkletNode|null} */
    this._node = null;
    this._started = false;
    this._muted = false;
    /** @type {number|null} 上一次静音切换时刻（防连点） */
    this._lastToggleMonoMs = null;

    /** @type {Segment[]} */
    this._segments = [];
    /** @type {Segment|null} */
    this._openSegment = null;
    this._nextSegmentId = 1;
    /** @type {number|null} 最后 BOUNDARY 回报索引（闭麦权威边界） */
    this._lastBoundaryIndex = null;
    /** @type {number} 音频时钟末端（最后 FRAME 索引+帧长；stop 封口回退用） */
    this._lastFrameEnd = 0;
    /**
     * @type {number|null} 最后一次**真正写入本地**的采样末端（onSamples 末端）。
     *
     * `setMuted()` 在主线程立刻停写（fail-safe：宁可丢几毫秒，也不能在用户
     * 以为已闭麦时继续录），而闭麦边界要等 worklet 回报——两者之间有不超过
     * 数个量子的在途真实音频被丢弃。因此分段封口必须收敛到"实际数据末端"，
     * 不能用权威边界：manifest 的 `recording_segments` 要与分片严格等长
     * （服务端尾块确认、流水线 I4/I5），否则声明尾 > 实际尾会让会话永远
     * 无法确认尾块齐备（只能等 24h 超时）。
     */
    this._lastWrittenEnd = null;

    /** 媒体帧组装缓冲（开麦真实音频与闭麦静音帧都装入，保证媒体流连续） */
    this._acc = new Int16Array(A.FRAME_SAMPLES_RAW);
    this._accLen = 0;
    /** @type {number|null} 当前组装缓冲首采样的 audio_sample_index */
    this._accStart = null;
  }

  /** @returns {Segment[]} 已闭合的分段（按 segmentId 升序） */
  get segments() {
    return this._segments.map((s) => ({ ...s }));
  }

  /** @returns {Segment|null} 当前未闭合的开麦分段 */
  get openSegment() {
    return this._openSegment ? { ...this._openSegment } : null;
  }

  /** @returns {boolean} */
  get muted() {
    return this._muted;
  }

  /** @returns {boolean} */
  get started() {
    return this._started;
  }

  /**
   * 申请麦克风并启动采集。
   * @returns {Promise<void>}
   */
  async start() {
    if (this._started) throw new Error('采集已启动');

    // 注入流优先（会前检测复用同一条流）；否则自行申请麦克风。
    // 四项处理全关（方案 §5.3）；channelCount=1 / sampleRate=48000
    // deviceId 用 ideal：指定设备失效时回退系统默认，不抛 OverconstrainedError
    let stream = this._injectedStream;
    if (!stream) {
      const audio = this._deviceId
        ? { ...CAPTURE_CONSTRAINTS, deviceId: { ideal: this._deviceId } }
        : CAPTURE_CONSTRAINTS;
      stream = await this._mediaDevices.getUserMedia({ audio });
    }
    this._stream = stream;

    await this._ctx.audioWorklet.addModule(this._workletUrl);
    const node = new this._audioWorkletNodeCtor(this._ctx, 'duplex-capture', {
      numberOfInputs: 1,
      numberOfOutputs: 0,
      channelCount: 1,
    });
    this._node = node;

    node.port.onmessage = (event) => this._onWorkletMessage(event.data);
    const source = this._ctx.createMediaStreamSource(stream);
    source.connect(node);

    this._started = true;
    // 启动即开麦：首个分段从 0 开始
    this._openSegmentAt(0);
  }

  /**
   * 切换静音。**首击立即生效**，其后 `MUTE.DEBOUNCE_MS` 内的重复点击被忽略（方案 §3.2）。
   *
   * 闭麦只停止写数据，不释放轨道（`STOP_MIC_TRACK_ON_MUTE === false`）。
   *
   * @param {boolean} muted
   * @returns {boolean} 是否实际生效
   */
  setMuted(muted) {
    if (!this._started) throw new Error('采集未启动');
    if (this._localOnly) return false;   // 硬上限模式：本地录制已停，不可再切换
    const next = muted === true;
    if (next === this._muted) return false;

    const now = this._clock.nowMs();
    if (this._lastToggleMonoMs !== null && now - this._lastToggleMonoMs < MUTE.DEBOUNCE_MS) {
      return false;                       // 防连点：冷却期内忽略
    }
    this._lastToggleMonoMs = now;
    this._muted = next;
    this._node.port.postMessage({ type: WORKLET_MSG.SET_MUTED, muted: next });
    return true;
  }

  /**
   * 停止采集并闭合当前分段。
   * @returns {Promise<void>}
   */
  async stop() {
    if (!this._started) return;
    this._started = false;
    // 停止前闭合未完结的分段；边界取 worklet 最后回报的索引。
    // 全程未闭麦时不会有 BOUNDARY 回报 → 回退用音频时钟末端
    // （最后 FRAME 索引 + 帧长；再退 mediaFrame 末端），不能用段起点
    // ——那会把整段封成 0 长度并被丢弃，元数据 segments 为空 → manifest I4/I5 违反。
    if (this._openSegment) {
      const boundary = Math.max(
        this._lastBoundaryIndex ?? 0,
        this._lastFrameEnd ?? 0,
        this._openSegment.audioSampleIndexStart,
      );
      // 与闭麦封口同口径：收敛到实际写入末端，保证段长 == 分片长（I4/I5）
      this._closeSegmentAt(this._clampToWritten(boundary));
    }
    this._flushAccumulator();
    try {
      this._node?.port.postMessage({ type: WORKLET_MSG.SET_MUTED, muted: true });
      this._node?.disconnect();
    } catch {
      // 上下文可能已关闭
    }
    // 注入流的所有权归调用方（检测页还要继续用），只释放自己申请的流
    if (!this._injectedStream) {
      for (const track of this._stream?.getTracks() ?? []) track.stop();
    }
    this._node = null;
    this._stream = null;
  }

  /**
   * 缓冲溢出（M9 硬上限）：停止本地录制并上报。
   * @param {string} reason
   */
  reportOverflow(reason) {
    this._onOverflow(reason);
  }

  /**
   * 进入"仅实时通话"模式（方案 §3.4.1 硬上限处置）：
   * 本地停止写数据（等效闭麦并封口分段），但 worklet 继续推送、媒体帧继续发布，
   * 参考轨不受影响，缺口由热备补齐。**不可逆**（硬上限不解除）。
   * @returns {boolean} 是否实际生效
   */
  enterLocalOnly() {
    if (!this._started) throw new Error('采集未启动');
    if (this._localOnly) return false;
    this._localOnly = true;
    this._node?.port.postMessage({ type: WORKLET_MSG.SET_FORCE_CAPTURE, force: true });
    // 借用闭麦路径封口当前分段（此时 _localOnly 已置位，帧仍会发布）
    if (!this._muted) {
      this._muted = true;
      this._node?.port.postMessage({ type: WORKLET_MSG.SET_MUTED, muted: true });
    }
    return true;
  }

  // ───────────────────────── 内部 ─────────────────────────

  /** @param {any} msg */
  _onWorkletMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === WORKLET_MSG.BOUNDARY) {
      // 边界以 worklet 回报的 audio_sample_index 为权威（方案 §3.2 L-a）
      this._lastBoundaryIndex = msg.sampleIndex;
      this._onBoundary({
        muted: msg.muted === true,
        sampleIndex: msg.sampleIndex,
        atMonoMs: this._clock.nowMs(),
      });
      if (msg.muted) {
        // 段尾收到"实际写入末端"：闭环内被丢弃的在途音频不计入声明区间，
        // 使 recording_segments 与分片严格等长（见 _lastWrittenEnd 说明）
        this._closeSegmentAt(this._clampToWritten(msg.sampleIndex));
      } else {
        this._openSegmentAt(msg.sampleIndex);
      }
      // 注意：不再在此清空媒体帧组装缓冲——闭麦期间 worklet 持续推送静音帧，
      // 媒体流必须保持连续（参考轨 loss_mask=0）；清空会制造 seq 缺口被误标为网络丢包。
      return;
    }

    if (msg.type === WORKLET_MSG.FRAME) {
      const { samples, startSampleIndex } = msg;
      // 音频时钟末端（含在途未满帧数据）：stop() 封口分段的回退边界
      this._lastFrameEnd = startSampleIndex + samples.length;
      // 闭麦：worklet 推静音帧 → 本地不写（§3.2），但媒体帧照发（参考轨连续）；
      // 硬上限 localOnly：worklet 推真实音频（forceCapture）→ 本地仍不写，媒体帧兜底。
      if (!this._muted) {
        this._onSamples(samples, startSampleIndex);
        this._lastWrittenEnd = startSampleIndex + samples.length;
      }
      this._accumulate(samples, startSampleIndex);
    }
  }

  /**
   * 把量子数据装入 960 采样帧缓冲并按需发出媒体帧。
   * @param {Int16Array} samples
   * @param {number} startSampleIndex
   */
  _accumulate(samples, startSampleIndex) {
    let offset = 0;
    while (offset < samples.length) {
      // 新帧起点必须在**每次**开始攒帧时设置：帧可能在量子中途填满
      // （960 = 7.5 × 128），若只在函数入口判 _accLen===0，中途续攒的帧
      // 会带着 _accStart=null 发出 → seq/rtpTs 全部错误。
      if (this._accLen === 0) this._accStart = startSampleIndex + offset;
      const n = Math.min(A.FRAME_SAMPLES_RAW - this._accLen, samples.length - offset);
      this._acc.set(samples.subarray(offset, offset + n), this._accLen);
      this._accLen += n;
      offset += n;
      if (this._accLen === A.FRAME_SAMPLES_RAW) {
        this._emitMediaFrame(this._accStart);
        this._accLen = 0;
        this._accStart = null;
      }
    }
  }

  /**
   * 丢弃未满一帧的缓冲（**仅 stop() 调用**）。
   * 闭麦边界不再调用：残帧跨边界继续攒满，避免 seq 缺口被误标为网络丢包。
   */
  _flushAccumulator() {
    this._accLen = 0;
    this._accStart = null;
  }

  /**
   * 发出一个媒体帧。
   *
   * `seq` / `rtpTs` 由 `startSampleIndex`（本地音频时钟）推导，**不是**由已发帧数递增。
   * 这样闭麦期间时间线仍与音频时钟对齐：服务端按 rtpDelta 定位时，
   * 闭麦区间会落在正确的位置并被标为空洞，而不是把后续音频整体前移。
   *
   * @param {number} startSampleIndex
   */
  _emitMediaFrame(startSampleIndex) {
    const frameNo = Math.floor(startSampleIndex / A.FRAME_SAMPLES_RAW);
    this._onMediaFrame({
      seq: this._baseSeq + frameNo,
      rtpTs: (this._baseRtpTs + startSampleIndex) >>> 0,
      samples: this._acc.slice(),
      plc: false,
      startSampleIndex,
    });
  }

  /**
   * 把边界索引收敛到"实际写入本地"的末端（见 `_lastWrittenEnd`）。
   * 从未写入过任何采样时原样返回（由 `_closeSegmentAt` 按 0 长度丢弃）。
   * @param {number} index
   * @returns {number}
   */
  _clampToWritten(index) {
    if (this._lastWrittenEnd === null) return index;
    return Math.min(index, this._lastWrittenEnd);
  }

  /** @param {number} sampleIndex */
  _openSegmentAt(sampleIndex) {
    if (this._openSegment) return;
    const seg = {
      segmentId: this._nextSegmentId,
      audioSampleIndexStart: sampleIndex,
      audioSampleIndexEnd: sampleIndex,
      clickMonoMsStart: this._clock.nowMs(),
      clickMonoMsEnd: 0,
    };
    this._nextSegmentId += 1;
    this._openSegment = seg;
    this._onSegmentStart({ ...seg });
  }

  /** @param {number} sampleIndex */
  _closeSegmentAt(sampleIndex) {
    const seg = this._openSegment;
    if (!seg) return;
    seg.audioSampleIndexEnd = sampleIndex;
    seg.clickMonoMsEnd = this._clock.nowMs();
    this._openSegment = null;
    if (seg.audioSampleIndexEnd > seg.audioSampleIndexStart) {
      this._segments.push(seg);
      this._onSegmentEnd({ ...seg });
    }
  }
}

export { MUTE };

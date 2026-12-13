/**
 * M8 采集引擎：AudioWorklet 采集 + 闭麦分段 + 媒体帧组装。
 *
 * 方案 §3.2 / §5.3：
 *   - 回声消除**开启**（耳机/外放均可入会）；降噪/自动增益/语音隔离**关闭**
 *   - `stopMicTrackOnMute: false`：闭麦不释放底层轨道 → 开麦零延迟、零 getUserMedia、采样率恒定
 *   - 闭麦边界以 worklet 回报的 `audio_sample_index` 为**权威**，`click_mono_ms` 仅诊断用
 *   - 闭麦不录、不传：闭麦期间既不产出本地分片，也**不上行**整帧闭麦的媒体帧
 *     （节约上行带宽与服务端参考轨存储）。恢复上行的首帧携带 `mutedFrames`
 *     （紧邻其前、因闭麦而未发送的帧数），服务端据此把该区间记为数字静音
 *     （mask=0，与此前"发全零帧"的参考轨内容逐位一致），而不是误标为网络丢包。
 *     跨越开/闭麦边界的帧照常发送（闭麦部分为零）。
 *
 * 输出三条流：
 *   - `onSamples(samples, startSampleIndex)`  每个音频量子（48k 原样），供 M9 分块
 *   - `onMediaFrame(frame)`                   每 20ms 一帧，**抽取为 16k**（320 采样），
 *                                             供 M6 实时传输（方案 v3.1：实时链路 16k 省流量）
 *   - `onSegmentStart/End(segment)`           开麦分段，供 manifest
 */
import { A, CAPTURE, MUTE } from '../../../contracts/index.js';
import { WORKLET_MSG } from './worklet-protocol.js';
import { Decimator3, DECIMATION_FACTOR } from './decimate.js';

/**
 * getUserMedia 约束：回声消除开，降噪/自动增益/语音隔离关。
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
 * 按指定设备打开麦克风。
 *
 * deviceId 必须用 **exact**：用 ideal 时浏览器会把它与其余 ideal 约束
 * （channelCount/sampleRate/回声消除）一起打分，可能"择优"打开另一个设备
 * （回归：Windows 上用户选了真实麦克风阵列，Chrome 却打开了残留的
 * ToDesk 虚拟声卡 → 会前检测永远"无信号"）。
 * 指定设备不存在/被拔出（NotFound/Overconstrained）时才回退：先系统默认
 * 设备（'default'，Chrome/Edge 提供），再不带 deviceId。其余错误（如权限
 * 被拒）原样抛出。
 *
 * @param {{getUserMedia: Function}} mediaDevices
 * @param {string|null} [deviceId]
 * @param {object} [base] 约束基线（默认契约约束）
 * @returns {Promise<MediaStream>}
 */
export async function openMicStream(mediaDevices, deviceId = null, base = CAPTURE_CONSTRAINTS) {
  const attempts = [];
  if (deviceId) attempts.push({ ...base, deviceId: { exact: deviceId } });
  if (deviceId !== 'default') attempts.push({ ...base, deviceId: { exact: 'default' } });
  attempts.push({ ...base });
  let lastErr;
  for (const audio of attempts) {
    try {
      return await mediaDevices.getUserMedia({ audio });
    } catch (e) {
      lastErr = e;
      if (e?.name !== 'OverconstrainedError' && e?.name !== 'NotFoundError') throw e;
    }
  }
  throw lastErr;
}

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
   * @param {string} [opts.workletFallbackUrl] workletUrl 加载失败时改用（Blob URL 预取的兜底）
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
   * @param {string|null} [opts.deviceId] 指定输入设备（设备自测页选择；exact 约束，设备不存在时回退默认）
   * @param {MediaStream|null} [opts.stream] 注入**已打开**的音频流（会前检测复用同一条流，
   *   避免二次 getUserMedia 打开不同设备/被系统占用）。注入时不再申请麦克风，
   *   stop() 也**不释放**该流（所有权归调用方）；约束合规由调用方保证（§5.3）。
   * @param {boolean} [opts.localOnly] 仅本地录制：闭麦时**仍发媒体帧**（参考轨兜底）。
   *   用于本地缓冲硬上限（方案 §3.4.1：>320MB 停止本地录制，但实时通话不受影响，
   *   缺口由参考轨热备补齐）。默认 false = 正常闭麦不录（§3.2）。
   * @param {boolean} [opts.startMuted] 以闭麦状态启动：不产生任何开麦分段，
   *   直到用户开麦（修复"入会即闭麦"产生无分片的幽灵分段）。
   * @param {boolean} [opts.deferOrigin] 延迟设定本地采样原点：start() 只打开设备
   *   与 worklet（用于入会前验证麦克风），数据丢弃；入会成功后 `setOrigin(idx)`
   *   把本地索引对齐到房间时间轴（会话域采样位置），从此开始分段/分片/媒体帧。
   * @param {(s: {present: boolean, sampleIndex: number}) => void} [opts.onInputState]
   *   输入有/无切换（设备拔出、轨道结束）：无输入期间 worklet 补零，索引保持连续。
   * @param {(info: {reason: string}) => void} [opts.onTrackEnded] 麦克风轨道结束
   */
  constructor({
    audioContext,
    mediaDevices,
    workletUrl,
    workletFallbackUrl,
    deviceId = null,
    stream = null,
    localOnly = false,
    onSamples = () => {},
    onMediaFrame = () => {},
    onSegmentStart = () => {},
    onSegmentEnd = () => {},
    onBoundary = () => {},
    onOverflow = () => {},
    onInputState = () => {},
    onTrackEnded = () => {},
    startMuted = false,
    deferOrigin = false,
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
    this._workletFallbackUrl = workletFallbackUrl ?? null;
    this._audioWorkletNodeCtor = audioWorkletNodeCtor;
    this._onSamples = onSamples;
    this._onMediaFrame = onMediaFrame;
    this._onSegmentStart = onSegmentStart;
    this._onSegmentEnd = onSegmentEnd;
    this._onBoundary = onBoundary;
    this._onOverflow = onOverflow;
    this._onInputState = onInputState;
    this._onTrackEnded = onTrackEnded;
    this._startMuted = startMuted === true;
    this._deferOrigin = deferOrigin === true;
    /** @type {number|null} 本地采样原点（会话域位置）；非延迟模式为 0 */
    this._originIndex = this._deferOrigin ? null : 0;
    /** @type {Array<(idx: number) => void>} */
    this._originWaiters = [];
    /** @type {MediaStreamAudioSourceNode|null} */
    this._source = null;
    /** 前跳指令在途（见 skipAhead） */
    this._skipping = false;
    /** @type {Array<(idx: number) => void>} */
    this._skipWaiters = [];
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

    /** 媒体帧组装缓冲（开麦真实音频与闭麦静音都装入，保证帧边界与音频时钟对齐） */
    this._acc = new Int16Array(A.FRAME_SAMPLES_RAW);
    this._accLen = 0;
    /** @type {number|null} 当前组装缓冲首采样的 audio_sample_index */
    this._accStart = null;
    /** 当前组装帧是否含非闭麦数据（全帧闭麦 → 不上行） */
    this._accLive = false;
    /** 实时链路 48k→16k 抽取器（跨帧保持滤波器历史；时间轴不连续时重置） */
    this._decimator = new Decimator3();
    /** 自上一次发出媒体帧以来、因闭麦而未上行的连续帧数（随下一帧上报） */
    this._withheldFrames = 0;
    /** 累计因闭麦未上行的帧数（诊断） */
    this.withheldFramesTotal = 0;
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
    // 回声消除开、其余三项关；channelCount=1 / sampleRate=48000
    // deviceId 用 exact（见 openMicStream）：设备不存在时才回退系统默认
    let stream = this._injectedStream;
    if (!stream) {
      stream = await openMicStream(this._mediaDevices, this._deviceId);
    }
    this._stream = stream;

    try {
      try {
        await this._ctx.audioWorklet.addModule(this._workletUrl);
      } catch (e) {
        // 预取的 Blob URL 在个别浏览器加载失败：退回普通 URL 再试一次
        if (!this._workletFallbackUrl || this._workletFallbackUrl === this._workletUrl) throw e;
        await this._ctx.audioWorklet.addModule(this._workletFallbackUrl);
      }
      const node = new this._audioWorkletNodeCtor(this._ctx, 'duplex-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 0,
        channelCount: 1,
        processorOptions: { deferOrigin: this._deferOrigin },
      });
      this._node = node;

      node.port.onmessage = (event) => this._onWorkletMessage(event.data);
      // 以闭麦状态启动：在接入音源之前先让 worklet 进入闭麦（消息按序处理）
      if (this._startMuted) {
        this._muted = true;
        node.port.postMessage({ type: WORKLET_MSG.SET_MUTED, muted: true });
      }
      this._connectSource(stream);
    } catch (e) {
      // 启动失败：释放自己申请的麦克风，避免占用设备/指示灯常亮
      if (!this._injectedStream) {
        for (const track of stream?.getTracks?.() ?? []) track.stop();
      }
      this._stream = null;
      this._node = null;
      throw e;
    }

    this._started = true;
    // 非延迟模式：启动即开麦（startMuted 时不开段），首个分段从 0 开始
    if (!this._deferOrigin && !this._startMuted) this._openSegmentAt(0);
  }

  /** @param {MediaStream} stream */
  _connectSource(stream) {
    const source = this._ctx.createMediaStreamSource(stream);
    source.connect(this._node);
    this._source = source;
    for (const track of stream.getAudioTracks?.() ?? []) {
      track.addEventListener?.('ended', () => {
        if (this._started && this._stream === stream) this._onTrackEnded({ reason: 'track_ended' });
      });
    }
  }

  /** @returns {number} 音频时钟末端（最后一个量子的末端索引） */
  get audioClockEnd() {
    return this._lastFrameEnd;
  }

  /**
   * 音频时钟前跳（上下文挂起/中断恢复后调用）。
   *
   * 挂起期间 worklet 不渲染、索引停走，而房间时间轴仍在前进。若不处理，恢复后的
   * 本地数据会整体"提前"挂起时长，与参考轨错位。这里：先在实际写入末端封口当前分段，
   * 再让 worklet 索引前跳等长采样，并在新索引处重新开段（闭麦时不开段）。
   * 两段之间的空白由参考轨热备兜底，并由调用方记入 capture_gap_events。
   *
   * @param {number} samples 跳过的采样数（>0）
   * @returns {Promise<number>} 前跳后的权威索引
   */
  skipAhead(samples) {
    if (!this._started || this._originIndex === null) return Promise.resolve(this._lastFrameEnd);
    const n = Math.round(Number(samples) || 0);
    if (n <= 0) return Promise.resolve(this._lastFrameEnd);
    if (this._openSegment) this._closeSegmentAt(this._clampToWritten(this._lastFrameEnd));
    // 跨越空白的未满媒体帧无法连续，丢弃（服务端按 seq 缺口标 loss）
    this._flushAccumulator();
    this._skipping = true;
    return new Promise((resolve) => {
      this._skipWaiters.push(resolve);
      this._node.port.postMessage({ type: WORKLET_MSG.SKIP, samples: n });
    });
  }

  /** @returns {number|null} 本地采样原点（会话域位置） */
  get originIndex() {
    return this._originIndex;
  }

  /**
   * 设定本地采样原点（仅 deferOrigin 模式，且只设一次）。
   * worklet 在下一个量子生效并回报权威索引。
   * @param {number} sampleIndex 会话域采样位置（≥0 整数）
   * @returns {Promise<number>} 生效的权威索引
   */
  setOrigin(sampleIndex) {
    if (!this._started) return Promise.reject(new Error('采集未启动'));
    if (!this._deferOrigin) return Promise.resolve(0);
    if (this._originIndex !== null) return Promise.resolve(this._originIndex);
    const idx = Math.max(0, Math.round(Number(sampleIndex) || 0));
    return new Promise((resolve) => {
      this._originWaiters.push(resolve);
      if (this._originWaiters.length === 1) {
        this._node.port.postMessage({ type: WORKLET_MSG.SET_ORIGIN, sampleIndex: idx });
      }
    });
  }

  /**
   * 重新打开麦克风（轨道结束/设备切换后恢复采集）。worklet 与采样索引不变：
   * 中断期间 worklet 补零（由 onInputState 记为缺口），恢复后数据接续。
   * 注入流模式不支持（所有权归调用方）。
   * @param {{deviceId?: string|null}} [opts]
   */
  async restartInput({ deviceId = this._deviceId } = {}) {
    if (!this._started) throw new Error('采集未启动');
    if (this._injectedStream) throw new Error('注入流模式不支持重新打开麦克风');
    const stream = await openMicStream(this._mediaDevices, deviceId);
    try { this._source?.disconnect(); } catch { /* 已断开 */ }
    for (const track of this._stream?.getTracks() ?? []) track.stop();
    this._stream = stream;
    this._deviceId = deviceId || null;   // 之后的自动重连沿用新设备
    this._connectSource(stream);
  }

  /** @returns {MediaStreamTrack|null} 当前麦克风轨道（供 WebRTC 收听发布克隆；勿停用/改动原轨道） */
  get inputTrack() {
    return this._stream?.getAudioTracks?.()[0] ?? null;
  }

  /** @returns {string} 当前输入设备名（未授权或无轨道时为空串） */
  get inputLabel() {
    return this._stream?.getAudioTracks?.()[0]?.label ?? '';
  }

  /** @returns {string|null} 当前输入设备 deviceId（以浏览器实际打开的为准） */
  get inputDeviceId() {
    const t = this._stream?.getAudioTracks?.()[0];
    return t?.getSettings?.().deviceId ?? this._deviceId;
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
      this._source?.disconnect();
      this._node?.disconnect();
    } catch {
      // 上下文可能已关闭
    }
    // 注入流的所有权归调用方（检测页还要继续用），只释放自己申请的流
    if (!this._injectedStream) {
      for (const track of this._stream?.getTracks() ?? []) track.stop();
    }
    this._node = null;
    this._source = null;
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

    if (msg.type === WORKLET_MSG.ORIGIN) {
      if (this._originIndex !== null) return;
      const idx = msg.sampleIndex;
      this._originIndex = idx;
      this._lastFrameEnd = idx;
      // 以 worklet 的权威静音态决定原点处是否开段（在途的切换随后以 BOUNDARY 到达）
      if (msg.muted === true) {
        this._lastBoundaryIndex = idx;
        this._onBoundary({ muted: true, sampleIndex: idx, atMonoMs: this._clock.nowMs() });
      } else {
        this._openSegmentAt(idx);
      }
      const waiters = this._originWaiters;
      this._originWaiters = [];
      for (const w of waiters) w(idx);
      return;
    }

    if (msg.type === WORKLET_MSG.SKIPPED) {
      this._skipping = false;
      this._lastFrameEnd = msg.sampleIndex;
      this._lastBoundaryIndex = msg.sampleIndex;
      if (!this._muted && !this._localOnly && msg.muted !== true) this._openSegmentAt(msg.sampleIndex);
      const waiters = this._skipWaiters;
      this._skipWaiters = [];
      for (const w of waiters) w(msg.sampleIndex);
      return;
    }

    if (msg.type === WORKLET_MSG.INPUT_STATE) {
      if (this._originIndex === null) return;
      this._onInputState({ present: msg.present === true, sampleIndex: msg.sampleIndex });
      return;
    }

    // 原点未定（deferOrigin 入会前）：边界与数据均无时间轴意义，丢弃
    if (this._originIndex === null) return;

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
      // 注意：不在此清空媒体帧组装缓冲——帧边界须与音频时钟对齐；闭麦期间的整帧
      // 由 _accumulate 按 silent 标记扣下不发，并以 mutedFrames 告知服务端。
      return;
    }

    if (msg.type === WORKLET_MSG.FRAME) {
      const { samples, startSampleIndex } = msg;
      if (this._skipping) return;   // 前跳指令在途：旧索引的残余量子丢弃
      // 音频时钟末端（含在途未满帧数据）：stop() 封口分段的回退边界
      this._lastFrameEnd = startSampleIndex + samples.length;
      // 闭麦：worklet 推静音帧 → 本地不写（§3.2），但媒体帧照发（参考轨连续）；
      // 硬上限 localOnly：worklet 推真实音频（forceCapture）→ 本地仍不写，媒体帧兜底。
      // 只写入"已开段且位于段内"的数据：开麦指令在途期间到达的旧静音帧
      // （索引早于新段起点）不得写入，否则分片会早于分段起点（I5）。
      const seg = this._openSegment;
      if (!this._muted && seg && startSampleIndex >= seg.audioSampleIndexStart) {
        this._onSamples(samples, startSampleIndex);
        this._lastWrittenEnd = startSampleIndex + samples.length;
      }
      // silent 缺省（旧 worklet / 测试桩）视为有效数据：照常上行
      this._accumulate(samples, startSampleIndex, msg.silent === true);
    }
  }

  /**
   * 把量子数据装入 960 采样帧缓冲并按需发出媒体帧。
   * @param {Int16Array} samples
   * @param {number} startSampleIndex
   * @param {boolean} [silent] 本量子为闭麦静音
   */
  _accumulate(samples, startSampleIndex, silent = false) {
    let offset = 0;
    while (offset < samples.length) {
      // 新帧起点必须在**每次**开始攒帧时设置：帧可能在量子中途填满
      // （960 = 7.5 × 128），若只在函数入口判 _accLen===0，中途续攒的帧
      // 会带着 _accStart=null 发出 → seq/rtpTs 全部错误。
      if (this._accLen === 0) this._accStart = startSampleIndex + offset;
      const n = Math.min(A.FRAME_SAMPLES_RAW - this._accLen, samples.length - offset);
      this._acc.set(samples.subarray(offset, offset + n), this._accLen);
      this._accLen += n;
      if (!silent) this._accLive = true;
      offset += n;
      if (this._accLen === A.FRAME_SAMPLES_RAW) {
        // 每个完整帧都过抽取器（含扣下的闭麦帧）：滤波器历史随音频时钟连续，
        // 恢复上行时不会带入闭麦前的旧尾音
        const live = this._decimator.process(this._acc);
        if (this._accLive) {
          this._emitMediaFrame(this._accStart, live);
        } else {
          // 整帧都在闭麦区间：不上行，只计数（随下一个上行帧告知服务端）
          this._withheldFrames += 1;
          this.withheldFramesTotal += 1;
        }
        this._accLen = 0;
        this._accStart = null;
        this._accLive = false;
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
    this._accLive = false;
    this._decimator.reset();
    // 时间轴不连续（前跳/停止）：此前未上行的闭麦帧不再与下一帧相邻，
    // 不能再声明为闭麦——该区间由服务端按缺口处理
    this._withheldFrames = 0;
  }

  /**
   * 发出一个媒体帧。
   *
   * `seq` / `rtpTs` 由 `startSampleIndex`（本地 48k 音频时钟）推导，**不是**由已发帧数递增。
   * 这样闭麦期间时间线仍与音频时钟对齐：服务端按 rtpDelta 定位时，
   * 闭麦区间会落在正确的位置，而不是把后续音频整体前移。
   *
   * `rtpTs` 为 **16k 时钟**（与载荷采样率一致，RTP 惯例）：floor(48k 索引 / 3)。
   * 连续帧的 48k 起点相差 960，floor 后恰好相差 320，不累积误差。
   *
   * @param {number} startSampleIndex 本帧首采样的 48k 本地索引
   * @param {Int16Array} live16k 抽取后的 16k 载荷（320 采样）
   */
  _emitMediaFrame(startSampleIndex, live16k) {
    const frameNo = Math.floor(startSampleIndex / A.FRAME_SAMPLES_RAW);
    const mutedFrames = this._withheldFrames;
    this._withheldFrames = 0;
    this._onMediaFrame({
      seq: this._baseSeq + frameNo,
      rtpTs: (this._baseRtpTs + Math.floor(startSampleIndex / DECIMATION_FACTOR)) >>> 0,
      samples: live16k,
      sampleRate: A.LIVE_SAMPLE_RATE,
      plc: false,
      startSampleIndex,
      endSampleIndex: startSampleIndex + A.FRAME_SAMPLES_RAW,
      // 紧邻本帧之前、因闭麦未上行的帧数（0 = 无）
      mutedFrames,
    });
  }

  /**
   * 把边界索引收敛到"实际写入本地"的末端（见 `_lastWrittenEnd`）。
   * 本段从未写入过任何采样时返回段起点（由 `_closeSegmentAt` 按 0 长度丢弃）。
   * @param {number} index
   * @returns {number}
   */
  _clampToWritten(index) {
    const start = this._openSegment?.audioSampleIndexStart ?? 0;
    // 本段内从未写入任何采样（如入会即闭麦）→ 收敛到段起点，按 0 长度丢弃，
    // 杜绝"声明了分段却没有任何分片"的幽灵分段（会话将永远等不齐尾块）。
    if (this._lastWrittenEnd === null || this._lastWrittenEnd <= start) return start;
    return Math.max(start, Math.min(index, this._lastWrittenEnd));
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

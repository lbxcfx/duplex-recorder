/**
 * 会中实时收听：WebRTC（LiveKit SFU，Opus / UDP）。
 *
 * 为什么不用 WS 下行：WS 走 TCP，跨境链路丢一个包就要等重传（≥1 个 RTT），
 * 后续所有帧排队 → 播放端断续。WebRTC 走 UDP，丢包只影响该包，浏览器内置
 * NetEQ 自适应抖动缓冲 + 丢包隐藏 + Opus FEC/RED；带宽从 256kbps/路降到约 32kbps。
 * 远端声音经 <audio> 播放，浏览器回声消除能拿到准确的参考信号（外放可用）。
 *
 * 与录音契约的关系：**完全不碰录音链路**。发布的是采集轨道的克隆
 * （clone），静音/停用克隆不影响 48k 采集 worklet；参考轨仍由 WS 上行落盘。
 *
 * SDK（livekit-client UMD，Apache-2.0）入会时才懒加载，不拖慢登录页。
 */
import { t } from '../i18n/index.js';

const SDK_URL = '/vendor/livekit-client-2.26.3.umd.js';
/** 连接（信令 + ICE）超时：超时即回退 WS 收听 */
export const RTC_CONNECT_TIMEOUT_MS = 12000;

let sdkPromise = null;

/** 懒加载 LiveKit SDK（全局 LivekitClient）。 */
export function loadLiveKitSdk(doc = globalThis.document) {
  if (globalThis.LivekitClient) return Promise.resolve(globalThis.LivekitClient);
  if (!sdkPromise) {
    sdkPromise = new Promise((resolve, reject) => {
      const s = doc.createElement('script');
      s.src = SDK_URL;
      s.async = true;
      s.onload = () => (globalThis.LivekitClient ? resolve(globalThis.LivekitClient) : reject(new Error(t('SDK 加载异常'))));
      s.onerror = () => { sdkPromise = null; reject(new Error(t('SDK 下载失败'))); };
      doc.head.appendChild(s);
    });
  }
  return sdkPromise;
}

/**
 * LiveKit 音量（0..1 线性幅度）→ dBFS，供成员"说话绿圈"复用既有电平口径。
 * @param {number} level
 * @returns {number}
 */
export function liveKitLevelToDb(level) {
  if (!(level > 0)) return -Infinity;
  return 20 * Math.log10(Math.min(1, level));
}

/**
 * 带超时的 Promise。
 * @template T
 * @param {Promise<T>} p
 * @param {number} ms
 * @param {string} msg
 * @returns {Promise<T>}
 */
function withTimeout(p, ms, msg) {
  let t;
  return Promise.race([
    p.finally(() => clearTimeout(t)),
    new Promise((_, reject) => { t = setTimeout(() => reject(new Error(msg)), ms); }),
  ]);
}

export class RtcListener {
  /**
   * @param {Object} o
   * @param {any} [o.sdk] 注入 SDK（单测）；默认懒加载全局 LivekitClient
   * @param {(identity: string, db: number) => void} [o.onLevel] 远端电平（≈10Hz）
   * @param {(info: {reason: string}) => void} [o.onLost] 连接彻底断开（非主动离开）→ 调用方回退 WS
   * @param {(blocked: boolean) => void} [o.onAutoplayBlocked] 浏览器拦截自动播放（需用户点一下）
   * @param {(s: string) => void} [o.onState] 连接状态（connected/reconnecting/...）
   */
  constructor({ sdk = null, onLevel = () => {}, onLost = () => {}, onAutoplayBlocked = () => {}, onState = () => {} } = {}) {
    this._sdk = sdk;
    this._onLevel = onLevel;
    this._onLost = onLost;
    this._onAutoplayBlocked = onAutoplayBlocked;
    this._onState = onState;
    this._room = null;
    this._pub = null;
    /** @type {MediaStreamTrack|null} 发布用的克隆轨道（归本模块所有） */
    this._clone = null;
    /** @type {Set<HTMLMediaElement>} */
    this._elements = new Set();
    this._listening = true;
    this._muted = false;
    this._closing = false;
    this._levelTimer = null;
    this._container = null;
  }

  /** @returns {boolean} */
  get connected() {
    return !!this._room && this._room.state === 'connected';
  }

  /**
   * 连接房间并发布麦克风（克隆）。失败抛错，调用方保持 WS 收听。
   * @param {Object} o
   * @param {string} o.url
   * @param {string} o.token
   * @param {MediaStreamTrack|null} o.micTrack 采集轨道（内部 clone，不改动原轨道）
   * @param {boolean} o.muted 入会时是否静音
   * @param {boolean} o.listening 是否收听
   * @param {string} [o.sinkId] 输出设备
   */
  async connect({ url, token, micTrack, muted, listening, sinkId = '' }) {
    const LK = this._sdk ?? await loadLiveKitSdk();
    const { Room, RoomEvent, Track, AudioPresets } = LK;
    this._muted = muted;
    this._listening = listening;
    const room = new Room({
      adaptiveStream: false,
      dynacast: false,
      disconnectOnPageLeave: true,
      ...(sinkId ? { audioOutput: { deviceId: sinkId } } : {}),
    });
    this._room = room;

    const doc = globalThis.document;
    if (doc && !this._container) {
      this._container = doc.createElement('div');
      this._container.hidden = true;
      this._container.dataset.rtcAudio = '';
      doc.body.appendChild(this._container);
    }

    room.on(RoomEvent.TrackSubscribed, (track) => {
      if (track.kind !== Track.Kind.Audio) return;
      const el = track.attach();
      el.muted = !this._listening;
      this._elements.add(el);
      this._container?.appendChild(el);
    });
    room.on(RoomEvent.TrackUnsubscribed, (track) => {
      for (const el of track.detach()) {
        this._elements.delete(el);
        el.remove();
      }
    });
    room.on(RoomEvent.AudioPlaybackStatusChanged, () => {
      this._onAutoplayBlocked(!room.canPlaybackAudio);
    });
    room.on(RoomEvent.Reconnecting, () => this._onState('reconnecting'));
    room.on(RoomEvent.Reconnected, () => this._onState('connected'));
    room.on(RoomEvent.Disconnected, (reason) => {
      this._stopLevels();
      if (!this._closing) this._onLost({ reason: String(reason ?? 'disconnected') });
    });

    await withTimeout(room.connect(url, token, { autoSubscribe: true }), RTC_CONNECT_TIMEOUT_MS,
      t('WebRTC 连接超时（UDP 7882 / TCP 7881 可能未放行）'));

    if (micTrack) {
      const clone = micTrack.clone();
      clone.enabled = !muted;     // 静音入会：克隆先禁用，一帧也不外发
      this._clone = clone;
      this._pub = await room.localParticipant.publishTrack(clone, {
        source: Track.Source.Microphone,
        audioPreset: AudioPresets?.speech,
        dtx: true,
        red: true,
        stopMicTrackOnMute: false,
      });
      if (muted) await this._pub.mute();
    }
    if (!room.canPlaybackAudio) this._onAutoplayBlocked(true);
    this._startLevels();
    this._onState('connected');
  }

  /** 静音同步（与 WS mute 控制消息同时调用）。 */
  async setMuted(muted) {
    this._muted = muted;
    if (!this._pub) return;
    if (muted) await this._pub.mute(); else await this._pub.unmute();
  }

  /** 收听开关：只静音本地播放元素，订阅保持（恢复无延迟）。 */
  setListening(on) {
    this._listening = on;
    for (const el of this._elements) el.muted = !on;
  }

  /** 输出设备切换。 */
  async setSinkId(deviceId) {
    if (!this._room || !deviceId) return;
    await this._room.switchActiveDevice('audiooutput', deviceId).catch(() => {});
  }

  /** 用户手势内调用：解除自动播放拦截。 */
  async startAudio() {
    await this._room?.startAudio().catch(() => {});
  }

  /**
   * 采集换麦后同步发布轨道（克隆新轨道替换）。
   * @param {MediaStreamTrack} micTrack
   */
  async replaceMicTrack(micTrack) {
    if (!this._pub?.track || !micTrack) return;
    const clone = micTrack.clone();
    clone.enabled = !this._muted;
    await this._pub.track.replaceTrack(clone, { userProvidedTrack: true });
    this._clone?.stop();
    this._clone = clone;
    if (this._muted) await this._pub.mute();
  }

  _startLevels() {
    this._stopLevels();
    this._levelTimer = setInterval(() => {
      const room = this._room;
      if (!room) return;
      for (const p of room.remoteParticipants.values()) {
        this._onLevel(p.identity, liveKitLevelToDb(p.audioLevel));
      }
    }, 100);
  }

  _stopLevels() {
    if (this._levelTimer) clearInterval(this._levelTimer);
    this._levelTimer = null;
  }

  /** 主动离开：断开、释放克隆轨道与播放元素。 */
  async close() {
    this._closing = true;
    this._stopLevels();
    try { await this._room?.disconnect(); } catch { /* 已断开 */ }
    this._room = null;
    this._pub = null;
    this._clone?.stop();
    this._clone = null;
    for (const el of this._elements) el.remove();
    this._elements.clear();
    this._container?.remove();
    this._container = null;
  }
}

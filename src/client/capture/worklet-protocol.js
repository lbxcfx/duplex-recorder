/**
 * AudioWorklet 与主线程之间的消息协议常量。
 *
 * 单独成文件的原因：`worklet.js` 跑在音频渲染线程，**不能**被 Node 单测导入；
 * 把协议常量抽出来后，主线程侧（`CaptureEngine`）与测试都能引用同一份定义，
 * 避免两端各写一份字符串而漂移。
 */

/** 主线程 → worklet。 */
export const WORKLET_MSG = Object.freeze({
  SET_MUTED: 'set-muted',
  /** 硬上限模式：闭麦时仍推送数据（仅供媒体帧发布，本地不写；方案 §3.4.1） */
  SET_FORCE_CAPTURE: 'set-force-capture',
  RESET: 'reset',
  /**
   * 主线程 → worklet：把本地采样索引原点设为会话域位置（`sampleIndex`）。
   * 入会成功后才知道"本地第 0 个采样"在房间时间轴上的位置；worklet 在下一个
   * 量子起生效，并以 ORIGIN 回报生效索引（权威）。设定前产出的帧一律丢弃。
   */
  SET_ORIGIN: 'set-origin',
  /** worklet → 主线程：原点已生效（权威 sampleIndex） */
  ORIGIN: 'origin',
  /**
   * worklet → 主线程：输入有/无切换（设备拔出、轨道结束、蓝牙断开）。
   * 无输入期间 worklet 补零帧，保证 sampleIndex 与已产出采样严格一致。
   */
  INPUT_STATE: 'input-state',
  /**
   * 主线程 → worklet：音频时钟前跳 `samples`（上下文被挂起/中断期间渲染停止，
   * 本地索引落后于墙钟；恢复后跳过等长区间，使本地索引继续对齐房间时间轴）。
   */
  SKIP: 'skip',
  /** worklet → 主线程：前跳已生效（权威新索引） */
  SKIPPED: 'skipped',
  /** worklet → 主线程：音频量子已量化为 PCM16 */
  FRAME: 'frame',
  /** worklet → 主线程：闭麦/开麦边界（权威 audio_sample_index） */
  BOUNDARY: 'boundary',
});

/**
 * AudioWorklet 渲染量子长度（Web Audio 规范固定 128 帧）。
 * 采集链路不做重采样，故与采样率无关。
 */
export const WORKLET_QUANTUM_SAMPLES = 128;

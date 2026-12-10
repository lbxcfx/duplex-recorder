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

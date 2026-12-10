/**
 * AudioWorklet 采集处理器（跑在音频渲染线程）。
 *
 * 本文件在浏览器 `AudioWorkletGlobalScope` 中执行，**不能**被 Node 单测导入；
 * 其行为由 `tests/unit/test_client.mjs` 通过 `CaptureEngine` 的消息协议间接覆盖，
 * 并由 `worklet-protocol.js` 中的常量约束（两端共用）。
 *
 * 关键约束（方案 §3.2）：
 *   - `stopMicTrackOnMute: false`：闭麦不释放底层轨道，采样率恒定、开麦零延迟
 *   - `audio_sample_index` 是闭麦边界的**权威**来源；`click_mono_ms` 仅诊断用
 *   - 闭麦期间**只停止写数据**，音频时钟索引仍持续累加（分段索引必须连续）
 */
import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES } from './worklet-protocol.js';
import { float32ToInt16 } from './pcm.js';

class DuplexCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.muted = false;
    /** 硬上限模式：闭麦时仍推送数据（仅供媒体帧，本地不写） */
    this.forceCapture = false;
    /** 本地原始域采样索引：自采集开始累加，闭麦期间也累加 */
    this.sampleIndex = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === WORKLET_MSG.SET_MUTED) {
        const next = msg.muted === true;
        if (next === this.muted) return;
        this.muted = next;
        // 边界以 worklet 回报的 audio_sample_index 为权威
        this.port.postMessage({
          type: WORKLET_MSG.BOUNDARY,
          muted: next,
          sampleIndex: this.sampleIndex,
        });
      } else if (msg.type === WORKLET_MSG.SET_FORCE_CAPTURE) {
        this.forceCapture = msg.force === true;
      } else if (msg.type === WORKLET_MSG.RESET) {
        this.sampleIndex = 0;
      }
    };
  }

  /**
   * @param {Float32Array[][]} inputs
   * @returns {boolean} 返回 true 以保持处理器存活
   */
  process(inputs) {
    const channel = inputs[0]?.[0];
    const n = channel ? channel.length : WORKLET_QUANTUM_SAMPLES;

    // 三种状态（方案 §3.2 / §3.4.1）：
    //   开麦            → 推送真实音频
    //   闭麦            → 推送**全零静音帧**（等价 LiveKit dtx:false + stopMicTrackOnMute:false：
    //                      SFU 持续收到编码静音帧，参考轨保持连续、loss_mask=0）。
    //                      这是方案明示的设计依赖——若闭麦直接断流，参考轨会出现真实缺口，
    //                      "补静音"逻辑会把缺口伪装成闭麦。帧内容为全 0，不泄露任何语音。
    //   硬上限 forceCapture → 本地停写但实时通话继续，推送真实音频（参考轨热备兜底）
    if (channel) {
      const pcm = (!this.muted || this.forceCapture)
        ? float32ToInt16(channel)
        : new Int16Array(channel.length);
      this.port.postMessage(
        { type: WORKLET_MSG.FRAME, samples: pcm, startSampleIndex: this.sampleIndex },
        [pcm.buffer],
      );
    }

    this.sampleIndex += n;
    return true;
  }
}

registerProcessor('duplex-capture', DuplexCaptureProcessor);

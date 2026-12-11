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
 *
 * 稳健性：
 *   - **sampleIndex 只按实际产出的采样累加**：无输入（设备拔出/轨道结束）时补零帧
 *     并回报 INPUT_STATE，绝不出现"索引前进但没有数据"（否则分片拼接错位）。
 *   - 上下文采样率 ≠ 48k（Safari/Firefox 不按请求取值）时在此换算到 48k，
 *     下游分片/时间轴口径不变；48k 上下文直通，数据逐位原样。
 *   - `deferOrigin`：入会前即可启动采集验证设备，原点（会话域位置）由主线程
 *     在入会成功后经 SET_ORIGIN 指定；之前的数据丢弃。
 */
import { WORKLET_MSG, WORKLET_QUANTUM_SAMPLES } from './worklet-protocol.js';
import { float32ToInt16 } from './pcm.js';
import { StreamResampler } from './resample.js';

const TARGET_RATE = 48000;

class DuplexCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const po = options?.processorOptions ?? {};
    this.muted = false;
    /** 硬上限模式：闭麦时仍推送数据（仅供媒体帧，本地不写） */
    this.forceCapture = false;
    /** 本地原始域采样索引：仅按已产出的 48k 采样累加，闭麦期间也累加 */
    this.sampleIndex = 0;
    /** 原点是否已设定（deferOrigin=false 时从 0 开始） */
    this.originSet = po.deferOrigin !== true;
    /** 上一量子是否有输入 */
    this.inputPresent = true;
    // globalThis.sampleRate = 上下文实际采样率
    this.resampler = sampleRate === TARGET_RATE ? null : new StreamResampler(sampleRate, TARGET_RATE);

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
      } else if (msg.type === WORKLET_MSG.SKIP) {
        if (!this.originSet) return;
        const n = Number(msg.samples);
        if (Number.isInteger(n) && n > 0) this.sampleIndex += n;
        this.port.postMessage({
          type: WORKLET_MSG.SKIPPED, sampleIndex: this.sampleIndex, muted: this.muted,
        });
      } else if (msg.type === WORKLET_MSG.SET_ORIGIN) {
        if (this.originSet) return;   // 原点只设一次
        const idx = Number(msg.sampleIndex);
        this.sampleIndex = Number.isInteger(idx) && idx >= 0 ? idx : 0;
        this.originSet = true;
        this.port.postMessage({
          type: WORKLET_MSG.ORIGIN, sampleIndex: this.sampleIndex, muted: this.muted,
        });
      }
    };
  }

  /**
   * @param {Float32Array[][]} inputs
   * @returns {boolean} 返回 true 以保持处理器存活
   */
  process(inputs) {
    const channel = inputs[0]?.[0];
    const present = !!channel && channel.length > 0;
    if (present !== this.inputPresent) {
      this.inputPresent = present;
      if (this.originSet) {
        this.port.postMessage({
          type: WORKLET_MSG.INPUT_STATE, present, sampleIndex: this.sampleIndex,
        });
      }
    }
    if (!this.originSet) return true;   // 原点未定：数据丢弃，索引不动

    // 无输入 → 补零（保持音频时钟与采样一一对应）
    let input = present ? channel : new Float32Array(WORKLET_QUANTUM_SAMPLES);
    if (this.resampler) input = this.resampler.process(input);
    if (input.length === 0) return true;

    // 三种状态（方案 §3.2 / §3.4.1）：
    //   开麦            → 推送真实音频
    //   闭麦            → 推送全零量子并标 silent（主线程据此不上行整帧闭麦的媒体帧）
    //   硬上限 forceCapture → 本地停写但实时通话继续，推送真实音频（参考轨热备兜底）
    const pcm = (!this.muted || this.forceCapture)
      ? float32ToInt16(input)
      : new Int16Array(input.length);
    // 长度必须在 postMessage 之前取：转移（transfer）后 pcm.buffer 被分离，pcm.length 变为 0，
    // 采样索引将永远停在原点（真浏览器 E2E 发现；单测的 postMessage 桩不分离缓冲）
    const n = pcm.length;
    // silent：本量子是闭麦静音（全零且非硬上限兜底）。主线程据此**不上行**整帧闭麦
    // 的媒体帧（节约带宽与参考轨存储），服务端按 muted_frames 把该区间记为数字静音。
    const silent = this.muted && !this.forceCapture;
    this.port.postMessage(
      { type: WORKLET_MSG.FRAME, samples: pcm, startSampleIndex: this.sampleIndex, silent },
      [pcm.buffer],
    );
    this.sampleIndex += n;
    return true;
  }
}

registerProcessor('duplex-capture', DuplexCaptureProcessor);

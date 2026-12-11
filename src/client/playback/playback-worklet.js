/**
 * 会中收听播放处理器（AudioWorkletGlobalScope）。
 *
 * 主线程把已解析的下行帧 {sourceId, seq, pcm} 投递进来；本处理器按源做抖动缓冲、
 * 混音并换算到上下文采样率输出。只用于监听，与采集链路（独立上下文）完全隔离。
 */
import { PlaybackMixer } from './jitter.js';

class DuplexPlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.mixer = new PlaybackMixer({ outRate: sampleRate });
    this.enabled = true;
    /** 诊断统计：收到帧数、非静音输出量子数（E2E 据此断言"确实听到了对方"） */
    this.framesIn = 0;
    this.audibleQuanta = 0;
    this.port.onmessage = (event) => {
      const m = event.data;
      if (!m || typeof m !== 'object') return;
      if (m.type === 'frame' && this.enabled) {
        this.framesIn += 1;
        this.mixer.push(m.sourceId, m.seq, m.pcm, currentTime * 1000);
      } else if (m.type === 'stats') {
        const jitter = {};
        for (const id of this.mixer.sources) jitter[id] = { ...this.mixer.source(id).stats };
        this.port.postMessage({
          type: 'stats', framesIn: this.framesIn, audibleQuanta: this.audibleQuanta, sources: jitter,
        });
      } else if (m.type === 'enable') {
        this.enabled = m.enabled === true;
        if (!this.enabled) this.mixer = new PlaybackMixer({ outRate: sampleRate });
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0]?.[0];
    if (!out) return true;
    this.mixer.render(out, currentTime * 1000);
    let peak = 0;
    for (let i = 0; i < out.length; i += 1) peak = Math.max(peak, Math.abs(out[i]));
    if (peak > 1e-3) this.audibleQuanta += 1;
    for (let c = 1; c < outputs[0].length; c += 1) outputs[0][c].set(out);
    return true;
  }
}

registerProcessor('duplex-playback', DuplexPlaybackProcessor);

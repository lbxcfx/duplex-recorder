/**
 * 单调时钟——房间时间轴的唯一时间源。
 *
 * 方案 v3.0 §3.1：T0 / T_end 均取自服务端单调时钟，禁止使用 Date.now()
 * （墙上时钟会被用户改系统时间或 NTP 校准影响，导致时间轴跳变）。
 */

/** @typedef {{ nowMs(): number }} MonotonicClock */

/**
 * 真实实现：基于 process.hrtime.bigint()，进程内单调递增。
 * @implements {MonotonicClock}
 */
export class SystemMonotonicClock {
  /** @param {bigint} [origin] 起点（纳秒），默认进程启动时刻 */
  constructor(origin = process.hrtime.bigint()) {
    this._origin = origin;
  }

  /** @returns {number} 自起点以来的毫秒数（浮点，保留亚毫秒精度） */
  nowMs() {
    return Number(process.hrtime.bigint() - this._origin) / 1e6;
  }
}

/**
 * 测试用可控时钟。
 * @implements {MonotonicClock}
 */
export class FakeClock {
  /** @param {number} [startMs] */
  constructor(startMs = 0) {
    this._now = startMs;
  }

  /** @returns {number} */
  nowMs() {
    return this._now;
  }

  /** @param {number} ms */
  advance(ms) {
    if (ms < 0) throw new Error('单调时钟不能倒退');
    this._now += ms;
    return this._now;
  }

  /** @param {number} ms */
  set(ms) {
    if (ms < this._now) throw new Error('单调时钟不能倒退');
    this._now = ms;
    return this._now;
  }
}

/**
 * 校验一个值是否为合法的单调时钟读数。
 * @param {unknown} v
 * @returns {boolean}
 */
export function isValidClockReading(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0;
}

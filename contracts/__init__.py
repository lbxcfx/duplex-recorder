"""契约层 Python 加载器。

唯一真相源：constants.json。所有流水线模块必须通过本模块读取常量，
禁止在业务代码中硬编码任何阈值（方案 v3.0 §2.1）。
"""
from __future__ import annotations

import json
import math
from pathlib import Path
from typing import Any

_HERE = Path(__file__).resolve().parent

with open(_HERE / "constants.json", encoding="utf-8") as _f:
    CONSTANTS: dict[str, Any] = json.load(_f)

A = CONSTANTS["AUDIO"]
CHUNK = CONSTANTS["CHUNK"]
SESSION = CONSTANTS["SESSION"]
SPEAKER = CONSTANTS["SPEAKER"]
MUTE = CONSTANTS["MUTE"]
CAPTURE = CONSTANTS["CAPTURE"]
BUFFER = CONSTANTS["BUFFER"]
RECORDER = CONSTANTS["RECORDER"]
ALIGN = CONSTANTS["ALIGN"]
HEAL = CONSTANTS["HEAL"]
LANGUAGES = tuple(CONSTANTS["LANGUAGES"])
RESAMPLE = CONSTANTS["RESAMPLE"]
MIX = CONSTANTS["MIX"]
QC = CONSTANTS["QC"]
BIAS = CONSTANTS["BIAS"]
NAMING = CONSTANTS["NAMING"]
RTT = CONSTANTS["RTT"]
PORTAL = CONSTANTS["PORTAL"]
CONSENT = CONSTANTS["CONSENT"]

RAW_SAMPLE_RATE: int = A["RAW_SAMPLE_RATE"]
OUT_SAMPLE_RATE: int = A["OUT_SAMPLE_RATE"]
LIVE_SAMPLE_RATE: int = A["LIVE_SAMPLE_RATE"]
FRAME_SAMPLES_RAW: int = A["FRAME_SAMPLES_RAW"]
LIVE_FRAME_SAMPLES: int = A["LIVE_FRAME_SAMPLES"]

#: manifest 结构版本（v3.1：交付 48k、参考轨 16k；target_samples 取代 target_samples_16k）
MANIFEST_SCHEMA_VERSION = "2.0"

MASK_OK: int = RECORDER["MASK_OK"]
MASK_LOSS: int = RECORDER["MASK_LOSS"]
MASK_PLC: int = RECORDER["MASK_PLC"]
MASK_RECORDER_GAP: int = RECORDER["MASK_RECORDER_GAP"]


def target_samples(duration_ms: int) -> int:
    """交付轨目标采样点数 N = round(D_ms × OUT_SAMPLE_RATE / 1000)（48k）。方案 v3.1 §3.1。"""
    return round(duration_ms * OUT_SAMPLE_RATE / 1000)


def raw_samples(duration_ms: int) -> int:
    """原始域（48k）整场采样点数。"""
    return round(duration_ms * RAW_SAMPLE_RATE / 1000)


def ref_samples(duration_ms: int) -> int:
    """参考轨整场采样点数 = round(D_ms × LIVE_SAMPLE_RATE / 1000)（16k）。不变量 I3。"""
    return round(duration_ms * LIVE_SAMPLE_RATE / 1000)


def mask_length(sample_count: int) -> int:
    """参考轨 loss_mask 字节数 = ceil(sampleCount / LIVE_FRAME_SAMPLES)（每 20ms 帧一字节）。"""
    return math.ceil(sample_count / LIVE_FRAME_SAMPLES)


def assert_constants_consistent() -> bool:
    """校验常量自身一致性，违反即抛错（防止契约被误改）。"""
    problems: list[str] = []
    if FRAME_SAMPLES_RAW != RAW_SAMPLE_RATE * A["FRAME_MS"] // 1000:
        problems.append("FRAME_SAMPLES_RAW 与 RAW_SAMPLE_RATE×FRAME_MS 不一致")
    if LIVE_FRAME_SAMPLES != LIVE_SAMPLE_RATE * A["FRAME_MS"] // 1000:
        problems.append("LIVE_FRAME_SAMPLES 与 LIVE_SAMPLE_RATE×FRAME_MS 不一致")
    if RAW_SAMPLE_RATE % LIVE_SAMPLE_RATE != 0:
        problems.append("RAW_SAMPLE_RATE 必须是 LIVE_SAMPLE_RATE 的整数倍")
    if OUT_SAMPLE_RATE != RAW_SAMPLE_RATE:
        problems.append("OUT_SAMPLE_RATE 必须等于 RAW_SAMPLE_RATE（方案 v3.1：交付 48k，不重采样）")
    if CHUNK["SAMPLES_RAW"] != RAW_SAMPLE_RATE * CHUNK["SEC"]:
        problems.append("CHUNK.SAMPLES_RAW 与 RAW_SAMPLE_RATE×CHUNK.SEC 不一致")
    if CHUNK["BYTES"] != CHUNK["SAMPLES_RAW"] * A["BYTES_PER_SAMPLE"]:
        problems.append("CHUNK.BYTES 与 SAMPLES_RAW×BYTES_PER_SAMPLE 不一致")
    if RESAMPLE["CUTOFF_HZ"] >= LIVE_SAMPLE_RATE / 2:
        problems.append("RESAMPLE.CUTOFF_HZ 必须小于实时链路奈奎斯特频率 8000Hz")
    if RECORDER["MAX_SAMPLES_PER_PART"] % LIVE_FRAME_SAMPLES != 0:
        problems.append("RECORDER.MAX_SAMPLES_PER_PART 必须是 LIVE_FRAME_SAMPLES 的整数倍")
    if MUTE["STOP_MIC_TRACK_ON_MUTE"] is not False:
        problems.append("STOP_MIC_TRACK_ON_MUTE 必须为 False（方案 v3.0 §3.2 / H1）")
    # 回声消除开启（外放/耳机均可入会）；其余三项保持关闭（尽量保留原始音质）
    if CAPTURE["ECHO_CANCELLATION"] is not True:
        problems.append("CAPTURE.ECHO_CANCELLATION 必须为 True（支持外放入会）")
    for key in ("NOISE_SUPPRESSION", "AUTO_GAIN_CONTROL", "VOICE_ISOLATION"):
        if CAPTURE[key] is not False:
            problems.append(f"CAPTURE.{key} 必须为 False（方案 §5.3）")
    if HEAL["BLOCK_RATIO"] <= HEAL["WARN_RATIO"] or HEAL["BLOCK_SEC"] <= HEAL["WARN_SEC"]:
        problems.append("HEAL 阻断门槛必须严格大于告警门槛")
    if SESSION["MAX_PARTICIPANTS"] != SESSION["MAX_SPEAKERS"] + 2:
        problems.append("MAX_PARTICIPANTS 必须等于 MAX_SPEAKERS + 2")
    if SESSION["MIN_SEC"] >= SESSION["MIN_VALID_SPEECH_RATIO_APPLIES_FROM_SEC"]:
        problems.append("MIN_SEC 必须小于语音占比判据的起始时长")
    if problems:
        raise AssertionError("contracts/constants.json 自检失败:\n  - " + "\n  - ".join(problems))
    return True


__all__ = [
    "CONSTANTS", "A", "LANGUAGES", "CHUNK", "SESSION", "SPEAKER", "MUTE", "CAPTURE", "BUFFER",
    "RECORDER", "ALIGN", "HEAL", "RESAMPLE", "MIX", "QC", "BIAS", "NAMING", "RTT", "CONSENT",
    "RAW_SAMPLE_RATE", "OUT_SAMPLE_RATE", "LIVE_SAMPLE_RATE",
    "FRAME_SAMPLES_RAW", "LIVE_FRAME_SAMPLES", "MANIFEST_SCHEMA_VERSION",
    "MASK_OK", "MASK_LOSS", "MASK_PLC", "MASK_RECORDER_GAP",
    "target_samples", "raw_samples", "ref_samples", "mask_length",
    "assert_constants_consistent",
]

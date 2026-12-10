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
RESAMPLE = CONSTANTS["RESAMPLE"]
MIX = CONSTANTS["MIX"]
QC = CONSTANTS["QC"]
BIAS = CONSTANTS["BIAS"]
NAMING = CONSTANTS["NAMING"]
RTT = CONSTANTS["RTT"]
PORTAL = CONSTANTS["PORTAL"]

RAW_SAMPLE_RATE: int = A["RAW_SAMPLE_RATE"]
OUT_SAMPLE_RATE: int = A["OUT_SAMPLE_RATE"]
FRAME_SAMPLES_RAW: int = A["FRAME_SAMPLES_RAW"]

MASK_OK: int = RECORDER["MASK_OK"]
MASK_LOSS: int = RECORDER["MASK_LOSS"]
MASK_PLC: int = RECORDER["MASK_PLC"]
MASK_RECORDER_GAP: int = RECORDER["MASK_RECORDER_GAP"]


def target_samples_16k(duration_ms: int) -> int:
    """目标采样点数 N = round(D_ms × 16000 / 1000)。方案 v3.0 §3.1。"""
    return round(duration_ms * OUT_SAMPLE_RATE / 1000)


def ref_samples_raw(duration_ms: int) -> int:
    """参考轨整场采样点数 = round(D_ms × 48000 / 1000)。方案 v3.0 §2.2 不变量 3。"""
    return round(duration_ms * RAW_SAMPLE_RATE / 1000)


def mask_length(sample_count: int) -> int:
    """loss_mask 字节数 = ceil(sampleCount / FRAME_SAMPLES_RAW)。方案 v3.0 §2.3。"""
    return math.ceil(sample_count / FRAME_SAMPLES_RAW)


def assert_constants_consistent() -> bool:
    """校验常量自身一致性，违反即抛错（防止契约被误改）。"""
    problems: list[str] = []
    if FRAME_SAMPLES_RAW != RAW_SAMPLE_RATE * A["FRAME_MS"] // 1000:
        problems.append("FRAME_SAMPLES_RAW 与 RAW_SAMPLE_RATE×FRAME_MS 不一致")
    if CHUNK["SAMPLES_RAW"] != RAW_SAMPLE_RATE * CHUNK["SEC"]:
        problems.append("CHUNK.SAMPLES_RAW 与 RAW_SAMPLE_RATE×CHUNK.SEC 不一致")
    if CHUNK["BYTES"] != CHUNK["SAMPLES_RAW"] * A["BYTES_PER_SAMPLE"]:
        problems.append("CHUNK.BYTES 与 SAMPLES_RAW×BYTES_PER_SAMPLE 不一致")
    if RESAMPLE["CUTOFF_HZ"] >= OUT_SAMPLE_RATE / 2:
        problems.append("RESAMPLE.CUTOFF_HZ 必须小于奈奎斯特频率 8000Hz（方案 §3.5）")
    if MUTE["STOP_MIC_TRACK_ON_MUTE"] is not False:
        problems.append("STOP_MIC_TRACK_ON_MUTE 必须为 False（方案 v3.0 §3.2 / H1）")
    for key in ("ECHO_CANCELLATION", "NOISE_SUPPRESSION", "AUTO_GAIN_CONTROL", "VOICE_ISOLATION"):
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
    "CONSTANTS", "A", "CHUNK", "SESSION", "SPEAKER", "MUTE", "CAPTURE", "BUFFER",
    "RECORDER", "ALIGN", "HEAL", "RESAMPLE", "MIX", "QC", "BIAS", "NAMING", "RTT",
    "RAW_SAMPLE_RATE", "OUT_SAMPLE_RATE", "FRAME_SAMPLES_RAW",
    "MASK_OK", "MASK_LOSS", "MASK_PLC", "MASK_RECORDER_GAP",
    "target_samples_16k", "ref_samples_raw", "mask_length", "assert_constants_consistent",
]

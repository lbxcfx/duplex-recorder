"""契约层测试（Python 侧）。

目标：① 常量自检通过；② 关键取值与方案 v3.0 条款一致；③ 派生量算术正确。
"""
from __future__ import annotations

import json
import math
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import (  # noqa: E402
    A, ALIGN, CAPTURE, CHUNK, CONSTANTS, HEAL, MIX, MUTE, QC, RECORDER, RESAMPLE,
    SESSION, assert_constants_consistent, mask_length, ref_samples, target_samples,
)


def test_constants_self_check():
    assert assert_constants_consistent() is True


def test_session_constants():
    assert SESSION["MAX_SEC"] == 2700
    assert SESSION["MAX_PARTICIPANTS"] == 17
    assert SESSION["MAX_SPEAKERS"] == 15
    assert SESSION["ALL_LEFT_GRACE_MS"] == 10000


def test_audio_processing_flags():
    """回声消除开启（外放可用）；降噪/自动增益/语音隔离关闭（v2.0 评审 P1 高危项）。"""
    assert CAPTURE["ECHO_CANCELLATION"] is True
    for key in ("NOISE_SUPPRESSION", "AUTO_GAIN_CONTROL", "VOICE_ISOLATION"):
        assert CAPTURE[key] is False, key


def test_mute_semantics():
    """§3.2 stopMicTrackOnMute 必须为 False（v2.1 评审 H1 高危项）。"""
    assert MUTE["STOP_MIC_TRACK_ON_MUTE"] is False
    assert MUTE["DEBOUNCE_MS"] == 500
    assert MUTE["BOUNDARY_EXCLUSION_MS"] == 200


def test_loss_mask_four_states():
    """§3.3.2 四态 loss_mask（v2.2 评审 L-b）。"""
    assert RECORDER["MASK_OK"] == 0
    assert RECORDER["MASK_LOSS"] == 1
    assert RECORDER["MASK_PLC"] == 2
    assert RECORDER["MASK_RECORDER_GAP"] == 3
    assert RECORDER["STANDBY_MODE"] == "cold"


def test_heal_thresholds_ordered():
    assert HEAL["WARN_RATIO"] == 0.15
    assert HEAL["BLOCK_RATIO"] == 0.30
    assert HEAL["BLOCK_RATIO"] > HEAL["WARN_RATIO"]
    assert HEAL["BLOCK_SEC"] > HEAL["WARN_SEC"]
    assert HEAL["BLOCK_ABS_SEC"] == 300


def test_resample_cutoff_below_nyquist():
    assert RESAMPLE["CUTOFF_HZ"] == 7400
    assert RESAMPLE["CUTOFF_HZ"] < A["OUT_SAMPLE_RATE"] / 2


def test_mix_target_peak():
    assert MIX["TARGET_PEAK"] == 0.944
    assert abs(20 * math.log10(MIX["TARGET_PEAK"]) - MIX["TARGET_PEAK_DBFS"]) < 0.01


def test_align_and_qc_thresholds():
    assert ALIGN["RESIDUAL_MS"] == 5
    assert ALIGN["P95_MS"] == 10
    assert ALIGN["MIN_WINDOWS_HIGH"] == 3
    assert QC["CROSSTALK_LIMIT_DB"] == -25
    assert QC["SUSPECTED_PROCESSING_CALIBRATED"] is False


def test_derived_quantities():
    # 方案 v3.1：交付 48k；参考轨 / 实时链路 16k；mask 每 20ms 一帧（16k 域 320 采样）
    assert A["OUT_SAMPLE_RATE"] == 48_000
    assert A["LIVE_SAMPLE_RATE"] == 16_000
    assert target_samples(2_700_000) == 129_600_000
    assert ref_samples(2_700_000) == 43_200_000
    assert mask_length(320) == 1
    assert mask_length(321) == 2
    assert mask_length(43_200_000) == 135_000
    assert target_samples(1_203_400) == 57_763_200
    assert ref_samples(1_203_400) == 19_254_400


def test_chunk_arithmetic():
    assert CHUNK["SAMPLES_RAW"] == 1_440_000
    assert CHUNK["BYTES"] == 2_880_000
    assert A["OUT_BYTES_PER_HOUR"] == 345_600_000


def test_cross_language_consistency():
    """JS 与 Python 必须读取同一份 constants.json（防止阈值漂移）。"""
    script = (
        "import json,sys;sys.path.insert(0,%r);"
        "from contracts import CONSTANTS;"
        "print(json.dumps(CONSTANTS,sort_keys=True))" % str(ROOT)
    )
    out = subprocess.run(
        [sys.executable, "-c", script], capture_output=True, text=True, check=True,
        cwd=str(ROOT), encoding="utf-8",
    ).stdout
    from_py = json.loads(out)
    node_script = (
        "import(%r).then(m=>console.log(JSON.stringify(m.CONSTANTS)))"
        % (ROOT / "contracts" / "index.js").as_uri()
    )
    out_js = subprocess.run(
        ["node", "-e", node_script], capture_output=True, text=True, check=True,
        cwd=str(ROOT), encoding="utf-8",
    ).stdout
    from_js = json.loads(out_js)
    assert from_py == from_js

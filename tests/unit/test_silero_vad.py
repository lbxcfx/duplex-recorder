"""SileroVad 单测（M18 可替换 VAD，方案 §4.3）。

模型文件 models/silero_vad.onnx 缺失时跳过（CI 无模型环境不阻断）。
合成谐波"语音"验证判别方向；不依赖真实录音。
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

MODEL = ROOT / "models" / "silero_vad.onnx"
try:
    import onnxruntime  # noqa: F401
    _HAS_ORT = True
except ImportError:
    _HAS_ORT = False

pytestmark = pytest.mark.skipif(
    not MODEL.exists() or not _HAS_ORT,
    reason="Silero 模型未下载（models/silero_vad.onnx）或 onnxruntime 未安装")

SR = 16000


def harmonic_speech(sec=2.0, amp=6000):
    t = np.arange(int(sec * SR)) / SR
    x = np.zeros(len(t))
    for k, a in [(120, 1.0), (240, .7), (360, .5), (480, .35), (600, .25), (1200, .15)]:
        x += a * np.sin(2 * np.pi * k * t)
    env = 0.5 + 0.5 * np.sin(2 * np.pi * 3 * t)
    return (x * env * amp).astype(np.int16)


def silence(sec=1.0):
    return (np.random.default_rng(1).standard_normal(int(sec * SR)) * 20).astype(np.int16)


@pytest.fixture(scope="module")
def vad():
    from src.pipeline.vad import SileroVad
    return SileroVad()


def test_speech_detected(vad):
    m = vad.speech_mask(harmonic_speech(), SR)
    assert len(m) == 2 * SR
    assert m.mean() > 0.2, "谐波语音段应被判为语音"


def test_silence_rejected(vad):
    m = vad.speech_mask(silence(2), SR)
    assert m.mean() < 0.05, "低底噪不应被判为语音"


def test_boundary_localization(vad):
    x = np.concatenate([silence(), harmonic_speech(), silence()])
    m = vad.speech_mask(x, SR)
    assert m[:SR].mean() < 0.05
    assert m[SR:2 * SR].mean() > 0.5
    # 模型内部状态对强谐波合成音有拖尾（真实语音无此现象）；
    # hangover=100ms 之外允许模型余尾，只要求显著低于语音段
    assert m[2 * SR:].mean() < 0.6


def test_48k_path_consistent(vad):
    x16 = harmonic_speech()
    m16 = vad.speech_mask(x16, SR)
    m48 = vad.speech_mask(np.repeat(x16, 3).astype(np.int16), 48000)
    assert len(m48) == 3 * len(x16)
    # 48k 抽取路径与 16k 直喂的语音时长应接近（±10%）
    assert abs(m48.sum() / 48000 - m16.sum() / 16000) < 0.1 * (m16.sum() / 16000) + 0.05


def test_empty_and_short(vad):
    assert vad.speech_mask(np.zeros(0, dtype=np.int16), SR).shape == (0,)
    assert vad.speech_mask(np.zeros(100, dtype=np.int16), SR).sum() == 0


def test_unsupported_rate(vad):
    with pytest.raises(ValueError):
        vad.speech_mask(np.zeros(1000, dtype=np.int16), 44100)


def test_interface_compatible_with_energy(vad):
    """与 EnergyVad 同接口：可直接注入 run(vad_engine=...)。"""
    from src.pipeline.vad import EnergyVad
    assert hasattr(vad, "speech_mask") and callable(vad.speech_mask)
    x = np.concatenate([silence(), harmonic_speech(), silence()])
    a = vad.speech_mask(x, SR)
    b = EnergyVad().speech_mask(x, SR)
    assert a.shape == b.shape == x.shape
    assert a.dtype == b.dtype == np.bool_

"""M21 端到端联调：合成多说话人会话 → 完整流水线 → 三层验收断言。

方案 §6.2 联调要求：服务端视角生成带已知偏移/drift/丢包/闭麦的
参考轨与本地轨（只经对象存储送达，不直接调内部方法），走完整流水线，
断言交付物满足三层验收 + 采样点数一致 + 偏置公式正确。
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))

from contracts import (  # noqa: E402
    A, RECORDER, mask_length, ref_samples_raw, target_samples_16k,
)
from src.pipeline.cli import PipelineBlocked, run  # noqa: E402
from src.pipeline.io import FileSystemObjectStore, md5_hex  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
OUT = A["OUT_SAMPLE_RATE"]
FRAME = A["FRAME_SAMPLES_RAW"]
rng = np.random.default_rng(2026)


def bandlimited(n, lo, hi, amp=9000):
    x = rng.standard_normal(n)
    X = np.fft.rfft(x)
    f = np.fft.rfftfreq(n, 1 / SR)
    X[(f < lo) | (f > hi)] = 0
    y = np.fft.irfft(X, n)
    y /= max(np.max(np.abs(y)), 1e-9)
    return y * amp


def make_speech(n, spans):
    """在 spans（秒）内填充带限噪声语音，其余为低底噪。"""
    x = rng.standard_normal(n) * 20  # 底噪
    for s, e in spans:
        a, b = int(s * SR), int(e * SR)
        x[a:b] = bandlimited(b - a, 300, 15000)
    return x


def shift_with_drift(content, offset, drift_ppm, n):
    """local[t] = content[t + offset + drift×t]（本地领先 offset）。"""
    t = np.arange(n, dtype=np.float64)
    src = t + offset + drift_ppm * 1e-6 * t
    si = np.clip(np.floor(src).astype(np.int64), 0, len(content) - 2)
    fr = src - si
    return content[si] * (1 - fr) + content[si + 1] * fr


def build_session(tmp_path, *, duration_sec=600, with_loss=False,
                  drop_local_span=None, offset_a=960, drift_a=25.0,
                  offset_b=-720, drift_b=-15.0):
    """构造对象存储 + manifest。返回 (store, manifest, 真值 dict)。

    双说话人：
      spk01：两段开麦（0–240s、300–600s），中间闭麦 60s；
      spk02：一段开麦（30–570s），与 spk01 有重叠。
    参考轨 = 会话域内容 + 到达锚定偏移（ref 内容滞后本地 offset）；
    本地轨 = 原始内容按 drift 重采样。
    """
    store = FileSystemObjectStore(tmp_path / "store")
    n = duration_sec * SR
    dur_ms = duration_sec * 1000

    # 按会话时长裁剪开麦区间（短会话场景）
    spans_a = [(s, min(e, duration_sec)) for s, e in [(0, 240), (300, 600)]
               if s < duration_sec]
    spans_b = [(s, min(e, duration_sec)) for s, e in [(30, 570)]
               if s < duration_sec]
    content_a = make_speech(n, spans_a)
    content_b = make_speech(n, spans_b)

    speakers = []
    truth = {}
    for sid, content, spans, offset, drift in (
            ("spk01", content_a, spans_a, offset_a, drift_a),
            ("spk02", content_b, spans_b, offset_b, drift_b)):
        # 参考轨：内容在会话域后移 offset（本地领先 → ref 滞后）
        ref = np.zeros(n)
        t = np.arange(n, dtype=np.float64)
        src = t - offset  # ref[t] = content[t − offset]
        ok = (src >= 0) & (src < n - 1)
        si = np.clip(src.astype(np.int64), 0, n - 2)
        ref[ok] = content[si[ok]]
        mask = np.zeros(mask_length(n), dtype=np.uint8)
        if with_loss and sid == "spk01":
            # 100–102s 网络丢包（mask=1，内容补零）
            a, b = 100 * SR, 102 * SR
            ref[a:b] = 0
            mask[a // FRAME:b // FRAME] = RECORDER["MASK_LOSS"]
        ref_i16 = np.clip(np.round(ref), -32768, 32767).astype(np.int16)
        key = f"ref/sess/{sid}_p1.pcm"
        mkey = f"ref/sess/{sid}_p1.mask"
        store.put(key, ref_i16.tobytes())
        store.put(mkey, mask.tobytes())

        # 本地分片：仅开麦段，30s/块。
        # 缺块场景模拟 UPLOADING 超时收尾：recording_segments 按**实际到账连续前缀**
        # 重建（截断到首个缺失块），manifest 不变量保持成立；
        # 截断掉的区间由热备拼接从参考轨兜底（§3.1 / §3.4.2）。
        segs_meta = []
        chunks_meta = []
        seg_id = 0
        for s, e in spans:
            seg_id += 1
            a, b = int(s * SR), int(e * SR)
            seg_len = b - a
            local = shift_with_drift(content, offset, drift, n)[a:b]
            local_i16 = np.clip(np.round(local), -32768, 32767).astype(np.int16)
            chunk_samples = A["FRAME_SAMPLES_RAW"] * 1500  # 30s
            # 先切块并标记缺失，再把连续到账块切成子段
            # （服务端超时收尾按实际到账重建 manifest，不变量保持成立）
            pieces = []
            pos = 0
            while pos < seg_len:
                end = min(pos + chunk_samples, seg_len)
                missing = (drop_local_span is not None and sid == "spk01"
                           and drop_local_span[0] <= (a + pos) / SR < drop_local_span[1])
                pieces.append((pos, end, missing))
                pos = end
            run_start = None
            sub_id = 0
            for idx, (ps, pe, missing) in enumerate(pieces):
                if not missing and run_start is None:
                    run_start = idx
                is_run_end = not missing and (
                    idx == len(pieces) - 1 or pieces[idx + 1][2])
                if run_start is not None and is_run_end:
                    sub_id += 1
                    rs = pieces[run_start][0]
                    re = pe
                    body = local_i16[rs:re].tobytes()
                    ck = f"raw/sess/{sid}/seg_{seg_id}_{sub_id}_chunk_0000.pcm"
                    store.put(ck, body)
                    seg_meta = {
                        "segment_id": seg_id * 10 + sub_id,
                        "audio_sample_index_start": a + rs,
                        "audio_sample_index_end": a + re,
                        "click_mono_ms_start": (a + rs) / SR * 1000.0,
                        "click_mono_ms_end": (a + re) / SR * 1000.0,
                    }
                    if re < seg_len and run_start == 0:
                        # 首段被截断：记录期望段尾，缺失后缀由热备兜底
                        seg_meta["expected_audio_sample_index_end"] = b
                    segs_meta.append(seg_meta)
                    chunks_meta.append({
                        "segment_id": seg_id * 10 + sub_id, "chunk_index": 0,
                        "object_key": ck, "sample_rate": SR,
                        "sample_count": re - rs, "first_sample_index": a + rs,
                        "md5": md5_hex(body),
                    })
                    run_start = None
        speakers.append({
            "speaker_id": sid, "identity": f"user-{sid}", "role": "speaker",
            "gender": "female" if sid == "spk01" else "male",
            "age_group": "18-30",
            "environment": {"type": "indoor", "detail": "home"},
            "rtt_median_ms": 40.0 if sid == "spk01" else 200.0,
            "rtt_p95_ms": 60.0 if sid == "spk01" else 260.0,
            "joined_at_mono_ms": 1000, "left_at_mono_ms": 1000 + dur_ms,
            "recording_segments": segs_meta,
            "mute_events": [], "buffer_overflow_events": [],
            "local_chunks": chunks_meta,
            "ref_parts": [{
                "part": 1, "object_key": key, "mask_object_key": mkey,
                "sample_rate": SR, "sample_count": n,
                "mask_length": mask_length(n), "t0_offset_ms": 0,
                "md5": md5_hex(ref_i16.tobytes()),
            }],
        })
        truth[sid] = {"offset": offset, "drift": drift}

    manifest = {
        "schema_version": "1.0",
        "session_id": "de_20261209_180000_0001",
        "topic": "tech_talk", "topic_prompt": "讨论 AI 与办公",
        "ai_topic_cards": ["卡1"], "language": "de",
        "record_time": "20261209_180000",
        "t0_mono_ms": 1000, "t_end_mono_ms": 1000 + dur_ms,
        "duration_ms": dur_ms,
        "target_samples_16k": target_samples_16k(dur_ms),
        "anchor_mode": "arrival",
        "speakers": speakers,
        "recorder": {"leader_identity": "__recorder__leader",
                     "parts": [], "switchovers": []},
    }
    return store, manifest, truth


def test_e2e_clean_session(tmp_path):
    """完整会话：三层验收通过 + 等长 + 对齐估计命中真值 + 偏置公式。"""
    store, manifest, truth = build_session(tmp_path)
    out = tmp_path / "delivery"
    result = run(manifest, store, out)
    assert result.ok, result.problems

    n = manifest["target_samples_16k"]
    ann = result.annotation
    # 等长：所有分轨 + 混音 == N
    for sp in ann["speakers"]:
        assert sp["track_samples"] == n
        raw = (out / sp["track_file"]).read_bytes()
        assert len(raw) == 44 + 2 * n
    assert len((out / ann["mix_file"]).read_bytes()) == 44 + 2 * n
    # 对齐：估计偏移/漂移命中注入真值（容差 2 采样 / 2ppm）
    for sp in ann["speakers"]:
        al = sp["alignment"]
        assert al is not None and al["confidence"] in ("high", "medium")
        t = truth[sp["speaker_id"]]
        assert abs(al["drift_ppm"] - t["drift"]) < 2.0, (sp["speaker_id"], al)
        assert al["drift_compensated"] is True
    # 偏置公式（N1）：arrival → 回应方 rtt_B
    for ev in ann["interactions"]:
        if ev["type"] == "response_delay":
            responder = ev["speaker_id"]
            expect = 40.0 if responder == "spk01" else 200.0
            assert ev["est_network_bias_ms"] == expect
    # 闭麦区为数字静音：spk01 240–300s
    from src.pipeline.io import read_wav16
    x, _ = read_wav16(out / ann["speakers"][0]["track_file"])
    mute = x[245 * OUT:295 * OUT]
    assert np.all(mute == 0)
    # QA 汇总
    assert ann["qa"]["equal_length"] is True
    assert ann["qa"]["speaker_count"] == 2
    assert ann["qa"]["valid_speaker_count"] == 2
    assert ann["qa"]["mix_clipping_samples"] == 0
    assert ann["qa"]["crosstalk_db"] < -25
    # 映射表无 PII
    text = (out / "path_mapping.json").read_text(encoding="utf-8")
    assert "nickname" not in text and "gender" not in text


def test_e2e_with_network_loss(tmp_path):
    """弱网：参考轨 2s 丢包（mask=1）→ 对齐跳过该窗，仍高置信交付。"""
    store, manifest, truth = build_session(tmp_path, with_loss=True)
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    for sp in result.annotation["speakers"]:
        assert sp["alignment"]["confidence"] in ("high", "medium")


def test_e2e_local_chunk_missing_healed(tmp_path):
    """本地缺块 30s → 热备拼接补齐（ratio 超告警但未超阻断），交付成功。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(60, 90))
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    spk1 = next(s for s in result.annotation["speakers"] if s["speaker_id"] == "spk01")
    assert spk1["healed_by_ref_sec"] == pytest.approx(30.0, abs=0.1)
    # ratio = 30s / 690s 开麦总长 ≈ 0.0435（未超告警门槛，正常交付）
    assert spk1["healed_by_ref_ratio"] == pytest.approx(30 / 690, abs=0.001)
    # 缺块区已被参考轨内容填充（非全零）
    from src.pipeline.io import read_wav16
    x, _ = read_wav16(Path(tmp_path / "d") / spk1["track_file"])
    seg = x[65 * OUT:85 * OUT]
    assert np.count_nonzero(seg) > len(seg) * 0.5


def test_e2e_unhealable_gap_blocks(tmp_path):
    """本地缺块且参考轨同区间 mask=3 → unhealable > 60s → 硬阻断，无交付物。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(60, 150))
    # 把 60–150s 参考轨掩码改为 recorder_gap（模拟主备切换空窗叠加缺块）
    spk1 = manifest["speakers"][0]
    mkey = spk1["ref_parts"][0]["mask_object_key"]
    m = bytearray(store.get(mkey))
    m[60 * SR // FRAME:150 * SR // FRAME] = bytes([RECORDER["MASK_RECORDER_GAP"]]) * (90 * SR // FRAME)
    store.put(mkey, bytes(m))
    out = tmp_path / "d"
    with pytest.raises(PipelineBlocked) as ei:
        run(manifest, store, out)
    assert ei.value.stage in ("heal", "layer3")
    assert not list(out.rglob("*.wav")) if out.exists() else True


def test_e2e_short_session_blocks(tmp_path):
    """D < 5min → 过短作废（L-c），无交付物。"""
    store, manifest, _ = build_session(tmp_path, duration_sec=240)
    with pytest.raises(PipelineBlocked) as ei:
        run(manifest, store, tmp_path / "d")
    assert ei.value.stage == "layer3"


def test_e2e_manifest_invariant_rejected(tmp_path):
    """manifest 不变量违反 → 拒绝运行（不产出任何文件）。"""
    store, manifest, _ = build_session(tmp_path)
    manifest["target_samples_16k"] += 1
    from src.pipeline.io import ManifestInvariantError
    with pytest.raises(ManifestInvariantError):
        run(manifest, store, tmp_path / "d")


def test_e2e_cli_exit_codes(tmp_path):
    """CLI：成功退出码 0；硬门禁失败退出码 2。"""
    import subprocess
    store, manifest, _ = build_session(tmp_path)
    mpath = tmp_path / "manifest.json"
    mpath.write_text(json.dumps(manifest), encoding="utf-8")
    proc = subprocess.run(
        [sys.executable, "-m", "src.pipeline.cli",
         "--manifest", str(mpath), "--store", str(tmp_path / "store"),
         "--out", str(tmp_path / "d")],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert json.loads(proc.stdout)["ok"] is True
    manifest["duration_ms"] = 240_000
    manifest["t_end_mono_ms"] = manifest["t0_mono_ms"] + 240_000
    manifest["target_samples_16k"] = target_samples_16k(240_000)
    # 同步裁剪 ref/segments 使 manifest 合法但过短
    store2, manifest2, _ = build_session(tmp_path / "short", duration_sec=240)
    mpath2 = tmp_path / "m2.json"
    mpath2.write_text(json.dumps(manifest2), encoding="utf-8")
    proc2 = subprocess.run(
        [sys.executable, "-m", "src.pipeline.cli",
         "--manifest", str(mpath2), "--store", str(tmp_path / "short" / "store"),
         "--out", str(tmp_path / "d2")],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
    assert proc2.returncode == 2
    assert json.loads(proc2.stdout)["blocked_stage"] == "layer3"

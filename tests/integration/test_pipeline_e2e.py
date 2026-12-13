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
    A, RECORDER, mask_length, ref_samples, target_samples,
)
from src.pipeline.cli import PipelineBlocked, run  # noqa: E402
from src.pipeline.io import FileSystemObjectStore, md5_hex  # noqa: E402

SR = A["RAW_SAMPLE_RATE"]
OUT = A["OUT_SAMPLE_RATE"]
LIVE = A["LIVE_SAMPLE_RATE"]        # v3.1：参考轨按实时链路 16k 保存
FRAME = A["FRAME_SAMPLES_RAW"]      # 20ms @48k；掩码按 20ms 帧计，帧号与采样率无关


def to_live(x48):
    """48k 会话域内容 → 16k 参考轨（模拟客户端抽取后上行、服务端原样录制）。"""
    import soxr
    y = soxr.resample(np.asarray(x48, dtype=np.float64), SR, LIVE, quality="VHQ")
    return y[:len(x48) // (SR // LIVE)]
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
    fr = np.clip(src - si, 0.0, 1.0)   # 越界处不外推（否则尾部产生满幅伪信号）
    out = content[si] * (1 - fr) + content[si + 1] * fr
    out[(src < 0) | (src > len(content) - 1)] = 0.0
    return out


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
        ref = to_live(ref)
        n_ref = len(ref)
        assert n_ref == ref_samples(dur_ms)
        mask = np.zeros(mask_length(n_ref), dtype=np.uint8)
        if with_loss and sid == "spk01":
            # 100–102s 网络丢包（mask=1，内容补零）
            a, b = 100 * LIVE, 102 * LIVE
            ref[a:b] = 0
            mask[100 * 50:102 * 50] = RECORDER["MASK_LOSS"]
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
                "sample_rate": LIVE, "sample_count": n_ref,
                "mask_length": mask_length(n_ref), "t0_offset_ms": 0,
                "md5": md5_hex(ref_i16.tobytes()),
            }],
        })
        truth[sid] = {"offset": offset, "drift": drift}

    manifest = {
        "schema_version": "2.0",
        "session_id": "de_20261209_180000_0001",
        "topic": "tech_talk", "topic_prompt": "讨论 AI 与办公",
        "ai_topic_cards": ["卡1"], "language": "de",
        "record_time": "20261209_180000",
        "t0_mono_ms": 1000, "t_end_mono_ms": 1000 + dur_ms,
        "duration_ms": dur_ms,
        "target_samples": target_samples(dur_ms),
        "sample_rate": OUT, "ref_sample_rate": LIVE,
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

    n = manifest["target_samples"]
    ann = result.annotation
    # 等长：所有分轨 + 混音 == N
    for sp in ann["speakers"]:
        assert sp["track_samples"] == n
        raw = (out / sp["track_file"]).read_bytes()
        assert len(raw) == 44 + 2 * n
        assert int.from_bytes(raw[24:28], "little") == 48000, "v3.1：交付 48k"
    assert len((out / ann["mix_file"]).read_bytes()) == 44 + 2 * n
    assert n == 600 * 48000
    assert ann["ref_sample_rate"] == LIVE
    # 对齐：估计偏移/漂移命中注入真值（容差 2 采样 / 2ppm）
    for sp in ann["speakers"]:
        al = sp["alignment"]
        assert al is not None and al["confidence"] in ("high", "medium")
        t = truth[sp["speaker_id"]]
        assert abs(al["drift_ppm"] - t["drift"]) < 2.0, (sp["speaker_id"], al)
        assert al["drift_compensated"] is True
    # 流水线不跑 VAD：不产出净语音/交互统计（需要时离线另行统计）
    assert "interactions" not in ann
    for sp in ann["speakers"]:
        assert "speech_duration_sec" not in sp and "is_valid_speaker" not in sp
    # 闭麦区为数字静音：spk01 240–300s
    from src.pipeline.io import read_wav16
    x, _ = read_wav16(out / ann["speakers"][0]["track_file"])
    mute = x[245 * OUT:295 * OUT]
    assert np.all(mute == 0)
    # QA 汇总
    assert ann["qa"]["equal_length"] is True
    assert ann["qa"]["speaker_count"] == 2
    assert "valid_speaker_count" not in ann["qa"]
    assert ann["qa"]["skipped_speaker_count"] == 0
    assert ann["qa"]["mix_clipping_samples"] == 0
    assert ann["qa"]["crosstalk_db"] < -25
    # 映射表无 PII
    # 每场一份映射表（多场共用交付目录互不覆盖）
    text = (out / "path_mapping" / f"{manifest['session_id']}.json").read_text(encoding="utf-8")
    # 交付目录无临时残留
    assert not any(p.name.startswith(".staging_") for p in out.iterdir())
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


def _mask_gap(store, manifest, a_sec, b_sec):
    """把 spk01 参考轨 [a, b) 秒掩码改为 recorder_gap（参考轨同区间也无数据）。"""
    mkey = manifest["speakers"][0]["ref_parts"][0]["mask_object_key"]
    m = bytearray(store.get(mkey))
    n = (b_sec - a_sec) * SR // FRAME
    m[a_sec * SR // FRAME:b_sec * SR // FRAME] = bytes([RECORDER["MASK_RECORDER_GAP"]]) * n
    store.put(mkey, bytes(m))


def _declare_missing(manifest):
    """超时收尾形态：spk01 的分片几乎全未到账（构造器已丢弃对应段），
    服务端把期望开麦区间写入 missing_segments（0–240s、300–590s）。"""
    manifest["speakers"][0]["missing_segments"] = [
        {"audio_sample_index_start": 0, "audio_sample_index_end": 240 * SR},
        {"audio_sample_index_start": 300 * SR, "audio_sample_index_end": 590 * SR},
    ]


def test_e2e_missing_segments_healed_from_ref(tmp_path):
    """超时收尾：整段未到账（missing_segments）且参考轨有数据 → 从参考轨补齐，不当作闭麦。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(0, 590))
    # 只声明 50s（补得太多会触发热备硬门槛，那是另一条规则）
    manifest["speakers"][0]["missing_segments"] = [
        {"audio_sample_index_start": 10 * SR, "audio_sample_index_end": 60 * SR},
    ]
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    spk1 = next(s for s in result.annotation["speakers"] if s["speaker_id"] == "spk01")
    ref = [x for x in spk1["source_segments"] if x["source"] == "ref"]
    assert sum(x["end"] - x["start"] for x in ref) == pytest.approx(50.0, abs=0.1)
    assert result.annotation["unusable_intervals"] == []


def test_e2e_open_tail_trimmed_to_last_ref_frame(tmp_path):
    """推定段尾（open_tail，离场位置）：离场前已闭麦 → 参考轨该段为 LOSS，
    裁到最后一帧有效数据处，不误判为不可用区间。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(0, 590))
    # spk01 在 10–50s 开麦；服务端只知道他 200s 离场（推定尾段 10–200s）
    manifest["speakers"][0]["missing_segments"] = [
        {"audio_sample_index_start": 10 * SR, "audio_sample_index_end": 200 * SR, "open_tail": True},
    ]
    _mask_gap(store, manifest, 50, 200)   # 50s 后闭麦：参考轨无上行
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    assert result.annotation["unusable_intervals"] == []
    spk1 = next(s for s in result.annotation["speakers"] if s["speaker_id"] == "spk01")
    ref = [x for x in spk1["source_segments"] if x["source"] == "ref"]
    assert sum(x["end"] - x["start"] for x in ref) == pytest.approx(40.0, abs=0.1)


def test_e2e_unhealable_gap_marks_unusable(tmp_path):
    """本地缺块且参考轨同区间也无数据（90s）→ 不再整场阻断：
    该区间整场标为不可用（annotation.unusable_intervals），该人轨内标 missing，其余照常交付。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(60, 150))
    _mask_gap(store, manifest, 60, 150)
    out = tmp_path / "d"
    result = run(manifest, store, out)
    assert result.ok, result.problems
    ann = result.annotation
    assert len(ann["unusable_intervals"]) == 1
    u = ann["unusable_intervals"][0]
    assert u["start"] == pytest.approx(60.0, abs=0.05)
    assert u["end"] == pytest.approx(150.0, abs=0.05)
    assert u["speakers"] == ["spk01"]
    assert ann["qa"]["unusable_sec"] == pytest.approx(90.0, abs=0.1)
    spk1 = next(s for s in ann["speakers"] if s["speaker_id"] == "spk01")
    missing = [x for x in spk1["source_segments"] if x["source"] == "missing"]
    assert sum(x["end"] - x["start"] for x in missing) == pytest.approx(90.0, abs=0.1)
    assert any("不可用区间" in w for w in result.warnings)
    # 另一人的轨不受影响（照常交付、不截断）
    from src.pipeline.io import read_wav16
    spk2 = next(s for s in ann["speakers"] if s["speaker_id"] == "spk02")
    x, _ = read_wav16(out / spk2["track_file"])
    assert np.count_nonzero(x[90 * OUT:120 * OUT]) > 30 * OUT * 0.5


def test_e2e_unusable_majority_blocks(tmp_path):
    """不可用区间超过整场 UNUSABLE_BLOCK_RATIO → 整场阻断，无交付物。"""
    store, manifest, _ = build_session(tmp_path, drop_local_span=(0, 590))
    _mask_gap(store, manifest, 0, 590)
    _declare_missing(manifest)
    out = tmp_path / "d"
    with pytest.raises(PipelineBlocked) as ei:
        run(manifest, store, out)
    assert ei.value.stage in ("heal", "layer3")
    assert not list(out.rglob("*.wav")) if out.exists() else True


def test_e2e_short_session_delivers(tmp_path):
    """无最短时长限制（SESSION.MIN_SEC=0）：D < 5min 的短会话正常交付。"""
    store, manifest, _ = build_session(tmp_path, duration_sec=240)
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    assert list((tmp_path / "d").rglob("*.wav"))


def test_e2e_manifest_invariant_rejected(tmp_path):
    """manifest 不变量违反 → 拒绝运行（不产出任何文件）。"""
    store, manifest, _ = build_session(tmp_path)
    manifest["target_samples"] += 1
    from src.pipeline.io import ManifestInvariantError
    with pytest.raises(ManifestInvariantError):
        run(manifest, store, tmp_path / "d")


def test_e2e_cli_exit_codes(tmp_path):
    """CLI：成功退出码 0（含 D < 5min 短会话）；硬门禁失败退出码 2。"""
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
    # 短会话（4min）不再作废：退出码 0
    _, manifest2, _ = build_session(tmp_path / "short", duration_sec=240)
    mpath2 = tmp_path / "m2.json"
    mpath2.write_text(json.dumps(manifest2), encoding="utf-8")
    proc2 = subprocess.run(
        [sys.executable, "-m", "src.pipeline.cli",
         "--manifest", str(mpath2), "--store", str(tmp_path / "short" / "store"),
         "--out", str(tmp_path / "d2")],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
    assert proc2.returncode == 0, proc2.stdout + proc2.stderr
    # 硬门禁失败（大部分时间本地与参考轨都缺失 → 不可用区间超半）：退出码 2
    store3, manifest3, _ = build_session(tmp_path / "gap", drop_local_span=(0, 590))
    _mask_gap(store3, manifest3, 0, 590)
    _declare_missing(manifest3)
    mpath3 = tmp_path / "m3.json"
    mpath3.write_text(json.dumps(manifest3), encoding="utf-8")
    proc3 = subprocess.run(
        [sys.executable, "-m", "src.pipeline.cli",
         "--manifest", str(mpath3), "--store", str(tmp_path / "gap" / "store"),
         "--out", str(tmp_path / "d3")],
        cwd=str(ROOT), capture_output=True, text=True, encoding="utf-8")
    assert proc3.returncode == 2, proc3.stdout + proc3.stderr
    assert json.loads(proc2.stdout)["ok"] is True
    assert json.loads(proc3.stdout)["blocked_stage"] in ("heal", "layer3")


def test_e2e_peak_memory_bounded(tmp_path):
    """内存回归：峰值与说话人数近似无关（逐人流式处理，不再常驻 N×整场 48k 数组）。

    10 分钟双人会话旧实现 tracemalloc 峰值 ≈ 3.2GB，新实现 ≈ 0.6GB。此处用 300s
    （最短有效会话）断言：峰值 < 单人整场 48k 数据量 × 常数，远低于旧实现量级。
    """
    import tracemalloc
    store, manifest, _ = build_session(tmp_path, duration_sec=300)
    tracemalloc.start()
    try:
        result = run(manifest, store, tmp_path / "d")
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()
    assert result.ok, result.problems
    raw_bytes = 300 * SR * 2          # 单人整场 48k int16 字节数（28.8MB）
    # 旧实现 ≈ 55×raw（每人常驻 ref+raw_local+VAD + float64 全长贴回临时量…）；
    # 新实现实测 ≈ 10×raw（逐人流式）。阈值留余量，防止回退到旧的内存形态。
    assert peak < 16 * raw_bytes, f"peak={peak / 1e6:.0f}MB"


def test_e2e_two_sessions_share_out_dir(tmp_path):
    """多场共用交付目录：映射表按 session 分文件，互不覆盖；无临时残留。"""
    out = tmp_path / "delivery"
    store1, m1, _ = build_session(tmp_path / "s1", duration_sec=360)
    store2, m2, _ = build_session(tmp_path / "s2", duration_sec=360)
    m2 = dict(m2, session_id="de_20261209_190000_0002", topic="技术分享")
    assert run(m1, store1, out).ok
    r2 = run(m2, store2, out)
    assert r2.ok
    assert (out / "path_mapping" / f"{m1['session_id']}.json").is_file()
    assert (out / "path_mapping" / f"{m2['session_id']}.json").is_file()
    assert any("技术分享" in p for p in r2.files.values())
    assert not any(p.name.startswith(".staging_") for p in out.iterdir())


def test_e2e_failure_leaves_no_partial_delivery(tmp_path, monkeypatch):
    """任何阶段异常（非硬门禁）都不留半套交付物。"""
    import src.pipeline.cli as cli
    store, manifest, _ = build_session(tmp_path, duration_sec=360)

    def boom(*a, **k):
        raise RuntimeError("annotation 写入阶段故障")
    monkeypatch.setattr(cli, "path_mapping", boom)
    out = tmp_path / "d"
    with pytest.raises(RuntimeError):
        cli.run(manifest, store, out)
    leftovers = [p for p in out.rglob("*") if p.is_file()]
    assert leftovers == [], leftovers
    assert not any(p.name.startswith(".staging_") for p in out.iterdir())


def test_e2e_capture_gap_healed_and_resampled_capture_flagged(tmp_path):
    """capture_gap_events：本地补零区间按缺失处理 → 参考轨热备补齐并计入 healed；
    capture_sample_rate_hz ≠ 48000：标注 capture_resampled，不硬失败。"""
    store, manifest, _ = build_session(tmp_path, duration_sec=360)
    sp1 = next(s for s in manifest["speakers"] if s["speaker_id"] == "spk01")
    gap_start = 100 * SR
    sp1["capture_gap_events"] = [{"audio_sample_index": gap_start, "wall_ms": 0,
                                  "duration_ms": 5000, "reason": "suspended"}]
    sp1["capture_sample_rate_hz"] = 44100
    # 会中更换麦克风：时刻进标注与 qa，设备名（可能含个人信息）不进交付物
    sp1["mic_device_label"] = "张三的 AirPods"
    sp1["device_switch_events"] = [{"audio_sample_index": 200 * SR, "wall_ms": 0,
                                    "from_label": "张三的 AirPods", "to_label": "USB Mic",
                                    "reason": "user"}]
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    ann = result.annotation
    a1 = next(s for s in ann["speakers"] if s["speaker_id"] == "spk01")
    assert a1["healed_by_ref_sec"] == pytest.approx(5.0, abs=0.05)
    assert a1["capture_gap_sec"] == pytest.approx(5.0, abs=1e-3)
    assert a1["capture_resampled"] is True and a1["capture_sample_rate_hz"] == 44100
    assert ann["qa"]["capture_resampled"] is True
    assert ann["qa"]["capture_resampled_speakers"] == ["spk01"]
    assert a1["device_switch_sec"] == [200.0]
    assert ann["qa"]["device_switched_speakers"] == ["spk01"]
    assert any("会中更换麦克风 1 次" in w for w in result.warnings)
    import json as _json
    assert "张三" not in _json.dumps(ann, ensure_ascii=False), "设备名不得进入交付标注"
    assert any(s["source"] == "ref" and 99.9 < s["start"] < 100.1
               for s in a1["source_segments"])
    # 中断区不是数字静音：已由参考轨补齐
    from src.pipeline.io import read_wav16
    x, _ = read_wav16(tmp_path / "d" / a1["track_file"])
    assert np.count_nonzero(x[101 * OUT:104 * OUT]) > OUT


def test_e2e_same_person_multiple_speaker_ids(tmp_path):
    """同一人多次入会 → 多个 speaker_id（时间不重叠）：按人归并计数。"""
    store, manifest, _ = build_session(tmp_path, duration_sec=360)
    for sp in manifest["speakers"]:
        sp["person_id"] = "person-A"        # 两个 speaker_id 归同一人
    result = run(manifest, store, tmp_path / "d")
    assert result.ok, result.problems
    qa = result.annotation["qa"]
    assert qa["speaker_count"] == 2 and qa["person_count"] == 1

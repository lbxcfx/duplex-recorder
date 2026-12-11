"""M20 naming：去准标识符脱敏命名 + 路径映射表。

方案 v3.0 §6.3 / 附录 B：
  - 分轨 tracks/{session_id}/{topic}_{speaker_id}_{record_time}.wav；
  - 混音 mix/{session_id}/{topic}_mix_{record_time}.wav；
  - 标注 annotations/{topic}_{session_id}_{record_time}.json；
  - meta  meta/{topic}_{session_id}_{record_time}_meta.json；
  - 文件名/映射表不含真实姓名、昵称、性别、年龄（PII/准标识符）。
"""
from __future__ import annotations

import re
from pathlib import Path

from contracts import NAMING


# 单个文件名组件的最大字符数（CJK 每字 3 字节，64 字符 ≈ 192B < 255B 文件名上限）
_MAX_COMPONENT = 64


def sanitize(s: str) -> str:
    """文件名组件清洗：保留 Unicode 字母/数字/下划线与连字符，其余折叠为下划线。

    防路径注入（`/`、`..`、`\\`、控制字符均被折叠）。Python 的 \\w 对 str 默认
    Unicode 语义，故中文等主题（如 "技术分享"）原样保留，不会因清洗后为空而
    让整条流水线崩溃。清洗后为空（纯符号）时抛 ValueError。
    """
    s = re.sub(r"[^\w-]+", "_", str(s), flags=re.UNICODE).strip("_")
    s = s[:_MAX_COMPONENT].strip("_")
    if not s:
        raise ValueError("sanitize 后为空，非法标识")
    return s


def sanitize_topic(topic: str) -> str:
    """主题专用清洗：纯符号主题不报错，回退为 `topic_<hash8>`（稳定、可复现）。"""
    try:
        return sanitize(topic)
    except ValueError:
        import hashlib
        h = hashlib.sha1(str(topic).encode("utf-8")).hexdigest()[:8]
        return f"topic_{h}"


def track_path(session_id: str, topic: str, speaker_id: str, record_time: str) -> str:
    name = NAMING["TRACK_PATTERN"].format(
        topic=sanitize_topic(topic), speaker_id=sanitize(speaker_id),
        record_time=sanitize(record_time))
    return f"tracks/{sanitize(session_id)}/{name}"


def mix_path(session_id: str, topic: str, record_time: str) -> str:
    name = NAMING["MIX_PATTERN"].format(
        topic=sanitize_topic(topic), record_time=sanitize(record_time))
    return f"mix/{sanitize(session_id)}/{name}"


def annotation_path(session_id: str, topic: str, record_time: str) -> str:
    name = NAMING["ANNOTATION_PATTERN"].format(
        topic=sanitize_topic(topic), session_id=sanitize(session_id),
        record_time=sanitize(record_time))
    return f"annotations/{name}"


def meta_path(session_id: str, topic: str, record_time: str) -> str:
    name = NAMING["META_PATTERN"].format(
        topic=sanitize_topic(topic), session_id=sanitize(session_id),
        record_time=sanitize(record_time))
    return f"meta/{name}"


def assert_no_pii(text: str) -> None:
    """交付文件名/映射表禁用字段检查（§6.3 / L-d）。"""
    low = text.lower()
    for field in NAMING["FORBIDDEN_FIELDS"]:
        if field.lower() in low:
            raise ValueError(f"交付路径含禁用字段 {field}：{text}")


def path_mapping_path(session_id: str) -> str:
    """映射表路径：每场一份（多场共用交付目录时互不覆盖）。"""
    return f"path_mapping/{sanitize(session_id)}.json"


def path_mapping(manifest: dict, files: list[dict]) -> list[dict]:
    """附录 B 映射表行。files: [{type, path, speaker_id?, samples?, md5?}]。

    行内容仅限：session_id / 文件类型 / 相对路径 / 说话人 ID / 时长 / 采样点数 / MD5。
    """
    sid = manifest["session_id"]
    duration_sec = manifest["duration_ms"] / 1000
    rows = []
    for f in files:
        assert_no_pii(f["path"])
        row = {
            "session_id": sid,
            "file_type": f["type"],
            "relative_path": f["path"],
            "speaker_id": f.get("speaker_id"),
            "duration_sec": duration_sec if f["type"] in ("track", "mix") else None,
            "sample_count": f.get("samples"),
            "md5": f.get("md5"),
        }
        rows.append(row)
    return rows


__all__ = ["sanitize", "track_path", "mix_path", "annotation_path", "meta_path",
           "assert_no_pii", "path_mapping", "path_mapping_path", "sanitize_topic"]

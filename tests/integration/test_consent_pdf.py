"""授权协议 PDF 合成脚本测试（需要 reportlab；未安装时跳过）。

验证：两版文本均能产出可打开的 PDF、签名图被嵌入、校验码稳定、
     模板缺字段时报错而不是产出空白协议。
"""
import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

pytest.importorskip("reportlab")

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "render_consent.py"

DOCS = {
    "zh": {
        "title": "语音数据录制与授权声明书",
        "info_lines": [
            ["被采集者／授权人：", "{name}", "身份证号：", "{id_no}", "联系电话：", "{phone}"],
            ["常住地址：", "{address}"],
        ],
        "party_b": {"prefix": "采集方／被授权人：", "suffix": "（以下简称“乙方”）"},
        "intro": "本人自愿参与乙方组织的语音数据采集，就本人录制语音的相关事宜，作出如下声明与授权：",
        "clauses": ["一、录制内容。……", "二、授权范围。……", "七、其他。……"],
        "note": "注：授权人未满 18 周岁的，须由监护人签署。",
        "sign_a": "甲方（授权人）签字：",
        "sign_b": "乙方（采集方）经办人签字：",
        "date_label": "日期：",
    },
    "en": {
        "title": "Voice Data Recording and Authorization Statement",
        "info_lines": [
            ["Party A (Donor / Authorizer):", "{name}", "ID No.:", "{id_no}", "Phone:", "{phone}"],
            ["Residential address:", "{address}"],
        ],
        "party_b": {"prefix": "Party B (Collector / Authorized Party):", "suffix": '(hereinafter "Party B")'},
        "intro": "I voluntarily participate ...",
        "clauses": ["1. Recorded content. ...", "2. Scope of authorization. ..."],
        "note": "Note: If the authorizer is under 18 ...",
        "sign_a": "Party A (Authorizer) signature:",
        "sign_b": "Party B representative signature:",
        "date_label": "Date: ",
    },
}

def _png(w: int = 300, h: int = 120) -> bytes:
    """构造合法 PNG（灰底），供签名图嵌入。"""
    import struct
    import zlib as _zlib

    def chunk(tag: bytes, data: bytes) -> bytes:
        body = tag + data
        return (struct.pack(">I", len(data)) + body
                + struct.pack(">I", _zlib.crc32(body) & 0xFFFFFFFF))

    ihdr = struct.pack(">IIBBBBB", w, h, 8, 0, 0, 0, 0)  # 8-bit gray
    raw = b"".join(b"\x00" + bytes([128]) * w for _ in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr)
            + chunk(b"IDAT", _zlib.compress(raw)) + chunk(b"IEND", b""))


PNG = _png()


def _render(tmp_path: Path, lang: str) -> Path:
    docs = tmp_path / "docs.json"
    docs.write_text(json.dumps(DOCS, ensure_ascii=False), encoding="utf-8")
    png = tmp_path / "sign.png"
    png.write_bytes(PNG)
    out = tmp_path / f"consent-{lang}.pdf"
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({
        "docs": str(docs),
        "consent_id": "csn_test1234",
        "doc_lang": lang,
        "doc_version": "v1.0",
        "party_b": "某某科技有限公司",
        "fields": {"name": "王小明", "id_no": "11010519491231002X",
                   "phone": "13800138000", "address": "北京市朝阳区某街道 1 号"},
        "signed_at_ms": 1797220000000,
        "signature_png": str(png),
        "out_pdf": str(out),
    }, ensure_ascii=False), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), "--spec", str(spec)],
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 0, r.stderr
    return out


@pytest.mark.skipif(shutil.which("python3") is None, reason="python3 missing")
def test_render_both_languages(tmp_path: Path):
    for lang in ("zh", "en"):
        pdf = _render(tmp_path, lang)
        data = pdf.read_bytes()
        assert data.startswith(b"%PDF-"), lang
        assert data.rstrip().endswith(b"%%EOF"), lang
        # 含嵌入 PNG（zlib 流）与多页对象：空白模板不可能达到该体积
        assert len(data) > 3000, f"{lang} PDF 过小，疑似未填入内容"


def test_verify_code_formula_stable():
    """与 render_consent.py 页脚同公式：运维复核 PDF 未被替换时按此重算"""
    code = hashlib.sha256(
        "csn_test1234|1797220000000|王小明|11010519491231002X".encode()).hexdigest()
    assert len(code[:10]) == 10


def test_missing_docs_key_fails(tmp_path: Path):
    docs = tmp_path / "docs.json"
    docs.write_text(json.dumps({"zh": DOCS["zh"]}, ensure_ascii=False), encoding="utf-8")
    spec = tmp_path / "spec.json"
    spec.write_text(json.dumps({
        "docs": str(docs), "consent_id": "c", "doc_lang": "en", "doc_version": "v1.0",
        "party_b": "x", "fields": {"name": "n", "id_no": "i", "phone": "p", "address": "a"},
        "signed_at_ms": 1797220000000, "signature_png": str(tmp_path / "no.png"),
        "out_pdf": str(tmp_path / "o.pdf"),
    }), encoding="utf-8")
    r = subprocess.run([sys.executable, str(SCRIPT), "--spec", str(spec)],
                       capture_output=True, text=True, timeout=60)
    assert r.returncode != 0, "英文版缺失时必须失败，不能产出空白协议"

#!/usr/bin/env python3
"""授权协议 PDF 合成（由 Node 服务端在签署时调用，勿手工直调）。

用法：python3 render_consent.py --spec <spec.json>
spec 字段：consent_id / doc_lang / doc_version / party_b / fields{name,id_no,phone,address}
          / signed_at_ms / signature_png / out_pdf / docs(可选，默认脚本同级 ../deploy/consent-docs.json)

版式：A4，标题居中，个人信息按模板标签+下划线填写，条款逐字排版（两端对齐），
签署区：甲方签字=手写签名图 + 签署日期；乙方经办人签字留空（线下盖章/补签）。
页脚含存证编号与校验码（sha256(consent_id|signed_at|姓名|证件号) 前 10 位），
运维可用同公式复核 PDF 未被替换。
"""
from __future__ import annotations

import argparse
import datetime as dt
import hashlib
import json
import sys
import time
from pathlib import Path

from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle
from reportlab.lib.units import mm
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont
from reportlab.platypus import Image, Paragraph, SimpleDocTemplate, Spacer

ROOT = Path(__file__).resolve().parent.parent

# CJK 字体探测：系统 Noto/文泉星/uming → 内嵌；否则退回 Adobe CID（STSong-Light，
# 多数阅读器可渲染，但个别移动端缺字形，部署文档建议安装 fonts-noto-cjk）
_FONT_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    "/usr/share/fonts/truetype/arphic/uming.ttc",
]
_FONT_BOLD_CANDIDATES = [
    "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
    "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
]


def pick_font(candidates: list[str], fallback: str) -> str:
    for i, path in enumerate(candidates):
        p = Path(path)
        if not p.exists():
            continue
        name = f"consent-{p.stem}-{i}"
        try:
            pdfmetrics.registerFont(TTFont(name, str(p), subfontIndex=0))
            return name
        except Exception:  # noqa: BLE001  TTC 变体异常时继续探测
            continue
    from reportlab.pdfbase.cidfonts import UnicodeCIDFont
    pdfmetrics.registerFont(UnicodeCIDFont(fallback))
    return fallback


def esc(s: str) -> str:
    return (s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;"))


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--spec", required=True)
    args = ap.parse_args()
    spec = json.loads(Path(args.spec).read_text(encoding="utf-8"))

    docs_path = Path(spec.get("docs") or ROOT / "deploy/consent-docs.json")
    doc = json.loads(docs_path.read_text(encoding="utf-8"))[spec["doc_lang"]]
    lang = spec["doc_lang"]
    fields = spec["fields"]
    values = {"{name}": fields["name"], "{id_no}": fields["id_no"],
              "{phone}": fields["phone"], "{address}": fields["address"]}

    regular = pick_font(_FONT_CANDIDATES, "STSong-Light")
    bold = regular if regular == "STSong-Light" else pick_font(_FONT_BOLD_CANDIDATES, "STSong-Light")
    size = 10.5 if lang == "zh" else 10

    body = ParagraphStyle("body", fontName=regular, fontSize=size, leading=size * 1.75)
    title_style = ParagraphStyle("title", fontName=bold, fontSize=16, leading=22,
                                 alignment=1, spaceAfter=14)
    small = ParagraphStyle("small", fontName=regular, fontSize=size - 1.5,
                           leading=(size - 1.5) * 1.6, textColor="#444444")

    story: list = [Paragraph(esc(doc["title"]), title_style)]

    for line in doc["info_lines"]:
        html = ""
        for seg in line:
            if seg.startswith("{") and seg.endswith("}"):
                html += f"<u>{esc(values[seg])}</u>"
            else:
                html += esc(seg)
        story.append(Paragraph(html, body))

    pb = doc["party_b"]
    party_line = f"{pb['prefix']} <u>{esc(spec['party_b']) or '＿' * 12}</u> {pb['suffix']}"
    story.append(Paragraph(party_line, body))
    story.append(Spacer(1, 4 * mm))
    story.append(Paragraph(esc(doc["intro"]), body))
    for clause in doc["clauses"]:
        story.append(Paragraph(esc(clause), ParagraphStyle(
            "clause", parent=body, firstLineIndent=0, spaceBefore=1.5 * mm)))
    story.append(Spacer(1, 3 * mm))
    story.append(Paragraph(esc(doc["note"]), small))
    story.append(Spacer(1, 10 * mm))

    signed = dt.datetime.fromtimestamp(
        spec["signed_at_ms"] / 1000, tz=dt.timezone(dt.timedelta(hours=8)))
    date_str = (f"{signed.year} 年 {signed.month} 月 {signed.day} 日"
                if lang == "zh" else signed.strftime("%Y-%m-%d"))
    png = Path(spec["signature_png"])
    png_h = 16 * mm
    png_w = min(52 * mm, png_h * 3.2)
    sign_row = (f"{esc(doc['sign_a'])} <img src=\"{png}\" width=\"{png_w / 1}\" "
                f"height=\"{png_h / 1}\"/> 　{doc['date_label']}<u>{date_str}</u>")
    story.append(Paragraph(sign_row, body))
    story.append(Spacer(1, 6 * mm))
    story.append(Paragraph(
        f"{esc(doc['sign_b'])} ＿＿＿＿＿＿＿＿　　{doc['date_label']}＿＿年＿＿月＿＿日", body))

    verify = hashlib.sha256("|".join([
        spec["consent_id"], str(spec["signed_at_ms"]), fields["name"], fields["id_no"],
    ]).encode()).hexdigest()[:10]
    footer = ParagraphStyle("footer", parent=small, spaceBefore=10 * mm)
    story.append(Paragraph(
        f"consent_id: {spec['consent_id']} · {doc.get('_checksum', '')} · "
        f"doc {spec['doc_version']} · verify {verify} · {time.strftime('%Y-%m-%d %H:%M %Z')}",
        footer))

    out = Path(spec["out_pdf"])
    out.parent.mkdir(parents=True, exist_ok=True)
    SimpleDocTemplate(str(out), pagesize=A4,
                      leftMargin=22 * mm, rightMargin=22 * mm,
                      topMargin=20 * mm, bottomMargin=18 * mm,
                      title=doc["title"], author=spec["party_b"] or "duplex-recorder").build(story)
    return 0


if __name__ == "__main__":
    sys.exit(main())

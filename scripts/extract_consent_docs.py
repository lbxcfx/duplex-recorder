#!/usr/bin/env python3
"""从法务 docx 逐字提取授权协议文本 → deploy/consent-docs.json。

docx 与生成的 JSON 都**不进 git**（公开仓库禁止放法律文件原件；JSON 含公司条款全文）。
法务改版后重跑本脚本，并同步升级 contracts/constants.json 的 CONSENT.DOC_VERSION。

用法：
    python3 scripts/extract_consent_docs.py <zh.docx> <en.docx> [out.json]
    默认 out = deploy/consent-docs.json

结构（render_consent.py 与前端阅读页共用）：
    {"zh": {title, info_lines, party_b:{prefix,suffix}, intro, clauses[], note,
            sign_a, sign_b, date_label}, "en": {...}}
info_lines 为标签序列，值位置用 {name}/{id_no}/{phone}/{address} 占位。
提取按标签正则定位；任何一项缺失即报错退出——法务文本结构变化必须人工复核。
"""
from __future__ import annotations

import json
import re
import sys
import zipfile
from pathlib import Path

VALUE_RE = re.compile(r"[_＿]{2,}")


def paragraphs(docx: Path) -> list[str]:
    xml = zipfile.ZipFile(docx).read("word/document.xml").decode("utf-8")
    out: list[str] = []
    for p in re.findall(r"<w:p[ >].*?</w:p>", xml, re.S):
        text = ""
        for m in re.finditer(r"<w:t[^>]*>([^<]*)</w:t>|<w:br/>", p):
            text += "\n" if m.group(0) == "<w:br/>" else m.group(1)
        text = (text.replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">")
                    .replace("&quot;", '"').replace("&apos;", "'"))
        if text.strip():
            out.append(re.sub(r"[ \t]+", " ", text.strip()))
    return out


def split_labels(line: str, keys: list[str]) -> list[str]:
    """把 `姓名：____ 身份证号：____` 拆成 [标签, 占位符, 标签, …] 交替序列。

    keys 显式给出（每行的字段不同），数量必须与下划线空位数一致——不一致即报错，
    防止法务改行序后字段错位填值。
    """
    parts = VALUE_RE.split(line)
    if len(parts) - 1 != len(keys):
        raise SystemExit(f"空位数与字段数不符：{len(parts) - 1} vs {len(keys)} in {line!r}")
    out: list[str] = []
    for i, label in enumerate(parts):
        if label.strip():
            out.append(label.strip())
        if i < len(keys):
            out.append(keys[i])
    return out


def extract(paras: list[str], lang: str) -> dict:
    joined = "\n".join(paras)
    title = paras[0]
    body = paras[1:]

    def find(pattern: str) -> str:
        for p in body:
            if re.search(pattern, p):
                return p
        raise SystemExit(f"[{lang}] 模板结构变化：找不到 /{pattern}/，请人工核对 docx")

    info_a = find(r"(被采集者|Party A \(Donor)")
    info_addr = find(r"(常住地址|Residential address)")
    party_b_line = find(r"(采集方／被授权人|Party B \(Collector)")
    intro = find(r"^(本人自愿参与|^I voluntarily)")
    note = find(r"^(注：|^Note:)")
    # 签字行必须带下划线空位——"注："行里也引用了"甲方（授权人）签字"字样，不能误取
    sign_a = find(r"甲方（授权人）\s*签字[:：]?\s*[_＿]{2,}|Party A \( ?Authorizer\)\s*signature[:：]?\s*[_＿]{2,}")
    sign_b = find(r"乙方（采集方）经办人签字[:：]?\s*[_＿]{2,}|Party B representative signature[:：]?\s*[_＿]{2,}")

    clause_pat = r"^[一二三四五六七]、|^[1-9]\. "
    clauses = [p for p in body if re.match(clause_pat, p) and not p.startswith(note[:4])]
    if len(clauses) < 5:
        raise SystemExit(f"[{lang}] 条款数量异常：{len(clauses)}")

    m = re.match(r"^(.*?)(（以下简称.*）|\(hereinafter.*\))\s*$", party_b_line)
    if not m:
        raise SystemExit(f"[{lang}] 乙方行结构异常：{party_b_line!r}")

    pb_prefix = re.sub(r"[_＿\s]+$", "", m.group(1).strip())
    doc = {
        "title": title,
        "info_lines": [split_labels(info_a, ["{name}", "{id_no}", "{phone}"]),
                       split_labels(info_addr, ["{address}"])],
        "party_b": {"prefix": pb_prefix, "suffix": m.group(2).strip()},
        "intro": intro,
        "clauses": clauses,
        "note": note,
        "sign_a": re.sub(r"[_＿\s]+$", "", sign_a.split("日期")[0].split("Date")[0]).strip(),
        "sign_b": re.sub(r"[_＿\s]+$", "", sign_b.split("日期")[0].split("Date")[0]).strip(),
        "date_label": "日期：" if lang == "zh" else "Date: ",
        "_para_count": len(paras),
        "_checksum": __import__("hashlib").sha256(joined.encode()).hexdigest()[:16],
    }
    return doc


def main(argv: list[str]) -> int:
    if len(argv) < 3:
        print(__doc__)
        return 2
    zh_path, en_path = Path(argv[1]), Path(argv[2])
    out = Path(argv[3]) if len(argv) > 3 else Path(__file__).resolve().parent.parent / "deploy/consent-docs.json"
    docs = {"zh": extract(paragraphs(zh_path), "zh"), "en": extract(paragraphs(en_path), "en")}
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(docs, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"已写入 {out}（zh {len(docs['zh']['clauses'])} 条 / en {len(docs['en']['clauses'])} 条）")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

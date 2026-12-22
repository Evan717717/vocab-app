"""把 Notion「VCB」匯出的 zip 轉成 vocab-data 用的 words.json。

用法：python -I tools/import_notion.py <notion-export.zip> <vocab-data 資料夾> [匯入日期 YYYY-MM-DD]

本檔只含轉換邏輯，不含任何單字資料。規則見 docs/SPEC.md「資料格式」。
"""
import csv, io, json, re, sys, zipfile, hashlib, datetime as dt
from collections import defaultdict

OFFSET = {2: 1, 3: 3, 4: 8, 5: 19, 6: 44, 7: 100, 8: 226, 9: 510, 10: 1149}  # Notion 公式：錯誤日期 + 累計天數
KEYS = ["解釋", "詞性", "等級", "❎錯誤日期", "✅背誦日期", "例句", "備註說明/輔助理解", "易混淆單字/相似詞", "Property"]
SINGLE = {"詞性", "等級", "❎錯誤日期", "✅背誦日期", "Property"}
DATE_ROW = re.compile(r"^\d{4}/\d{1,2}/\d{1,2}$")


def clean(s):
    return (s or "").replace("\xa0", " ").replace("\r\n", "\n").strip()


def page_body(text, row):
    """回傳頁面在屬性區之後的內容（Markdown）。"""
    lines = text.replace("\r\n", "\n").split("\n")
    last, key = None, None
    for i, l in enumerate(lines[1:], 1):
        for k in KEYS:
            if l.startswith(k + ": "):
                last, key = i, k
    if last is None:
        return "\n".join(lines[1:]).strip()
    end = last
    if key not in SINGLE:  # 多行屬性：往下跳過屬於該值的行
        n = clean(row.get(key, "")).count("\n")
        end = last + n
    return "\n".join(lines[end + 1:]).strip()


def main(zip_path, out_dir, today):
    z = zipfile.ZipFile(zip_path)
    names = z.namelist()
    csv_name = [n for n in names if n.endswith("_all.csv")][0]
    rows = list(csv.DictReader(io.StringIO(z.read(csv_name).decode("utf-8-sig"))))
    pages = [n for n in names if n.endswith(".md")]
    images = [n for n in names if n.lower().endswith((".png", ".jpg", ".jpeg", ".gif"))]

    # 以「標題」對應頁面；同標題多頁時依屬性內容配對
    by_title = defaultdict(list)
    for n in pages:
        t = z.read(n).decode("utf-8")
        title = t.split("\n", 1)[0].lstrip("# ").strip()
        pid = re.search(r"([0-9a-f]{32})\.md$", n).group(1)
        by_title[clean(title)].append((pid, n, t))

    words, dropped, report_dup = [], [], []
    for r in rows:
        w = clean(r["Word"])
        if not w:
            dropped.append(("空白單字", r)); continue
        if DATE_ROW.match(w):
            dropped.append(("日期分隔列", r)); continue
        cands = by_title.get(w, [])
        pick = None
        for c in cands:
            if clean(r["解釋"])[:15] in c[2] and (not r["❎錯誤日期"] or r["❎錯誤日期"] in c[2]):
                pick = c; break
        if pick is None and cands:
            pick = cands[0]
        if pick:
            by_title[w].remove(pick)
        pid, pname, ptext = pick if pick else (None, None, "")
        body = page_body(ptext, r) if pick else ""
        img = []
        if pname:
            folder = pname.rsplit("/", 1)[0] + "/" + w + "/"
            img = [i for i in images if i.startswith(folder)]
        lvl = int(r["等級"]) if r["等級"].strip().isdigit() else None
        err = r["❎錯誤日期"].strip()
        err_iso = dt.datetime.strptime(err, "%Y/%m/%d").date().isoformat() if err else None
        fixed = []
        if lvl is None:
            lvl = 2; fixed.append("無等級→2")
        if lvl == 1:
            due = None
        elif err_iso:
            due = (dt.date.fromisoformat(err_iso) + dt.timedelta(days=OFFSET[lvl])).isoformat()
        else:
            due = today; fixed.append("無日期→今天到期")
        wid = hashlib.sha1((pid or w + err).encode()).hexdigest()[:12]
        words.append({
            "id": wid, "word": w,
            "pos": [p.strip() for p in r["詞性"].split(",") if p.strip()],
            "meaning": clean(r["解釋"]), "example": clean(r["例句"]),
            "similar": clean(r["易混淆單字/相似詞"]), "note": clean(r["備註說明/輔助理解"]),
            "detail": body, "images": [f"images/{wid}-{k}.png" for k in range(len(img))],
            "level": lvl, "due": due, "lastReviewed": None, "legacyErrorDate": err_iso,
            "createdAt": None, "updatedAt": today + "T00:00:00+08:00",
            "notionId": pid, "_fixed": fixed, "_img_src": img,
        })

    # 重複：同字（不分大小寫）保留資料最完整者
    groups = defaultdict(list)
    for x in words:
        groups[x["word"].lower()].append(x)
    keep, pending = [], []
    score = lambda x: (sum(bool(x[k]) for k in ("meaning", "example", "similar", "note", "detail", "pos")), x["level"])
    for k, g in groups.items():
        g.sort(key=score, reverse=True)
        keep.append(g[0])
        for d in g[1:]:
            pending.append({"duplicateOf": g[0]["id"], **d})

    import os
    os.makedirs(os.path.join(out_dir, "images"), exist_ok=True)
    for x in keep + pending:
        for k, src in enumerate(x.pop("_img_src")):
            open(os.path.join(out_dir, "images", f"{x['id']}-{k}.png"), "wb").write(z.read(src))
    fixed_list = [(x["word"], x.pop("_fixed")) for x in keep]
    for x in pending:
        x.pop("_fixed")
    keep.sort(key=lambda x: x["word"].lower())
    json.dump(keep, open(os.path.join(out_dir, "words.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    json.dump(pending, open(os.path.join(out_dir, "pending-duplicates.json"), "w", encoding="utf-8"), ensure_ascii=False, indent=1)
    return rows, keep, pending, dropped, [f for f in fixed_list if f[1]]


if __name__ == "__main__":
    today = sys.argv[3] if len(sys.argv) > 3 else dt.date.today().isoformat()
    rows, keep, pending, dropped, fixed = main(sys.argv[1], sys.argv[2], today)
    print(json.dumps({"csv_rows": len(rows), "kept": len(keep), "pending_duplicates": len(pending),
                      "dropped": len(dropped), "fixed": len(fixed)}, ensure_ascii=False))

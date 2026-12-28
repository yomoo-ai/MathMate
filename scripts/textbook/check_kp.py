# 用 OCR 文字反查 kp-map 的页码是否对得上：
# 对每个知识点，在映射页（PDF = 书页 + 6）附近 ±1 页里找它的名字（或别名）是否出现；
# 全串找不到就退一步用二元字命中率，并报出附近哪一页最像（方便手改页码）。
import json, os, re, sys

BASE = r"D:/WorkBuddy/mathmate/textbook/rjb-a-bx1"
OCR = os.path.join(BASE, "ocr")
OFFSET = 6

def load(seed):
    for delta in (0, -1, 1, -2, 2):
        fp = os.path.join(OCR, f"p{seed + OFFSET + delta:03d}.txt")
        if os.path.exists(fp):
            with open(fp, encoding="utf-8") as f:
                t = f.read()
            if t.strip():
                return delta, t
    return None, ""

def norm(s):
    s = s.lower()
    return "".join(ch for ch in s if "\u3400" <= ch <= "\u9fff" or ch.isalnum())

def bigrams(s):
    return [s[i:i+2] for i in range(len(s) - 1)] if len(s) > 2 else ([s] if s else [])

def match(name, text):
    n = norm(name)
    if not n:
        return 0.0
    if n in norm(text):
        return 1.0
    bs = bigrams(n)
    if not bs:
        return 0.0
    return sum(1 for b in bs if b in text) / len(bs)

def main():
    with open(os.path.join(BASE, "kp-map.json"), encoding="utf-8") as f:
        kp = json.load(f)
    weak = 0
    for it in kp["items"]:
        names = [it["kp"]] + it.get("aliases", [])
        delta, text = load(it["page"])
        if delta is None:
            continue  # 这页 OCR 还没跑到
        best = 0.0
        best_name = ""
        for n in names:
            r = match(n, text)
            if r > best:
                best, best_name = r, n
        # 附近 ±3 页找最佳页（OCR 错字导致当前页不中时给个候选）
        cand = None
        if best < 0.6:
            for p in range(it["page"] - 3, it["page"] + 4):
                fp = os.path.join(OCR, f"p{p + OFFSET:03d}.txt")
                if not os.path.exists(fp):
                    continue
                with open(fp, encoding="utf-8") as f:
                    t = f.read()
                r = max(match(n, t) for n in names)
                if cand is None or r > cand[1]:
                    cand = (p, r)
        if best >= 0.6:
            continue
        weak += 1
        print(f"[弱] p.{it['page']} {it['kp']}  命中率={best:.2f}（{best_name}） 附近最佳={cand}")
    print("弱命中条目数：", weak)

if __name__ == "__main__":
    main()

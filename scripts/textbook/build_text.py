# 把 ocr/pNNN.txt 按章汇总成 text/chN.json（前端搜索按章懒加载）
# 可反复运行：OCR 跑到哪算到哪，没跑到的页先不写，跑完再跑一遍就是完整版
import json, os, sys

BASE = r"D:/WorkBuddy/mathmate/textbook/rjb-a-bx1"
OCR = os.path.join(BASE, "ocr")
TEXT = os.path.join(BASE, "text")

def main():
    with open(os.path.join(BASE, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    os.makedirs(TEXT, exist_ok=True)
    total = 0
    for ch in manifest["chapters"]:
        pages = {}
        for n in range(ch["textFrom"], ch["textTo"] + 1):
            fp = os.path.join(OCR, f"p{n:03d}.txt")
            if not os.path.exists(fp):
                continue
            with open(fp, encoding="utf-8") as f:
                txt = f.read().strip()
            if txt:
                pages[str(n)] = txt
        out = {"chapter": ch["no"], "title": ch["title"], "pages": pages}
        with open(os.path.join(TEXT, f"ch{ch['no']}.json"), "w", encoding="utf-8") as f:
            json.dump(out, f, ensure_ascii=False)
        span = ch["textTo"] - ch["textFrom"] + 1
        total += len(pages)
        print(f"ch{ch['no']}: {len(pages)}/{span} 页有字 -> text/ch{ch['no']}.json")
    print(f"合计 {total} 页有字")

if __name__ == "__main__":
    main()

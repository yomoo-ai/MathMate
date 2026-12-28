# 批量 OCR：3 进程切分 267 页，逐页写 ocr/pNNN.txt（只保留文字行，便于后续做索引）
import os, sys, json, time
from concurrent.futures import ProcessPoolExecutor

BASE = r"D:/WorkBuddy/mathmate/textbook/rjb-a-bx1"
PAGES = os.path.join(BASE, "pages")
OUT = os.path.join(BASE, "ocr")

def work(n):
    fp = os.path.join(OUT, f"p{n:03d}.txt")
    if os.path.exists(fp) and os.path.getsize(fp) > 0:
        return n, 0.0, 0
    from rapidocr_onnxruntime import RapidOCR
    ocr = RapidOCR()
    t = time.time()
    res, _ = ocr(os.path.join(PAGES, f"p{n:03d}.jpg"))
    lines = []
    for r in (res or []):
        txt = (r[1] or "").strip()
        if txt:
            lines.append(txt)
    with open(fp, "w", encoding="utf-8") as f:
        f.write("\n".join(lines))
    return n, time.time() - t, len(lines)

if __name__ == "__main__":
    pages = list(range(1, 268))
    os.makedirs(OUT, exist_ok=True)
    t0 = time.time()
    done = 0
    with ProcessPoolExecutor(max_workers=3) as ex:
        for n, dt, cnt in ex.map(work, pages, chunksize=1):
            done += 1
            if done % 10 == 0 or done == len(pages):
                print(f"[{done}/{len(pages)}] p{n} {dt:.1f}s lines={cnt} elapsed={time.time()-t0:.0f}s", flush=True)
    print("DONE", round(time.time()-t0, 1), flush=True)

#!/usr/bin/env python3
"""重建 explore / detail 專用 Noto Sans TC 子集（ZenPass P3-B）

用途：只喺 explore.html、detail.html 用較細嘅字體，其餘頁面繼續用全量 v3。
動態／未收錄字會 fallback 系統字體，不會出豆腐。

用法：
    python3 scripts/build-font-subset-pages.py
    python3 scripts/build-font-subset-pages.py --pages explore.html detail.html --out NotoSansTC-ed-v1.woff2

維護：
  - 改咗 explore/detail 或 assets/*.js 文案後重跑
  - 輸出檔名／版本更新後，改 assets/font-ed.css 的 src + ?v=
  - 依賴：pip3 install --user fonttools brotli
"""
import argparse, glob, os, subprocess, sys, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FE = os.path.join(ROOT, "frontend-v2")
OUT_DIR = os.path.join(FE, "assets", "fonts")
VF_URL = "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/Variable/OTF/Subset/NotoSansTC-VF.otf"
CACHE = "/tmp/NotoSansTC-VF.otf"
UNICODES = "U+0020-007E,U+00A0-00FF,U+2000-206F,U+3000-303F,U+FF00-FFEF"


def collect(pages):
    files = [os.path.join(FE, p) for p in pages]
    files += glob.glob(os.path.join(FE, "assets", "*.js"))
    chars = set()
    for f in files:
        try:
            s = open(f, encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        for ch in s:
            if "\u3400" <= ch <= "\u9fff" or "\uf900" <= ch <= "\ufaff":
                chars.add(ch)
    return "".join(sorted(chars))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--pages", nargs="+", default=["explore.html", "detail.html"])
    ap.add_argument("--out", default="NotoSansTC-ed-v1.woff2")
    args = ap.parse_args()

    text = collect(args.pages)
    print(f"chars: {len(text)} (pages: {', '.join(args.pages)} + assets/*.js)")
    os.makedirs(OUT_DIR, exist_ok=True)
    if not os.path.exists(CACHE):
        print("downloading variable font ...")
        urllib.request.urlretrieve(VF_URL, CACHE)

    tmp_text = "/tmp/zenpass-font-ed-chars.txt"
    open(tmp_text, "w", encoding="utf-8").write(text)
    out = os.path.join(OUT_DIR, args.out)
    cmd = [
        sys.executable, "-m", "fontTools.subset", CACHE,
        f"--text-file={tmp_text}",
        f"--unicodes={UNICODES}",
        "--flavor=woff2",
        "--layout-features=ccmp,locl,kern",
        "--no-hinting",
        f"--output-file={out}",
    ]
    subprocess.run(cmd, check=True)
    print(f"wrote {out} ({os.path.getsize(out) / 1024:.0f} KB)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

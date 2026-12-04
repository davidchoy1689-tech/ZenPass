#!/usr/bin/env python3
"""重建 explore / detail 標題專用 Noto Sans TC 子集（P3-D2）

body 用系統中文字體；只有標題用品牌字體。
字集來源：scripts/font-chars-heading.txt（由 explore/detail 實際標題收集）
重建：
    python3 scripts/build-font-subset-pages.py   # 如 body 文案有變（保留 B 子集）
    python3 scripts/build-font-subset-heading.py # 更新標題子集
輸出：frontend-v2/assets/fonts/NotoSansTC-head-v1.woff2
"""
import os, subprocess, sys, urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FE = os.path.join(ROOT, "frontend-v2")
OUT = os.path.join(FE, "assets", "fonts", "NotoSansTC-head-v1.woff2")
TEXT = os.path.join(ROOT, "scripts", "font-chars-heading.txt")
VF_URL = "https://raw.githubusercontent.com/notofonts/noto-cjk/main/Sans/Variable/OTF/Subset/NotoSansTC-VF.otf"
CACHE = "/tmp/NotoSansTC-VF.otf"
UNICODES = "U+0020-007E,U+00A0-00FF,U+2000-206F,U+3000-303F,U+FF00-FFEF"


def main():
    text = open(TEXT, encoding="utf-8").read()
    chars = "".join(sorted({c for c in text if "\u3400" <= c <= "\u9fff" or "\uf900" <= c <= "\ufaff"}))
    print(f"heading chars: {len(chars)}")
    if not os.path.exists(CACHE):
        print("downloading variable font ...")
        urllib.request.urlretrieve(VF_URL, CACHE)
    tmp = "/tmp/zenpass-font-head-chars.txt"
    open(tmp, "w", encoding="utf-8").write(chars)
    subprocess.run([
        sys.executable, "-m", "fontTools.subset", CACHE,
        f"--text-file={tmp}", f"--unicodes={UNICODES}",
        "--flavor=woff2", "--layout-features=ccmp,locl,kern", "--no-hinting",
        f"--output-file={OUT}",
    ], check=True)
    print(f"wrote {OUT} ({os.path.getsize(OUT) / 1024:.0f} KB)")


if __name__ == "__main__":
    main()

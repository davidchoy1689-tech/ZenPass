#!/usr/bin/env node
/* P3-B：explore/detail 專用字體子集 */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../frontend-v2");
const ex = fs.readFileSync(path.join(root, "explore.html"), "utf8");
const dt = fs.readFileSync(path.join(root, "detail.html"), "utf8");
const css = fs.readFileSync(path.join(root, "assets/font-ed.css"), "utf8");
const f = path.join(root, "assets/fonts/NotoSansTC-ed-v1.woff2");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

ok("子集檔存在", fs.existsSync(f));
if (fs.existsSync(f)) {
  const kb = fs.statSync(f).size / 1024;
  ok("子集大小 350–430KB（" + Math.round(kb) + "KB）", kb >= 350 && kb <= 430);
}
ok("explore 載入 font-ed.css", ex.includes("assets/font-ed.css?v=1"));
ok("detail 載入 font-ed.css", dt.includes("assets/font-ed.css?v=1"));
ok("explore preload 子集", ex.includes('rel="preload" href="assets/fonts/NotoSansTC-ed-v1.woff2"'));
ok("detail preload 子集", dt.includes('rel="preload" href="assets/fonts/NotoSansTC-ed-v1.woff2"'));
ok("font-ed 用 Page family", /font-family: "ZenPass Noto Page"/.test(css));
ok("font-ed --font 先 Page", /--font: "ZenPass Noto Page"/.test(css));
ok("font-ed 唔包含全量 family（避免 fallback 下載 522KB）", !/--font:[^;]*"ZenPass Noto"/.test(css));
ok("字重範圍 100–900", /font-weight: 100 900/.test(css));
ok("建置腳本存在", fs.existsSync(path.resolve(__dirname, "../../scripts/build-font-subset-pages.py")));

console.log(`\n${fail === 0 ? "✅" : "❌"} P3-B：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

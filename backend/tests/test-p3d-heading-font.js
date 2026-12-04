#!/usr/bin/env node
/* P3-D2 pilot：body 系統字體 + 標題小子集 */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../frontend-v2");
const ex = fs.readFileSync(path.join(root, "explore.html"), "utf8");
const dt = fs.readFileSync(path.join(root, "detail.html"), "utf8");
const css = fs.readFileSync(path.join(root, "assets/font-head.css"), "utf8");
const font = path.join(root, "assets/fonts/NotoSansTC-head-v1.woff2");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

ok("標題字體存在", fs.existsSync(font));
if (fs.existsSync(font)) {
  const kb = fs.statSync(font).size / 1024;
  ok("標題字體 90–130KB（" + Math.round(kb) + "KB）", kb >= 90 && kb <= 130);
}
ok("explore 載入 font-head.css", ex.includes("assets/font-head.css?v=2"));
ok("detail 載入 font-head.css", dt.includes("assets/font-head.css?v=2"));
ok("explore preload 標題字體", ex.includes('rel="preload" href="assets/fonts/NotoSansTC-head-v1.woff2"'));
ok("detail preload 標題字體", dt.includes('rel="preload" href="assets/fonts/NotoSansTC-head-v1.woff2"'));
ok("body --font 用系統 stack", /--font: -apple-system, "PingFang HK", "Microsoft JhengHei", "Noto Sans TC", sans-serif;/.test(css));
ok("heading family 係 ZenPass Noto Head", /font-family: "ZenPass Noto Head"/.test(css));
ok("標題包含 h1/h2（卡標題留系統字體）", /h1, h2,/.test(css) && !/h1, h2, h3,/.test(css));
ok("標題包含 topbar title", /\.topbar \.title/.test(css));
ok("冇引用全量 v3 字體", !/NotoSansTC-subset-v3/.test(css));
ok("建置腳本存在", fs.existsSync(path.resolve(__dirname, "../../scripts/build-font-subset-heading.py")));
ok("標題字集檔存在", fs.existsSync(path.resolve(__dirname, "../../scripts/font-chars-heading.txt")));
const other = fs.readdirSync(root).filter(f => f.endsWith(".html") && !["explore.html", "detail.html"].includes(f) && fs.readFileSync(path.join(root, f), "utf8").includes("font-head.css"));
ok("其他頁冇載入 font-head（" + other.length + "）", other.length === 0);

console.log(`\n${fail === 0 ? "✅" : "❌"} P3-D2：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

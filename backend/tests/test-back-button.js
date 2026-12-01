#!/usr/bin/env node
/** test-back-button.js — 全站統一返回按鈕（2026-12-01） */
const fs = require("fs");
const path = require("path");
const FV = path.join(__dirname, "..", "..", "frontend-v2");

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : String(x)));

console.log("🧪 全站統一返回按鈕");

const files = [
  ...fs.readdirSync(FV).filter((f) => f.endsWith(".html")).map((f) => path.join(FV, f)),
  ...fs.readdirSync(path.join(FV, "s")).filter((f) => f.endsWith(".html")).map((f) => path.join(FV, "s", f)),
];
const missing = files.filter((f) => !fs.readFileSync(f, "utf8").includes("zp-back.js"));
ok(missing.length === 0, `所有 ${files.length} 頁都載入 zp-back.js`, missing.map((f) => path.basename(f)).slice(0, 5));

const js = fs.readFileSync(path.join(FV, "assets/zp-back.js"), "utf8");
ok(/class="zp-back"|className = "zp-back"/.test(js), "統一 zp-back 按鈕");
ok(/\.topbar/.test(js) && /insertBefore/.test(js), "有頂欄時放入頂欄（唔遮標題）");
ok(/zp-back-row/.test(js), "冇頂欄時用 inline row");
ok(!/position:fixed/.test(js), "唔用 fixed（避免遮住頁面標題）");
ok(/sessionStorage/.test(js) && /history\.back\(\)/.test(js), "返回會用瀏覽器上一頁");
ok(/data-back-fallback/.test(js), "可自訂 fallback");
ok(/\/my\.html/.test(js) && /\/explore\.html/.test(js), "會員／課程頁有合理 fallback");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

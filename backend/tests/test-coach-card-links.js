#!/usr/bin/env node
/** test-coach-card-links.js — 教練資料卡／專頁連結（2026-12-01） */
const fs = require("fs");
const path = require("path");
const FV = path.join(__dirname, "..", "..", "frontend-v2");
const read = (p) => fs.readFileSync(p, "utf8");

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : String(x)));

console.log("🧪 教練資料卡 / 專頁連結");

const detail = read(path.join(FV, "detail.html"));
ok(/id="coachLink"/.test(detail) && /dt-coach-link/.test(detail), "詳情頁教練卡可撳");
ok(/查看教練專頁/.test(detail), "詳情頁有『查看教練專頁』CTA");
ok(/\/c\/" \+ encodeURIComponent\(rawSlug\)/.test(detail), "詳情頁連 /c/<slug>");
ok(/coach_slug/.test(detail), "詳情頁用 coach_slug");
ok(/demo-/.test(detail) && /isDemo/.test(detail), "示範教練唔出公開連結");
ok(/coachPageBtn/.test(detail), "CTA 有 id 可控制顯示");

const coaches = read(path.join(FV, "coaches.html"));
ok(/slug\s*\n?\s*\? "\/c\/"/.test(coaches) || /"\/c\/" \+ encodeURIComponent\(slug\)/.test(coaches), "教練列表連 /c/<slug>");
ok(/coach-profile\.html\?id=/.test(coaches), "冇 slug 時 fallback 舊頁");
ok(/c\.avatar \?/.test(coaches) || /avatar/.test(coaches), "教練列表支援頭像");

const index = read(path.join(FV, "index.html"));
ok(/data-cslug=/.test(index) && /data-cid=/.test(index), "首頁熱門卡教練名帶 slug/id");
ok(/\/c\/" \+ encodeURIComponent\(slug\)/.test(index), "首頁教練名跳 /c/<slug>");
ok(/stopPropagation\(\)/.test(index), "撳教練名唔會誤觸卡片預約");

const routes = read(path.join(__dirname, "../src/routes/classes.js"));
ok(/coach_rating/.test(routes) && /教練評分/.test(routes), "課程 API 回傳／顯示教練評分");
ok(/SELECT c\.id, c\.title.*c\.coach_id/.test(routes), "upcoming API 回傳 coach_id");
ok(/coach_slug/.test(routes), "課程 API 回傳 coach_slug");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

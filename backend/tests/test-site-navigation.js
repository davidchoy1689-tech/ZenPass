#!/usr/bin/env node
/** test-site-navigation.js — 主要按鈕／卡片一撳有去處（2026-12-01） */
const fs = require("fs");
const path = require("path");
const FV = path.join(__dirname, "..", "..", "frontend-v2");
const read = (p) => fs.readFileSync(path.join(FV, p), "utf8");

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : String(x)));

console.log("🧪 全站導航／按鈕去處");

const explore = read("explore.html");
// 2026-12-03：卡片改由 assets/zp-class-card.js 渲染
const cardSrc = read("assets/zp-class-card.js");
ok(/detail\.html\?id=/.test(explore) && /data-href/.test(cardSrc), "探索卡 → 課程詳情");
ok(/zc-coach/.test(cardSrc) && /coach_slug/.test(cardSrc), "探索卡教練名可撳");

const detail = read("detail.html");
ok(/sticky-booking-dock/.test(detail) && /dtSticky/.test(detail), "詳情頁有固定預約 dock");
ok(/sameAreaBtn/.test(detail) && /explore\.html\?q=/.test(detail), "場地卡 → 同區／同類課程");
ok(/coachLink/.test(detail) && /coachPageBtn/.test(detail), "教練卡 → 專頁 CTA");
// 示範教練都要有 fallback（唔可以撳完冇反應）
ok(!/!isDemo && c\.coach_id \? "coach-profile\.html/.test(detail), "示範教練有 fallback 專頁");
ok(/coach-profile\.html\?id=/.test(detail), "fallback 站內教練頁");

const index = read("index.html");
ok(/data-cslug/.test(index) && /data-cid/.test(index), "首頁教練名帶資料");
ok(/coach-profile\.html\?id=/.test(index), "首頁示範教練 fallback 連結");
ok(/b2bForm/.test(index) && /addEventListener\("submit"/.test(index), "企業詢價表單可提交");

const bookings = read("my-bookings.html");
ok(/detail\.html\?id=/.test(bookings), "我的預約 → 再預約詳情");

const coaches = read("coaches.html");
ok(/\/c\//.test(coaches), "教練列表 → 公開專頁");

const passPage = read("pass.html");
ok(/已停售/.test(passPage) && /href="buy-credits\.html"/.test(passPage), "停售頁可去 Credits 增值");
ok(!/id="payModal"|id="buyFamilyPass"|data-buy=/.test(passPage), "停售頁沒有購卡下一步");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

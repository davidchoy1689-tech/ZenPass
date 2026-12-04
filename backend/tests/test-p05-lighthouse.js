#!/usr/bin/env node
/* P0.5 Lighthouse 快速修復回歸 */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../frontend-v2");
const detail = fs.readFileSync(path.join(root, "detail.html"), "utf8");
const v2 = fs.readFileSync(path.join(root, "assets/v2.css"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

// meta description 120–155 字
const m = detail.match(/<meta name="description" content="([^"]*)"/);
ok("detail 有 meta description", !!m);
const len = m ? m[1].length : 0;
ok("description 長度 120–155（" + len + "）", len >= 120 && len <= 155);

// 對比修正
ok("plan badge 用 #15803d", /\.plan-badge-sub\.green \{ color: #15803d/.test(detail));
ok("通行卡按鈕用 #15803d", /\.btn-select-plan\.btn-featured \{ background: #15803d; border-color: #15803d/.test(detail));
ok("dock perk 用 #15803D", /\.dock-sub-perk\{[^}]*color:#15803D/.test(detail));
ok("detail 無殘留 #16a34a 文字色", !/\.plan-badge-sub\.green[^}]*#16a34a/i.test(detail) && !/\.dock-sub-perk\{[^}]*#16a34a/i.test(detail));

// 401 防線
ok("announcements 有登入守衛", /if \(!api\.isLoggedIn\(\)\) return;[\s\S]{0,120}student\/announcements/.test(detail));

// 字級
ok("bottomnav 13px", /\.bottomnav a \{[^}]*font-size: 13px/.test(v2));
ok("senior bottomnav ≥13px", /\.bottomnav a \{ font-size: 13\.5px/.test(v2));
ok("detail 評價數 13px", /\.dt-rev-summary \.cnt \{ font-size: 13px/.test(detail));

// 全站 cache 版本
const pages = fs.readdirSync(root).filter(f => f.endsWith(".html"));
const stale = pages.filter(f => /v2\.css\?v=(?:38|39)/.test(fs.readFileSync(path.join(root, f), "utf8")));
ok("全站 v2.css?v=40（舊版 " + stale.length + "）", stale.length === 0);

console.log(`\n${fail === 0 ? "✅" : "❌"} P0.5：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

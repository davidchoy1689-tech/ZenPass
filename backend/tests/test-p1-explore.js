#!/usr/bin/env node
/* P1：explore 篩選 sheet + 卡片減資訊 + ARIA */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../frontend-v2");
const ex = fs.readFileSync(path.join(root, "explore.html"), "utf8");
const card = fs.readFileSync(path.join(root, "assets/zp-class-card.js"), "utf8");
const detail = fs.readFileSync(path.join(root, "detail.html"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

// 篩選 sheet
ok("單一「篩選」chip", /data-open="all"[^>]*>🎛️ 篩選/.test(ex));
ok("Sheet 四個分區", /\["zone", "地區"[\s\S]*\["date", "日期"[\s\S]*\["cat", "分類"[\s\S]*\["sort", "排序"/.test(ex));
ok("套用按鈕", ex.includes('id="exSheetApply"') && ex.includes("套用篩選"));
ok("重設按鈕", ex.includes('id="exSheetReset"'));
ok("重設／套用 min-height 48", /\.ex-sheet-foot button \{ flex: 1; min-height: 48px/.test(ex));
ok("選項 min-height 44", /min-height: 44px; \}\s*\n\s*\.sport-strip/.test(ex) || /\.ex-sheet-opts button \{ flex: 0 0 auto; font-size: 13.5px; padding: 9px 13px; min-height: 44px/.test(ex));
ok("篩選數目顯示", ex.includes('" (" + n + ")"'));

// 卡片減資訊 + ARIA
ok("卡片係原生 <a>", /'<a class="zc-card/.test(card));
ok("無 role=\"link\"", !/role="link"/.test(card));
ok("無 aria-label 於卡片", !/aria-label="' \+ esc\(item\.title/.test(card));
ok("移除重複狀態標籤", !/zc-tag/.test(card));
ok("CTA 唔再係死 button", !/zc-cta" type="button"/.test(card));
ok("圖片仍有 alt", /alt="' \+ esc\(title/.test(card));

// detail 教練連結
ok("教練連結無誤導 aria-label", !/id="coachLink"[^>]*aria-label=/.test(detail));

// 字級／觸控
const sizes = [...ex.matchAll(/font-size:\s*([\d.]+)px/g)].map(m => parseFloat(m[1]));
ok("explore 全部字級 ≥13px（最小 " + Math.min(...sizes) + "）", Math.min(...sizes) >= 13);
ok("active tag 44px", /\.ex-active \.tag\s*\{[^}]*font-size:\s*13px[^}]*padding:\s*8px 12px[^}]*min-height:\s*44px/i.test(ex));
ok("清除搜尋 44px", /\.ex-search-clear \{[\s\S]{0,160}width: 44px; height: 44px/.test(ex));

console.log(`\n${fail === 0 ? "✅" : "❌"} P1 explore：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

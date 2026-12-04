/** 課程卡範本 tests — 2026-12-03 */
const fs = require("fs");
const path = require("path");
const FE = path.join(__dirname, "../../frontend-v2");
let pass = 0, bad = 0;
const ok = (c, m, x) => { if (c) { pass++; console.log("  ✅ " + m); } else { bad++; console.log("  ❌ " + m, x == null ? "" : x); } };

const css = fs.readFileSync(path.join(FE, "assets/zp-class-card.css"), "utf8");
const js = fs.readFileSync(path.join(FE, "assets/zp-class-card.js"), "utf8");
const explore = fs.readFileSync(path.join(FE, "explore.html"), "utf8");
const tpl = fs.readFileSync(path.join(FE, "class-card-template.html"), "utf8");

console.log("🧪 1. 組件檔案");
ok(/\.zc-card\{/.test(css), "有 .zc-card 樣式");
ok(/aspect-ratio:\s*16\/10/.test(css), "封面固定 16:10（唔會跳位）");
ok(/\.zc-chip\.ok/.test(css) && /\.zc-chip\.hot/.test(css) && /\.zc-chip\.full/.test(css), "狀態角標齊（開班／待成團／已滿）");
ok(/prefers-reduced-motion/.test(css), "支援減少動效");
ok(/min-width:380px|max-width:380px/.test(css), "細螢幕有調整");

console.log("\n🧪 2. 元件邏輯");
ok(/ZPClassCard/.test(js), "有 ZPClassCard 全域");
ok(/function html\(/.test(js) && /function mount\(/.test(js), "html() + mount()");
ok(/data-href/.test(js), "卡片可跳詳情");
ok(/e\.target\.closest\("a,button"\)/.test(js), "教練連結／按鈕唔會誤跳");
ok(/<a class="zc-card/.test(js) && !/role="link"/.test(js), "卡片用原生連結（無效 ARIA role）");
ok(/loading="lazy"/.test(js), "圖片 lazy load");
ok(/replace\(\/\[&<>"'\]\//.test(js) || /&amp;/.test(js), "有 HTML 轉義");
ok(!/innerHTML\s*=\s*[^"'`]*(item\.title)/.test(js) || /esc\(item\.title/.test(js), "標題有轉義");

console.log("\n🧪 3. 探索頁接線");
ok(/zp-class-card\.css/.test(explore), "載入 CSS");
ok(/zp-class-card\.js/.test(explore), "載入 JS");
ok(/ZPClassCard\.html\(/.test(explore), "卡片改用組件");
ok(/firstFutureStart/.test(explore), "有下堂時間");
ok(/promo_price_hkd/.test(explore), "優惠價走同一欄位");

console.log("\n🧪 4. 範本頁");
ok(/<title>[^<]*課程卡/.test(tpl), "有範本頁");
ok(/ZPClassCard\.mount/.test(tpl), "範本頁示範 mount");
ok(!/複製用法|給開發者|開發模式/.test(tpl), "公開頁無開發者訊息");
ok(/window\.print/.test(tpl), "可列印");

console.log("\n──────────────────────────────");
console.log((bad ? "❌" : "🎉") + ` 課程卡：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);

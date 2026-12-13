#!/usr/bin/env node
/* P2 效能：CLS 預留高度、LCP 圖片、WebP 壓縮 */
const fs = require("fs");
const path = require("path");
const root = path.resolve(__dirname, "../../frontend-v2");
const ex = fs.readFileSync(path.join(root, "explore.html"), "utf8");
const dt = fs.readFileSync(path.join(root, "detail.html"), "utf8");
const v2 = fs.readFileSync(path.join(root, "assets/v2.css"), "utf8");
const card = fs.readFileSync(path.join(root, "assets/zp-class-card.js"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

// CLS
ok("topbar 預留 69px", /\.topbar \{[\s\S]{0,240}min-height: 69px/.test(v2));
ok("detail carousel min-height 244", /\.dt-carousel \{[^}]*min-height: 244px/.test(dt));
ok("detail carousel desktop 320", /\.dt-carousel \{ min-height: 320px; \}/.test(dt));
ok("explore skeleton min-height 300", /\.ex-skel \{[^}]*min-height: 300px/.test(ex));

// LCP 圖片
ok("explore preload stretch webp", /rel="preload" as="image" href="assets\/img\/covers\/stretch-400\.webp"/.test(ex));
ok("detail preload stretch 800", /rel="preload" as="image" href="assets\/img\/covers\/stretch-800\.webp"/.test(dt));
ok("detail hero 首張 high priority", /i === 0 \? ' fetchpriority="high"'/.test(dt));
ok("detail 用 picture/webp", /<picture><source type="image\/webp"/.test(dt));

// 卡片響應式
ok("卡片 picture/webp", /<picture><source type="image\/webp"/.test(card));
ok("卡片 srcset 400/800", /400w, .*800w/.test(card));
ok("卡片 sizes", /sizes="\(max-width:860px\) 45vw, 300px"/.test(card));

// 檔案存在 + 大小
for (const f of ["assets/img/covers/stretch-400.webp", "assets/img/covers/stretch-800.webp", "assets/img/photos/molkky-400.webp", "assets/img/photos/molkky-800.webp", "assets/img/photos/floor-curling-400.webp", "assets/img/photos/floor-curling-800.webp"]) {
  const p = path.join(root, f);
  ok("存在 " + f, fs.existsSync(p));
  if (fs.existsSync(p)) ok("壓縮後 <120KB " + f, fs.statSync(p).size < 120 * 1024);
}
ok("molkky-400 比原圖細 80%+", fs.statSync(path.join(root, "assets/img/photos/molkky-400.webp")).size < fs.statSync(path.join(root, "assets/img/photos/molkky.jpg")).size * 0.2);

// 版本
ok("v2.css v=43 全站", !fs.readdirSync(root).filter(f => f.endsWith(".html")).some(f => /assets\/v2\.css\?v=(?!43)\d+/.test(fs.readFileSync(path.join(root, f), "utf8"))));
ok("zp-class-card 版本一致", /zp-class-card\.js\?v=(?:[5-9]|[1-9]\d)/.test(ex) && /zp-class-card\.css\?v=4/.test(ex));

const preloadPages = fs.readdirSync(root).filter(f => f.endsWith(".html") && fs.readFileSync(path.join(root, f), "utf8").includes("NotoSansTC-head-v1.woff2"));
ok("只 explore/detail preload 標題子集（" + preloadPages.length + "）", preloadPages.length === 2 && preloadPages.includes("explore.html") && preloadPages.includes("detail.html"));
const fullPreload = fs.readdirSync(root).filter(f => f.endsWith(".html") && fs.readFileSync(path.join(root, f), "utf8").includes("NotoSansTC-subset-v3.woff2"));
ok("冇頁面再 preload 全量字體", fullPreload.length === 0);

console.log(`\n${fail === 0 ? "✅" : "❌"} P2 效能：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

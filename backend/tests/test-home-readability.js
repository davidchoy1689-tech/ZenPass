#!/usr/bin/env node
/* P0-6：首頁內文 ≥13px、主要 CTA ≥44px */
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/index.html"),"utf8");
let pass=0, fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("有 P0-6 區塊",src.includes("P0-6 首頁可讀性"));
ok("hot-meta 13px",/\.hot-card \.hot-meta[\s\S]{0,1500}font-size: 13px !important/.test(src));
ok("hot-cat 13px",/\.hot-card \.hot-cat[\s\S]{0,1500}font-size: 13px !important/.test(src));
ok("hot-name 14px",/\.hot-card \.hot-name \{ font-size: 14px !important/.test(src));
ok("hot-cta 14px + 44px",/\.hot-card \.hot-cta \{ font-size: 14px !important; min-height: 44px !important/.test(src));
ok("header CTA 44px",/\.header-ghost[\s\S]{0,300}min-height: 44px !important/.test(src));
ok("loc-pill 44px",/\.loc-row \.loc-pill[\s\S]{0,300}min-height: 44px !important/.test(src));
ok("chip 44px",/\.chip,[\s\S]{0,200}min-height: 44px !important/.test(src));
ok("b2b form 44px",/\.b2b-form select[\s\S]{0,200}min-height: 44px !important/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P0-6：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

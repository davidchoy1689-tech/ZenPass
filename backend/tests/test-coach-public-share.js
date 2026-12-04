#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coach-public.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("有 cpCopy",src.includes('id="cpCopy"'));
ok("有 WhatsApp 分享",src.includes('id="cpShareWa"'));
ok("copy canonical /c/",src.includes('location.origin + "/c/" + encodeURIComponent(slug)'));
ok("clipboard 寫入",src.includes("navigator.clipboard.writeText(shareUrl)"));
ok("WhatsApp share text",src.includes("https://wa.me/?text="));
ok("分享按鈕 44px",/\.cp-share button, \.cp-share a \{[^}]*min-height: 44px/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P0-5：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

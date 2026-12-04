#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coach-public.html"),"utf8");
let pass = 0;
let fail = 0;
const ok = (n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("空評價引導",src.includes("ZenPass 只開放完成課堂"));
ok("空評價 CTA",src.includes("查看近期可預約班次"));
ok("空班次 WhatsApp",src.includes("WhatsApp 查詢加開"));
ok("空班次其他教練",src.includes("瀏覽其他教練"));
ok("有 related 容器",src.includes('id="related"'));
ok("載入 coach list",src.includes('fetch("/api/coach/list?limit=100"'));
ok("同區／同專長標題",src.includes("同區／同專長教練"));
ok("related 卡 13px",/\.cp-rel-card span \{[^}]*font-size: 13px/.test(src));
ok("related CTA 44px",/\.cp-empty \.cp-empty-actions a \{[^}]*min-height: 44px/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P1-3/4：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
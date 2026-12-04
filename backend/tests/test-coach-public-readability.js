#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coach-public.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("zp-back 絕對路徑",src.includes('src="/assets/zp-back.js?v=2"'));
ok("冇 /c/assets 相對 zp-back",!src.includes('src="assets/zp-back.js'));
ok("back 44px",/\.cp-top a \{[^}]*width: 44px; height: 44px/.test(src));
ok("badge 13px",/\.cp-badge \{ font-size: 13px/.test(src));
ok("stat span 13px",/\.cp-stat span \{ font-size: 13px/.test(src));
ok("tag 13px",/\.cp-tag \{ font-size: 13px/.test(src));
ok("note 13px",/\.cp-note \{ font-size: 13px/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P0-2：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

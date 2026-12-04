#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coach-public.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("有預約前須知",src.includes("預約前須知"));
ok("72 小時全退",src.includes("72 小時全退"));
ok("24–72 退 50%",src.includes("24–72 小時退 50%"));
ok("不足 24 不退",src.includes("不足 24 小時不退款"));
ok("簽到 15/60",src.includes("上堂前 15 分鐘至落堂後 60 分鐘"));
ok("100 米",src.includes("場地 100 米內"));
ok("攜帶物品",src.includes("飲用水、毛巾、運動鞋"));
ok("身體狀況",src.includes("懷孕、手術後"));
console.log(`\n${fail===0?"✅":"❌"} P0-4：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

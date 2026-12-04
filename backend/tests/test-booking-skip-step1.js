#!/usr/bin/env node
/* P0-1：有有效 sid 直接入 step 2 */
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/booking.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("step 2 有更改時段",src.includes('id="changeSlotBtn"'));
ok("更改時段返回 step1",/\$\("changeSlotBtn"\)[\s\S]{0,120}show\("step1"\)/.test(src));
ok("有效 sid 自動入 step 2",/if \(ss && ss\.status !== "full" && sel\.has\(sidWanted\) && sidLeft > 0\)[\s\S]{0,120}show\("step2"\)/.test(src));
ok("已滿 status 唔跳 step",src.includes('ss.status !== "full"'));
ok("已滿／過期提示",/toast\("此時段已滿或已過，請重新揀時段"\)/.test(src));
ok("step 2 直接顯示 summary",/renderSummary\(\);[\s\S]{0,60}show\("step2"\)/.test(src));
ok("更改時段 44px",/changeSlotBtn"[^>]*min-height:44px/.test(src));
console.log(`\n${fail===0?"✅":"❌"} P0-1：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

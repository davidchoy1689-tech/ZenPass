#!/usr/bin/env node
/* P0-2：方案只喺 step 2 揀一次 */
const fs=require("fs"),path=require("path");
const src=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/booking.html"),"utf8");
let pass=0, fail=0;
const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
const step2=src.slice(src.indexOf('<section id="step2"'),src.indexOf('<section id="step3"'));
const step3=src.slice(src.indexOf('<section id="step3"'),src.indexOf('<section id="pay"'));
ok("planCard 喺 step2",/id="planCard"/.test(step2));
ok("step3 冇 planCard",!/id="planCard"/.test(step3));
ok("step3 冇方案 radio",!/name="checkout_tier"/.test(step3));
ok("方案 radio 仍存在",/name="checkout_tier"[\s\S]{0,200}value="single"/.test(step2));
ok("有 applyPlanMode",src.includes("function applyPlanMode()"));
ok("pass 模式隱藏付款方式",/list\.style\.display = pass \? "none"/.test(src));
ok("pass step3 顯示 4 堂卡摘要",/PLAN_TIER === "pass_4"[\s\S]{0,400}4 堂通行卡（含本堂）/.test(src));
ok("pass 唔啟動保留倒數",/if \(PLAN_TIER === "pass_4"\) \{[\s\S]{0,600}stopCountdown\(\)/.test(src));
ok("單堂總額仍用 orderParts",/const p = orderParts\(\)/.test(src));
ok("payNow 仍然存在",src.includes('id="payNow"'));
console.log(`\n${fail===0?"✅":"❌"} P0-2：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

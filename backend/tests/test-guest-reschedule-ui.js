#!/usr/bin/env node
/* P1-1 Commit 2：guest-booking UI */
const fs=require("fs"),path=require("path");
const g=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/guest-booking.html"),"utf8");
const b=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/booking.html"),"utf8");
let pass=0,fail=0;const ok=(n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("保存連結卡",g.includes('id="saveCard"'));
ok("複製連結",g.includes('id="copyLink"')&&g.includes("navigator.clipboard.writeText"));
ok("勿公開分享警告",g.includes("請勿公開分享"));
ok("WhatsApp 查詢／改期",g.includes("WhatsApp 查詢／改期"));
ok("≥24h 改期按鈕",g.includes("data-resched=")&&g.includes("h >= 24"));
ok("<24h 鎖定原因",g.includes("開課前 24 小時內不可改期"));
ok("改期 sheet",g.includes("function openReschedule")&&g.includes("g-sheet"));
ok("call guest/reschedule",g.includes('api.post("/guest/reschedule"'));
ok("token 失效唔露詳情",g.includes("唔會喺呢度顯示預約詳情"));
ok("referrer same-origin",g.includes('name="referrer" content="same-origin"'));
ok("noindex",g.includes('name="robots"'));
ok("成功頁保存卡",b.includes('id="guestSaveCard"')&&b.includes('id="copyGuestLink"'));
ok("成功頁 WhatsApp 改期",b.includes('id="guestWaEdit"'));
ok("成功頁複製 token link",b.includes("guest-booking.html")&&b.includes("navigator.clipboard.writeText(guestUrl)"));
ok("改期選項 44px+",g.includes("min-height:56px"));
console.log(`\n${fail===0?"✅":"❌"} P1-1 UI：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);

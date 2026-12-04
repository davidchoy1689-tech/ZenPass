#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const route=fs.readFileSync(path.resolve(__dirname,"../src/routes/bookings.js"),"utf8");
const page=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/my.html"),"utf8");
let pass = 0;
let fail = 0;
const ok = (n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("POST /guest-lookup",route.includes('router.post("/guest-lookup"'));
ok("電話+姓名雙因子",route.includes("lower(trim(u.name)) = lower(?)"));
ok("未來 14 日",route.includes("+14 days"));
ok("只回最小欄位",route.includes("checkin_code")&&!route.includes("select *"));
ok("5 次/小時限流",route.includes("count >= 5"));
ok("前端有姓名欄",page.includes('id="guestName"'));
ok("前端用 POST",page.includes('api.post("/bookings/guest-lookup"'));
ok("36px 尾數",page.includes("font-size:36px")&&page.includes("checkin_code"));
ok("未登入清 token",page.includes('localStorage.removeItem("zenpass_token")'));
console.log(`\n${fail===0?"✅":"❌"} M-01：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
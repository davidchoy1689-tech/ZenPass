#!/usr/bin/env node
const fs=require("fs"),path=require("path");
const route=fs.readFileSync(path.resolve(__dirname,"../src/routes/coach.js"),"utf8");
const page=fs.readFileSync(path.resolve(__dirname,"../../frontend-v2/coaches.html"),"utf8");
let pass = 0;
let fail = 0;
const ok = (n,c)=>{if(c)pass++;else{fail++;console.log("❌ "+n)}};
ok("API next_session_start",route.includes("next_session_start")&&route.includes("MIN(cs.start_time)"));
ok("API has_upcoming",route.includes("has_upcoming: !!c.next_session_start"));
ok("API 排除已滿／取消",route.includes("cs.status <> 'cancelled'")&&route.includes("COALESCE(cs.enrolled_count,0) < COALESCE(cs.max_participants,0)"));
ok("搜尋框 min 46",/\.zp-q\{[^}]*min-height:46px/.test(page));
ok("chip 44px",/\.zp-chip\{[^}]*min-height:44px/.test(page));
ok("select 44px",/\.zp-sel\{[^}]*min-height:44px/.test(page));
ok("meta 13px",/\.meta \{ font-size:13px/.test(page));
ok("tag 13px",/\.zp-tag\{font-size:13px/.test(page));
ok("availability 13px",/\.zp-avail\{[^}]*font-size:13px/.test(page));
ok("frontend next label",page.includes("下一個可報：")&&page.includes("has_upcoming"));
console.log(`\n${fail===0?"✅":"❌"} P1-1/2：${pass} 通過，${fail} 失敗`);process.exit(fail?1:0);
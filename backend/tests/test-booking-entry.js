#!/usr/bin/env node
/* P0-4：booking 無參數／無效課程要有清楚入口 */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.resolve(__dirname, "../../frontend-v2/booking.html"), "utf8");
let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };
ok("冇靜默 redirect explore?nobook=1", !src.includes('location.replace("explore.html?nobook=1")'));
ok("有 noCourse section", src.includes('id="noCourse"'));
ok("有 showNoCourse()", src.includes("function showNoCourse"));
ok("無課程參數時顯示提示", /if \(!classId && !scheduleId && !DEMO_PASS\) \{\s*showNoCourse/.test(src));
ok("無效課程顯示提示", /if \(!cls\) \{ showNoCourse\("搵唔到呢個課程"/.test(src));
ok("有探索課程 CTA", /id="noCourse"[\s\S]{0,500}href="explore\.html"/.test(src));
ok("有返回上一頁", src.includes('id="noCourseBack"'));
ok("錯誤頁隱藏步驟", /function showNoCourse[\s\S]{0,700}classList\.add\("hide"\)/.test(src));
ok("錯誤頁移除 skeleton", /function showNoCourse[\s\S]{0,1200}bookingSkeleton/.test(src));
ok("接受 ?class= / ?classId=", src.includes('pickParam(["id", "class", "classId", "class_id"])'));
ok("接受 ?sid= / ?schedule=", src.includes('pickParam(["sid", "schedule", "schedule_id", "scheduleId"])'));
const index = fs.readFileSync(path.resolve(__dirname, "../../frontend-v2/index.html"), "utf8");
const explore = fs.readFileSync(path.resolve(__dirname, "../../frontend-v2/explore.html"), "utf8");
ok("首頁唔再用 booking.html?class=", !index.includes("booking.html?class="));
ok("探索頁唔再用 booking.html?class=", !explore.includes("booking.html?class="));
ok("首頁預約帶 id 同 sid", /booking\.html\?id=/.test(index) && /&sid=/.test(index));
ok("探索卡預約帶 id 同 sid", /booking\.html\?id=/.test(explore) && /&sid=/.test(explore));
console.log(`\n${fail === 0 ? "✅" : "❌"} P0-4：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

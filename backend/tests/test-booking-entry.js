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

const step2 = src.slice(src.indexOf('<section id="step2"'), src.indexOf('<section id="step3"'));
ok("付款區留在 step2", step2.includes('id="pmList"') && step2.includes('id="waiverCard"') && step2.includes('id="bookSticky"'));
ok("step2 包在 main 裡面", src.indexOf('id="main"') < src.indexOf('id="step2"') && src.indexOf('id="bookSticky"') < src.indexOf('<section id="step3"'));
ok("step2 預設收起", /<section id="step2" class="hide">/.test(src));
ok("確認付款列跟欄寬，唔貼滿 viewport", /position:fixed/.test(src) && /width:\s*min\(720px,\s*100%\)/.test(src) && !/\.zp-book-sticky\s*\{\s*position:\s*sticky/.test(src));

const { execFileSync } = require("child_process");
const dateFn = src.match(/function dateLabel\(key\) \{[\s\S]*?\n    \}/);
ok("搵到 dateLabel", !!dateFn);
if (dateFn) {
  const labelOut = execFileSync(process.execPath, ["-e", dateFn[0] + "\nconsole.log(dateLabel('2026-12-12'));\nconsole.log(dateLabel('2026-01-01'));"], { env: { ...process.env, TZ: "America/New_York" }, encoding: "utf8" });
  const [dec12, jan1] = labelOut.trim().split("\n");
  ok("美東時區 12/12 chip 唔會變成 11 日：" + dec12, dec12.startsWith("12月12日") && dec12.includes("週六"));
  ok("美東時區 1/1 chip 仍然是 1 日：" + jan1, jan1.startsWith("1月1日"));
}
console.log(`\n${fail === 0 ? "✅" : "❌"} P0-4：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

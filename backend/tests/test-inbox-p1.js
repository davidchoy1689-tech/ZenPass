#!/usr/bin/env node
/** test-inbox-p1.js — P1-5 統一 inbox／token badge／公告與訊息入口 */
const fs = require("fs");
const path = require("path");
const web = path.join(__dirname, "../../frontend-v2");
const roles = fs.readFileSync(path.join(web, "assets/roles.js"), "utf8");
const hub = fs.readFileSync(path.join(web, "coach-hub.html"), "utf8");
const dash = fs.readFileSync(path.join(web, "coach-dashboard.html"), "utf8");
const inbox = fs.readFileSync(path.join(web, "inbox.html"), "utf8");
let pass = 0, bad = 0;
const ok = (c, m) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m)));

console.log("🧪 P1-5 統一 inbox");
ok(roles.includes('localStorage.getItem("zenpass_token")') && roles.includes('Authorization: "Bearer " + tk'), "inbox badge 帶 Bearer（修正 token-only 401）");
ok(roles.includes('nav.getAttribute("data-role") === "coach"') && roles.includes("return;"), "教練底欄不加第 5 個訊息 tab");
ok(hub.includes('href="inbox.html"') && !hub.includes('href="coach-inbox.html"'), "Hub 直接入統一 inbox");
ok(hub.includes('href="coach-announcements.html"') && hub.includes("📢 課堂公告"), "Hub 有獨立課堂公告入口");
ok(dash.includes('href="inbox.html"') && dash.includes("📥 訊息"), "Dashboard 選單有訊息入口");
ok(dash.includes('href="coach-announcements.html"') && dash.includes("📢 公告"), "Dashboard 保留公告入口");
ok(inbox.includes("<title>訊息 · ZenPass</title>") && inbox.includes("📥 訊息"), "inbox 頁改叫「訊息」");
ok(inbox.includes('id="annLink"') && inbox.includes("coach-announcements.html"), "教練 inbox 可跳去公告");
ok(!inbox.includes("font-size:12px") && !inbox.includes("font-size:12.5px"), "inbox 內文 ≥13px");

console.log(`\n${bad === 0 ? "✅" : "❌"} P1-5：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);

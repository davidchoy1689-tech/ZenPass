#!/usr/bin/env node
/** Purge Demo 軟下架腳本 — 靜態安全檢查 */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.resolve(__dirname, "../../scripts/purge-demo-data.js"), "utf8");

let pass = 0;
let fail = 0;
const ok = (name, cond) => {
  if (cond) pass++;
  else {
    fail++;
    console.log("❌ " + name);
  }
};

ok("支援 --dry-run", src.includes('"--dry-run"'));
ok("支援 --apply", src.includes('"--apply"'));
ok("沒有硬刪 classes", !/DELETE\s+FROM\s+classes/i.test(src));
ok("沒有硬刪 schedules", !/DELETE\s+FROM\s+class_schedules/i.test(src));
ok("沒有硬刪 users", !/DELETE\s+FROM\s+users/i.test(src));
ok("classes 軟下架 inactive", src.includes("status='inactive'") && src.includes("booking_open=0"));
ok("未來空班 cancelled", src.includes("status='cancelled'") && src.includes("enrolled_count=0"));
ok("demo 教練 is_active=0", src.includes("is_active=0"));
ok("真實預約護欄", src.includes("realBookings.length") && src.includes("process.exit(2)"));
ok("列出真實預約清單", src.includes("booking_reference") && src.includes("maskPhone"));
ok("測試帳號白名單", src.includes("91234567") && src.includes("98765432") && src.includes("@zenpass.hk"));
ok("有審計紀錄", src.includes("demo.purge") && src.includes("audit_log"));
ok("可重入（只更新未處理）", src.includes("status <> 'inactive'") && src.includes("status <> 'cancelled'"));

console.log(`\n${fail === 0 ? "✅" : "❌"} Purge Demo：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

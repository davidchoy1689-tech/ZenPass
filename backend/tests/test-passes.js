#!/usr/bin/env node
/**
 * test-passes.js — 4 堂通行證（Multi-Pass）
 * 驗證：簽發、扣堂原子性、防超扣、防越權、過期、取消回滾
 */
const path = require("path");
const os = require("os");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-passes-" + Date.now() + ".db");

const Database = require("better-sqlite3");
const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");

let passed = 0, failed = 0;
const ok = (c, m, x) => { c ? (passed++, console.log("  ✅", m)) : (failed++, console.log("  ❌", m, x == null ? "" : x)); };

console.log("🧪 4 堂通行證（Multi-Pass）");
initDatabase();
updateDatabase();

const TMP = process.env.DB_PATH;
const db = new Database(TMP);
db.pragma("foreign_keys = ON");
const future = new Date(Date.now() + 7 * 86400000);
const iso = future.toISOString().slice(0, 19).replace("T", " ");
const later = new Date(Date.now() + 7 * 86400000 + 7200000).toISOString().slice(0, 19).replace("T", " ");

db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('u1','a@t.hk','陳小明','98765432',0,'user',1)").run();
db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('u2','b@t.hk','李小姐','91234567',0,'user',1)").run();
db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('coach','c@t.hk','教練','90001111',0,'coach',1)").run();
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status) VALUES ('c1','coach','樂齡防跌關節班','伸展',60,2,140,14,'active')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s1','c1',?,?,2,0,'available')").run(iso, later);
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s2','c1',?,?,1,1,'available')").run(iso, later);
db.close();

const passes = require("../src/services/passes");
const { createBooking } = require("../src/services/booking-service");

function getPass(id) { const d = new Database(TMP); const r = d.prepare("SELECT * FROM user_passes WHERE id=?").get(id); d.close(); return r; }
function enrolled(sid) { const d = new Database(TMP); const r = d.prepare("SELECT enrolled_count FROM class_schedules WHERE id=?").get(sid).enrolled_count; d.close(); return r; }
function bookings(passId) { const d = new Database(TMP); const n = d.prepare("SELECT COUNT(*) n FROM bookings WHERE pass_id=?").get(passId).n; d.close(); return n; }

console.log("\n📋 1. 簽發");
const d0 = new Database(TMP);
passes.ensureSchema(d0);
const issued = passes.issuePass(d0, { phone: "9876 5432", studentName: "陳伯伯", totalCredits: 4, pricePaid: 480, validDays: 60, createdBy: "admin" });
ok(issued.ok, "簽發成功");
ok(/^PASS-\d{4}-[A-Z2-9]{4}$/.test(issued.pass.id), "編號格式 PASS-YYMM-XXXX", issued.pass.id);
ok(issued.pass.remaining_credits === 4 && issued.pass.total_credits === 4, "4 堂");
ok(issued.pass.price_paid === 480, "實付 $480");
const autoUser = d0.prepare("SELECT user_id FROM user_passes WHERE id=?").get(issued.pass.id).user_id;
ok(autoUser === "u1", "自動綁定同電話帳戶", autoUser);
const p1 = issued.pass.id;

const list = passes.listActiveForUser(d0, { id: "u1", phone: "98765432" });
ok(list.length === 1 && list[0].remaining_credits === 4, "本人可見 1 張有效卡");
ok(passes.listActiveForUser(d0, { id: "u2", phone: "91234567" }).length === 0, "其他人見唔到");
d0.close();

console.log("\n📋 2. 停售守門（新預約唔可以扣堂）");
{
  // 2026-12-12（PR #21/#22）：學生 4 堂通行證已全面停售，扣堂預約回 410。
  // 只保留「唔會誤扣／唔會佔位」嘅守門驗證，避免以舊行為做假綠燈。
  const creditsBefore = getPass(p1).remaining_credits;
  const seatsBefore = enrolled("s1");
  const rb = createBooking({
    body: { schedule_id: "s1", class_id: "c1", payment_type: "pass", pass_id: p1, penalty_consent: true },
    user: { id: "u1" },
    headers: {},
  });
  ok(rb.status === 410 && rb.body.code === "PRODUCT_DISCONTINUED", "pass 建單 → 410 PRODUCT_DISCONTINUED", rb.status + " " + (rb.body && rb.body.code));
  ok(enrolled("s1") === seatsBefore, "停售拒絕唔會佔位", seatsBefore + " → " + enrolled("s1"));
  ok(getPass(p1).remaining_credits === creditsBefore, "停售拒絕唔會扣堂", creditsBefore + " → " + getPass(p1).remaining_credits);
  ok(/停售/.test(String(rb.body && rb.body.error || "")), "錯誤訊息寫明停售並指引改用 Credits");
}

console.log("\n📋 3. 舊卡退款補償（restoreInTx）");
{
  // 舊卡仍然可能因取消／天氣退款而要回滾堂數，維持覆蓋但唔再靠停售咗嘅建單流程
  const d = new Database(TMP);
  d.prepare(
    `INSERT INTO user_passes (id,user_id,user_phone,student_name,total_credits,remaining_credits,price_paid,status,expires_at)
     VALUES ('pass_legacy_1','u1','98765432','陳伯伯',4,2,480,'active',datetime('now','+30 days'))`,
  ).run();
  d.prepare("INSERT INTO pass_redemptions (id,pass_id,booking_id,user_id,credits,status) VALUES ('red_l1','pass_legacy_1','bk_l1','u1',1,'used')").run();
  const done = passes.restoreInTx(d, { passId: "pass_legacy_1", bookingId: "bk_l1" });
  d.close();
  ok(done === true, "回滾成功");
  ok(getPass("pass_legacy_1").remaining_credits === 3, "剩餘 2 → 3", getPass("pass_legacy_1").remaining_credits);
  const d2 = new Database(TMP);
  ok(passes.restoreInTx(d2, { passId: "pass_legacy_1", bookingId: "bk_l1" }) === false, "同一 booking 唔會回滾兩次");
  d2.close();
  ok(getPass("pass_legacy_1").remaining_credits === 3, "重複回滾冇加到堂", getPass("pass_legacy_1").remaining_credits);
}

console.log(`\n📊 結果: ${passed} passed / ${failed} failed`);
process.exit(failed ? 1 : 0);

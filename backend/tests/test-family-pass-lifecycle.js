#!/usr/bin/env node
/**
 * test-family-pass-lifecycle.js — 家庭 Pass 核銷狀態機（2026-12-01）
 *
 * 覆蓋：
 *  1) 發卡到期日 = N 日後 HKT 23:59:59（政策 3A）
 *  2) 發卡／扣堂／退款／過期全部寫 pass_events
 *  3) 每日到期 sweep：active → expired，記錄未用堂數
 *  4) 過期卡遇平台／教練取消：延長 7 日並重新啟用（政策 1B）
 *  5) 客⼾自己取消：唔會延長（防止濫用）
 *  6) 退款 idempotent（只退一次）
 *  7) 成員移除提示：回傳未上堂預約（政策 2A）
 */
const os = require("os");
const path = require("path");

process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-fampass-" + Date.now() + ".db");
process.env.JWT_SECRET = "***" + "x".repeat(40);

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x)));

require("../src/config/init-db")();
try {
  require("../src/config/update-db")();
} catch (e) {}

const { getDb } = require("../src/services/database");
const passes = require("../src/services/passes");
const familyWallet = require("../src/services/family-wallet");
const db = getDb();
passes.ensureSchema(db);
familyWallet.ensureSchema(db);

const mkUser = (id, phone, name) =>
  db
    .prepare("INSERT INTO users (id,email,name,phone,role) VALUES (?,?,?,?,'user')")
    .run(id, id + "@t.hk", name, phone);

mkUser("u1", "61110001", "陳大文");
mkUser("u2", "61110002", "陳小明");

db.prepare("INSERT INTO users (id,email,name,role,is_coach) VALUES ('coach-x','coachx@t.hk','教練','coach',1)").run();
db.prepare(
  "INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,status) VALUES ('c1','coach-x','家庭伸展','stretch',60,130,'active')",
).run();
const futureIso = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 19).replace("T", " ");
for (const sid of ["s1", "s2", "s3", "s4"]) {
  db.prepare(
    "INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES (?, 'c1', ?, ?, 10, 1, 'available')",
  ).run(sid, futureIso, futureIso);
}

const issue = (opts = {}) =>
  passes.issuePass(db, {
    userId: "u1",
    phone: "61110001",
    studentName: "陳大文",
    totalCredits: 4,
    pricePaid: 520,
    validDays: 60,
    ...opts,
  });

console.log("\n🧪 1. 發卡：到期日 HKT 23:59:59");
const p1 = issue();
{
  const r = p1.pass;
  ok(r.status === "active" && Number(r.remaining_credits) === 4, "新卡 active、4 堂");
  ok(String(r.expires_at).endsWith(" 15:59:59"), "UTC 15:59:59 = HKT 23:59:59", r.expires_at);
  const hk = new Date(Date.now() + 8 * 3600 * 1000);
  hk.setUTCDate(hk.getUTCDate() + 60);
  ok(String(r.expires_at).slice(0, 10) === hk.toISOString().slice(0, 10), "日期 = 60 日後（HKT）", r.expires_at);
  const ev = db.prepare("SELECT * FROM pass_events WHERE pass_id=? AND event_type='issue'").get(r.id);
  ok(!!ev && Number(ev.units) === 4, "有 issue 事件（4 堂）");
}

console.log("\n🧪 2. 扣堂 + 退款（同一 booking）");
{
  db.prepare(
    "INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,payment_type,pass_id) VALUES ('b1','ZP-T1','u1','s1','c1','confirmed','paid',0,'pass',?)",
  ).run(p1.pass.id);
  passes.redeemUnitsInTx(db, { passId: p1.pass.id, userId: "u1", bookingId: "b1", units: 1 });
  let row = db.prepare("SELECT * FROM user_passes WHERE id=?").get(p1.pass.id);
  ok(Number(row.remaining_credits) === 3, "扣 1 堂 → 餘 3");
  ok(!!db.prepare("SELECT 1 FROM pass_events WHERE pass_id=? AND event_type='redeem' AND booking_id='b1'").get(p1.pass.id), "有 redeem 事件");

  const restored = passes.restoreInTx(db, { passId: p1.pass.id, bookingId: "b1", reason: "user_cancel" });
  row = db.prepare("SELECT * FROM user_passes WHERE id=?").get(p1.pass.id);
  ok(restored === true && Number(row.remaining_credits) === 4, "退款 → 餘 4");
  ok(!!db.prepare("SELECT 1 FROM pass_events WHERE pass_id=? AND event_type='refund' AND booking_id='b1'").get(p1.pass.id), "有 refund 事件");

  const again = passes.restoreInTx(db, { passId: p1.pass.id, bookingId: "b1", reason: "user_cancel" });
  row = db.prepare("SELECT * FROM user_passes WHERE id=?").get(p1.pass.id);
  ok(again === false && Number(row.remaining_credits) === 4, "重複退款無效（idempotent）");
}

console.log("\n🧪 3. 到期 sweep");
{
  issue({ userId: "u1", phone: "61110001" });
  db.prepare("UPDATE user_passes SET expires_at='2026-01-01 00:00:00' WHERE id=(SELECT id FROM user_passes ORDER BY created_at DESC LIMIT 1)").run();
  const n = passes.expireDuePasses(db);
  ok(n >= 1, "有卡被標記 expired", n);
  const expired = db.prepare("SELECT * FROM user_passes WHERE status='expired' ORDER BY updated_at DESC LIMIT 1").get();
  ok(Number(expired.remaining_credits) === 4, "expired 卡保留 remaining_credits（對賬用）");
  const ev = db.prepare("SELECT * FROM pass_events WHERE pass_id=? AND event_type='expire'").get(expired.id);
  ok(!!ev && Number(ev.units) === 4, "有 expire 事件（未用 4 堂）");
}

console.log("\n🧪 4. 過期卡 + 平台取消 → 延長 7 日（1B）");
{
  const fresh = issue({ userId: "u2", phone: "61110002", studentName: "陳小明" });
  db.prepare(
    "INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,payment_type,pass_id) VALUES ('b2','ZP-T2','u2','s2','c1','confirmed','paid',0,'pass',?)",
  ).run(fresh.pass.id);
  passes.redeemUnitsInTx(db, { passId: fresh.pass.id, userId: "u2", bookingId: "b2", units: 1 });
  // 模擬已過期（仲係 active，未 sweep）
  db.prepare("UPDATE user_passes SET expires_at='2026-01-01 00:00:00' WHERE id=?").run(fresh.pass.id);

  passes.restoreInTx(db, {
    passId: fresh.pass.id,
    bookingId: "b2",
    reason: "weather_cancel",
    extendIfExpiredDays: 7,
  });
  const row = db.prepare("SELECT * FROM user_passes WHERE id=?").get(fresh.pass.id);
  ok(row.status === "active", "平台取消 → 卡重新 active");
  ok(Number(row.remaining_credits) === 4, "堂數還原 4");
  const exp = String(row.expires_at);
  ok(exp.endsWith(" 15:59:59") && exp > new Date(Date.now() + 6 * 86400000).toISOString().slice(0, 19).replace("T", " "), "到期日延長至未來", exp);
  ok(!!db.prepare("SELECT 1 FROM pass_events WHERE pass_id=? AND event_type='extend'").get(fresh.pass.id), "有 extend 事件");
}

console.log("\n🧪 5. 過期卡 + 客人自己取消 → 唔延長");
{
  const fresh = issue({ userId: "u2", phone: "61110002", studentName: "陳小明" });
  db.prepare(
    "INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,payment_type,pass_id) VALUES ('b3','ZP-T3','u2','s3','c1','confirmed','paid',0,'pass',?)",
  ).run(fresh.pass.id);
  passes.redeemUnitsInTx(db, { passId: fresh.pass.id, userId: "u2", bookingId: "b3", units: 1 });
  db.prepare("UPDATE user_passes SET expires_at='2026-01-01 00:00:00' WHERE id=?").run(fresh.pass.id);

  passes.restoreInTx(db, { passId: fresh.pass.id, bookingId: "b3", reason: "user_cancel" });
  const row = db.prepare("SELECT * FROM user_passes WHERE id=?").get(fresh.pass.id);
  ok(Number(row.remaining_credits) === 4, "堂數有還原");
  ok(String(row.expires_at) === "2026-01-01 00:00:00", "到期日冇延長", row.expires_at);
  ok(row.status !== "active", "卡維持非 active（已過期）", row.status);
}

console.log("\n🧪 6. 成員移除：回傳未上堂預約（2A）");
{
  const gid = "fam_test";
  db.prepare("INSERT INTO family_groups (id,owner_user_id,group_name) VALUES (?,?,?)").run(gid, "u1", "陳家");
  db.prepare(
    "INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,status) VALUES ('c-f','coach-x','家庭伸展','stretch',60,130,'active')",
  ).run();
  const future = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 19).replace("T", " ");
  db.prepare(
    "INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s-f','c-f',?,?,10,1,'available')",
  ).run(future, future);
  db.prepare(
    "INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,payment_type) VALUES ('b-f','ZP-TF','u2','s-f','c-f','confirmed','paid',0,'pass')",
  ).run();
  // 先將之前測試嘅預約標 cancelled（模擬已取消），只淨返 ZP-TF
  db.prepare("UPDATE bookings SET status='cancelled' WHERE id IN ('b2','b3')").run();
  const list = familyWallet.upcomingBookingsForMember(db, "u2");
  ok(Array.isArray(list) && list.length === 1 && list[0].booking_reference === "ZP-TF", "有 1 個未上堂預約", list);
}

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

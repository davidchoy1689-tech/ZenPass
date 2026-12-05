#!/usr/bin/env node
/**
 * test-earnings-buckets.js — 收入三桶對賬（已結算／待結算／未上堂預計）
 * 鐵律：三桶只讀 ledger／booking，不寫任何帳；未上堂預計不可計入 total_earned。
 */
const os = require("os");
const path = require("path");
process.env.JWT_SECRET = "buckets-test-secret-".repeat(4);
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-buckets-" + Date.now() + ".db");
const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");
initDatabase();
updateDatabase();
const { getDb } = require("../src/services/database");
const { buildMonthlyBreakdown } = require("../src/routes/coach-earnings");
const db = getDb();

let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

const fmt = (d) => d.toISOString().slice(0, 19).replace("T", " ");
db.exec(`CREATE TABLE IF NOT EXISTS attendances (
  id TEXT PRIMARY KEY, session_id TEXT, booking_id TEXT, student_name TEXT, status TEXT,
  checkin_time TEXT, notes TEXT, updated_by TEXT, created_at TEXT, updated_at TEXT)`);
db.prepare("INSERT INTO users (id,email,name,role,commission_rate) VALUES ('coach1','c1@t.hk','教練','coach',NULL)").run();
db.prepare("INSERT INTO users (id,email,name,role) VALUES ('u1','u1@t.hk','學員一','user'),('u2','u2@t.hk','學員二','user'),('u3','u3@t.hk','學員三','user')").run();
db.prepare(
  "INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status,venue_name) VALUES ('cl1','coach1','測試班','新興運動',90,10,100,10,'active','測試場')",
).run();

const mkSched = (id, dt, enrolled = 1) =>
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES (?,?,?,?,10,?,'available')")
    .run(id, "cl1", fmt(new Date(dt)), fmt(new Date(new Date(dt).getTime() + 90 * 60000)), enrolled);
mkSched("s-past-1", "2026-12-01T02:00:00Z");
mkSched("s-past-2", "2026-12-02T02:00:00Z");
mkSched("s-future", "2026-12-20T02:00:00Z");

db.prepare("INSERT INTO bookings (id,schedule_id,class_id,user_id,status,amount,payment_status) VALUES ('b1','s-past-1','cl1','u1','attended',100,'paid')").run();
db.prepare("INSERT INTO bookings (id,schedule_id,class_id,user_id,status,amount,payment_status) VALUES ('b2','s-past-2','cl1','u2','attended',100,'paid')").run();
db.prepare("INSERT INTO bookings (id,schedule_id,class_id,user_id,status,amount,payment_status) VALUES ('b3','s-future','cl1','u3','confirmed',100,'paid')").run();
// 未付款：不可計入「未上堂預計」
db.prepare("INSERT INTO bookings (id,schedule_id,class_id,user_id,status,amount,payment_status) VALUES ('b4','s-future','cl1','u1','confirmed',100,'pending')").run();
// 已出帳：past-1 的 80
db.prepare(
  "INSERT INTO coach_earnings (id,coach_id,schedule_id,class_id,class_title,date,enrolled_count,unit_price,gross_amount,commission_rate,net_amount,status) VALUES ('ce1','coach1','s-past-1','cl1','測試班','2026-12-01',1,100,100,0.8,80,'paid')",
).run();

const d = buildMonthlyBreakdown(db, "coach1", "2026-12");
console.log("\n🧪 三桶");
ok(d.total_earned === 160, "已出席應得 = HK$160", d.total_earned);
ok(d.paid_payout === 80, "已結算 = HK$80", d.paid_payout);
ok(d.pending_payout === 80, "待結算 = HK$80", d.pending_payout);
ok(Math.round((d.paid_payout + d.pending_payout) * 100) === Math.round(d.total_earned * 100), "已結算＋待結算＝總已賺（對賬）", {
  paid: d.paid_payout,
  pending: d.pending_payout,
  total: d.total_earned,
});
ok(d.upcoming_estimate === 80, "未上堂預計 = HK$80（只計已付款）", d.upcoming_estimate);
ok(d.upcoming_students === 1, "未上堂 1 人次", d.upcoming_students);
ok(d.upcoming_sessions === 1, "未上堂 1 堂", d.upcoming_sessions);
ok(d.total_earned === 160, "未上堂預計冇混入 total_earned", d.total_earned);
ok(d.upcoming_estimate > 0 && d.paid_payout + d.pending_payout + d.upcoming_estimate === 240, "三桶合計 = 已賺＋未上堂");
db.close();
console.log(`\n${bad === 0 ? "✅" : "❌"} 收入三桶：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);

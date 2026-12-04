#!/usr/bin/env node
/* P1-1 Commit 1：共用改期 service + guest reschedule API（單元） */
const path = require("path");
const Database = require(path.join(__dirname, "..", "node_modules", "better-sqlite3"));
const { rescheduleBooking } = require("../src/services/booking-reschedule");

function makeDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE class_schedules (
      id TEXT PRIMARY KEY, class_id TEXT, start_time TEXT, end_time TEXT,
      status TEXT DEFAULT 'available', enrolled_count INTEGER DEFAULT 0, max_participants INTEGER DEFAULT 8
    );
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY, user_id TEXT, class_id TEXT, schedule_id TEXT,
      status TEXT, group_size INTEGER DEFAULT 1
    );
  `);
  return db;
}
const future = (d) => new Date(Date.now() + d * 864e5).toISOString().slice(0, 19).replace("T", " ");
let pass = 0, fail = 0;
const ok = (n, c, extra) => { if (c) pass++; else { fail++; console.log("❌ " + n, extra || ""); } };

function seed({ seats = 1, status = "confirmed", userId = "u1", oldDays = 3 } = {}) {
  const db = makeDb();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,enrolled_count,max_participants) VALUES ('s1','c1',?,?,8)").run(future(oldDays), seats);
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,enrolled_count,max_participants) VALUES ('s2','c1',?,0,8)").run(future(5));
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,enrolled_count,max_participants) VALUES ('s3','c2',?,0,8)").run(future(5));
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,enrolled_count,max_participants) VALUES ('s4','c1',?,0,8)").run(future(-1));
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,status,enrolled_count,max_participants) VALUES ('s5','c1',?,'cancelled',0,8)").run(future(5));
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,enrolled_count,max_participants) VALUES ('s6','c1',?,8,8)").run(future(5));
  db.prepare("INSERT INTO bookings (id,user_id,class_id,schedule_id,status,group_size) VALUES ('b1',?,'c1','s1',?,?)").run(userId, status, seats);
  return db;
}
const run = (db, o = {}) => rescheduleBooking(Object.assign({ db, bookingId: "b1", newSessionId: "s2", userId: "u1", auditFn: () => {} }, o));

console.log("\n🧪 改期 service");
{
  const db = seed(); const audit = [];
  const r = run(db, { auditFn: (x) => audit.push(x) });
  ok("成功 200", r.status === 200, JSON.stringify(r.body));
  ok("booking 轉 s2", db.prepare("SELECT schedule_id FROM bookings WHERE id='b1'").get().schedule_id === "s2");
  ok("舊班 1→0", db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s1'").get().n === 0);
  ok("新班 0→1", db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s2'").get().n === 1);
  ok("audit booking.rescheduled", audit[0] && audit[0].actionType === "booking.rescheduled");
}
{
  const db = seed({ seats: 2 });
  const r = run(db);
  ok("多人 200", r.status === 200);
  ok("多人舊班減 2", db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s1'").get().n === 0);
  ok("多人新班加 2", db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s2'").get().n === 2);
}
ok("<24h 拒絕", run(seed({ oldDays: 0.5 })).body.code === "RESCHEDULE_WINDOW_CLOSED");
ok("別人的 booking 403", run(seed(), { userId: "u2" }).status === 403);
ok("非 confirmed 拒絕", run(seed({ status: "pending_payment" })).body.code === "NOT_CONFIRMED");
ok("同一時段拒絕", run(seed(), { newSessionId: "s1" }).body.code === "SAME_SCHEDULE");
ok("不同課程拒絕", run(seed(), { newSessionId: "s3" }).body.code === "TARGET_CLASS_MISMATCH");
ok("已開始時段拒絕", run(seed(), { newSessionId: "s4" }).body.code === "TARGET_STARTED");
ok("已取消時段拒絕", run(seed(), { newSessionId: "s5" }).body.code === "TARGET_CANCELLED");
ok("滿額拒絕", run(seed(), { newSessionId: "s6" }).body.code === "TARGET_FULL");
ok("不存在的時段 404", run(seed(), { newSessionId: "nope" }).status === 404);
ok("不存在的 booking 404", run(seed(), { bookingId: "nope" }).status === 404);
{
  const db = seed();
  db.prepare("INSERT INTO bookings (id,user_id,class_id,schedule_id,status,group_size) VALUES ('b2','u1','c1','s2','confirmed',1)").run();
  ok("重複目標拒絕", run(db).body.code === "DUPLICATE_TARGET");
}
{
  const db = seed(); const r1 = run(db); const r2 = run(db);
  ok("第二次同 booking 失敗", r1.status === 200 && r2.status !== 200);
}
{
  // 容量競賽：兩個 booking 爭一個位
  const db = seed();
  db.prepare("INSERT INTO bookings (id,user_id,class_id,schedule_id,status,group_size) VALUES ('b2','u2','c1','s1','confirmed',1)").run();
  db.prepare("UPDATE class_schedules SET enrolled_count=0, max_participants=1 WHERE id='s2'").run();
  const a = run(db, { bookingId: "b1", userId: "u1" });
  const b = run(db, { bookingId: "b2", userId: "u2" });
  ok("容量競賽只有一個成功", a.status === 200 && b.status === 409 && b.body.code === "TARGET_FULL");
}

// 靜態：路由共用同一 service
const fs = require("fs");
const student = fs.readFileSync(path.join(__dirname, "../src/routes/student-bookings.js"), "utf8");
const guest = fs.readFileSync(path.join(__dirname, "../src/routes/guest.js"), "utf8");
ok("student 用 shared service", /require\("\.\.\/services\/booking-reschedule"\)/.test(student) && !/enrolled_count.*\+/.test(student));
ok("guest 有 reschedule endpoint", /router\.post\("\/reschedule"/.test(guest));
ok("guest 用 sessionUser", /router\.post\("\/reschedule"[\s\S]{0,500}sessionUser\(db, token\)/.test(guest));
ok("guest 用 shared service", /actorType: "guest"/.test(guest));

console.log(`\n${fail === 0 ? "✅" : "❌"} P1-1 API：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

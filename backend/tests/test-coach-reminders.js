/** ZenPass — #6 教練課前提醒 tests（2026-12-06） */
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "test-secret";
const tmp = path.join(os.tmpdir(), "zenpass-coach-remind-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => {
  if (c) console.log("  ✅ " + m);
  else {
    console.log("  ❌ " + m);
    fail++;
  }
};

const NOW = new Date("2026-12-10T02:00:00.000Z"); // 10:00 HKT
const iso = (ms) => new Date(NOW.getTime() + ms).toISOString();
const H = 3600 * 1000;
const M = 60 * 1000;

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, status TEXT DEFAULT 'active',
    user_id TEXT, owner_id TEXT, commission_rate REAL DEFAULT 0.2, created_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', is_coach INTEGER DEFAULT 0, email_verified INTEGER DEFAULT 1,
    credits INTEGER DEFAULT 0, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
  `);
  const iu = pre.prepare(
    "INSERT INTO users (id,name,email,role,is_coach) VALUES (?,?,?,?,?)",
  );
  iu.run("u1", "教練甲", "u1@x.com", "coach", 1);
  iu.run("u2", "代課乙", "u2@x.com", "coach", 1);
  iu.run("stu1", "學生丙", "s1@x.com", "user", 0);
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();
  const db = new Database(tmp);

  console.log("🧪 #6 教練課前提醒 tests");

  // ===== schema =====
  const tbls = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table'")
    .all()
    .map((r) => r.name);
  ok(tbls.includes("coach_class_reminders"), "有 coach_class_reminders 表");
  ok(tbls.includes("coach_reminder_prefs"), "有 coach_reminder_prefs 表");
  const uniq = db
    .prepare("PRAGMA index_list(coach_class_reminders)")
    .all()
    .some((i) => Number(i.unique) === 1);
  ok(uniq, "coach_class_reminders 有 UNIQUE 索引（去重）");

  // ===== fixtures =====
  const ic = db.prepare(
    `INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,status,venue_name,is_demo)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  );
  ic.run("c1", "u1", "芬蘭木柱", "molkky", 60, 150, 15, "active", "場地A", 0);
  ic.run("c2", "u1", "空班", "molkky", 60, 150, 15, "active", "場地A", 0);
  ic.run("c3", "u1", "取消班", "molkky", 60, 150, 15, "active", "場地A", 0);
  ic.run("c4", "u1", "示範班", "molkky", 60, 150, 15, "active", "場地A", 1);
  ic.run("c5", "u1", "代課班", "molkky", 60, 150, 15, "active", "場地B", 0);
  ic.run("c6", "u1", "重試班", "molkky", 60, 150, 15, "active", "場地C", 0);
  ic.run("c7", "u1", "改期班", "molkky", 60, 150, 15, "active", "場地C", 0);

  const is = db.prepare(
    `INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,coach_override_id)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  is.run("s1", "c1", iso(24 * H), iso(25 * H), 20, 3, "available", null);
  is.run("s2", "c2", iso(24 * H), iso(25 * H), 20, 0, "available", null);
  is.run("s3", "c3", iso(24 * H), iso(25 * H), 20, 1, "cancelled", null);
  is.run("s4", "c4", iso(24 * H), iso(25 * H), 20, 1, "available", null);
  is.run("s5", "c5", iso(24 * H), iso(25 * H), 20, 1, "available", "u2");
  is.run("s6", "c1", iso(90 * M), iso(150 * M), 20, 1, "available", null);
  is.run("s7", "c1", iso(100 * M), iso(160 * M), 20, 2, "available", null);
  is.run("s8", "c1", iso(3 * H), iso(4 * H), 20, 1, "available", null);
  is.run("s9", "c6", iso(110 * M), iso(170 * M), 20, 1, "available", null);
  is.run("s10", "c7", iso(115 * M), iso(175 * M), 20, 1, "available", null);

  const ib = db.prepare(
    `INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,group_size)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  ib.run("b1", "ZP-1", "stu1", "s1", "c1", "confirmed", "paid", 300, 2);
  ib.run("b2", "ZP-2", "stu1", "s1", "c1", "confirmed", "paid", 150, 1); // s1 共 3 位
  ib.run("b3", "ZP-3", "stu1", "s3", "c3", "confirmed", "paid", 150, 1);
  ib.run("b4", "ZP-4", "stu1", "s4", "c4", "confirmed", "paid", 150, 1);
  ib.run("b5", "ZP-5", "stu1", "s5", "c5", "confirmed", "paid", 150, 1);
  ib.run("b6", "ZP-6", "stu1", "s6", "c1", "attended", "paid", 150, 1);
  ib.run("b7", "ZP-7", "stu1", "s7", "c1", "confirmed", "paid", 300, 2);
  ib.run("b8", "ZP-8", "stu1", "s8", "c1", "confirmed", "paid", 150, 1);
  ib.run("b9", "ZP-9", "stu1", "s9", "c6", "confirmed", "paid", 150, 1);
  ib.run("b10", "ZP-10", "stu1", "s10", "c7", "confirmed", "paid", 150, 1);

  const { sendCoachReminders } = require("../src/scripts/booking-reminder");

  // ===== 1d =====
  const r1 = await sendCoachReminders({ now: NOW, db });
  ok(r1.byKind["1d"].sent === 2, `1d 發 2 班（got ${r1.byKind["1d"].sent}）`);
  ok(r1.byKind["1h"].sent === 4, `1h 首次發 4 班（got ${r1.byKind["1h"].sent}）`);

  const row1 = db
    .prepare(
      "SELECT * FROM coach_class_reminders WHERE schedule_id='s1' AND coach_id='u1' AND kind='1d'",
    )
    .get();
  ok(row1 && row1.status === "sent", "s1 1d 標記 sent");
  ok(row1 && Number(row1.booking_count) === 3, "booking_count = 3（group_size 加總）");

  const n1 = db
    .prepare(
      "SELECT * FROM notifications WHERE user_id='u1' AND type='coach.reminder_1d'",
    )
    .all();
  ok(n1.length === 1, `教練收到 1 個 1d 站內通知（got ${n1.length}）`);
  ok(
    n1[0] && String(n1[0].data || "").includes("/coach-attendance.html?schedule=s1"),
    "通知連結去點名頁",
  );

  const r2 = await sendCoachReminders({ now: NOW, db });
  ok(r2.byKind["1d"].sent === 0, `1d 重跑唔重複（got ${r2.byKind["1d"].sent}）`);
  ok(r2.byKind["1h"].sent === 0, `1h 重跑唔重複（got ${r2.byKind["1h"].sent}）`);

  // ===== 過濾：0 學生／取消／demo =====
  const allRows = db.prepare("SELECT schedule_id, coach_id, kind FROM coach_class_reminders").all();
  ok(!allRows.some((r) => r.schedule_id === "s2"), "0 學生班次唔發");
  ok(!allRows.some((r) => r.schedule_id === "s3"), "取消班次唔發");
  ok(!allRows.some((r) => r.schedule_id === "s4"), "示範班唔發");

  // ===== override =====
  const row5 = db
    .prepare(
      "SELECT * FROM coach_class_reminders WHERE schedule_id='s5' AND kind='1d'",
    )
    .get();
  ok(row5 && row5.coach_id === "u2", "代課班發畀 override 教練（u2）");
  const n2 = db
    .prepare("SELECT * FROM notifications WHERE type='coach.reminder_1d' AND user_id='u2'")
    .all();
  ok(n2.length === 1, "override 教練收到通知");
  const nOrig = db
    .prepare(
      "SELECT * FROM notifications WHERE type='coach.reminder_1d' AND user_id='u1' AND data LIKE '%s5%'",
    )
    .all();
  ok(nOrig.length === 0, "原教練唔會收到代課班提醒");

  // ===== 1h 審計 =====
  const skipped1d = db
    .prepare(
      "SELECT COUNT(*) AS n FROM coach_class_reminders WHERE kind='1d' AND status='skipped'",
    )
    .get().n;
  ok(skipped1d === 4, `1h 時補記 1d skipped 審計（got ${skipped1d}）`);
  ok(
    !db.prepare("SELECT 1 FROM coach_class_reminders WHERE schedule_id='s8'").get(),
    "窗口外（3 小時）唔發",
  );
  // ===== opt-out Push：站內照有，channels 記 opt_out =====
  db.prepare(
    "INSERT INTO coach_reminder_prefs (coach_id,push_enabled) VALUES ('u1',0) ON CONFLICT(coach_id) DO UPDATE SET push_enabled=0",
  ).run();
  const before = db
    .prepare("SELECT COUNT(*) AS n FROM notifications WHERE type='coach.reminder_1h' AND user_id='u1'")
    .get().n;
  // s9 已在 1h 發過；用新 schedule s11 測 opt-out
  is.run("s11", "c6", iso(105 * M), iso(165 * M), 20, 1, "available", null);
  ib.run("b11", "ZP-11", "stu1", "s11", "c6", "confirmed", "paid", 150, 1);
  await sendCoachReminders({ now: NOW, db });
  const row11 = db
    .prepare("SELECT * FROM coach_class_reminders WHERE schedule_id='s11' AND kind='1h'")
    .get();
  ok(row11 && row11.status === "sent", "opt-out 仍發站內（status sent）");
  ok(
    row11 && String(row11.channels || "").includes("opt_out"),
    "opt-out 記錄 channels.push=opt_out",
  );
  const after = db
    .prepare("SELECT COUNT(*) AS n FROM notifications WHERE type='coach.reminder_1h' AND user_id='u1'")
    .get().n;
  ok(after === before + 1, "opt-out 仍有站內通知");
  db.prepare("UPDATE coach_reminder_prefs SET push_enabled=1 WHERE coach_id='u1'").run();

  // ===== kill switch（1d）=====
  db.prepare(
    "INSERT OR REPLACE INTO platform_settings (key,value) VALUES ('coach.reminder_1d_enabled','0')",
  ).run();
  const r5 = await sendCoachReminders({ now: NOW, db });
  ok(r5.byKind["1d"].disabled === true, "1d kill switch 可停用");
  db.prepare(
    "UPDATE platform_settings SET value='1' WHERE key='coach.reminder_1d_enabled'",
  ).run();

  // ===== 改期 >30 分鐘 → 未發成功嘅提醒可以重新發 =====
  is.run("s12", "c6", iso(90 * M), iso(150 * M), 20, 1, "available", null);
  ib.run("b12", "ZP-12", "stu1", "s12", "c6", "confirmed", "paid", 150, 1);
  db.prepare(
    `INSERT INTO coach_class_reminders
       (id,schedule_id,coach_id,kind,scheduled_for,status,attempts,booking_count,last_error,claimed_at,created_at)
     VALUES ('cr-s12','s12','u1','1h',?,'failed',1,1,'network',?,?)`,
  ).run(iso(150 * M), NOW.toISOString(), NOW.toISOString());
  const n12Before = db
    .prepare(
      "SELECT COUNT(*) AS n FROM notifications WHERE type='coach.reminder_1h' AND data LIKE '%s12%'",
    )
    .get().n;
  await sendCoachReminders({ now: NOW, db });
  const n12After = db
    .prepare(
      "SELECT COUNT(*) AS n FROM notifications WHERE type='coach.reminder_1h' AND data LIKE '%s12%'",
    )
    .get().n;
  const row12 = db
    .prepare("SELECT * FROM coach_class_reminders WHERE schedule_id='s12' AND kind='1h'")
    .get();
  ok(n12After === n12Before + 1, "改期 >30 分鐘會重新提醒（未發成功）");
  ok(row12 && row12.status === "sent", "改期重發後標記 sent");

  // ===== 學生提醒回歸（用真實 now 的獨立班次）=====
  db.prepare(
    "INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('sStu1','c1',datetime('now','+24 hours'),datetime('now','+25 hours'),20,1,'available')",
  ).run();
  db.prepare(
    "INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount) VALUES ('bStu1','ZP-S1','stu1','sStu1','c1','confirmed','paid',150)",
  ).run();
  const { sendDayBeforeReminders } = require("../src/scripts/booking-reminder");
  const sd = sendDayBeforeReminders();
  ok(sd.sent === 1, `學生 1d 提醒維持正常（got ${sd.sent}）`);

  db.close();
  console.log(fail === 0 ? "\n✅ 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

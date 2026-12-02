/**
 * 📊 每日營運摘要 tests — 2026-12-03
 */
process.env.JWT_SECRET = "digest…mnop";
const path = require("path");
const os = require("os");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-digest-" + Date.now() + ".db");

require("../src/config/init-db")();
require("../src/config/update-db")();
const { getDb } = require("../src/services/database");
const db = getDb();
const { runDailyDigest } = require("../src/services/daily-digest");

let pass = 0;
let bad = 0;
const ok = (c, m, x) => {
  if (c) {
    pass++;
    console.log("  ✅ " + m);
  } else {
    bad++;
    console.log("  ❌ " + m, x == null ? "" : String(x).slice(0, 140));
  }
};

const today = db.prepare("SELECT date('now','+8 hours') d").get().d;

// 播種：今日資料
db.prepare("INSERT INTO users (id,name,email,role) VALUES ('d1','甲','d1@x.com','user')").run();
db.prepare("INSERT INTO users (id,name,email,role,is_coach) VALUES ('coach1','教練','coach1@x.com','coach',1)").run();
try {
  db.exec("ALTER TABLE classes ADD COLUMN min_participants INTEGER DEFAULT 1");
} catch (e) {
  /* 已存在 */
}
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,status,min_participants) VALUES ('c1','coach1','測試班','伸展',60,10,100,'active',8)").run();
db.prepare(
  "INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s1','c1',datetime('now'),datetime('now','+1 hour'),10,3,'available')",
).run();
db.prepare(
  "INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at,checked_in_at) VALUES ('b1','d1','s1','c1','credits','paid',100,'attended',datetime('now'),datetime('now'))",
).run();
db.prepare(
  "INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at) VALUES ('b2','d1','s1','c1','single','pending',100,'pending_payment',datetime('now'))",
).run();
db.prepare(
  "INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at,fps_reference) VALUES ('b3','d1','s1','c1','single','pending',100,'pending_payment',datetime('now'),'FPS123')",
).run();

(async () => {
  console.log("🧪 1. 基本結構");
  const d = runDailyDigest(db, { date: today });
  ok(d.date === today, "日期正確");
  ok(typeof d.business.bookings === "number", "有預約數");
  ok(Array.isArray(d.alerts), "有 alerts");

  console.log("\n🧪 2. 生意數字");
  ok(d.business.bookings === 1, "今日已付款 1 筆", d.business.bookings);
  ok(d.business.booked_amount === 100, "金額 100", d.business.booked_amount);
  ok(d.business.by_payment_type.some((x) => x.payment_type === "credits"), "有付款方式分類");
  ok(d.business.revenue_by_method.some((x) => x.payment_method), "有渠道分類");

  console.log("\n🧪 3. 班次／出席");
  ok(d.sessions.count === 1, "今日 1 班", d.sessions.count);
  ok(d.sessions.fill_rate === 30, "滿座率 30%", d.sessions.fill_rate);
  ok(d.attendance.attended === 1, "出席 1", d.attendance.attended);

  console.log("\n🧪 4. 待辦／風險");
  ok(d.todo.pending_payment.count === 2, "未付款 2 筆", d.todo.pending_payment.count);
  ok(d.todo.payment_review === 1, "待核實 1 筆（有 FPS ref）", d.todo.payment_review);
  ok(d.alerts.some((a) => /待核實/.test(a.text)), "有『待核實』提示");
  ok(d.alerts.some((a) => /未夠人成團/.test(a.text)), "有低成團提示");

  console.log("\n🧪 5. 空資料庫都要正常");
  const db2path = path.join(os.tmpdir(), "zenpass-digest-empty-" + Date.now() + ".db");
  process.env.DB_PATH = db2path;
  delete require.cache[require.resolve("../src/services/database")];
  require("../src/config/init-db")();
  const { getDb: g2 } = require("../src/services/database");
  const { runDailyDigest: rd2 } = require("../src/services/daily-digest");
  const d2 = rd2(g2(), { date: "2026-12-03" });
  ok(d2.business.bookings === 0, "空庫 bookings 0");
  ok(d2.exceptions && typeof d2.exceptions.block === "number", "空庫都有 exceptions");

  console.log("\n🧪 6. 路由 + 接線");
  const adminSrc = fs.readFileSync(path.join(__dirname, "../src/routes/admin.js"), "utf8");
  ok(/router\.get\("\/daily-digest", digestOrLocal/.test(adminSrc), "有 /daily-digest 路由");
  ok(/ip === "127\.0\.0\.1"/.test(adminSrc), "本機可直接讀（cron 用）");
  ok(/requireAdmin\(req, res, next\)/.test(adminSrc.split("function digestOrLocal")[1] || ""), "外部要 admin");

  console.log("\n──────────────────────────────");
  console.log((bad ? "❌" : "🎉") + ` 每日營運摘要：${pass} 通過，${bad} 失敗`);
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error("測試崩潰:", e);
  process.exit(1);
});

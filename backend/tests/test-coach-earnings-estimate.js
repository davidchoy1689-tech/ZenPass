#!/usr/bin/env node
/**
 * test-coach-earnings-estimate.js — 教練收入預估 vs 實際出糧公式一致性
 *
 * 背景：日曆「收入模式」原本前端口徑 booked × 列表價 × 0.8，會高估（優惠碼、同行折扣、
 *       no-show 20%、現場現金不計）。改為由 backend services/coach-estimate.js 用同一條公式計。
 *
 * 驗證：
 *  1) 全價 2 席 → 80%
 *  2) 有優惠（實付較低）→ 用實付金額，唔用列表價
 *  3) 公域 no-show → 20%
 *  4) 私域（本人 affiliation）no-show → 100%
 *  5) 現場現金 walk-in → 不計
 *  6) 逐席 floor（分計算），唔會四捨五入多俾
 *  7) /coach/sessions 同 /coach/schedule 兩個 API 都有 est_net
 */
const path = require("path");
const Database = require("better-sqlite3");
const { estimateForSchedules } = require("../src/services/coach-estimate");

let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

function makeDb() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, role TEXT, is_coach INTEGER, commission_rate REAL);
    CREATE TABLE classes (id TEXT PRIMARY KEY, title TEXT, price_hkd REAL);
    CREATE TABLE class_schedules (id TEXT PRIMARY KEY, class_id TEXT, coach_override_id TEXT);
    CREATE TABLE bookings (id TEXT PRIMARY KEY, schedule_id TEXT, user_id TEXT, status TEXT, amount REAL,
                           is_walkin INTEGER DEFAULT 0, payment_method TEXT);
    CREATE TABLE student_coach_affiliations (student_user_id TEXT PRIMARY KEY, origin_coach_id TEXT, status TEXT);
    CREATE TABLE platform_settings (key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO platform_settings (key, value) VALUES ('coach_commission_rate','0.8');
    INSERT INTO users (id, role, is_coach, commission_rate) VALUES ('coach1','coach',1,0.8);
    INSERT INTO classes (id, title, price_hkd) VALUES ('c1','芬蘭木柱',140);
    INSERT INTO class_schedules (id, class_id) VALUES ('s1','c1'), ('s2','c1'), ('s3','c1');
    INSERT INTO student_coach_affiliations VALUES ('own1','coach1','active');
    INSERT INTO student_coach_affiliations VALUES ('own2','coachX','active');
  `);
  return db;
}

console.log("\n🧪 1. 全價 2 席 = 80%");
{
  const db = makeDb();
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount) VALUES
    ('b1','s1','u1','confirmed',140), ('b2','s1','u2','attended',140);`);
  const r = estimateForSchedules(db, ["s1"], "coach1")["s1"];
  ok(r.seats === 2, "計 2 席", r);
  ok(r.est_gross === 280, "總額 HK$280", r.est_gross);
  ok(r.est_net === 224, "教練 HK$224（280×80%）", r.est_net);
  ok(r.est_gross_cents === 28000 && r.est_net_cents === 22400, "整數分計", r);
  db.close();
}

console.log("\n🧪 2. 有優惠：用實付金額");
{
  const db = makeDb();
  // 列表 $140，但用優惠碼實付 $70；另一席全價
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount) VALUES
    ('b1','s2','u1','confirmed',70), ('b2','s2','u2','confirmed',140);`);
  const r = estimateForSchedules(db, ["s2"], "coach1")["s2"];
  ok(r.est_gross === 210, "總額用實付 HK$210（唔係 280）", r.est_gross);
  ok(r.est_net === 168, "教練 HK$168（50 + 112）", r.est_net);
  db.close();
}

console.log("\n🧪 3–5. no-show／私域／現場現金");
{
  const db = makeDb();
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount) VALUES
    ('b1','s3','u1','attended',140),
    ('b2','s3','u2','no_show',140),
    ('b3','s3','own1','no_show',140),
    ('b4','s3','own2','no_show',140);`);
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount,is_walkin,payment_method)
           VALUES ('b5','s3','u5','attended',140,1,'walkin_cash');`);
  const r = estimateForSchedules(db, ["s3"], "coach1")["s3"];
  // 正常 112 + 公域 no-show 28 + 私域(本人) no-show 140 + own2（其他教練私域）80% 112；walk-in 不計
  ok(r.seats === 4, "現場現金 walk-in 唔計（4 席）", r.seats);
  ok(r.est_net === 112 + 28 + 140 + 112, "合計 392（112+28+140+112）", r.est_net);
  ok(r.est_net_cents === 39200, "分計算 39200", r.est_net_cents);
  db.close();
}

console.log("\n🧪 6. 逐席 floor，唔會多俾");
{
  const db = makeDb();
  // 每席 95（85 折）→ 95 × 0.8 = 76 整數；用 33.33 測 floor
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount) VALUES
    ('b1','s1','u1','confirmed',33.33), ('b2','s1','u2','confirmed',33.33);`);
  const r = estimateForSchedules(db, ["s1"], "coach1")["s1"];
  ok(r.est_gross_cents === 6666, "總額 6666 分", r.est_gross_cents);
  ok(r.est_net_cents === 2666 + 2666, "逐席 floor：2666+2666（唔係 5332.8→5333）", r.est_net_cents);
  db.close();
}

console.log("\n🧪 6b. 佣金率以 platform_settings 為準（唔用舊 users.commission_rate 0.75）");
{
  const db = makeDb();
  db.prepare("UPDATE users SET commission_rate = 0.75 WHERE id='coach1'").run();
  db.prepare("UPDATE platform_settings SET value='0.85' WHERE key='coach_commission_rate'").run();
  db.exec(`INSERT INTO bookings (id,schedule_id,user_id,status,amount) VALUES ('b1','s1','u1','confirmed',100);`);
  const r = estimateForSchedules(db, ["s1"], "coach1")["s1"];
  ok(r.est_net === 85, "平台設 85% → 教練 $85（唔係 75）", r.est_net);
  db.prepare("DELETE FROM platform_settings").run();
  const r2 = estimateForSchedules(db, ["s1"], "coach1")["s1"];
  ok(r2.est_net === 75, "無平台設定 → 回落 users.commission_rate 75%", r2.est_net);
  db.close();
}

console.log("\n🧪 7. 無 booking / 無 id 安全");
{
  const db = makeDb();
  const r = estimateForSchedules(db, ["s1"], "coach1");
  ok(r["s1"] === undefined, "冇 booking 嘅 schedule 唔會出現（前端當 0）");
  ok(Object.keys(estimateForSchedules(db, [], "coach1")).length === 0, "空陣列回空");
  db.close();
}

console.log("\n🧪 8. API 都有 est_net");
{
  const fs = require("fs");
  const coachSrc = fs.readFileSync(path.join(__dirname, "../src/routes/coach.js"), "utf8");
  const schedSrc = fs.readFileSync(path.join(__dirname, "../src/routes/coach-schedule.js"), "utf8");
  const dash = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-dashboard.html"), "utf8");
  const sched = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-schedule.html"), "utf8");
  ok(/estimateForSchedules\(db, rows\.map\(\(r\) => r\.id\), req\.user\.id\)/.test(coachSrc), "/coach/sessions 用同一公式");
  ok(/est_net: \(_est\[String\(r\.id\)\] && _est\[String\(r\.id\)\]\.est_net\) \|\| 0/.test(coachSrc), "/coach/sessions 回傳 est_net");
  ok(/est_net: \(_est\[String\(r\.id\)\] && _est\[String\(r\.id\)\]\.est_net\) \|\| 0/.test(schedSrc), "/coach/schedule 回傳 est_net");
  ok(/amount: \(x\.est_net != null\)/.test(dash) && /amount: \(x\.est_net != null\)/.test(sched), "前端優先用 est_net");
  const earnSrc = fs.readFileSync(path.join(__dirname, "../src/routes/coach-earnings.js"), "utf8");
  ok(/SELECT value FROM platform_settings WHERE key = 'coach_commission_rate'/.test(earnSrc), "實際結算改用 platform_settings 佣金率");
  ok(/let baseRate = 0\.8;/.test(earnSrc) && /enrolled, gross, net, baseRate/.test(earnSrc), "寫入 coach_earnings 嘅 commission_rate 用同一 baseRate");
  ok(/IN \('primary','class_teaching'\)/.test(earnSrc), "舊 earning_type='class_teaching' 都會配對（唔會重複出糧）");
}

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed\n`);
process.exit(bad === 0 ? 0 : 1);

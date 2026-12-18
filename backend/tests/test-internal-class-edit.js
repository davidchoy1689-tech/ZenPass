#!/usr/bin/env node
/** 內部班編輯：每個班別／時段事項可改，唔會因此開放預約。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-edit-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const { getDb } = require("../src/services/database");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
require("../src/services/class-seats").ensureSeatSchema(db);

function addUser(id, name, phone, coach = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, coach ? "coach" : "user", coach, coach ? 1 : 0);
}
addUser("coachA", "蔡教練", "60006001", 1);
addUser("coachB", "黃教練", "60006002", 1);
addUser("stuP", "平台生", "60006003");

const tokenA = jwt.sign({ id: "coachA", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenB = jwt.sign({ id: "coachB", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const app = express();
app.use(express.json());
app.use("/api/classes", require("../src/routes/classes"));
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenA) => fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  const created = await send("POST", "/api/coach/classes", {
    title: "內部編輯班",
    category: "身心伸展",
    sport_slug: "stretch",
    duration: 60,
    max_participants: 8,
    min_participants: 2,
    price_hkd: 140,
    total_sessions: 4,
    description: "原本簡介",
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(72), end_time: fmt(73) }],
  });
  ok(created.status === 201 && created.body.data.booking_open === 0, "建立內部班", created.body);
  const classId = created.body.data.id;
  const sid = db.prepare("SELECT id, start_time, end_time, booking_open FROM class_schedules WHERE class_id=?").get(classId);

  console.log("🧪 擁有權同編輯唔會開班");
  const other = await send("PUT", "/api/classes/" + classId, { title: "偷改" }, tokenB);
  ok(other.status === 403, "其他教練唔可以改", other.body);
  const edited = await send("PUT", "/api/classes/" + classId, {
    title: "肩頸進階",
    sport_slug: "molkky",
    category: "新興運動",
    duration: 90,
    max_participants: 10,
    min_participants: 3,
    price_hkd: 180,
    total_sessions: 8,
    description: "改完嘅簡介",
    venue_name: "灣仔體育館",
    venue_address: "灣仔",
    booking_open: 1,
    status: "inactive",
  });
  ok(edited.status === 200, "班主可以改全部班別事項", edited.body);
  const row = db.prepare("SELECT * FROM classes WHERE id=?").get(classId);
  ok(row.title === "肩頸進階" && row.sport_slug === "molkky" && row.category === "新興運動", "名稱、項目、類別已改");
  ok(Number(row.duration) === 90 && Number(row.max_participants) === 10 && Number(row.min_participants) === 3, "時長、人數、最低成團已改");
  ok(Number(row.price_hkd) === 180 && Number(row.credits_cost) === 18, "價錢改咗，credits 跟新價錢", { price: row.price_hkd, credits: row.credits_cost });
  ok(Number(row.total_sessions) === 8 && row.description === "改完嘅簡介", "堂數同簡介已改");
  ok(row.venue_name === "灣仔體育館" && String(row.venue_address || "").includes("灣仔"), "場地已改", { venue: row.venue_name, addr: row.venue_address });
  ok(Number(row.booking_open) === 0 && row.status === "active", "編輯冇開放預約，亦冇下架");
  const sched = db.prepare("SELECT end_time, booking_open, max_participants FROM class_schedules WHERE id=?").get(sid.id);
  const startMs = new Date(sid.start_time).getTime();
  const endMs = new Date(sched.end_time).getTime();
  ok(Math.round((endMs - startMs) / 60000) === 90, "未開始的堂完結時間跟新時長", { minutes: (endMs - startMs) / 60000 });
  ok(Number(sched.booking_open) === 0, "改時長冇把時段開放");

  console.log("🧪 改價唔改已付款預約");
  db.prepare(`INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,payment_type,payment_status,status,amount,group_size,created_at)
    VALUES ('bk-paid','ZP-PAID','stuP',?,?,'single','paid','confirmed',140,1,datetime('now'))`).run(sid.id, classId);
  const priced = await send("PUT", "/api/classes/" + classId, { price_hkd: 200 });
  ok(priced.status === 200 && Number(priced.body.class.booking_open) === 0, "再改價仍然內部", priced.body.class);
  const paid = db.prepare("SELECT amount, payment_status FROM bookings WHERE id='bk-paid'").get();
  ok(Number(paid.amount) === 140 && paid.payment_status === "paid", "已付款金額冇被改寫", paid);
  ok(Number(db.prepare("SELECT credits_cost FROM classes WHERE id=?").get(classId).credits_cost) === 20, "之後的 credits 跟 HK$200");

  console.log("🧪 名額唔可以低過已佔席位");
  db.prepare("UPDATE class_schedules SET own_reserved=6 WHERE id=?").run(sid.id);
  const tooSmall = await send("PUT", "/api/classes/" + classId, { max_participants: 4 });
  ok(tooSmall.status === 409 && tooSmall.body.code === "BELOW_OCCUPIED", "班別人數上限低過已佔位被拒", tooSmall.body);
  ok(Number(db.prepare("SELECT max_participants, booking_open FROM classes WHERE id=?").get(classId).max_participants) === 10, "拒絕後人數上限維持原值");
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(classId).booking_open) === 0, "拒絕改名額都唔會開班");
  const sessCap = await send("PATCH", "/api/coach/schedules/" + sid.id, { max_participants: 3 });
  ok(sessCap.status === 409 && sessCap.body.code === "BELOW_OCCUPIED", "時段名額低過已佔位被拒", sessCap.body);
  ok(Number(db.prepare("SELECT booking_open FROM class_schedules WHERE id=?").get(sid.id).booking_open) === 0, "拒絕改時段名額唔會開放");

  console.log("🧪 改期跟現有規則，而且維持內部");
  const pastId = "sch-past-edit";
  const pastStart = new Date(Date.now() - 5 * 3600000).toISOString();
  const pastEnd = new Date(Date.now() - 4 * 3600000).toISOString();
  db.prepare(`INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,own_reserved,platform_listing)
    VALUES (?,?,?,?,8,0,'available',0,0,0)`).run(pastId, classId, pastStart, pastEnd);
  const longer = await send("PUT", "/api/classes/" + classId, { duration: 75 });
  ok(longer.status === 200 && Number(longer.body.class.booking_open) === 0, "再改時長仍然內部");
  const future = db.prepare("SELECT start_time, end_time FROM class_schedules WHERE id=?").get(sid.id);
  ok(Math.round((new Date(future.end_time) - new Date(future.start_time)) / 60000) === 75, "未開始的堂改成 75 分鐘");
  const past = db.prepare("SELECT end_time, booking_open FROM class_schedules WHERE id=?").get(pastId);
  ok(past.end_time === pastEnd && Number(past.booking_open) === 0, "已開始的堂唔改完結時間，亦唔開放", past);

  const moved = new Date(Date.now() + 120 * 3600000);
  const y = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit" }).format(moved);
  const renamed = await send("PATCH", "/api/coach/schedules/" + sid.id, { title: "第一堂肩頸", max_participants: 8 });
  ok(renamed.status === 200, "可改時段名稱同名額（名額仍高過已佔位）", renamed.body);
  const resched = await send("POST", "/api/coach/sessions/" + sid.id + "/reschedule", { date: y, start_time: "19:30", scope: "one" });
  ok(resched.status === 200, "改期成功", resched.body);
  const after = db.prepare("SELECT title, booking_open, platform_listing, start_time FROM class_schedules WHERE id=?").get(sid.id);
  ok(after.title === "第一堂肩頸" && Number(after.booking_open) === 0 && Number(after.platform_listing) === 0, "改名同改期冇放上平台", after);
  const hk = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(after.start_time));
  ok(hk === "19:30", "開始時間係 19:30", hk);

  const otherSess = await send("PATCH", "/api/coach/schedules/" + sid.id, { title: "唔係你的" }, tokenB);
  ok(otherSess.status === 403, "其他教練唔可以改時段");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

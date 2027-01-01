#!/usr/bin/env node
/** 新開班沿用十二月期班模式：直向點名、平台預約入名冊、席位不雙計、平台收款不當教練未收。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-mode-" + Date.now() + ".db");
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
require("../src/services/coach-term").ensureSchema(db);
require("../src/services/term-booking-link").ensureSchema(db);
require("../src/services/coach-students").ensureSchema(db);
require("../src/services/coach-makeup").ensureSchema(db);

function addUser(id, name, phone, role, coach = 0, credits = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,credits,penalty_consent) VALUES (?,?,?,?,?,?,?,?,1)")
    .run(id, id + "@t.hk", name, phone, role, coach, coach ? 1 : 0, credits);
}
addUser("coachA", "蔡教練", "60009101", "coach", 1);
addUser("stuBook", "預約學生", "91239101", "user", 0, 40);
addUser("stuTwo", "第二學生", "91239102", "user", 0, 40);
addUser("stuPend", "待付款學生", "91239103", "user", 0, 0);

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenCoach = tok("coachA", "coach");
const tokenStu = tok("stuBook", "user");
const tokenTwo = tok("stuTwo", "user");
const tokenPend = tok("stuPend", "user");

const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api/bookings", require("../src/routes/bookings"));
app.use("/api/student", require("../src/routes/student-term-leave"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenCoach, extra = {}) => fetch(base + url, {
    method,
    headers: Object.assign({ "content-type": "application/json", authorization: tk ? "Bearer " + tk : undefined }, extra),
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 新開班使用期班模式，舊班維持原資料");
  const created = await send("POST", "/api/coach/classes", {
    title: "未來標準伸展班",
    category: "身心伸展",
    duration: 60,
    max_participants: 4,
    price_hkd: 95,
    vip_priority_hours: 0,
    total_sessions: 2,
    description: "新開班",
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [
      { start_time: fmt(120), end_time: fmt(121) },
      { start_time: fmt(144), end_time: fmt(145) },
    ],
  });
  ok(created.status === 201 && created.body.data && created.body.data.id, "新班已建立", created.body);
  const classId = created.body.data.id;
  const mode = db.prepare("SELECT term_operating_mode FROM classes WHERE id=?").get(classId);
  ok(mode && Number(mode.term_operating_mode) === 1, "新班標記為期班營運模式", mode);

  const legacyId = "cls-legacy-keep";
  const legacySid = "sch-legacy-keep";
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status,booking_open,venue_name,total_sessions)
    VALUES (?,?, '舊有公開班','身心伸展',60,8,95,9.5,'active',1,'觀塘',1)`).run(legacyId, "coachA");
  try { db.prepare("UPDATE classes SET vip_priority_hours=0 WHERE id=?").run(legacyId); } catch (e) {}
  db.prepare(`INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,platform_listing,own_reserved)
    VALUES (?,?,?,?,8,0,'available',1,0,0)`).run(legacySid, legacyId, fmt(130), fmt(131));
  const legacyMode = db.prepare("SELECT COALESCE(term_operating_mode,0) AS m FROM classes WHERE id=?").get(legacyId);
  ok(legacyMode && Number(legacyMode.m) === 0, "既有班不自動改成新模式", legacyMode);

  const board = await send("GET", "/api/coach/classes/" + classId + "/term");
  ok(board.status === 200 && board.body.class && board.body.class.term_operating_mode === 1, "打開新班期班頁回報新模式", board.body && board.body.class);
  ok(board.body.default_session_id, "新班有預設直向點名時段", board.body && board.body.default_session_id);
  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"') && page.includes("返回點名紙"), "打開期班仍然直接入直向名單，全期點名紙留在返回之後");
  ok(page.includes("roster-who") && page.includes("已點名") && page.includes("請假") && page.includes("缺席"), "直向名單維持左邊姓名、右邊已點名請假缺席");
  ok(page.includes("平台已收款"), "平台已收款會顯示，不當教練未收");

  console.log("🧪 2. 成功平台預約寫入名冊並連結帳號");
  const sessions = db.prepare("SELECT id FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);
  const sid = sessions[0].id;
  const published = await send("POST", "/api/coach/schedules/" + sid + "/publish-leftover", {});
  ok(published.status === 200, "新班可以放出剩餘席位", published.body);
  const creditsBefore = db.prepare("SELECT credits FROM users WHERE id='stuBook'").get().credits;
  const booked = await send("POST", "/api/bookings", {
    schedule_id: sid,
    class_id: classId,
    payment_type: "credits",
    penalty_consent: true,
  }, tokenStu, { "Idempotency-Key": "term-mode-book-1" });
  ok(booked.status === 201 && (booked.body.status === "confirmed" || booked.body.booking_id), "平台預約成功", booked.body);
  const creditsAfter = db.prepare("SELECT credits FROM users WHERE id='stuBook'").get().credits;
  ok(creditsAfter < creditsBefore, "平台預約只扣一次 Credits", { creditsBefore, creditsAfter });

  const enroll = db.prepare(
    `SELECT e.*, i.matched_user_id, i.student_name
       FROM coach_term_enrollments e
       JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.class_id=?`,
  ).get(classId);
  ok(enroll && enroll.matched_user_id === "stuBook", "預約學生已入名冊並連結帳號", enroll);
  ok(enroll && enroll.amount_cents == null && enroll.purchased_sessions == null, "平台付款沒有寫成教練收據或已購堂數", enroll);
  ok(enroll && Number(enroll.platform_paid) === 1, "平台付款記在平台已收款，不當未收", enroll);
  const ledger = db.prepare("SELECT COUNT(*) n FROM coach_student_ledger WHERE coach_id=?").get("coachA");
  ok(!ledger || Number(ledger.n) === 0, "沒有另開教練私人帳本收費", ledger);

  const afterBook = await send("GET", "/api/coach/classes/" + classId + "/term");
  const stu = (afterBook.body.students || []).find((s) => s.name === "預約學生" || (enroll && s.student_id === enroll.student_id));
  ok(stu && stu.platform_paid === true && stu.amount_received == null, "直向名單看得到預約學生，已收仍是教練收據空白", stu);
  ok(afterBook.body.money && Number(afterBook.body.money.received) === 0 && Number(afterBook.body.money.outstanding) === 0, "班別已收未收沒有把平台付款算進去", afterBook.body.money);

  const boardSeat = (afterBook.body.sessions || []).find((s) => s.id === sid);
  ok(boardSeat && Number(boardSeat.remaining_seats) === 3, "預約入名冊後剩餘席位只扣一次", boardSeat);
  const occupied = require("../src/services/class-seats").occupiedSeats(db, sid);
  ok(occupied === 1, "已佔席位只計一次", { occupied });

  const leaveBoard = await send("GET", "/api/student/term-leave", null, tokenStu);
  ok(leaveBoard.status === 200 && leaveBoard.body.linked === true, "連結後學生可以進入期班請假", leaveBoard.body);
  const leaveEnroll = (leaveBoard.body.enrollments || []).find((e) => e.class_id === classId);
  ok(leaveEnroll && (leaveEnroll.sessions || []).some((s) => s.can_leave), "學生可以對已預約課堂請假", leaveEnroll);
  const leaveSid = leaveEnroll && (leaveEnroll.sessions || []).find((s) => s.can_leave);
  const left = await send("POST", "/api/student/term-leave", {
    enrollment_id: leaveEnroll && leaveEnroll.enrollment_id,
    schedule_id: leaveSid && leaveSid.schedule_id,
  }, tokenStu);
  ok(left.status === 200, "學生自行請假成功", left.body);

  console.log("🧪 3. 待付款未入名冊；舊班預約不改名冊");
  const pending = await send("POST", "/api/bookings", {
    schedule_id: sid,
    class_id: classId,
    payment_type: "single",
    penalty_consent: true,
  }, tokenPend, { "Idempotency-Key": "term-mode-pending-1" });
  ok(pending.status === 201 && pending.body.status === "pending_payment", "待付款預約已建立", pending.body);
  const pendingEnroll = db.prepare(
    `SELECT e.id FROM coach_term_enrollments e
       JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.class_id=? AND i.matched_user_id='stuPend'`,
  ).get(classId);
  ok(!pendingEnroll, "未成功付款的預約尚未入名冊", pendingEnroll);

  const legacyBook = await send("POST", "/api/bookings", {
    schedule_id: legacySid,
    class_id: legacyId,
    payment_type: "credits",
    penalty_consent: true,
  }, tokenTwo, { "Idempotency-Key": "term-mode-legacy-1" });
  ok(legacyBook.status === 201, "舊班仍可用現有預約", legacyBook.body);
  const legacyEnroll = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(legacyId);
  ok(legacyEnroll && Number(legacyEnroll.n) === 0, "舊班預約不會改寫名冊", legacyEnroll);

  console.log("🧪 4. 教練仍可記錄已購堂數同收款");
  const paid = await send("PATCH", "/api/coach/term/enrollments/" + enroll.id, {
    purchased_sessions: 2,
    amount_received: 190,
    payment_method: "payme",
  });
  ok(paid.status === 200, "教練仍可記錄已購堂數同收款", paid.body);
  const stored = db.prepare("SELECT purchased_sessions, amount_cents, payment_method FROM coach_term_enrollments WHERE id=?").get(enroll.id);
  ok(stored && stored.purchased_sessions === 2 && stored.amount_cents === 19000 && stored.payment_method === "payme", "教練收據與平台付款分開保存", stored);

  const src = fs.readFileSync(path.join(__dirname, "../scripts/import-dec-2026-mindbody-term.js"), "utf8");
  ok(src.includes("coach_term_enrollments"), "十二月匯入腳本仍在，今次沒有重跑");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

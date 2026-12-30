#!/usr/bin/env node
/**
 * 日期已過的課堂自動記錄已完成：
 *  - 香港完結時間已過先記錄
 *  - 期班只完成已過時段；全部完結先完成班別
 *  - 不改出席、不扣堂、不改付款
 *  - 教練仍可改已完成課堂
 *  - 學生已完成頁讀同一組資料
 *  - 改回未來日期後不再是已完成
 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-complete-" + Date.now() + ".db");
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
require("../src/services/coach-students").ensureSchema(db);
require("../src/services/family-wallet").ensureSchema(db);
try { db.exec("ALTER TABLE users ADD COLUMN coach_slug TEXT"); } catch (e) {}
const completion = require("../src/services/session-completion");
completion.ensureSchema(db);

function addUser(id, name, phone, role, coach = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, role, coach, coach ? 1 : 0);
}
addUser("coachA", "蔡教練", "60009001", "coach", 1);
addUser("stu1", "期班生", "60009002", "user");
addUser("stu2", "預約生", "60009003", "user");

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenCoach = tok("coachA", "coach");
const tokenStu1 = tok("stu1", "user");
const tokenStu2 = tok("stu2", "user");

const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api/bookings", require("../src/routes/bookings"));

const iso = (ms) => new Date(ms).toISOString();
const hours = (h) => Date.now() + h * 3600000;

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenCoach) => fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: tk ? "Bearer " + tk : undefined },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 完結時間已過先自動記錄完成，未完結維持原狀");
  const created = await send("POST", "/api/coach/classes", {
    title: "身心伸展完成測試班",
    category: "身心伸展",
    duration: 120,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 3,
    venue: { name: "楓樹窩體育館（活動室）", address: "青衣" },
    schedules: [
      { start_time: iso(hours(48)), end_time: iso(hours(50)) },
      { start_time: iso(hours(72)), end_time: iso(hours(74)) },
      { start_time: iso(hours(96)), end_time: iso(hours(98)) },
    ],
  });
  ok(created.status === 201, "建立三堂期班", created.body);
  const classId = created.body.data.id;
  const sessions = db.prepare("SELECT id, start_time, end_time FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);
  ok(sessions.length === 3, "三個時段", sessions.length);

  const pastStart = iso(Date.parse("2026-12-28T04:00:00.000Z"));
  const pastEnd = iso(Date.parse("2026-12-28T06:00:00.000Z"));
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(pastStart, pastEnd, sessions[0].id);

  const added = await send("POST", "/api/coach/classes/" + classId + "/term/students", {
    name: "期班生", phone: "60009002", purchased_sessions: 3, amount_received: 285, payment_method: "payme",
  });
  ok(added.status === 201, "加入已配對學生", added.body);
  db.prepare("UPDATE student_onboarding_invites SET matched_user_id=? WHERE id=?").run("stu1", added.body.student_id);
  const eid = added.body.enrollment_id;
  const beforeUsed = db.prepare("SELECT used_sessions, amount_cents, purchased_sessions FROM coach_term_enrollments WHERE id=?").get(eid);
  const beforeAtt = db.prepare("SELECT COUNT(*) n FROM coach_term_attendance WHERE class_id=?").get(classId).n;

  const board1 = await send("GET", "/api/coach/classes/" + classId + "/term");
  const s0 = (board1.body.sessions || []).find((s) => s.id === sessions[0].id);
  const s1 = (board1.body.sessions || []).find((s) => s.id === sessions[1].id);
  ok(board1.status === 200 && s0 && Number(s0.completed) === 1 && s0.past === true, "已過時段記錄為已完成", s0);
  ok(s1 && Number(s1.completed) === 0 && s1.past === false, "未完結時段維持未完成", s1);
  ok(Number(board1.body.class.completed) === 0, "仍有未完結時段，班別未完成", board1.body.class);
  const stored0 = db.prepare("SELECT session_state, completed_at FROM class_schedules WHERE id=?").get(sessions[0].id);
  const stored1 = db.prepare("SELECT session_state FROM class_schedules WHERE id=?").get(sessions[1].id);
  const cls1 = db.prepare("SELECT status, completed_at, booking_open FROM classes WHERE id=?").get(classId);
  ok(stored0.session_state === "completed" && stored0.completed_at, "過去時段寫入完成紀錄", stored0);
  ok(stored1.session_state !== "completed", "未來時段沒有被標完成", stored1);
  ok(cls1.status === "active" && !cls1.completed_at && Number(cls1.booking_open) === 0, "班別仍進行中，內部狀態不變", cls1);

  const afterUsed = db.prepare("SELECT used_sessions, amount_cents, purchased_sessions FROM coach_term_enrollments WHERE id=?").get(eid);
  const afterAtt = db.prepare("SELECT COUNT(*) n FROM coach_term_attendance WHERE class_id=?").get(classId).n;
  ok(afterUsed.used_sessions === beforeUsed.used_sessions && afterUsed.amount_cents === beforeUsed.amount_cents && afterUsed.purchased_sessions === beforeUsed.purchased_sessions, "自動完成沒有扣堂或改付款", { beforeUsed, afterUsed });
  ok(afterAtt === beforeAtt, "自動完成沒有改出席紀錄", { beforeAtt, afterAtt });

  console.log("🧪 2. 全部時段完結後，班別先記錄完成");
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(iso(Date.parse("2026-12-15T04:00:00.000Z")), iso(Date.parse("2026-12-15T06:00:00.000Z")), sessions[1].id);
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(iso(Date.parse("2026-12-29T04:00:00.000Z")), iso(Date.parse("2026-12-29T06:00:00.000Z")), sessions[2].id);
  const board2 = await send("GET", "/api/coach/classes/" + classId + "/term");
  ok((board2.body.sessions || []).every((s) => Number(s.completed) === 1), "三堂都已完成", board2.body.sessions);
  ok(Number(board2.body.class.completed) === 1 && board2.body.class.completed_at, "全部完結後班別記錄完成", board2.body.class);
  const usedAfterAll = db.prepare("SELECT used_sessions FROM coach_term_enrollments WHERE id=?").get(eid);
  ok(usedAfterAll.used_sessions === beforeUsed.used_sessions, "班別完成仍不扣堂", usedAfterAll);

  console.log("🧪 3. 教練仍可改已完成課堂的內容、出席、付款、日期");
  const content = await send("PATCH", "/api/coach/schedules/" + sessions[0].id + "/content", { session_content: "已完成後補記：肩頸放鬆" });
  ok(content.status === 200 && content.body.session_content === "已完成後補記：肩頸放鬆", "已完成時段仍可改內容", content.body);
  const marked = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: sessions[0].id, status: "present" });
  ok(marked.status === 200, "已完成時段仍可點名", marked.body);
  const paid = await send("PATCH", "/api/coach/term/enrollments/" + eid, { amount_received: 285, payment_method: "cash", purchased_sessions: 3 });
  ok(paid.status === 200, "已完成班仍可改付款紀錄", paid.body);
  const keepPast = await send("POST", "/api/coach/sessions/" + sessions[0].id + "/reschedule", {
    date: "2026-12-28", start_time: "12:00", scope: "one",
  });
  ok(keepPast.status === 200, "已完成時段仍可儲存原本過去日期", keepPast.body);
  const coachDone = await send("GET", "/api/coach/sessions?filter=completed");
  ok((coachDone.body.sessions || []).some((s) => s.id === sessions[0].id && Number(s.session_completed) === 1), "教練已結束列表見到已完成時段", coachDone.body.sessions && coachDone.body.sessions[0]);
  const coachAll = await send("GET", "/api/coach/sessions?filter=all");
  ok((coachAll.body.sessions || []).some((s) => s.id === sessions[0].id), "全部時段列表包含已完成課堂，方便再編輯", (coachAll.body.sessions || []).map((s) => s.id));

  console.log("🧪 4. 學生已完成頁顯示課程、日期、時間、場地、出席，並跟教練修改");
  const mine = await send("GET", "/api/bookings/my?limit=100&page=1", null, tokenStu1);
  const termRows = mine.body.term_courses || [];
  const row0 = termRows.find((r) => r.schedule_id === sessions[0].id);
  ok(mine.status === 200 && row0, "學生看得到期班時段", mine.body);
  ok(row0 && row0.title === "身心伸展完成測試班", "顯示課程名稱", row0);
  ok(row0 && String(row0.start_time).indexOf("2026-12-28") === 0 && row0.end_time, "顯示日期時間", row0);
  ok(row0 && row0.venue_name === "楓樹窩體育館（活動室）", "顯示場地", row0);
  ok(row0 && Number(row0.session_completed) === 1 && row0.attendance_label === "已點名", "顯示已完成同出席紀錄", row0);
  ok(row0 && row0.session_content === "已完成後補記：肩頸放鬆", "學生頁跟教練改過的內容", row0);
  const bookingStatus = db.prepare("SELECT status FROM bookings WHERE user_id='stu1'").all();
  ok(bookingStatus.length === 0, "沒有為了顯示完成而補寫預約或出席", bookingStatus);

  const renamed = await send("PATCH", "/api/coach/schedules/" + sessions[0].id + "/content", { session_content: "教練再改：呼吸練習" });
  ok(renamed.status === 200, "再次改內容", renamed.body);
  const mine2 = await send("GET", "/api/bookings/my?limit=100&page=1", null, tokenStu1);
  const row0b = (mine2.body.term_courses || []).find((r) => r.schedule_id === sessions[0].id);
  ok(row0b && row0b.session_content === "教練再改：呼吸練習", "學生頁跟第二次修改", row0b);

  console.log("🧪 5. 把過去時段改回未來，該堂不再是已完成");
  const futureDate = new Date(Date.now() + 5 * 86400000);
  const y = futureDate.getUTCFullYear();
  const m = String(futureDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(futureDate.getUTCDate()).padStart(2, "0");
  const moved = await send("POST", "/api/coach/sessions/" + sessions[2].id + "/reschedule", {
    date: `${y}-${m}-${d}`, start_time: "18:00", scope: "one", force: true,
  });
  ok(moved.status === 200, "已完成時段可以改回未來", moved.body);
  const board3 = await send("GET", "/api/coach/classes/" + classId + "/term");
  const movedSess = (board3.body.sessions || []).find((s) => s.id === sessions[2].id);
  ok(movedSess && Number(movedSess.completed) === 0 && movedSess.past === false, "改回未來後該堂不再完成", movedSess);
  ok(Number(board3.body.class.completed) === 0, "仍有未來時段，班別不再完成", board3.body.class);
  const storedMoved = db.prepare("SELECT session_state, completed_at FROM class_schedules WHERE id=?").get(sessions[2].id);
  ok(storedMoved.session_state !== "completed" && !storedMoved.completed_at, "完成紀錄已撤回", storedMoved);
  const mine3 = await send("GET", "/api/bookings/my?limit=100&page=1", null, tokenStu1);
  const row2 = (mine3.body.term_courses || []).find((r) => r.schedule_id === sessions[2].id);
  ok(row2 && Number(row2.session_completed) === 0, "學生頁該堂不再顯示已完成", row2);
  const stillPresent = db.prepare("SELECT status, deducted FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?").get(eid, sessions[0].id);
  ok(stillPresent && stillPresent.status === "present", "改期沒有清走其他堂出席", stillPresent);

  console.log("🧪 6. 公開預約：過期確認單進入已完成資料，但不改預約出席狀態");
  const pub = await send("POST", "/api/coach/classes", {
    title: "公開完成測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 140,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: iso(hours(30)), end_time: iso(hours(31)) }],
  });
  const pubId = pub.body.data.id;
  db.prepare("UPDATE classes SET booking_open=1 WHERE id=?").run(pubId);
  const pubSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(pubId).id;
  db.prepare("UPDATE class_schedules SET booking_open=1, start_time=?, end_time=? WHERE id=?").run(
    iso(Date.parse("2026-12-20T04:00:00.000Z")),
    iso(Date.parse("2026-12-20T05:00:00.000Z")),
    pubSid,
  );
  db.prepare(`INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status)
    VALUES ('bk-past','stu2',?,?,'single','paid',140,'confirmed')`).run(pubSid, pubId);
  const minePub = await send("GET", "/api/bookings/my?limit=100&page=1", null, tokenStu2);
  const bk = (minePub.body.bookings || []).find((b) => b.id === "bk-past");
  ok(bk && Number(bk.session_completed) === 1, "過期確認預約標為已完成課堂", bk);
  ok(bk && bk.status === "confirmed" && bk.attendance_label === "未點名", "沒有自動改成已出席", bk);
  ok(bk && bk.title === "公開完成測試班" && bk.venue_name === "觀塘室內運動場", "公開預約完成資料連接課程場地", bk);
  const bkRow = db.prepare("SELECT status, payment_status FROM bookings WHERE id='bk-past'").get();
  ok(bkRow.status === "confirmed" && bkRow.payment_status === "paid", "資料庫預約狀態同付款不變", bkRow);

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/my-bookings.html"), "utf8");
  ok(page.includes("session_completed") && page.includes("attendance_label") && page.includes("term_courses"), "學生已完成頁讀完成旗標、出席同場地資料");
  ok(page.includes("sessionDone(b)"), "已完成分頁以課堂完成判斷，不只看出席狀態");
  const dash = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-dashboard.html"), "utf8");
  ok(dash.includes('FILTER === "upcoming" || FILTER === "completed"') && dash.includes("✏️ 編輯"), "教練已結束列表仍可編輯");
  const termPage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(termPage.includes('VIEW = "roll"') && termPage.includes("default_session_id"), "打開期班頁仍然直接入直向點名名單");
  ok(termPage.includes("← 返回點名紙"), "全期點名紙仍在返回之後");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

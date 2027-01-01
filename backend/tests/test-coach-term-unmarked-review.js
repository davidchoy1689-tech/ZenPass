#!/usr/bin/env node
/** 期班未點名覆檢：只列空白學生、過去時段可找回、覆檢前唔當缺席、已點名仍扣堂、唔改 Credits。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-unmarked-review-" + Date.now() + ".db");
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

function addUser(id, name, phone, role, coach = 0, credits = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,credits) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, role, coach, coach ? 1 : 0, credits);
}
addUser("coachA", "蔡振輝", "60009201", "coach", 1, 12);
addUser("coachB", "黃教練", "60009202", "coach", 1, 8);

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenA = tok("coachA", "coach");
const tokenB = tok("coachB", "coach");

const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenA) => fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 覆檢只列未點名學生，已點名請假缺席唔出現");
  const created = await send("POST", "/api/coach/classes", {
    title: "未點名覆檢測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 2,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [
      { start_time: fmt(48), end_time: fmt(49) },
      { start_time: fmt(72), end_time: fmt(73) },
    ],
  });
  ok(created.status === 201, "建立覆檢測試班", created.body);
  const classId = created.body.data.id;
  const sessions = db.prepare("SELECT id, start_time, end_time FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);
  const currentSid = sessions[0].id;
  const laterSid = sessions[1].id;
  const presentStu = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "已點名生" });
  const leaveStu = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "請假生" });
  const absentStu = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "缺席生" });
  const blankA = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "未點甲" });
  const blankB = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "未點乙" });
  ok(presentStu.status === 201 && leaveStu.status === 201 && absentStu.status === 201 && blankA.status === 201 && blankB.status === 201, "加入已記同未點學生");

  await send("PATCH", "/api/coach/term/enrollments/" + blankA.body.enrollment_id, { purchased_sessions: 4, amount_received: 380, payment_method: "cash" });
  await send("POST", "/api/coach/term/enrollments/" + presentStu.body.enrollment_id + "/attendance", { schedule_id: currentSid, status: "present" });
  await send("POST", "/api/coach/term/enrollments/" + leaveStu.body.enrollment_id + "/attendance", { schedule_id: currentSid, status: "leave" });
  await send("POST", "/api/coach/term/enrollments/" + absentStu.body.enrollment_id + "/attendance", { schedule_id: currentSid, status: "absent" });

  const creditsBefore = db.prepare("SELECT id, credits FROM users WHERE id IN ('coachA','coachB') ORDER BY id").all();
  const moneyBefore = db.prepare("SELECT purchased_sessions, amount_cents, payment_method FROM coach_term_enrollments WHERE id=?").get(blankA.body.enrollment_id);
  const review = await send("GET", "/api/coach/classes/" + classId + "/term/unmarked-review?schedule_id=" + encodeURIComponent(currentSid));
  const names = ((review.body.students) || []).map((s) => s.name);
  ok(review.status === 200 && review.body.unmarked_count === 2 && names.includes("未點甲") && names.includes("未點乙") && names.length === 2, "覆檢只列出此堂仍未點名學生", review.body);
  ok(!names.includes("已點名生") && !names.includes("請假生") && !names.includes("缺席生"), "已點名請假缺席唔會出現喺覆檢名單", names);

  console.log("🧪 2. 打開覆檢唔改出席，空白保持未點名");
  const boardAfterOpen = await send("GET", "/api/coach/classes/" + classId + "/term");
  const blankAStatus = (((boardAfterOpen.body.students || []).find((s) => s.id === blankA.body.enrollment_id) || {}).attendance || {})[currentSid];
  const blankBStatus = (((boardAfterOpen.body.students || []).find((s) => s.id === blankB.body.enrollment_id) || {}).attendance || {})[currentSid];
  ok((!blankAStatus || blankAStatus.status === "unmarked") && (!blankBStatus || blankBStatus.status === "unmarked"), "打開覆檢後空白仍然未點名", { blankAStatus, blankBStatus });
  const absentAfterOpen = (((boardAfterOpen.body.students || []).find((s) => s.id === blankA.body.enrollment_id) || {}).attendance || {})[currentSid];
  ok(!absentAfterOpen || absentAfterOpen.status !== "absent", "覆檢唔會自動把未點名寫成缺席", absentAfterOpen);
  const creditsAfterOpen = db.prepare("SELECT id, credits FROM users WHERE id IN ('coachA','coachB') ORDER BY id").all();
  ok(JSON.stringify(creditsAfterOpen) === JSON.stringify(creditsBefore), "打開覆檢唔改 Credits", { creditsBefore, creditsAfterOpen });

  console.log("🧪 3. 覆檢記已點名仍扣一堂，請假缺席不扣，亦唔改收款");
  const markedPresent = await send("POST", "/api/coach/term/enrollments/" + blankA.body.enrollment_id + "/attendance", { schedule_id: currentSid, status: "present" });
  const blankAAfter = ((markedPresent.body.board && markedPresent.body.board.students) || []).find((s) => s.id === blankA.body.enrollment_id);
  ok(markedPresent.status === 200 && blankAAfter && blankAAfter.used_sessions === 1 && blankAAfter.remaining_sessions === 3, "覆檢記已點名仍按現有規則扣一堂", blankAAfter);
  const moneyAfter = db.prepare("SELECT purchased_sessions, amount_cents, payment_method FROM coach_term_enrollments WHERE id=?").get(blankA.body.enrollment_id);
  ok(moneyAfter.purchased_sessions === moneyBefore.purchased_sessions && moneyAfter.amount_cents === moneyBefore.amount_cents && moneyAfter.payment_method === moneyBefore.payment_method, "覆檢點名唔改已購堂數、已收金額同付款方式", { moneyBefore, moneyAfter });
  const creditsAfterPresent = db.prepare("SELECT id, credits FROM users WHERE id IN ('coachA','coachB') ORDER BY id").all();
  ok(JSON.stringify(creditsAfterPresent) === JSON.stringify(creditsBefore), "覆檢記已點名唔改 Credits 或錢包", { creditsBefore, creditsAfterPresent });

  const markedLeave = await send("POST", "/api/coach/term/enrollments/" + blankB.body.enrollment_id + "/attendance", { schedule_id: currentSid, status: "leave" });
  const blankBAfter = ((markedLeave.body.board && markedLeave.body.board.students) || []).find((s) => s.id === blankB.body.enrollment_id);
  ok(markedLeave.status === 200 && blankBAfter && Number(blankBAfter.used_sessions || 0) === 0, "覆檢記請假不扣堂", blankBAfter);

  const reviewAfter = await send("GET", "/api/coach/classes/" + classId + "/term/unmarked-review?schedule_id=" + encodeURIComponent(currentSid));
  ok(reviewAfter.status === 200 && reviewAfter.body.unmarked_count === 0 && (reviewAfter.body.students || []).length === 0, "覆檢記完之後此堂未點名名單清空", reviewAfter.body);

  const extra = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "未點丙" });
  const markedAbsent = await send("POST", "/api/coach/term/enrollments/" + extra.body.enrollment_id + "/attendance", { schedule_id: laterSid, status: "absent" });
  const extraAfter = ((markedAbsent.body.board && markedAbsent.body.board.students) || []).find((s) => s.id === extra.body.enrollment_id);
  ok(markedAbsent.status === 200 && extraAfter && extraAfter.attendance && extraAfter.attendance[laterSid] && extraAfter.attendance[laterSid].status === "absent" && Number(extraAfter.used_sessions || 0) === 0, "覆檢記缺席只記缺席，不扣堂", extraAfter);
  const extraBlank = (((markedAbsent.body.board && markedAbsent.body.board.students) || []).find((s) => s.id === extra.body.enrollment_id) || {});
  const extraCurrent = ((extraBlank.attendance && extraBlank.attendance[currentSid]) || {}).status || "unmarked";
  ok(extraCurrent === "unmarked", "未覆檢的另一堂仍然保持未點名", extraBlank);

  console.log("🧪 4. 過去時段仍有未點名，可以從覆檢找回");
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(fmt(-48), fmt(-47), currentSid);
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(fmt(-24), fmt(-23), laterSid);
  await send("POST", "/api/coach/term/enrollments/" + presentStu.body.enrollment_id + "/attendance", { schedule_id: laterSid, status: "present" });
  const pastReview = await send("GET", "/api/coach/classes/" + classId + "/term/unmarked-review?schedule_id=" + encodeURIComponent(laterSid));
  const pastIds = (pastReview.body.past_sessions || []).map((s) => s.id);
  const laterNames = ((pastReview.body.students) || []).map((s) => s.name);
  ok(pastReview.status === 200 && pastIds.includes(currentSid) && pastIds.includes(laterSid), "過去時段仍有未點名會出現喺覆檢", pastReview.body.past_sessions);
  ok(laterNames.includes("未點甲") && laterNames.includes("請假生") && !laterNames.includes("已點名生") && !laterNames.includes("未點丙"), "過去時段覆檢只列該堂未點名學生", laterNames);
  const pastCurrent = (pastReview.body.past_sessions || []).find((s) => s.id === currentSid);
  ok(pastCurrent && pastCurrent.unmarked_count >= 1 && (pastCurrent.students || []).every((s) => s.status === "unmarked"), "過去時段覆檢列出仍未點名學生", pastCurrent);

  const boardPast = await send("GET", "/api/coach/classes/" + classId + "/term");
  const stillBlank = ((boardPast.body.students || []).find((s) => s.id === leaveStu.body.enrollment_id) || {});
  const laterStatus = ((stillBlank.attendance && stillBlank.attendance[laterSid]) || {}).status || "unmarked";
  ok(laterStatus === "unmarked", "過去時段未覆檢前空白仍然未點名", stillBlank);

  console.log("🧪 5. 其他教練唔可以覆檢；頁面保持直向名單同覆檢入口");
  const other = await send("GET", "/api/coach/classes/" + classId + "/term/unmarked-review?schedule_id=" + encodeURIComponent(laterSid), null, tokenB);
  ok(other.status === 403, "其他教練唔可以覆檢別人內部班", other.body);
  const missing = await send("GET", "/api/coach/classes/" + classId + "/term/unmarked-review?schedule_id=missing-session");
  ok(missing.status === 404, "不存在時段不能覆檢", missing.body);

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("覆檢未點名") && page.includes('id="openReview"') && page.includes("function renderReview") && page.includes('id="reviewView"'), "直向名單有覆檢未點名入口");
  ok(page.includes("reviewRoster") && page.includes("data-review-present") && page.includes("data-review-leave") && page.includes("data-review-absent"), "覆檢名單可記已點名請假缺席");
  ok(page.includes("過去時段仍有未點名") && page.includes("data-review-sess") && page.includes("pastUnmarkedSessions"), "覆檢可以找回過去仍有未點名的時段");
  ok(page.includes("未點名保持未點名") && page.includes("唔會自動當缺席") && page.includes("空白唔當缺席"), "覆檢寫明空白保持未點名，唔當缺席");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"') && page.includes("default_session_id"), "打開期班頁仍然直接入直向點名名單");
  ok(page.includes('backSheetRoll").onclick = () => { ROLL_SID = ""; VIEW = "sheet"; render(); }'), "全期點名紙仍然只喺返回點名紙之後");
  ok(page.includes('id="backRollReview"') && page.includes("← 返回點名"), "覆檢返回直向名單，唔會改做全期點名紙");
  ok(page.includes("roster-who") && page.includes("grid-template-columns:78px 52px 52px") && page.includes("已點名") && page.includes("請假") && page.includes("缺席"), "直向名單維持左邊姓名、右邊已點名請假缺席");
  ok(!page.includes('VIEW = "sheet";\n      OPENED_DEFAULT'), "預設畫面冇改做全期點名紙");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

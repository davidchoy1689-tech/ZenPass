#!/usr/bin/env node
/** 期班請假補課：三天規則、每月一次、同組、不同價錢、剩餘席位、不另扣堂、訪客唔入名冊、未連結學生由教練代記。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-makeup-" + Date.now() + ".db");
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
require("../src/services/coach-makeup").ensureSchema(db);
require("../src/services/coach-students").ensureSchema(db);
const makeup = require("../src/services/coach-makeup");

function addUser(id, name, phone, role, coach = 0, credits = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,credits) VALUES (?,?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, role, coach, coach ? 1 : 0, credits);
}
addUser("coachA", "蔡教練", "60009001", "coach", 1);
addUser("stuLinked", "陳學生", "91230001", "user", 0, 40);
addUser("stuOther", "路人", "91230002", "user", 0, 10);

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenCoach = tok("coachA", "coach");
const tokenStu = tok("stuLinked", "user");
const tokenOther = tok("stuOther", "user");

const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api/student", require("../src/routes/student-term-leave"));

function hktToday() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function hktNoonPlus(days) {
  const start = Date.parse(hktToday() + "T12:00:00+08:00") + days * 86400000;
  return new Date(start).toISOString();
}
function hktEndPlus(days) {
  const start = Date.parse(hktToday() + "T13:00:00+08:00") + days * 86400000;
  return new Date(start).toISOString();
}

ok(makeup.leaveIsTimely(hktNoonPlus(3), Date.now()) === true, "香港日曆剛好三天前仍算及時");
ok(makeup.leaveIsTimely(hktNoonPlus(2), Date.now()) === false, "香港日曆不足三天不算及時");

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenCoach) => fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  async function makeClass(title, price, cap, daysList) {
    const created = await send("POST", "/api/coach/classes", {
      title,
      category: "身心伸展",
      duration: 60,
      max_participants: cap,
      price_hkd: price,
      total_sessions: daysList.length,
      description: title,
      venue: { name: "觀塘室內運動場", address: "觀塘" },
      schedules: daysList.map((d) => ({ start_time: hktNoonPlus(d), end_time: hktEndPlus(d) })),
    });
    const classId = created.body.data.id;
    const sessions = db.prepare("SELECT id, start_time FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);
    return { classId, sessions, created };
  }

  console.log("🧪 1. 建立 A/B 同價班同 C 不同價班，教練綁定補課組");
  const classA = await makeClass("伸展 A 班", 95, 4, [5, 6, 12]);
  const classB = await makeClass("伸展 B 班", 95, 4, [7, 8]);
  const classC = await makeClass("伸展 C 班", 100, 4, [7, 9]);
  const classFull = await makeClass("伸展滿額班", 95, 1, [8]);
  ok(classA.created.status === 201 && classB.created.status === 201 && classC.created.status === 201, "三個內部期班已建立");

  const group = await send("POST", "/api/coach/makeup-groups", { name: "伸展 A/B" });
  ok(group.status === 201 && group.body.group_id, "教練可以建立補課組", group.body);
  const gid = group.body.group_id;
  const bindA = await send("POST", "/api/coach/makeup-groups/" + gid + "/classes", { class_id: classA.classId });
  const bindB = await send("POST", "/api/coach/makeup-groups/" + gid + "/classes", { class_id: classB.classId });
  const bindFull = await send("POST", "/api/coach/makeup-groups/" + gid + "/classes", { class_id: classFull.classId });
  ok(bindA.status === 200 && bindB.status === 200 && bindFull.status === 200, "教練綁定同組班別，價錢唔會自動入組");
  const listed = await send("GET", "/api/coach/makeup-groups");
  const g = (listed.body.groups || []).find((x) => x.id === gid);
  ok(g && g.classes.length === 3 && !(g.classes || []).some((c) => c.id === classC.classId), "C 班未綁定，不會自動入組", g);

  console.log("🧪 2. 連結學生同未連結名冊學生");
  const linked = await send("POST", "/api/coach/classes/" + classA.classId + "/term/students", { name: "陳學生", phone: "91230001" });
  db.prepare("UPDATE student_onboarding_invites SET matched_user_id=? WHERE id=?").run("stuLinked", linked.body.student_id);
  const unlinked = await send("POST", "/api/coach/classes/" + classA.classId + "/term/students", { name: "未連結生" });
  await send("PATCH", "/api/coach/term/enrollments/" + linked.body.enrollment_id, { purchased_sessions: 3, amount_received: 285, payment_method: "payme" });
  await send("POST", "/api/coach/classes/" + classB.classId + "/term/students", { name: "B 班原有學生" });
  await send("POST", "/api/coach/classes/" + classC.classId + "/term/students", { name: "C 班原有學生" });
  await send("POST", "/api/coach/classes/" + classFull.classId + "/term/students", { name: "滿額生" });
  const bEnrollBefore = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classB.classId).n;
  const aMoneyBefore = (await send("GET", "/api/coach/classes/" + classA.classId + "/term")).body.money;
  const bMoneyBefore = (await send("GET", "/api/coach/classes/" + classB.classId + "/term")).body.money;
  const creditsBefore = db.prepare("SELECT credits FROM users WHERE id='stuLinked'").get().credits;
  const usedBefore = db.prepare("SELECT used_sessions FROM coach_term_enrollments WHERE id=?").get(linked.body.enrollment_id).used_sessions;

  const stranger = await send("POST", "/api/student/term-leave", { enrollment_id: linked.body.enrollment_id, schedule_id: classA.sessions[0].id }, tokenOther);
  ok(stranger.status === 403, "未連結登入不能替別人請假", stranger.body);

  console.log("🧪 3. 三天規則：及時請假發資格，不足三天只記請假");
  const timely = await send("POST", "/api/student/term-leave", {
    enrollment_id: linked.body.enrollment_id,
    schedule_id: classA.sessions[0].id,
  }, tokenStu);
  ok(timely.status === 200 && timely.body.record && timely.body.record.entitlement_status === "unused" && timely.body.record.leave_timely === true, "至少三天前請假會發補課資格", timely.body);
  const leaveAtt = db.prepare("SELECT status, deducted FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?").get(linked.body.enrollment_id, classA.sessions[0].id);
  ok(leaveAtt && leaveAtt.status === "leave" && Number(leaveAtt.deducted) === 0, "原堂記請假，不扣堂", leaveAtt);

  const lateClass = await makeClass("遲請假班", 95, 4, [1, 10]);
  const lateStu = await send("POST", "/api/coach/classes/" + lateClass.classId + "/term/students", { name: "遲請假生", phone: "91230001" });
  db.prepare("UPDATE student_onboarding_invites SET matched_user_id=? WHERE id=?").run("stuLinked", lateStu.body.student_id);
  const late = await send("POST", "/api/student/term-leave", {
    enrollment_id: lateStu.body.enrollment_id,
    schedule_id: lateClass.sessions[0].id,
  }, tokenStu);
  ok(late.status === 200 && late.body.record && late.body.record.leave === true && !late.body.record.entitlement_status, "不足三天仍記錄請假，但不發補課資格", late.body);

  console.log("🧪 4. 每期／月最多一堂補課");
  const second = await send("POST", "/api/student/term-leave", {
    enrollment_id: linked.body.enrollment_id,
    schedule_id: classA.sessions[1].id,
  }, tokenStu);
  ok(second.status === 200 && second.body.record && second.body.record.leave_timely === true && !second.body.record.entitlement_status, "同一期同一月第二次及時請假不另發資格", second.body);

  console.log("🧪 5. 同組可補，不同價錢要教練例外，滿額不能補");
  const leaveId = timely.body.record.id;
  const options = await send("GET", "/api/student/term-leave/" + leaveId + "/options", null, tokenStu);
  const optSessions = options.body.sessions || [];
  ok(optSessions.some((s) => s.class_id === classB.classId && s.student_eligible), "同組同價 B 班可選", optSessions);
  ok(!optSessions.some((s) => s.class_id === classC.classId), "不同價錢 C 班不向學生開放", optSessions);
  const cross = await send("POST", "/api/student/term-leave/" + leaveId + "/book", { schedule_id: classC.sessions[0].id }, tokenStu);
  ok(cross.status === 403, "學生不能自行跨去不同價錢班", cross.body);

  const fullBook = await send("POST", "/api/student/term-leave/" + leaveId + "/book", { schedule_id: classFull.sessions[0].id }, tokenStu);
  ok(fullBook.status === 409 && fullBook.body.code === "SESSION_FULL", "滿額時段不能預約補課", fullBook.body);

  const bookB = await send("POST", "/api/student/term-leave/" + leaveId + "/book", { schedule_id: classB.sessions[0].id }, tokenStu);
  ok(bookB.status === 200 && bookB.body.record && bookB.body.record.entitlement_status === "booked", "有剩餘席位可以預約同組補課", bookB.body);
  ok(bookB.body.record.same_group === true && bookB.body.record.makeup_class_id === classB.classId, "紀錄顯示同組補課", bookB.body.record);
  ok(bookB.body.charged === false && bookB.body.deducted_extra_session === false, "補課不收費亦不另扣堂", bookB.body);

  const usedAfter = db.prepare("SELECT used_sessions, purchased_sessions, amount_cents FROM coach_term_enrollments WHERE id=?").get(linked.body.enrollment_id);
  ok(Number(usedAfter.used_sessions) === Number(usedBefore) && Number(usedAfter.purchased_sessions) === 3 && Number(usedAfter.amount_cents) === 28500, "原班已用堂數、已購同收款不變", usedAfter);
  const originStill = db.prepare("SELECT status FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?").get(linked.body.enrollment_id, classA.sessions[0].id);
  ok(originStill && originStill.status === "leave", "原堂保持請假", originStill);
  const bEnrollAfter = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classB.classId).n;
  ok(bEnrollAfter === bEnrollBefore, "補課訪客沒有加入 B 班付費名冊", { before: bEnrollBefore, after: bEnrollAfter });
  const visitorPaid = db.prepare("SELECT id FROM coach_term_enrollments WHERE class_id=? AND student_id=?").get(classB.classId, linked.body.student_id);
  ok(!visitorPaid, "補課學生沒有成為目標班付費學生");
  const aMoneyAfter = (await send("GET", "/api/coach/classes/" + classA.classId + "/term")).body.money;
  const bBoard = await send("GET", "/api/coach/classes/" + classB.classId + "/term");
  ok(aMoneyAfter.receivable === aMoneyBefore.receivable && aMoneyAfter.received === aMoneyBefore.received, "原班應收已收不變", aMoneyAfter);
  ok(bBoard.body.money.receivable === bMoneyBefore.receivable && bBoard.body.money.received === bMoneyBefore.received, "目標班學費總額不變", bBoard.body.money);
  const bSess = (bBoard.body.sessions || []).find((s) => s.id === classB.sessions[0].id);
  const visitor = ((bSess && bSess.makeup_visitors) || [])[0];
  ok(visitor && visitor.label === "補課" && visitor.original_class_title === "伸展 A 班" && visitor.original_date, "目標班直向名單分開顯示補課學生", visitor);
  const creditsAfter = db.prepare("SELECT credits FROM users WHERE id='stuLinked'").get().credits;
  ok(creditsAfter === creditsBefore, "錢包點數不變", { creditsBefore, creditsAfter });

  const studentView = await send("GET", "/api/student/term-leave", null, tokenStu);
  const studentRec = (studentView.body.records || []).find((r) => r.id === leaveId);
  ok(studentRec && studentRec.makeup_class_title === "伸展 B 班" && studentRec.entitlement_status === "booked", "學生頁讀到同一份補課紀錄", studentRec);

  console.log("🧪 6. 教練可為未連結學生記請假同補課，不同價錢要寫原因");
  const coachLeave = await send("POST", "/api/coach/term/enrollments/" + unlinked.body.enrollment_id + "/leave", {
    schedule_id: classA.sessions[2].id,
  });
  ok(coachLeave.status === 200 && coachLeave.body.record && coachLeave.body.record.entitlement_status === "unused", "教練可為未連結名冊學生記錄及時請假並發資格", coachLeave.body);
  const noReason = await send("POST", "/api/coach/term/leave-makeups/" + coachLeave.body.record.id + "/book", {
    schedule_id: classC.sessions[1].id,
  });
  ok(noReason.status === 400, "不同價錢補課沒有原因會拒絕", noReason.body);
  const coachBook = await send("POST", "/api/coach/term/leave-makeups/" + coachLeave.body.record.id + "/book", {
    schedule_id: classC.sessions[1].id,
    exception_reason: "學生指定要跟 C 班時間",
  });
  ok(coachBook.status === 200 && coachBook.body.record.same_group === false, "教練可批准跨組或不同價錢例外", coachBook.body);
  ok(coachBook.body.record.original_price_hkd === 95 && coachBook.body.record.makeup_price_hkd === 100, "紀錄兩邊每堂價錢", coachBook.body.record);
  ok(coachBook.body.record.price_decision === "higher_coach_decision_no_auto_charge", "轉去較高價錢只記教練決定，不自動收費", coachBook.body.record);
  ok(coachBook.body.record.exception_reason.indexOf("C 班") >= 0, "例外原因有記錄", coachBook.body.record);
  const cEnroll = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classC.classId).n;
  ok(cEnroll === 1, "例外補課仍不加入 C 班名冊", cEnroll);
  const creditsCoach = db.prepare("SELECT credits FROM users WHERE id='stuLinked'").get().credits;
  ok(creditsCoach === creditsBefore, "教練例外亦不會改錢包");

  const marked = await send("POST", "/api/coach/term/leave-makeups/" + leaveId + "/attendance", { status: "present" });
  ok(marked.status === 200 && marked.body.record.entitlement_status === "attended", "教練可為補課學生點名", marked.body.record);
  const afterEdit = await send("GET", "/api/student/term-leave", null, tokenStu);
  const edited = (afterEdit.body.records || []).find((r) => r.id === leaveId);
  ok(edited && edited.entitlement_status === "attended", "教練其後修改會出現在學生頁", edited);

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"') && page.includes("返回點名紙"), "打開期班仍然直接入直向點名名單");
  ok(page.includes("補課") && page.includes("makeup_visitors") && page.includes("補課組別") && page.includes("makeup-groups"), "教練頁有補課標示同組別綁定");
  const studentPage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/my-bookings.html"), "utf8");
  ok(studentPage.includes("期班請假同補課") && studentPage.includes("/student/term-leave") && studentPage.includes("預約補課"), "學生我的預約頁可以請假同預約補課");
  ok(!page.includes(".roster-name.over { color:#DC2626; }") && page.includes("備註：已超出已購堂數"), "超額姓名同備註樣式保持不變");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

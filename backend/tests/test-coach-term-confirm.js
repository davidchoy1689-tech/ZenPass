#!/usr/bin/env node
/** 期班直向名單完成／確認：儲存未存收款、空白保持空白、結算快照、唔重複扣堂、預設直向名單。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-confirm-" + Date.now() + ".db");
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
addUser("coachA", "蔡振輝", "60009001", "coach", 1, 12);
addUser("coachB", "黃教練", "60009002", "coach", 1, 8);
addUser("admin1", "平台管理", "60009003", "platform_manager", 0, 0);

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenA = tok("coachA", "coach");
const tokenB = tok("coachB", "coach");
const tokenAdmin = tok("admin1", "platform_manager");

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

  console.log("🧪 1. 完成／確認會儲存未撳儲存收款的欄位，空白保持空白");
  const created = await send("POST", "/api/coach/classes", {
    title: "完成確認測試班",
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
  ok(created.status === 201, "建立確認測試班", created.body);
  const classId = created.body.data.id;
  const sid = db.prepare("SELECT id FROM class_schedules WHERE class_id=? ORDER BY start_time").get(classId).id;
  const paid = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "已填收款" });
  const hung = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "李紅蘭" });
  const stanley = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "Stanley" });
  const lok = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "駱玉英" });
  ok(paid.status === 201 && hung.status === 201 && stanley.status === 201 && lok.status === 201, "加入已填同空白學生");

  await send("POST", "/api/coach/term/enrollments/" + paid.body.enrollment_id + "/attendance", { schedule_id: sid, status: "present" });
  await send("POST", "/api/coach/term/enrollments/" + hung.body.enrollment_id + "/attendance", { schedule_id: sid, status: "leave" });
  await send("POST", "/api/coach/term/enrollments/" + stanley.body.enrollment_id + "/attendance", { schedule_id: sid, status: "absent" });
  await send("POST", "/api/coach/term/enrollments/" + lok.body.enrollment_id + "/attendance", { schedule_id: sid, status: "present" });

  const beforePay = await send("GET", "/api/coach/classes/" + classId + "/term");
  const hungBefore = (beforePay.body.students || []).find((s) => s.name === "李紅蘭");
  ok(hungBefore && hungBefore.purchased_sessions == null && hungBefore.amount_received == null, "確認前李紅蘭堂數同金額留空", hungBefore);

  const creditsBefore = db.prepare("SELECT id, credits FROM users WHERE id IN ('coachA','coachB') ORDER BY id").all();
  const usedBefore = db.prepare("SELECT used_sessions FROM coach_term_enrollments WHERE id=?").get(lok.body.enrollment_id);

  const unmarkedBlock = await send("POST", "/api/coach/classes/" + classId + "/term/sessions/" + sid + "/confirm", {
    payments: [
      { enrollment_id: paid.body.enrollment_id, amount_received: 190, purchased_sessions: 2, payment_method: "cash" },
      { enrollment_id: hung.body.enrollment_id },
      { enrollment_id: stanley.body.enrollment_id, amount_received: "", purchased_sessions: "" },
      { enrollment_id: lok.body.enrollment_id, amount_received: null, purchased_sessions: null },
    ],
  });
  ok(unmarkedBlock.status === 200, "全部已點名後可以直接確認", unmarkedBlock.body);

  const confirmed = unmarkedBlock;
  const paidAfter = ((confirmed.body.board && confirmed.body.board.students) || []).find((s) => s.id === paid.body.enrollment_id);
  ok(paidAfter && paidAfter.amount_received === 190 && paidAfter.purchased_sessions === 2 && paidAfter.payment_method === "cash", "確認會儲存未撳儲存收款的金額、堂數同方式", paidAfter);
  for (const name of ["李紅蘭", "Stanley", "駱玉英"]) {
    const row = ((confirmed.body.board && confirmed.body.board.students) || []).find((s) => s.name === name);
    const dbRow = db.prepare("SELECT purchased_sessions, amount_cents FROM coach_term_enrollments WHERE id=?").get(row.id);
    ok(row && row.purchased_sessions == null && row.amount_received == null && dbRow.purchased_sessions == null && dbRow.amount_cents == null, name + " 空白堂數同金額保持空白，冇寫 0", { row, dbRow });
  }
  ok(confirmed.body.board.money.receivable === 190 && confirmed.body.board.money.received === 190 && confirmed.body.board.money.outstanding === 0, "應收跟已購堂數乘每堂價錢，空白唔計入", confirmed.body.board.money);

  console.log("🧪 2. 結算快照、唔扣 Credits、唔重複扣堂、確認後仍可改");
  const snap = confirmed.body.settlement;
  ok(snap && snap.confirmed_at && snap.present === 2 && snap.leave === 1 && snap.absent === 1 && snap.unmarked === 0, "快照記錄確認時間同出席請假缺席未點", snap);
  ok(snap && snap.receivable === 190 && snap.received === 190 && snap.outstanding === 0, "快照記錄當時應收已收未收", snap);
  const stored = db.prepare("SELECT * FROM coach_term_session_settlements WHERE class_id=? AND schedule_id=?").get(classId, sid);
  ok(stored && stored.confirmed_at && Number(stored.present_count) === 2 && Number(stored.receivable_cents) === 19000, "資料庫保存該堂結算紀錄", stored);
  const creditsAfter = db.prepare("SELECT id, credits FROM users WHERE id IN ('coachA','coachB') ORDER BY id").all();
  ok(JSON.stringify(creditsAfter) === JSON.stringify(creditsBefore), "確認唔改 Credits", { creditsBefore, creditsAfter });
  const usedAfter = db.prepare("SELECT used_sessions FROM coach_term_enrollments WHERE id=?").get(lok.body.enrollment_id);
  ok(Number(usedAfter.used_sessions) === Number(usedBefore.used_sessions), "確認唔會再扣已出席堂數", { usedBefore, usedAfter });
  const lokAfter = ((confirmed.body.board && confirmed.body.board.students) || []).find((s) => s.id === lok.body.enrollment_id);
  ok(lokAfter && lokAfter.used_sessions === 0 && lokAfter.remaining_sessions == null, "未購堂數學生確認後仍然唔扣堂", lokAfter);

  const sessAfter = ((confirmed.body.board && confirmed.body.board.sessions) || []).find((s) => s.id === sid);
  ok(sessAfter && sessAfter.settlement && sessAfter.settlement.stale === false, "剛確認後快照未過期", sessAfter && sessAfter.settlement);

  const recorrect = await send("POST", "/api/coach/term/enrollments/" + paid.body.enrollment_id + "/attendance", { schedule_id: sid, status: "leave" });
  const staleSess = ((recorrect.body.board && recorrect.body.board.sessions) || []).find((s) => s.id === sid);
  ok(recorrect.status === 200 && staleSess && staleSess.settlement && staleSess.settlement.stale === true, "確認後仍可改出席，快照標為要再次確認", staleSess && staleSess.settlement);
  const paidLeave = ((recorrect.body.board && recorrect.body.board.students) || []).find((s) => s.id === paid.body.enrollment_id);
  ok(paidLeave && paidLeave.used_sessions === 0, "確認後改請假會還原堂數，名單冇鎖", paidLeave);

  const reconfirm = await send("POST", "/api/coach/classes/" + classId + "/term/sessions/" + sid + "/confirm", {
    confirm_unmarked: true,
    payments: [{ enrollment_id: paid.body.enrollment_id, amount_received: 190, purchased_sessions: 2, payment_method: "payme" }],
  });
  ok(reconfirm.status === 200 && reconfirm.body.settlement && reconfirm.body.settlement.leave === 2 && reconfirm.body.settlement.stale === false, "再次確認會更新該堂結算紀錄", reconfirm.body.settlement);
  const paidMethod = ((reconfirm.body.board && reconfirm.body.board.students) || []).find((s) => s.id === paid.body.enrollment_id);
  ok(paidMethod && paidMethod.payment_method === "payme", "再次確認可以更新付款方式", paidMethod);

  console.log("🧪 3. 未點名要警告，空白唔當缺席；其他教練唔可以確認");
  const blankClass = await send("POST", "/api/coach/classes", {
    title: "未點名確認測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(96), end_time: fmt(97) }],
  });
  const blankId = blankClass.body.data.id;
  const blankSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(blankId).id;
  const a = await send("POST", "/api/coach/classes/" + blankId + "/term/students", { name: "已點" });
  const b = await send("POST", "/api/coach/classes/" + blankId + "/term/students", { name: "未點甲" });
  const c = await send("POST", "/api/coach/classes/" + blankId + "/term/students", { name: "未點乙" });
  await send("POST", "/api/coach/term/enrollments/" + a.body.enrollment_id + "/attendance", { schedule_id: blankSid, status: "present" });
  const warn = await send("POST", "/api/coach/classes/" + blankId + "/term/sessions/" + blankSid + "/confirm", { payments: [] });
  ok(warn.status === 409 && warn.body.code === "UNMARKED" && warn.body.unmarked_count === 2, "未點名會警告人數，未有確認", warn.body);
  const stillBlank = await send("GET", "/api/coach/classes/" + blankId + "/term");
  const unmarkedStu = (stillBlank.body.students || []).find((s) => s.id === b.body.enrollment_id);
  const unmarkedStatus = ((unmarkedStu && unmarkedStu.attendance && unmarkedStu.attendance[blankSid]) || {}).status || "unmarked";
  ok(unmarkedStatus === "unmarked", "警告後空白仍然唔當缺席", unmarkedStu);
  const forced = await send("POST", "/api/coach/classes/" + blankId + "/term/sessions/" + blankSid + "/confirm", { confirm_unmarked: true, payments: [] });
  ok(forced.status === 200 && forced.body.settlement && forced.body.settlement.unmarked === 2 && forced.body.settlement.absent === 0, "仍然確認會保存未點人數，空白唔寫缺席", forced.body.settlement);
  const afterForce = ((forced.body.board && forced.body.board.students) || []).find((s) => s.id === c.body.enrollment_id);
  const afterStatus = ((afterForce && afterForce.attendance && afterForce.attendance[blankSid]) || {}).status || "unmarked";
  ok(afterStatus === "unmarked", "仍然確認之後空白仍然係未點", afterForce);

  const otherConfirm = await send("POST", "/api/coach/classes/" + classId + "/term/sessions/" + sid + "/confirm", { confirm_unmarked: true }, tokenB);
  ok(otherConfirm.status === 403, "其他教練唔可以確認別人內部班", otherConfirm.body);
  const otherView = await send("GET", "/api/coach/classes/" + classId + "/term", null, tokenB);
  ok(otherView.status === 403, "其他教練仍然睇唔到別人內部班", otherView.body);
  const adminConfirm = await send("POST", "/api/coach/classes/" + classId + "/term/sessions/" + sid + "/confirm", { confirm_unmarked: true }, tokenAdmin);
  ok(adminConfirm.status === 200 && adminConfirm.body.settlement && adminConfirm.body.settlement.confirmed_at, "管理員可以確認", adminConfirm.body && adminConfirm.body.settlement);

  console.log("🧪 4. 打開期班仍然直接入直向名單，完成掣喺名單底部");
  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"') && page.includes("default_session_id"), "打開期班頁會直接入直向點名名單");
  ok(page.includes('backSheetRoll").onclick = () => { ROLL_SID = ""; VIEW = "sheet"; render(); }'), "全期點名紙仍然只喺返回點名紙之後");
  ok(page.includes("roster-who") && page.includes("grid-template-columns:78px 52px 52px") && page.includes("已點名") && page.includes("請假") && page.includes("缺席"), "直向名單維持左邊姓名、右邊已點名請假缺席");
  ok(page.includes("全部已點名") && page.includes('id="rollAll"'), "全部已點名仍然留喺直向名單");
  ok(page.includes("完成／確認") && page.includes('id="rollConfirm"') && page.includes("rollConfirmBar") && page.includes("再次確認") && page.includes("已確認"), "直向名單底部有完成／確認，確認後顯示已確認同再次確認");
  ok(page.includes("/confirm") && page.includes("collectRollPayments") && page.includes("尚有") && page.includes("仍然確認") && page.includes("返回點名"), "確認會儲存未存收款，未點名可返回或仍然確認");
  ok(page.includes("空白唔當缺席"), "頁面仍然寫明空白唔當缺席");
  ok(!page.includes('VIEW = "sheet";\n      OPENED_DEFAULT'), "預設畫面冇改做全期點名紙");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

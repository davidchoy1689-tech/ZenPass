#!/usr/bin/env node
/** 已驗證電郵認領教練名冊：自動連結、不自動連結、教練驗證電郵、電話不再認領、不發迎新卡、學費不變。 */
process.env.JWT_SECRET = "x".repeat(64);
process.env.ALLOW_DEV_RESET_TOKEN = "1";
const os = require("os");
const path = require("path");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-roster-claim-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const { getDb } = require("../src/services/database");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
require("../src/services/coach-term").ensureSchema(db);
require("../src/services/coach-students").ensureSchema(db);
require("../src/services/roster-claim").ensureSchema(db);
const claim = require("../src/services/roster-claim");
const students = require("../src/services/coach-students");
const term = require("../src/services/coach-term");

function addUser(id, name, email, phone, opts = {}) {
  db.prepare(
    `INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,email_verified,credits)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    email,
    name,
    phone,
    opts.coach ? "coach" : "user",
    opts.coach ? 1 : 0,
    opts.coach ? 1 : 0,
    opts.verified ? 1 : 0,
    opts.credits == null ? 0 : opts.credits,
  );
}

addUser("coachA", "蔡教練", "coach-a@t.hk", "60007001", { coach: true, verified: true });
addUser("stuMatch", "陳美玲", "mei@t.hk", "61110001", { verified: false, credits: 12 });
addUser("stuDup", "重複生", "dup@t.hk", "61110002", { verified: true });
addUser("stuDiff", "另一個名", "diff@t.hk", "61110003", { verified: true });
addUser("stuPhone", "電話生", "phone@t.hk", "62220000", { verified: false });
addUser("stuConfirm", "確認生", "confirm@t.hk", "61110004", { verified: true });
addUser("stuLinked", "已連生", "linked@t.hk", "61110005", { verified: true });

const tokenCoach = jwt.sign({ id: "coachA", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenConfirm = jwt.sign({ id: "stuConfirm", role: "user", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenMatch = jwt.sign({ id: "stuMatch", role: "user", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

const app = express();
app.use(express.json());
app.use("/api/auth", require("../src/routes/auth"));
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api", require("../src/routes/coach-students"));
app.use("/api", require("../src/routes/roster-claim"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();

function feesOf(studentId) {
  return claim.snapshotFees(db, studentId);
}

function passCount(userId) {
  try {
    return db.prepare("SELECT COUNT(*) n FROM user_passes WHERE user_id=?").get(userId).n;
  } catch (e) {
    return 0;
  }
}

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk) => fetch(base + url, {
    method,
    headers: Object.assign({ "content-type": "application/json" }, tk ? { authorization: "Bearer " + tk } : {}),
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  console.log("🧪 1. 教練可在名冊加入可選電郵，並保留出席同學費");
  const created = await send("POST", "/api/coach/classes", {
    title: "十二月伸展班",
    category: "身心伸展",
    duration: 60,
    max_participants: 12,
    price_hkd: 95,
    total_sessions: 4,
    description: "認領測試",
    venue: { name: "觀塘", address: "觀塘" },
    schedules: [
      { start_time: fmt(48), end_time: fmt(49) },
      { start_time: fmt(72), end_time: fmt(73) },
    ],
  }, tokenCoach);
  ok(created.status === 201, "建立期班", created.body);
  const classId = created.body.data.id;
  const sessions = db.prepare("SELECT id FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);

  const named = await send("POST", "/api/coach/classes/" + classId + "/term/students", {
    name: "陳美玲",
    email: "mei@t.hk",
  }, tokenCoach);
  ok(named.status === 201 && named.body.student_id, "可加入帶電郵的名冊學生", named.body);
  const inviteId = named.body.student_id;
  const inv = db.prepare("SELECT * FROM student_onboarding_invites WHERE id=?").get(inviteId);
  ok(inv && inv.student_name === "陳美玲" && inv.email === "mei@t.hk" && String(inv.phone || "") === "", "名冊保存姓名同電郵，電話可留空", inv);

  const enroll = db.prepare("SELECT * FROM coach_term_enrollments WHERE student_id=?").get(inviteId);
  const paid = await send("PATCH", "/api/coach/term/enrollments/" + enroll.id, {
    purchased_sessions: 4,
    amount_received: 380,
    payment_method: "cash",
    email: "mei@t.hk",
  }, tokenCoach);
  ok(paid.status === 200, "寫入已購堂數同已收金額", paid.body);
  const marked = await send("POST", "/api/coach/term/enrollments/" + enroll.id + "/attendance", {
    schedule_id: sessions[0].id,
    status: "present",
  }, tokenCoach);
  ok(marked.status === 200, "寫入出席", marked.body);
  const before = feesOf(inviteId);
  ok(before.purchased_sessions === 4 && before.amount_cents === 38000 && before.present_count === 1, "認領前學費同出席已記錄", before);
  const creditsBefore = db.prepare("SELECT credits FROM users WHERE id='stuMatch'").get().credits;
  const passesBefore = passCount("stuMatch");

  console.log("🧪 2. 未驗證電郵不會連結");
  const unverified = claim.tryAutoClaim(db, "stuMatch");
  ok(unverified.claimed === 0 && unverified.reason === "EMAIL_UNVERIFIED", "未驗證電郵不自動連結", unverified);
  ok(!db.prepare("SELECT matched_user_id FROM student_onboarding_invites WHERE id=?").get(inviteId).matched_user_id, "名冊仍未連結");

  const phoneOnly = students.matchOnRegister(db, { id: "stuPhone", phone: "62220000", email_verified: 0 });
  db.prepare(
    `INSERT INTO student_onboarding_invites (id,coach_id,student_name,phone,email,token,status)
     VALUES ('invPhone','coachA','電話生','62220000','','tokphone','pending')`,
  ).run();
  const phoneBind = students.matchAndBind(db, "coachA");
  const phoneReg = students.matchOnRegister(db, { id: "stuPhone", phone: "62220000" });
  ok(phoneBind.matched === 0 && phoneReg.matched === 0, "未驗證電話不再自動認領", { phoneBind, phoneReg, phoneOnly });
  ok(!db.prepare("SELECT matched_user_id FROM student_onboarding_invites WHERE id='invPhone'").get().matched_user_id, "電話相符仍未連結");

  console.log("🧪 3. 已驗證電郵 + 姓名電郵相符，只連結一筆未認領紀錄");
  db.prepare("UPDATE users SET email_verified=1 WHERE id='stuMatch'").run();
  const verifyTok = "a".repeat(48);
  db.prepare("UPDATE users SET verification_token=?, verification_token_expires=datetime('now','+1 day') WHERE id='stuMatch'").run(verifyTok);
  db.prepare("UPDATE users SET email_verified=0 WHERE id='stuMatch'").run();
  const verified = await send("GET", "/api/auth/verify-email?token=" + verifyTok);
  ok(verified.status === 200 && Number(verified.body.roster_claimed) === 1, "驗證電郵後自動連結", verified.body);
  const linked = db.prepare("SELECT * FROM student_onboarding_invites WHERE id=?").get(inviteId);
  ok(linked.matched_user_id === "stuMatch", "連結到原本名冊列", linked);
  ok(db.prepare("SELECT COUNT(*) n FROM student_onboarding_invites WHERE coach_id='coachA' AND student_name='陳美玲'").get().n === 1, "沒有另開第二個學生紀錄");
  const after = feesOf(inviteId);
  ok(JSON.stringify(before) === JSON.stringify(after), "認領不改學費、已購堂數同出席", { before, after });
  ok(db.prepare("SELECT credits FROM users WHERE id='stuMatch'").get().credits === creditsBefore, "認領不改 Credits");
  ok(passCount("stuMatch") === passesBefore, "認領不發迎新體驗卡");
  const welcome = db.prepare("SELECT COUNT(*) n FROM user_passes WHERE notes LIKE '%迎新%'").get();
  ok(!welcome || Number(welcome.n) === 0, "沒有迎新體驗卡紀錄", welcome);

  console.log("🧪 4. 重複或已連結紀錄不會自動連結");
  db.prepare(
    `INSERT INTO student_onboarding_invites (id,coach_id,student_name,phone,email,token,status)
     VALUES ('dup1','coachA','重複生','','dup@t.hk','tokdup1','pending'),
            ('dup2','coachA','重複生','','dup@t.hk','tokdup2','pending')`,
  ).run();
  const dup = claim.tryAutoClaim(db, "stuDup");
  ok(dup.claimed === 0 && dup.reason === "DUPLICATE", "重複未認領紀錄不自動連結", dup);
  ok(!db.prepare("SELECT matched_user_id FROM student_onboarding_invites WHERE id='dup1'").get().matched_user_id, "重複列保持未連結");

  db.prepare(
    `INSERT INTO student_onboarding_invites (id,coach_id,student_name,phone,email,token,status,matched_user_id)
     VALUES ('already1','coachA','已連生','','linked@t.hk','tokalready','pending','someoneElse')`,
  ).run();
  const already = claim.tryAutoClaim(db, "stuLinked");
  ok(already.claimed === 0 && already.reason === "ALREADY_LINKED", "已連結紀錄不自動連結", already);

  db.prepare(
    `INSERT INTO student_onboarding_invites (id,coach_id,student_name,phone,email,token,status)
     VALUES ('diff1','coachA','名冊原名','','diff@t.hk','tokdiff','pending')`,
  ).run();
  const mismatch = claim.tryAutoClaim(db, "stuDiff");
  ok(mismatch.claimed === 0 && mismatch.reason === "NAME_MISMATCH", "姓名不同不自動連結", mismatch);

  console.log("🧪 5. 教練驗證電郵要學生確認先連結");
  db.prepare(
    `INSERT INTO student_onboarding_invites (id,coach_id,student_name,phone,email,token,status)
     VALUES ('cfm1','coachA','名冊確認名','','confirm@t.hk','tokcfm','pending')`,
  ).run();
  const beforeConfirmFees = feesOf("cfm1");
  const sent = await send("POST", "/api/coach/students/cfm1/claim-verification", {}, tokenCoach);
  ok(sent.status === 200 && sent.body.sent, "教練可發出認領驗證電郵", sent.body);
  ok(!db.prepare("SELECT matched_user_id FROM student_onboarding_invites WHERE id='cfm1'").get().matched_user_id, "發出電郵後仍未連結，要等學生確認");
  const reqRow = db.prepare("SELECT * FROM roster_claim_requests WHERE invite_id='cfm1' AND status='pending'").get();
  ok(reqRow && reqRow.token, "已建立待確認邀請", reqRow);

  const preview = await send("GET", "/api/student/roster-claim/preview?token=" + reqRow.token);
  ok(preview.status === 200 && preview.body.needs_confirmation, "學生可看到待確認狀態", preview.body);

  const noAuth = await send("POST", "/api/student/roster-claim/confirm", { token: reqRow.token });
  ok(noAuth.status === 401, "未登入不能確認", noAuth.body);

  const confirmed = await send("POST", "/api/student/roster-claim/confirm", { token: reqRow.token }, tokenConfirm);
  ok(confirmed.status === 200 && confirmed.body.success, "學生確認後才連結", confirmed.body);
  ok(db.prepare("SELECT matched_user_id FROM student_onboarding_invites WHERE id='cfm1'").get().matched_user_id === "stuConfirm", "確認後連結到該學生");
  ok(JSON.stringify(beforeConfirmFees) === JSON.stringify(feesOf("cfm1")), "確認連結不改學費");
  ok(passCount("stuConfirm") === 0, "確認連結不發迎新體驗卡");

  const alreadySend = await send("POST", "/api/coach/students/cfm1/claim-verification", {}, tokenCoach);
  ok(alreadySend.status === 409, "已連結後不能再自動當未認領發出", alreadySend.body);

  console.log("🧪 6. 頁面保持直向點名，並有電郵欄同確認頁");
  const fs = require("fs");
  const termPage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(termPage.includes('id="newEmail"') && termPage.includes("電郵（可留空，認領用）"), "期班名冊可填電郵");
  ok(termPage.includes("openDefaultRoll") && termPage.includes('VIEW = "roll"'), "打開期班仍然直接入直向點名名單");
  ok(termPage.includes("roster-who") && termPage.includes("grid-template-columns:78px 52px 52px"), "直向名單排版不變");
  const claimPage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/claim-roster.html"), "utf8");
  ok(claimPage.includes("確認連結此名冊") && claimPage.includes("不會發出迎新體驗卡"), "學生確認頁說明不會發迎新卡");
  const authSrc = fs.readFileSync(path.join(__dirname, "../src/routes/auth.js"), "utf8");
  ok(authSrc.includes("tryAutoClaim") && !authSrc.includes("matchOnRegister"), "驗證電郵後才認領，註冊不再電話相認");

  console.log(`\n${bad === 0 ? "✅" : "❌"} ${pass} passed, ${bad} failed`);
  server.close();
  process.exit(bad === 0 ? 0 : 1);
});

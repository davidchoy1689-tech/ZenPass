#!/usr/bin/env node
/** 期班可見範圍、管理員例外、公開班只可睇、十二月內部班匯入、過去日期。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-vis-" + Date.now() + ".db");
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
try { db.exec("ALTER TABLE users ADD COLUMN coach_slug TEXT"); } catch (e) {}
const access = require("../src/services/class-access");
const importer = require("../scripts/import-dec-2026-mindbody-term");
const explore = require("../src/routes/public-explore");
explore.ensureExploreSchema(db);

function addUser(id, name, phone, role, coach = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, role, coach, coach ? 1 : 0);
}
addUser("coachA", "蔡振輝", "60008001", "coach", 1);
addUser("coachB", "黃教練", "60008002", "coach", 1);
addUser("admin1", "平台管理", "60008003", "platform_manager");
addUser("staff1", "平台職員", "60008004", "platform_staff");

const tok = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenA = tok("coachA", "coach");
const tokenB = tok("coachB", "coach");
const tokenAdmin = tok("admin1", "platform_manager");
const tokenStaff = tok("staff1", "platform_staff");

const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api/classes", require("../src/routes/classes"));
app.use("/api/bookings", require("../src/routes/bookings"));
app.use("/api/public/explore", explore);

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenA, extra = {}) => fetch(base + url, {
    method,
    headers: Object.assign({ "content-type": "application/json", authorization: tk ? "Bearer " + tk : undefined }, extra),
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 內部班：所屬教練可睇可改，其他教練唔得，管理員可以");
  const created = await send("POST", "/api/coach/classes", {
    title: "內部可見測試班",
    category: "身心伸展",
    duration: 120,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 2,
    venue: { name: "楓樹窩體育館（活動室）", address: "青衣" },
    schedules: [
      { start_time: fmt(48), end_time: fmt(50) },
      { start_time: fmt(72), end_time: fmt(74) },
    ],
  });
  ok(created.status === 201 && created.body.data.booking_open === 0, "測試班保持內部", created.body);
  const classId = created.body.data.id;
  const ownerView = await send("GET", "/api/coach/classes/" + classId + "/term");
  ok(ownerView.status === 200 && ownerView.body.class.can_edit === true, "所屬教練可以睇自己內部班", ownerView.body && ownerView.body.class);
  const added = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "內部生" });
  ok(added.status === 201, "所屬教練可以改自己內部班", added.body);
  const otherView = await send("GET", "/api/coach/classes/" + classId + "/term", null, tokenB);
  ok(otherView.status === 403, "其他教練唔可以睇內部班期班資料", otherView.body);
  const otherEdit = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "偷加" }, tokenB);
  ok(otherEdit.status === 403, "其他教練唔可以改內部班", otherEdit.body);
  const otherSessions = await send("GET", "/api/coach/classes/" + classId + "/sessions", null, tokenB);
  ok(otherSessions.status === 403, "其他教練唔可以讀內部班時段", otherSessions.body);
  const publicPeek = await send("GET", "/api/classes/" + classId, null, tokenB);
  ok(publicPeek.status === 404, "未公開內部班唔會經課程詳情漏出", publicPeek.body);
  const adminView = await send("GET", "/api/coach/classes/" + classId + "/term", null, tokenAdmin);
  ok(adminView.status === 200 && adminView.body.class.can_edit === true && (adminView.body.students || []).some((s) => s.name === "內部生"), "platform_manager 可以睇其他教練內部班", adminView.body && adminView.body.class);
  const adminEdit = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "管理員加入" }, tokenAdmin);
  ok(adminEdit.status === 201, "管理員可以改其他教練內部班", adminEdit.body);
  const staffView = await send("GET", "/api/coach/classes/" + classId + "/term", null, tokenStaff);
  ok(staffView.status === 403, "platform_staff 唔當班務管理員", staffView.body);

  console.log("🧪 2. 公開班：其他教練可睇不可改，並可用現有預約");
  const pubId = "cls-public-term";
  const pubSid = "sch-public-term";
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status,booking_open,venue_name,total_sessions)
    VALUES (?,?, '公開伸展班','身心伸展',120,8,140,14,'active',1,'楓樹窩體育館',1)`).run(pubId, "coachA");
  db.prepare(`INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,platform_listing,own_reserved)
    VALUES (?,?,?,?,8,0,'available',1,0,0)`).run(pubSid, pubId, fmt(60), fmt(62));
  const otherPubView = await send("GET", "/api/coach/classes/" + pubId + "/term", null, tokenB);
  ok(otherPubView.status === 200 && otherPubView.body.class.can_edit === false && otherPubView.body.class.visibility === "public", "其他教練可以睇公開班期班頁", otherPubView.body && otherPubView.body.class);
  const otherPubEdit = await send("POST", "/api/coach/classes/" + pubId + "/term/students", { name: "偷改公開" }, tokenB);
  ok(otherPubEdit.status === 403, "其他教練唔可以改公開班期班", otherPubEdit.body);
  const otherPubPay = await send("PATCH", "/api/coach/term/enrollments/missing", { amount_received: 1 }, tokenB);
  ok(otherPubPay.status === 404 || otherPubPay.status === 403, "其他教練改公開班收款會被拒", otherPubPay.body);
  db.prepare("UPDATE users SET credits=100, penalty_consent=1 WHERE id='coachB'").run();
  const booked = await send("POST", "/api/bookings", {
    schedule_id: pubSid,
    class_id: pubId,
    payment_type: "credits",
    penalty_consent: true,
  }, tokenB, { "Idempotency-Key": "term-vis-book-1" });
  ok(booked.status === 201 || booked.status === 200, "其他教練可用現有預約流程報公開班", booked.body);

  console.log("🧪 3. 過去日期用香港時間判斷，扣堂規則不變");
  ok(access.sessionIsPast({ end_time: "2026-12-15T06:00:00.000Z" }, Date.parse("2026-12-25T00:00:00.000Z")) === true, "完結時間已過就算過去");
  ok(access.sessionIsPast({ end_time: "2026-12-29T06:00:00.000Z" }, Date.parse("2026-12-25T00:00:00.000Z")) === false, "未來完結時間維持未過去");
  ok(access.sessionIsPast({ start_time: "2026-12-25" }, Date.parse("2026-12-25T04:00:00.000Z")) === false, "只存日期時，今日未過去");
  ok(access.sessionIsPast({ start_time: "2026-12-24" }, Date.parse("2026-12-25T04:00:00.000Z")) === true, "只存日期時，早過今日先算過去");
  ok(access.sessionIsPast({ start_time: "2026-12-25T04:00:00.000Z" }, Date.parse("2026-12-25T05:00:00.000Z")) === false, "今日未有完結時間，即使已開始都維持正常");
  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("sessionPast") && page.includes("datehead.past") && page.includes("#94A3B8"), "期班頁會把過去日期顯示成灰色");
  ok(page.includes("Asia/Hong_Kong") && page.includes("HkTime.today"), "過去日期用香港時間");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"') && page.includes("default_session_id"), "打開期班頁會直接入直向點名名單");
  ok(page.includes("完成／確認") && page.includes('id="rollConfirm"'), "直向名單底部有完成／確認");
  ok(page.includes('backSheetRoll").onclick = () => { ROLL_SID = ""; VIEW = "sheet"; render(); }'), "返回點名紙仍然打開全期點名紙");
  ok(page.includes('if (!sess) { VIEW = "sheet"; render(); return; }'), "冇時段時直向名單會退返點名紙，唔會壞頁");
  const mixed = [
    { id: "d1", start_time: "2026-12-01T04:00:00.000Z", end_time: "2026-12-01T06:00:00.000Z", status: "available" },
    { id: "d8", start_time: "2026-12-08T04:00:00.000Z", end_time: "2026-12-08T06:00:00.000Z", status: "available" },
    { id: "d15", start_time: "2026-12-15T04:00:00.000Z", end_time: "2026-12-15T06:00:00.000Z", status: "available" },
    { id: "d29", start_time: "2026-12-29T04:00:00.000Z", end_time: "2026-12-29T06:00:00.000Z", status: "available" },
  ];
  const nowDec = Date.parse("2026-12-26T00:00:00.000Z");
  ok(access.defaultTermSession(mixed, nowDec).id === "d29", "預設打開下一堂未完結時段", access.defaultTermSession(mixed, nowDec));
  ok(access.sessionIsPast(mixed[3], nowDec) === false, "未來預設堂標題維持正常");
  const allPast = mixed.map((s) => Object.assign({}, s));
  ok(access.defaultTermSession(allPast, Date.parse("2026-12-30T00:00:00.000Z")).id === "d29", "全部完結後打開最近一堂");
  ok(access.sessionIsPast(allPast[3], Date.parse("2026-12-30T00:00:00.000Z")) === true, "過去預設堂標題用灰色規則");
  ok(access.defaultTermSession([], nowDec) == null, "冇時段時冇預設堂");

  console.log("🧪 4. 十二月內部班匯入：預覽、寫入本機庫、重跑唔重複、唔公開、唔寫出席");
  ok(importer.recordedTotal() === 5890, "記錄收款合計 5890", importer.recordedTotal());
  ok(importer.STUDENTS.length === 20 && importer.STUDENTS[0].name === "美娜" && importer.STUDENTS[19].name === "Sue Pang", "二十位學生次序正確");
  ok(importer.STUDENTS.find((s) => s.name === "李紅蘭").amount == null && importer.STUDENTS.find((s) => s.name === "Stanley").sessions == null && importer.STUDENTS.find((s) => s.name === "駱玉英").amount == null, "未寫金額的三位保持空白");
  const dry = importer.planImport(db, {});
  ok(dry.ok && dry.class_exists === false && dry.would_write.students.length === 20 && dry.would_write.publish === false, "預覽會建立內部班同二十位學生", dry.error || dry.class_exists);
  const classId2 = importer.applyImport(db, dry);
  const again = importer.planImport(db, {});
  ok(again.ok && again.class_exists === true && again.would_write.students.every((s) => s.student_exists && s.enrollment_exists), "重跑會對上已有名冊，唔會當新學生", again.would_write && again.would_write.students[0]);
  importer.applyImport(db, again);
  const n = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classId2).n;
  ok(n === 20, "重跑之後仍然係二十位", n);
  const cls = db.prepare("SELECT booking_open, price_hkd, total_sessions, venue_name FROM classes WHERE id=?").get(classId2);
  ok(Number(cls.booking_open) === 0 && Number(cls.price_hkd) === 95 && Number(cls.total_sessions) === 4, "十二月班保持內部，每堂 95", cls);
  const listed = db.prepare("SELECT COUNT(*) n FROM class_schedules WHERE class_id=? AND (COALESCE(booking_open,0)=1 OR COALESCE(platform_listing,0)=1)").get(classId2).n;
  ok(listed === 0, "十二月班冇放上平台");
  const att = db.prepare("SELECT COUNT(*) n FROM coach_term_attendance WHERE class_id=?").get(classId2).n;
  ok(att === 0, "冇發明過去出席");
  const phones = db.prepare("SELECT phone FROM student_onboarding_invites WHERE coach_id=? AND student_name IN ('美娜','Stanley')").all("coachA");
  ok(phones.every((p) => String(p.phone || "") === ""), "冇發明電話", phones);
  const board = await send("GET", "/api/coach/classes/" + classId2 + "/term");
  ok(board.status === 200 && board.body.money.received === 5890, "期班已收合計 5890", board.body && board.body.money);
  const blank = (board.body.students || []).find((s) => s.name === "李紅蘭");
  ok(blank && blank.purchased_sessions == null && blank.amount_received == null, "李紅蘭堂數同金額留空", blank);
  const tanny = (board.body.students || []).find((s) => s.name === "Tanny");
  ok(tanny && tanny.purchased_sessions === 2 && tanny.amount_received === 190 && tanny.payment_method === "payme", "Tanny 記 190 PayMe 同 2 堂", tanny);
  const otherDec = await send("GET", "/api/coach/classes/" + classId2 + "/term", null, tokenB);
  ok(otherDec.status === 403, "其他教練仍然睇唔到十二月內部班", otherDec.body);
  const dates = (board.body.sessions || []).map((s) => ({ date: String(s.start_time).slice(0, 10), past: s.past, id: s.id }));
  ok(dates.length === 4, "十二月班有四堂", dates);
  const nextOpen = (board.body.sessions || []).find((s) => !s.past);
  const lastSess = (board.body.sessions || [])[(board.body.sessions || []).length - 1];
  if (nextOpen) {
    ok(board.body.default_session_id && board.body.default_session_id === nextOpen.id, "十二月班預設打開下一堂未完結時段", { def: board.body.default_session_id, next: nextOpen && nextOpen.id, dates });
    ok(String(nextOpen.start_time).indexOf("2026-12-29") === 0, "而家十二月班下一堂係 29 Dec", nextOpen);
  } else {
    ok(board.body.default_session_id && lastSess && board.body.default_session_id === lastSess.id, "十二月班全部完結後預設打開最近一堂", { def: board.body.default_session_id, last: lastSess && lastSess.id, dates });
    ok(lastSess && String(lastSess.start_time).indexOf("2026-12-29") === 0 && lastSess.past === true, "十二月班最近一堂係已過去的 29 Dec", lastSess);
  }

  const src = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
  ok(!/import-dec-2026-mindbody-term/.test(src), "啟動程式冇自動匯入十二月學生");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

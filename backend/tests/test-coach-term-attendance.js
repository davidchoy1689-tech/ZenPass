#!/usr/bin/env node
/** 期班點名：部分堂數、出席扣一次、請假缺席不扣、超額出席、應收已收未收、只填姓名、剩餘席位。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-term-" + Date.now() + ".db");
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
const explore = require("../src/routes/public-explore");
explore.ensureExploreSchema(db);

function addUser(id, name, phone, coach = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, coach ? "coach" : "user", coach, coach ? 1 : 0);
}
addUser("coachA", "蔡教練", "60007001", 1);
addUser("coachB", "黃教練", "60007002", 1);

const tokenA = jwt.sign({ id: "coachA", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenB = jwt.sign({ id: "coachB", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));
app.use("/api/coach", require("../src/routes/coach-term"));
app.use("/api", require("../src/routes/coach-students"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();
const listed = (sid) => explore.listExplore(db, { limit: 300 }).classes.find((c) => c.schedule_id === sid);

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const send = (method, url, body, tk = tokenA) => fetch(base + url, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  console.log("🧪 1. 建立內部期班，只保留教練填入的時段");
  const created = await send("POST", "/api/coach/classes", {
    title: "身心伸展班 測試期",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 4,
    description: "四堂期班",
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [
      { start_time: fmt(48), end_time: fmt(49) },
      { start_time: fmt(72), end_time: fmt(73) },
      { start_time: fmt(96), end_time: fmt(97) },
      { start_time: fmt(120), end_time: fmt(121) },
    ],
  });
  ok(created.status === 201 && created.body.data.booking_open === 0, "期班預設內部", created.body);
  const classId = created.body.data.id;
  const sessions = db.prepare("SELECT id, start_time, booking_open FROM class_schedules WHERE class_id=? ORDER BY start_time").all(classId);
  ok(sessions.length === 4 && sessions.every((s) => Number(s.booking_open) === 0), "四個指定時段，沒有自動加每週日子", sessions.length);
  ok(!listed(sessions[0].id), "未放剩餘席位前唔喺探索頁");

  console.log("🧪 2. 只填姓名加入名冊");
  const named = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "測試生甲" });
  ok(named.status === 201 && named.body.student_id, "只填姓名可以加入", named.body);
  const inv = db.prepare("SELECT student_name, phone FROM student_onboarding_invites WHERE id=?").get(named.body.student_id);
  ok(inv && inv.student_name === "測試生甲" && String(inv.phone || "") === "", "名冊學生可以未有電話", inv);
  const phoneBlocked = await send("POST", "/api/coach/students", { name: "舊名冊", phone: "" });
  ok(phoneBlocked.status === 400, "舊學生名冊仍然要 8 位電話，但唔阻期班只填姓名");
  const other = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "偷加" }, tokenB);
  ok(other.status === 403, "其他教練唔可以加入名冊");

  const unpaid = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "測試生乙" });
  ok(unpaid.status === 201, "第二位只填姓名", unpaid.body);

  console.log("🧪 3. 部分已購堂數，金額可建議堂數但可分開改");
  const eid = named.body.enrollment_id;
  const paid = await send("PATCH", "/api/coach/term/enrollments/" + eid, { amount_received: 285, payment_method: "payme" });
  ok(paid.status === 200, "記錄 PayMe 285", paid.body && paid.body.money);
  let board = paid.body.board;
  let stu = (board.students || []).find((s) => s.id === eid);
  ok(stu && stu.purchased_sessions === 3 && stu.remaining_sessions === 3, "285 建議 3 堂，開始餘額 3", stu);
  ok(stu.payment_method === "payme" && stu.amount_received === 285, "付款方式只作紀錄", stu);
  const edited = await send("PATCH", "/api/coach/term/enrollments/" + eid, { purchased_sessions: 3, amount_received: 200, payment_method: "cash" });
  stu = (edited.body.board.students || []).find((s) => s.id === eid);
  ok(stu && stu.purchased_sessions === 3 && stu.amount_received === 200, "已購堂數可以同已收金額分開改", stu);

  const unpaidBoard = await send("GET", "/api/coach/classes/" + classId + "/term");
  const unpaidStu = (unpaidBoard.body.students || []).find((s) => s.student_id === unpaid.body.student_id);
  ok(unpaidStu && unpaidStu.purchased_sessions == null && unpaidStu.payment_recorded === false, "未記錄付款保持未標記，不當已付", unpaidStu);

  console.log("🧪 4. 出席扣一堂，同一堂只扣一次；請假缺席不扣；取消還原");
  const s1 = sessions[0].id, s2 = sessions[1].id, s3 = sessions[2].id, s4 = sessions[3].id;
  let marked = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "present" });
  stu = (marked.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 2 && stu.used_sessions === 1, "出席扣一堂，剩 2", stu);
  marked = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "present" });
  stu = (marked.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 2 && stu.used_sessions === 1, "同一堂再標出席唔會再扣", stu);

  const leave = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s2, status: "leave" });
  stu = (leave.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 2, "請假不扣堂", stu);
  const absent = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s3, status: "absent" });
  stu = (absent.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 2, "缺席不扣堂", stu);

  const undo = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "leave" });
  stu = (undo.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 3 && stu.used_sessions === 0, "出席改請假會還原一堂", stu);
  await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "present" });

  console.log("🧪 5. 套票簽到扣一堂唔會重複扣同一出席");
  const pkg = require("../src/services/coach-students").addPackage(db, "coachA", named.body.student_id, {
    title: "身心伸展班 測試期", total_sessions: 3, amount: 285, start_date: "2026-12-01",
  });
  ok(!!pkg.package, "建立對應套票", pkg);
  await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "unmarked" });
  await send("PATCH", "/api/coach/term/enrollments/" + eid, { purchased_sessions: 3 });
  const date1 = require("../src/services/coach-term").hktDate(sessions[0].start_time);
  const firstTerm = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s1, status: "present" });
  stu = (firstTerm.body.board.students || []).find((s) => s.id === eid);
  ok(stu.used_sessions === 1, "期班出席先扣一堂", stu);
  const afterTermPkg = db.prepare("SELECT used_sessions FROM coach_student_packages WHERE id=?").get(pkg.package.id);
  ok(Number(afterTermPkg.used_sessions) === 1, "期班出席會同步套票扣一堂", afterTermPkg);
  const pkgAtt = require("../src/services/coach-students").markPackageAttendance(db, "coachA", pkg.package.id, { attended_on: date1 });
  ok(pkgAtt.error === "ALREADY_MARKED" || (!pkgAtt.error && pkgAtt.package && pkgAtt.package.used_sessions === 1), "同一日套票簽到唔會再扣", pkgAtt);
  const afterPkg = db.prepare("SELECT used_sessions FROM coach_student_packages WHERE id=?").get(pkg.package.id);
  ok(Number(afterPkg.used_sessions) === 1, "期班已扣之後，套票仍然只扣一次", afterPkg);
  board = (await send("GET", "/api/coach/classes/" + classId + "/term")).body;
  stu = (board.students || []).find((s) => s.id === eid);
  ok(stu.used_sessions === 1 && stu.remaining_sessions === 2, "套票簽到冇令期班再扣多一堂", stu);

  console.log("🧪 6. 餘額 0 仍可出席，記超額，並可列出已出席日期");
  await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s2, status: "present" });
  await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s3, status: "present" });
  board = (await send("GET", "/api/coach/classes/" + classId + "/term")).body;
  stu = (board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 0 && stu.balance_zero === true, "上滿已購堂數後餘額 0", stu);
  const over = await send("POST", "/api/coach/term/enrollments/" + eid + "/attendance", { schedule_id: s4, status: "present" });
  stu = (over.body.board.students || []).find((s) => s.id === eid);
  ok(stu.remaining_sessions === 0 && stu.overage_sessions === 1, "餘額 0 仍記錄出席並標超額，不加收", stu);
  ok(stu.purchased_sessions === 3 && stu.attendance && stu.attendance[s4] && stu.attendance[s4].status === "present" && stu.attendance[s4].overage === true, "超額仍記已點名，堂數資料足夠顯示超出堂數", stu);
  const hist = await send("GET", "/api/coach/term/enrollments/" + eid + "/history");
  ok(hist.status === 200 && (hist.body.dates || []).length === 4, "出席紀錄列出已出席日期", hist.body.dates);
  ok((hist.body.dates || []).some((d) => d.overage), "超額出席有標示", hist.body.dates);

  const unpaidEid = unpaidStu && unpaidStu.id;
  const unpaidPresent = await send("POST", "/api/coach/term/enrollments/" + unpaidEid + "/attendance", { schedule_id: s1, status: "present" });
  const unpaidAfter = ((unpaidPresent.body.board && unpaidPresent.body.board.students) || []).find((s) => s.id === unpaidEid);
  ok(unpaidPresent.status === 200 && unpaidAfter && unpaidAfter.attendance[s1] && unpaidAfter.attendance[s1].status === "present", "未記錄付款學生仍可記已點名", unpaidAfter);
  ok(unpaidAfter && unpaidAfter.purchased_sessions == null && unpaidAfter.amount_received == null && unpaidAfter.payment_recorded === false, "空白已購堂數同金額保持空白，唔寫成 0", unpaidAfter);
  ok(unpaidAfter && unpaidAfter.overage_sessions === 0 && unpaidAfter.remaining_sessions == null && unpaidAfter.used_sessions === 0, "空白已購堂數唔當上限 0，出席唔標超額", unpaidAfter);

  const sess1 = (over.body.board.sessions || []).find((s) => s.id === s1);
  ok(sess1 && sess1.present >= 1, "每堂顯示出席人數", sess1);

  console.log("🧪 7. 應收、已收、未收");
  await send("PATCH", "/api/coach/term/enrollments/" + eid, { purchased_sessions: 3, amount_received: 200 });
  board = (await send("GET", "/api/coach/classes/" + classId + "/term")).body;
  ok(board.money.receivable === 285, "應收 = 已購堂數 × 每堂價錢", board.money);
  ok(board.money.received === 200, "已收跟記錄金額", board.money);
  ok(board.money.outstanding === 85, "未收 = 應收 − 已收", board.money);

  console.log("🧪 8. 剩餘席位：有位先可以放出，名冊學生會收窄席位，編輯唔會公開");
  const seatsBefore = await send("GET", "/api/coach/classes/" + classId + "/sessions");
  const firstSeat = (seatsBefore.body.sessions || []).find((s) => s.id === s1);
  ok(firstSeat && firstSeat.remaining_seats === 6 && firstSeat.can_publish_leftover === 1, "兩位名冊學生後剩 6 位", firstSeat);
  const pub = await send("POST", "/api/coach/schedules/" + s1 + "/publish-leftover", {});
  ok(pub.status === 200 && pub.body.released_seats === 6, "只放出剩餘席位，唔係成個名額", pub.body);
  const card = listed(s1);
  ok(card && card.capacity === 6 && card.remaining_seats === 6, "探索頁只見剩餘 6 位", card && { capacity: card.capacity, remaining: card.remaining_seats });

  const third = await send("POST", "/api/coach/classes/" + classId + "/term/students", { name: "測試生丙" });
  ok(third.status === 201, "之後再加入名冊學生", third.body);
  const card2 = listed(s1);
  ok(card2 && card2.remaining_seats === 5, "後來加入的自有學生會收窄已放出席位", card2 && card2.remaining_seats);

  const content = await send("PATCH", "/api/coach/schedules/" + s2 + "/content", { session_content: "第二堂：呼吸同伸展" });
  ok(content.status === 200, "每堂內容可獨立修改", content.body);
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(classId).booking_open) === 0, "改內容冇把內部班公開");
  ok(Number(db.prepare("SELECT booking_open FROM class_schedules WHERE id=?").get(s2).booking_open) === 0, "未放出的時段維持內部");

  const fillClass = await send("POST", "/api/coach/classes", {
    title: "已滿期班",
    category: "身心伸展",
    duration: 60,
    max_participants: 2,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(140), end_time: fmt(141) }],
  });
  const fullId = fillClass.body.data.id;
  await send("POST", "/api/coach/classes/" + fullId + "/term/students", { name: "滿額甲" });
  await send("POST", "/api/coach/classes/" + fullId + "/term/students", { name: "滿額乙" });
  const fullSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(fullId).id;
  const fullBoard = await send("GET", "/api/coach/classes/" + fullId + "/term");
  const fullSess = (fullBoard.body.sessions || [])[0];
  ok(fullSess && Number(fullSess.remaining_seats) === 0 && Number(fullSess.can_publish_leftover) === 0, "滿額唔顯示可放出", fullSess);
  const denied = await send("POST", "/api/coach/schedules/" + fullSid + "/publish-leftover", {});
  ok(denied.status === 409 && denied.body.code === "FULL", "滿額拒絕放出", denied.body);
  ok(!listed(fullSid), "滿額班保持內部");

  const phoneLater = await send("PATCH", "/api/coach/term/enrollments/" + eid, { phone: "91234567" });
  ok(phoneLater.status === 200, "電話可以之後補回", phoneLater.body && phoneLater.status);

  console.log("🧪 9. 匯入名單：只留姓名，略過重複，唔推算堂數");
  const paste = [
    "1. 美娜🙋🏼‍♀️  ✅$380 PayMe",
    "2. 美美",
    "3. 惠貞",
    "4. Tanny",
    "5. 林美玲",
    "6. 秀珍",
    "7. Janet Ho",
    "8. Jenny 美華🙋🏼‍♀️ ✅$380",
    "9. 李紅蘭🛫",
    "10. 李群英",
    "11. 黃紫霞",
    "12. Ki 其其",
    "13. 馬灼芳",
    "14.Stanley 💪",
    "15. 陳美玲",
    "16. 梁妙卿",
    "17. 駱玉英",
    "18. 李燦榮",
    "19. 陳宇棠",
    "20.Sue Pang 🙋🏼‍♀️ ✅$380",
  ].join("\n");
  const termSvc = require("../src/services/coach-term");
  ok(termSvc.parseRosterLine("1. 美娜🙋🏼‍♀️  ✅$380 PayMe") === "美娜", "去掉編號、表情同付款記號");
  ok(termSvc.parseRosterLine("8. Jenny 美華🙋🏼‍♀️ ✅$380") === "Jenny 美華", "保留 Jenny 美華");
  ok(termSvc.parseRosterLine("9. 李紅蘭🛫") === "李紅蘭", "保留李紅蘭");
  ok(termSvc.parseRosterLine("14.Stanley 💪") === "Stanley", "保留 Stanley");
  ok(termSvc.parseRosterLine("20.Sue Pang 🙋🏼‍♀️ ✅$380") === "Sue Pang", "保留 Sue Pang");
  ok(termSvc.parseRosterLine("7. Janet Ho") === "Janet Ho", "保留 Janet Ho");
  ok(termSvc.parseRosterLine("12. Ki 其其") === "Ki 其其", "保留 Ki 其其");
  ok(termSvc.parseRosterLine("4. Tanny") === "Tanny", "保留 Tanny");

  const importClass = await send("POST", "/api/coach/classes", {
    title: "匯入名單測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 24,
    price_hkd: 95,
    total_sessions: 4,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(200), end_time: fmt(201) }],
  });
  ok(importClass.status === 201, "建立匯入測試班", importClass.body);
  const importId = importClass.body.data.id;
  const preview = await send("POST", "/api/coach/classes/" + importId + "/term/import-preview", { text: paste });
  const previewNames = ((preview.body && preview.body.names) || []).map((r) => r.name);
  ok(preview.status === 200 && previewNames.length === 20, "預覽抽出 20 個姓名", previewNames);
  ok(previewNames.includes("Jenny 美華") && previewNames.includes("Sue Pang") && previewNames.includes("Stanley"), "預覽保留完整姓名", previewNames);
  const imported = await send("POST", "/api/coach/classes/" + importId + "/term/import", { text: paste });
  ok(imported.status === 200 && (imported.body.added || []).length === 20, "匯入 20 個姓名", imported.body && imported.body.added);
  const importedStudents = ((imported.body.board && imported.body.board.students) || []);
  ok(importedStudents.length === 20, "名冊有 20 位", importedStudents.length);
  ok(importedStudents.every((s) => s.purchased_sessions == null && s.amount_received == null && !s.payment_method), "匯入後堂數、金額、付款方式留空", importedStudents[0]);
  ok(imported.body.board.money.receivable === 0 && imported.body.board.money.received === 0, "冇從 $380 推算堂數或金額", imported.body.board.money);
  const latePay = importedStudents.find((s) => s.name === "美娜");
  const lateSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(importId).id;
  await send("POST", "/api/coach/term/enrollments/" + latePay.id + "/attendance", { schedule_id: lateSid, status: "present" });
  const afterLate = await send("PATCH", "/api/coach/term/enrollments/" + latePay.id, { purchased_sessions: 2 });
  const lateStu = ((afterLate.body.board && afterLate.body.board.students) || []).find((s) => s.id === latePay.id);
  ok(lateStu && lateStu.remaining_sessions === 1 && lateStu.used_sessions === 1, "先點名後補已購堂數，已出席會扣一堂", lateStu);
  const again = await send("POST", "/api/coach/classes/" + importId + "/term/import", { text: "  美娜  \nJenny 美華\n新同學" });
  ok((again.body.skipped || []).includes("美娜") && (again.body.skipped || []).includes("Jenny 美華"), "前後空格都當已在名冊", again.body);
  ok((again.body.added || []).includes("新同學"), "新姓名可以再加入", again.body);

  const fullImport = await send("POST", "/api/coach/classes", {
    title: "匯入滿額測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 2,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(220), end_time: fmt(221) }],
  });
  const fullImportId = fullImport.body.data.id;
  const fullRes = await send("POST", "/api/coach/classes/" + fullImportId + "/term/import", { text: "甲\n乙\n丙" });
  ok((fullRes.body.added || []).length === 3 && (fullRes.body.rejected || []).length === 0, "匯入名單可以超過班別名額", fullRes.body);
  ok(Number(db.prepare("SELECT max_participants FROM classes WHERE id=?").get(fullImportId).max_participants) === 2, "匯入超額冇改班別名額");

  console.log("🧪 10. 全部已點名只填空白格子，復原只還原今次批量");
  const bulkClass = await send("POST", "/api/coach/classes", {
    title: "全部已點名測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 2,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [
      { start_time: fmt(240), end_time: fmt(241) },
      { start_time: fmt(264), end_time: fmt(265) },
    ],
  });
  const bulkId = bulkClass.body.data.id;
  const bulkSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=? ORDER BY start_time").all(bulkId)[0].id;
  const bulkA = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "已先點名" });
  const bulkB = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "請假生" });
  const bulkC = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "缺席生" });
  const bulkD = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "空白生" });
  const bulkE = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "未購堂數" });
  await send("PATCH", "/api/coach/term/enrollments/" + bulkA.body.enrollment_id, { purchased_sessions: 2 });
  await send("PATCH", "/api/coach/term/enrollments/" + bulkB.body.enrollment_id, { purchased_sessions: 2 });
  await send("PATCH", "/api/coach/term/enrollments/" + bulkC.body.enrollment_id, { purchased_sessions: 2 });
  await send("PATCH", "/api/coach/term/enrollments/" + bulkD.body.enrollment_id, { purchased_sessions: 1 });
  const bulkF = await send("POST", "/api/coach/classes/" + bulkId + "/term/students", { name: "零堂數" });
  await send("PATCH", "/api/coach/term/enrollments/" + bulkF.body.enrollment_id, { purchased_sessions: 0 });
  await send("POST", "/api/coach/term/enrollments/" + bulkA.body.enrollment_id + "/attendance", { schedule_id: bulkSid, status: "present" });
  await send("POST", "/api/coach/term/enrollments/" + bulkB.body.enrollment_id + "/attendance", { schedule_id: bulkSid, status: "leave" });
  await send("POST", "/api/coach/term/enrollments/" + bulkC.body.enrollment_id + "/attendance", { schedule_id: bulkSid, status: "absent" });
  const otherBulk = await send("POST", "/api/coach/classes/" + bulkId + "/term/sessions/" + bulkSid + "/all-present", {}, tokenB);
  ok(otherBulk.status === 403, "其他教練唔可以全部已點名", otherBulk.body);
  const bulk = await send("POST", "/api/coach/classes/" + bulkId + "/term/sessions/" + bulkSid + "/all-present", {});
  const bulkStudents = (bulk.body.board && bulk.body.board.students) || [];
  const byName = (name) => bulkStudents.find((s) => s.name === name);
  const statusOf = (name) => ((byName(name) && byName(name).attendance && byName(name).attendance[bulkSid]) || {}).status || "unmarked";
  ok(bulk.status === 200 && bulk.body.marked_count === 3 && bulk.body.undo_token, "全部已點名只填空白格子", bulk.body);
  ok(statusOf("空白生") === "present" && statusOf("未購堂數") === "present" && statusOf("零堂數") === "present", "空白格子記為已點名", bulkStudents);
  ok(byName("零堂數").remaining_sessions === 0 && byName("零堂數").overage_sessions === 1, "餘額 0 全部已點名仍記錄並標超額", byName("零堂數"));
  ok(statusOf("請假生") === "leave" && statusOf("缺席生") === "absent" && statusOf("已先點名") === "present", "請假、缺席同已點名唔被覆蓋", bulkStudents);
  ok(byName("空白生").remaining_sessions === 0 && byName("空白生").used_sessions === 1, "全部已點名會扣已購堂數", byName("空白生"));
  ok(byName("未購堂數").remaining_sessions == null && byName("未購堂數").used_sessions === 0, "未記錄已購堂數仍然唔扣堂", byName("未購堂數"));
  ok(byName("未購堂數").purchased_sessions == null && byName("未購堂數").overage_sessions === 0 && byName("未購堂數").payment_recorded === false, "空白已購堂數出席唔當超額，亦唔當已付款", byName("未購堂數"));
  ok(byName("已先點名").used_sessions === 1 && byName("請假生").used_sessions === 0 && byName("缺席生").used_sessions === 0, "已先點名只扣一次，請假缺席不扣", bulkStudents);
  const undone = await send("POST", "/api/coach/classes/" + bulkId + "/term/bulk-undo", { undo_token: bulk.body.undo_token });
  const undoStudents = (undone.body.board && undone.body.board.students) || [];
  const undoStatus = (name) => {
    const s = undoStudents.find((row) => row.name === name);
    return ((s && s.attendance && s.attendance[bulkSid]) || {}).status || "unmarked";
  };
  ok(undone.status === 200 && undoStatus("空白生") === "unmarked" && undoStatus("未購堂數") === "unmarked" && undoStatus("零堂數") === "unmarked", "復原只還原今次批量已點名", undoStudents);
  ok(undoStatus("已先點名") === "present" && undoStatus("請假生") === "leave" && undoStatus("缺席生") === "absent", "復原唔改先前個別點名同請假缺席", undoStudents);
  const blankAfter = undoStudents.find((s) => s.name === "空白生");
  ok(blankAfter && blankAfter.used_sessions === 0, "復原會還原今次批量扣堂", blankAfter);
  const againUndo = await send("POST", "/api/coach/classes/" + bulkId + "/term/bulk-undo", { undo_token: bulk.body.undo_token });
  ok(againUndo.status === 404, "同一張復原只可以用一次", againUndo.body);
  const bulkAgain = await send("POST", "/api/coach/classes/" + bulkId + "/term/sessions/" + bulkSid + "/all-present", {});
  await send("POST", "/api/coach/term/enrollments/" + bulkD.body.enrollment_id + "/attendance", { schedule_id: bulkSid, status: "leave" });
  const undoAfterEdit = await send("POST", "/api/coach/classes/" + bulkId + "/term/bulk-undo", { undo_token: bulkAgain.body.undo_token });
  const editedStudents = (undoAfterEdit.body.board && undoAfterEdit.body.board.students) || [];
  const editedStatus = (name) => {
    const s = editedStudents.find((row) => row.name === name);
    return ((s && s.attendance && s.attendance[bulkSid]) || {}).status || "unmarked";
  };
  ok(editedStatus("空白生") === "leave" && editedStatus("未購堂數") === "unmarked", "批量後改做請假，復原唔會改返空白", editedStudents);

  console.log("🧪 11. 收款、出席率、可見編號同未有預約連結");
  ok(termSvc.suggestSessions(380, 95) === 4 && termSvc.suggestSessions(285, 95) === 3 && termSvc.suggestSessions(190, 95) === 2, "380、285、190 分別建議 4、3、2 堂");
  const payClass = await send("POST", "/api/coach/classes", {
    title: "收款結算測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 8,
    price_hkd: 95,
    total_sessions: 2,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [
      { start_time: fmt(24), end_time: fmt(25) },
      { start_time: fmt(48), end_time: fmt(49) },
    ],
  });
  ok(payClass.status === 201 && payClass.body.data && payClass.body.data.id, "建立收款結算測試班", payClass.body);
  const payId = payClass.body.data.id;
  const firstPaySession = db.prepare("SELECT id FROM class_schedules WHERE class_id=? ORDER BY start_time").get(payId);
  db.prepare("UPDATE class_schedules SET start_time=?, end_time=? WHERE id=?").run(fmt(-30), fmt(-29), firstPaySession.id);
  const paySessions = db.prepare("SELECT id, start_time FROM class_schedules WHERE class_id=? ORDER BY start_time").all(payId);
  const heldSid = paySessions[0].id;
  const futureSid = paySessions[1].id;
  const payStu = await send("POST", "/api/coach/classes/" + payId + "/term/students", { name: "收款生" });
  const blankStu = await send("POST", "/api/coach/classes/" + payId + "/term/students", { name: "未填收款" });
  const paid380 = await send("PATCH", "/api/coach/term/enrollments/" + payStu.body.enrollment_id, { amount_received: 380, payment_method: "cash" });
  const paidStu = ((paid380.body.board && paid380.body.board.students) || []).find((s) => s.id === payStu.body.enrollment_id);
  ok(paidStu && paidStu.purchased_sessions === 4 && paidStu.amount_received === 380 && paidStu.payment_method === "cash", "手動記錄 380 會建議 4 堂，付款方式只作紀錄", paidStu);
  const corrected = await send("PATCH", "/api/coach/term/enrollments/" + payStu.body.enrollment_id, { purchased_sessions: 3, amount_received: 190 });
  const correctedStu = ((corrected.body.board && corrected.body.board.students) || []).find((s) => s.id === payStu.body.enrollment_id);
  ok(correctedStu && correctedStu.purchased_sessions === 3 && correctedStu.amount_received === 190, "教練可以改正已購堂數同已收金額", correctedStu);
  const paid190 = await send("PATCH", "/api/coach/term/enrollments/" + blankStu.body.enrollment_id, { amount_received: 190 });
  const blankPaid = ((paid190.body.board && paid190.body.board.students) || []).find((s) => s.id === blankStu.body.enrollment_id);
  ok(blankPaid && blankPaid.purchased_sessions === 2, "190 建議 2 堂", blankPaid);
  await send("PATCH", "/api/coach/term/enrollments/" + blankStu.body.enrollment_id, { purchased_sessions: null, amount_received: null });
  await send("POST", "/api/coach/term/enrollments/" + payStu.body.enrollment_id + "/attendance", { schedule_id: heldSid, status: "present" });
  await send("POST", "/api/coach/term/enrollments/" + payStu.body.enrollment_id + "/attendance", { schedule_id: futureSid, status: "present" });
  const settled = await send("GET", "/api/coach/classes/" + payId + "/term");
  const settledStu = (settled.body.students || []).find((s) => s.id === payStu.body.enrollment_id);
  const blankNow = (settled.body.students || []).find((s) => s.id === blankStu.body.enrollment_id);
  ok(settled.body.money.receivable === 285 && settled.body.money.received === 190 && settled.body.money.outstanding === 95, "應收已收未收跟手動資料，未填已購唔計入應收", settled.body.money);
  ok(settledStu && settledStu.receivable === 285 && settledStu.outstanding === 95, "每位學生顯示已收同未收", settledStu);
  ok(blankNow && blankNow.purchased_sessions == null && blankNow.amount_received == null, "未填收款保持空白", blankNow);
  ok(settledStu && settledStu.held_sessions === 1 && settledStu.present_sessions === 1 && settledStu.attendance_rate === 100, "出席率只計已舉行時段，未來時段唔計", settledStu);
  const futureOnly = await send("POST", "/api/coach/classes", {
    title: "未開課測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 4,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(72), end_time: fmt(73) }],
  });
  const futureStu = await send("POST", "/api/coach/classes/" + futureOnly.body.data.id + "/term/students", { name: "未開課" });
  const futureBoard = await send("GET", "/api/coach/classes/" + futureOnly.body.data.id + "/term");
  const futureView = (futureBoard.body.students || []).find((s) => s.id === futureStu.body.enrollment_id);
  ok(futureView && futureView.attendance_rate == null && futureView.held_sessions === 0, "未有已舉行時段時出席率未有，唔顯示 0%", futureView);
  const classNo = settled.body.class && settled.body.class.class_no;
  ok(/^C\d{3,}$/.test(classNo || ""), "班別有可見班號", settled.body.class);
  ok(settledStu && /^S\d{3,}$/.test(settledStu.student_no || "") && settledStu.future_booking_id == null, "學生有穩定編號，未有預約連結保持空白", settledStu);
  const secondClass = await send("POST", "/api/coach/classes", {
    title: "同一學生第二班",
    category: "身心伸展",
    duration: 60,
    max_participants: 4,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(96), end_time: fmt(97) }],
  });
  const enrolledAgain = await send("POST", "/api/coach/classes/" + secondClass.body.data.id + "/term/students", { student_id: payStu.body.student_id });
  const secondBoard = await send("GET", "/api/coach/classes/" + secondClass.body.data.id + "/term");
  const secondStu = (secondBoard.body.students || []).find((s) => s.student_id === payStu.body.student_id);
  ok(enrolledAgain.status === 201 && secondStu && secondStu.student_no === settledStu.student_no, "同一學生跨班保持同一學生編號", secondStu);
  ok(secondBoard.body.class.class_no && secondBoard.body.class.class_no !== classNo, "另一班有另一個班號", secondBoard.body.class);
  const coachClasses = await send("GET", "/api/coach/my-classes");
  const listedClass = ((coachClasses.body.classes || coachClasses.body.data || [])).find((c) => c.id === payId);
  ok(listedClass && listedClass.class_no === classNo && listedClass.term_money && listedClass.term_money.receivable === settled.body.money.receivable && listedClass.term_money.received === settled.body.money.received && listedClass.term_money.outstanding === settled.body.money.outstanding, "教練後台應收已收未收同期班頁一致", listedClass && listedClass.term_money);
  const keptId = payStu.body.student_id;
  ok(db.prepare("SELECT id FROM student_onboarding_invites WHERE id=?").get(keptId).id === keptId, "可見編號冇改內部學生 id");

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(page.includes("放上平台收生") && page.includes("已購堂數") && page.includes("查看出席日期"), "期班頁有點名、堂數同剩餘席位操作");
  ok(page.includes('id="rollSheet"') && page.includes("data-stu") && page.includes("data-cell") && page.includes("data-open-sess"), "期班頁係一頁點名紙，學生同日期欄可分開打開");
  ok(page.includes("position:sticky") && page.includes("overflow-x:auto"), "電話闊度固定姓名欄，日期欄可以橫向捲動");
  ok(page.includes("data-roll=") && page.includes('"點名"') && page.includes("點名中"), "每個日期欄有獨立點名掣");
  ok(page.includes('id="rollView"') && page.includes("返回點名紙") && page.includes("data-roll-present") && page.includes("data-roll-leave") && page.includes("data-roll-absent") && page.includes("sessionRoster"), "撳點名會打開該堂直向名單，可直接記已點名請假缺席");
  ok(page.includes('st === "present" ? "unmarked" : "present"'), "直向名單再撳已點名會清返空白");
  ok(page.includes('if (st === "unmarked")') && page.includes('mark(eid, sid, "present")') && page.includes("已點名"), "空白格子一撳即記已點名，唔使先撳點名");
  ok(page.includes("openPicker(eid, sid)") && page.includes('data-pick="leave"') && page.includes('data-pick="absent"') && page.includes("出席 ${tally.present}") && page.includes("未點 ${tally.unmarked}"), "已記低格子可改請假缺席，日期下顯示出席請假缺席未點");
  ok(!page.includes("ROLL_SID === sid && st === \"unmarked\""), "一撳已點名唔再依賴先選點名欄");
  ok(page.includes("全部已點名") && page.includes('id="rollAll"') && !page.includes("data-all=") && page.includes("復原") && page.includes("all-present") && page.includes("bulk-undo"), "全部已點名留喺直向名單，並可短時間復原");
  ok(page.includes("roster-who") && page.includes("grid-template-columns:78px 52px 52px") && page.includes("border:2px solid #059669"), "直向名單一行排已點名請假缺席，已點名較闊並有綠框");
  ok(page.includes("function overageCount") && page.includes("s.purchased_sessions == null") && page.includes("roster-name${overN > 0 ? \" over\" : \"\"}") && page.includes(".roster-name.over") && page.includes(".roster-name.over { color:#2563EB; }") && !page.includes(".roster-name.over { color:#DC2626; }"), "直向名單超額學生姓名轉藍，空白已購堂數唔當超額");
  ok(page.includes("備註：已超出已購堂數 ${overN} 堂，未自動加收。"), "直向名單超額備註寫明超出堂數同未自動加收");
  ok(page.includes("function unpaidAttended") && page.includes("未記錄付款") && page.includes("s.payment_recorded"), "空白已購堂數出席而未記錄付款時另標未記錄付款");
  ok(page.includes("openDefaultRoll") && page.includes('VIEW = "roll"'), "打開期班頁仍然直接入直向點名名單");
  ok(page.includes("匯入名單") && page.includes("預覽名單") && page.includes("確認匯入"), "期班頁可以貼上名單並預覽");
  const consolePage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-console.html"), "utf8");
  ok(consolePage.includes("coach-term.html?class_id=") && consolePage.includes("term_money") && consolePage.includes("class_no"), "教練後台顯示班號同期班應收已收未收");
  ok(page.includes("student_no") && page.includes("出席率") && page.includes("儲存收款") && page.includes("平台預約"), "期班頁顯示學生編號、出席率、收款同未有預約");
  ok(page.includes("完成／確認") && page.includes('id="rollConfirm"') && page.includes("openDefaultRoll") && page.includes('VIEW = "roll"'), "直向名單底部有完成／確認，打開仍然直接入直向名單");
  ok(!/min_attendance_rate|maybeIssueGraduation/.test(page), "期班頁冇用出席率限制預約或發證書");

  console.log("🧪 12. 教練手動加入可以超過班別名額，平台預約同剩餘席位限制不變");
  const overClass = await send("POST", "/api/coach/classes", {
    title: "身心伸展班 十二月份A班 超額",
    category: "身心伸展",
    duration: 60,
    max_participants: 2,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(280), end_time: fmt(281) }],
  });
  ok(overClass.status === 201, "建立超額測試班", overClass.body);
  const overId = overClass.body.data.id;
  const overSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(overId).id;
  await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "超額甲" });
  await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "超額乙" });
  const overAdd = await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "超額丙", phone: "92345678" });
  ok(overAdd.status === 201 && overAdd.body.student_id, "名冊已滿仍可手動加入學生", overAdd.body);
  const overPhone = db.prepare("SELECT student_name, phone FROM student_onboarding_invites WHERE id=?").get(overAdd.body.student_id);
  ok(overPhone && overPhone.student_name === "超額丙" && overPhone.phone === "92345678", "超額加入仍保存姓名同電話", overPhone);
  const overBlank = await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "   " });
  ok(overBlank.status === 400 && overBlank.body.error === "請填寫學生姓名", "空白姓名仍然拒絕", overBlank.body);
  const overBadPhone = await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "壞電話", phone: "123" });
  ok(overBadPhone.status === 400 && overBadPhone.body.error === "電話格式不正確", "無效香港電話仍然拒絕", overBadPhone.body);
  const overNoPhone = await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "超額丁", phone: "" });
  ok(overNoPhone.status === 201, "電話可以空白並繼續超額加入", overNoPhone.body);
  const overOther = await send("POST", "/api/coach/classes/" + overId + "/term/students", { name: "偷加超額" }, tokenB);
  ok(overOther.status === 403, "其他教練仍然唔可以超額加入", overOther.body);
  const overBoard = await send("GET", "/api/coach/classes/" + overId + "/term");
  ok((overBoard.body.students || []).length === 4, "超額後名冊有 4 位", (overBoard.body.students || []).length);
  ok(Number(overBoard.body.class.max_participants) === 2, "超額加入冇改班別名額", overBoard.body.class);
  ok(Number(db.prepare("SELECT max_participants FROM classes WHERE id=?").get(overId).max_participants) === 2, "資料庫班別名額維持 2");
  const overSess = (overBoard.body.sessions || [])[0];
  ok(overSess && Number(overSess.remaining_seats) <= 0 && Number(overSess.can_publish_leftover) === 0, "超額後剩餘席位仍然唔可以放出", overSess);
  const overPub = await send("POST", "/api/coach/schedules/" + overSid + "/publish-leftover", {});
  ok(overPub.status === 409 && overPub.body.code === "FULL", "超額後仍然拒絕放上平台收生", overPub.body);
  ok(!listed(overSid), "超額內部班保持內部");

  const overImportClass = await send("POST", "/api/coach/classes", {
    title: "匯入超額測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 2,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(300), end_time: fmt(301) }],
  });
  const overImportId = overImportClass.body.data.id;
  await send("POST", "/api/coach/classes/" + overImportId + "/term/students", { name: "已在名冊甲" });
  await send("POST", "/api/coach/classes/" + overImportId + "/term/students", { name: "已在名冊乙" });
  const overImport = await send("POST", "/api/coach/classes/" + overImportId + "/term/import", { text: "已在名冊甲\n匯入超額丙\n匯入超額丁" });
  ok(overImport.status === 200 && (overImport.body.added || []).includes("匯入超額丙") && (overImport.body.added || []).includes("匯入超額丁"), "滿額後匯入仍可加入新姓名", overImport.body);
  ok((overImport.body.skipped || []).includes("已在名冊甲") && (overImport.body.rejected || []).length === 0, "滿額匯入只略過重複，唔因名額拒絕", overImport.body);
  ok(((overImport.body.board && overImport.body.board.students) || []).length === 4, "匯入超額後名冊有 4 位", overImport.body.board && overImport.body.board.students);
  ok(Number(db.prepare("SELECT max_participants FROM classes WHERE id=?").get(overImportId).max_participants) === 2, "匯入超額冇改班別名額");

  const seatClass = await send("POST", "/api/coach/classes", {
    title: "剩餘席位超額測試班",
    category: "身心伸展",
    duration: 60,
    max_participants: 2,
    price_hkd: 95,
    total_sessions: 1,
    venue: { name: "觀塘室內運動場", address: "觀塘" },
    schedules: [{ start_time: fmt(320), end_time: fmt(321) }],
  });
  const seatId = seatClass.body.data.id;
  const seatSid = db.prepare("SELECT id FROM class_schedules WHERE class_id=?").get(seatId).id;
  await send("POST", "/api/coach/classes/" + seatId + "/term/students", { name: "佔位甲" });
  const seatPub = await send("POST", "/api/coach/schedules/" + seatSid + "/publish-leftover", {});
  ok(seatPub.status === 200 && seatPub.body.released_seats === 1, "未滿時只放出剩餘 1 位", seatPub.body);
  const seatCard = listed(seatSid);
  ok(seatCard && seatCard.capacity === 1 && seatCard.remaining_seats === 1, "探索頁只見剩餘 1 位", seatCard && { capacity: seatCard.capacity, remaining: seatCard.remaining_seats });
  const { incrementEnrolledCount } = require("../src/services/booking-service");
  ok(incrementEnrolledCount(db, seatSid, 1).changes === 1, "平台可以訂剩餘 1 位");
  ok(incrementEnrolledCount(db, seatSid, 1).changes === 0, "平台唔可以訂超過剩餘席位");
  const seatOver = await send("POST", "/api/coach/classes/" + seatId + "/term/students", { name: "佔位乙" });
  const seatOver2 = await send("POST", "/api/coach/classes/" + seatId + "/term/students", { name: "佔位丙" });
  ok(seatOver.status === 201 && seatOver2.status === 201, "已放出席位後教練仍可超額加入名冊", { seatOver: seatOver.body, seatOver2: seatOver2.body });
  ok(incrementEnrolledCount(db, seatSid, 1).changes === 0, "名冊超額後平台仍然唔可以再訂");
  const seatBoard = await send("GET", "/api/coach/classes/" + seatId + "/term");
  const seatSess = (seatBoard.body.sessions || [])[0];
  ok(seatSess && Number(seatSess.remaining_seats) <= 0, "名冊超額後剩餘席位唔會變成可再賣", seatSess);
  ok(Number(db.prepare("SELECT max_participants FROM classes WHERE id=?").get(seatId).max_participants) === 2, "放出席位同超額加入都冇改班別名額");
  ok(Number(db.prepare("SELECT enrolled_count FROM class_schedules WHERE id=?").get(seatSid).enrolled_count) === 1, "平台已訂人數維持 1");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

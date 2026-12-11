#!/usr/bin/env node
/**
 * 羽毛球場主組隊：開場、Credits 扣款、滿人、取消／未滿退款、檔期衝突。
 * 用獨立 sqlite 檔，唔會掂生產庫，亦唔會改已存在的 ledger 行。
 */
process.env.JWT_SECRET = "badminton-team-test-secret-0123456789abcdef";
process.env.DB_PATH = require("path").join(require("os").tmpdir(), "zenpass-bmt-" + Date.now() + "-" + process.pid + ".db");

const fs = require("fs");
const path = require("path");
const express = require("express");
const jwt = require("jsonwebtoken");
const { getDb, closeDb } = require("../src/services/database");
const teams = require("../src/services/badminton-teams");
const { findVenueConflict } = require("../src/services/venue-availability");

const db = getDb();
db.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  phone TEXT,
  role TEXT,
  is_coach INTEGER DEFAULT 0,
  coach_verified INTEGER DEFAULT 0,
  partner_id TEXT,
  credits REAL DEFAULT 0,
  membership_type TEXT,
  avatar_url TEXT,
  token_version INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  updated_at TEXT
);
CREATE TABLE partner_venues (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  email TEXT,
  name TEXT,
  status TEXT,
  business_hours TEXT,
  district TEXT,
  address TEXT
);
CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  title TEXT,
  partner_venue_id TEXT,
  status TEXT DEFAULT 'active'
);
CREATE TABLE class_schedules (
  id TEXT PRIMARY KEY,
  class_id TEXT,
  start_time TEXT,
  end_time TEXT,
  status TEXT DEFAULT 'available'
);
CREATE TABLE venue_rentals (
  id TEXT PRIMARY KEY,
  venue_id TEXT,
  start_time TEXT,
  end_time TEXT,
  status TEXT
);
CREATE TABLE credit_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('earn','spend','refund','adjust')),
  credits REAL NOT NULL,
  balance_after REAL NOT NULL,
  source TEXT,
  reference_id TEXT,
  description TEXT,
  actor_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
`);
teams.ensureSchema(db);

function addUser(id, name, role, partnerId, credits) {
  db.prepare(
    `INSERT INTO users (id, email, name, phone, role, partner_id, credits, token_version, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)`,
  ).run(id, id + "@t.hk", name, "60000000", role, partnerId, credits);
}
addUser("owner1", "場主", "partner_owner", "venue1", 0);
addUser("stu1", "學員一", "user", null, 20.25);
addUser("stu2", "學員二", "user", null, 50);
addUser("stu3", "學員三", "user", null, 100);
addUser("stu_low", "學員不足", "user", null, 12.24);
db.prepare(
  "INSERT INTO partner_venues (id, user_id, email, name, status, business_hours, district) VALUES (?,?,?,?,?,?,?)",
).run("venue1", "owner1", "owner1@t.hk", "青衣羽毛球場", "active", "{}", "葵青");

const opening = {
  id: "opening-stu1",
  user_id: "stu1",
  type: "adjust",
  credits: 20.25,
  balance_after: 20.25,
  source: "opening",
  reference_id: null,
  description: "期初結餘",
  actor_id: null,
};
db.prepare(
  `INSERT INTO credit_transactions (id, user_id, type, credits, balance_after, source, reference_id, description, actor_id)
   VALUES (@id, @user_id, @type, @credits, @balance_after, @source, @reference_id, @description, @actor_id)`,
).run(opening);

function snapLedger(id) {
  return db.prepare(
    `SELECT id, user_id, type, credits, balance_after, source, reference_id, description, actor_id
       FROM credit_transactions WHERE id = ?`,
  ).get(id);
}
function creditsOf(id) {
  return db.prepare("SELECT credits FROM users WHERE id = ?").get(id).credits;
}
function sameRow(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const token = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenOwner = token("owner1", "partner_owner");
const token1 = token("stu1", "user");
const token2 = token("stu2", "user");
const token3 = token("stu3", "user");
const tokenLow = token("stu_low", "user");

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log("  ✅ " + name);
  } else {
    fail++;
    console.log("  ❌ " + name + (extra == null ? "" : " — " + (typeof extra === "string" ? extra : JSON.stringify(extra))));
  }
}

function atHour(hours) {
  const start = new Date(Date.now() + hours * 3600000);
  start.setUTCSeconds(0, 0);
  const end = new Date(start.getTime() + 60 * 60000);
  return { start_time: start.toISOString(), end_time: end.toISOString() };
}

const app = express();
app.use(express.json());
app.use("/api/badminton-teams", require("../src/routes/badminton-teams"));

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (method, url, body, tk) => fetch(base + url, {
    method,
    headers: {
      "content-type": "application/json",
      ...(tk ? { authorization: "Bearer " + tk } : {}),
    },
    body: body == null ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const post = (url, body, tk) => call("POST", url, body, tk);
  const get = (url, tk) => call("GET", url, null, tk);

  try {
    console.log("🧪 開場、扣 Credits、滿人、取消退款");
    const slot = atHour(48);
    const created = await post("/api/badminton-teams", {
      ...slot,
      court: "1號場",
      skill_level: "中級",
      capacity: 2,
      price_credits: 12.25,
    }, tokenOwner);
    ok(created.status === 201 && created.body.session && created.body.session.status === "open", "場主開立場次", created.body);
    ok(created.body.session.price_credits === 12.25 && created.body.session.price_hkd === 122.5, "價錢保留 2 位小數，1 Credit = HK$10", created.body.session);
    const sid = created.body.session && created.body.session.id;

    const denied = await post("/api/badminton-teams", { ...slot, court: "9號場", skill_level: "初學", capacity: 4, price_credits: 5 }, token1);
    ok(denied.status === 403, "學生不能開場", denied.body);

    const low = await post("/api/badminton-teams/" + sid + "/join", {}, tokenLow);
    ok(low.status === 400 && low.body.code === "INSUFFICIENT_CREDITS", "Credits 不足被拒", low.body);
    ok(creditsOf("stu_low") === 12.24, "不足時餘額不變", creditsOf("stu_low"));
    ok(db.prepare("SELECT COUNT(*) c FROM badminton_team_joins WHERE session_id=?").get(sid).c === 0, "不足時沒有加入紀錄");

    const join1 = await post("/api/badminton-teams/" + sid + "/join", {}, token1);
    ok(join1.status === 200 && join1.body.credits_charged === 12.25 && join1.body.balance === 8, "學員一扣 12.25 Credits，餘額 8", join1.body);
    const spend = db.prepare("SELECT * FROM credit_transactions WHERE user_id='stu1' AND type='spend'").get();
    ok(spend && spend.credits === 12.25 && spend.source === "badminton_team" && spend.reference_id === join1.body.join_id, "扣款寫入新流水，唔改舊行", spend);
    const spendSnap = snapLedger(spend.id);
    const openingSnap = snapLedger("opening-stu1");
    ok(sameRow(openingSnap, opening), "期初結餘行維持原狀", openingSnap);

    const again = await post("/api/badminton-teams/" + sid + "/join", {}, token1);
    ok(again.status === 409 && again.body.code === "ALREADY_JOINED", "不可重複加入", again.body);
    ok(creditsOf("stu1") === 8, "重複加入不再扣款", creditsOf("stu1"));

    const join3 = await post("/api/badminton-teams/" + sid + "/join", {}, token3);
    ok(join3.status === 200 && join3.body.session.status === "full" && join3.body.session.spots_left === 0, "滿人後狀態為 full", join3.body.session);
    const late = await post("/api/badminton-teams/" + sid + "/join", {}, token2);
    ok(late.status === 409 && late.body.code === "SESSION_FULL", "滿人拒絕再加入", late.body);
    ok(creditsOf("stu2") === 50, "被拒者餘額不變", creditsOf("stu2"));
    const openFull = await get("/api/badminton-teams/open");
    ok(openFull.status === 200 && !openFull.body.sessions.some((s) => s.id === sid), "公開列表不再顯示已滿場次", openFull.body);

    const leaveFull = await post("/api/badminton-teams/" + sid + "/leave", {}, token1);
    ok(leaveFull.status === 409 && leaveFull.body.code === "SESSION_FULL", "已滿不能自行退出", leaveFull.body);
    ok(creditsOf("stu1") === 8, "已滿退出不會退款", creditsOf("stu1"));

    const filled = atHour(60);
    const filledRes = await post("/api/badminton-teams", {
      ...filled, court: "3號場", skill_level: "高級", capacity: 2, price_credits: 12.25,
    }, tokenOwner);
    const fid = filledRes.body.session.id;
    await post("/api/badminton-teams/" + fid + "/join", {}, token2);
    await post("/api/badminton-teams/" + fid + "/join", {}, token3);
    const stu2BeforeSettle = creditsOf("stu2");
    const startMs = teams.parseTime(db.prepare("SELECT start_time FROM badminton_team_sessions WHERE id=?").get(fid).start_time).getTime();
    const kept = teams.settleUnfilled(db, new Date(startMs + 60 * 1000));
    ok(kept.confirmed >= 1 && db.prepare("SELECT status FROM badminton_team_sessions WHERE id=?").get(fid).status === "confirmed", "已滿開場會確認，不會自動退款", kept);
    ok(creditsOf("stu2") === stu2BeforeSettle, "已滿開場 Credits 仍然扣住", creditsOf("stu2"));

    const stu3BeforeCancel = creditsOf("stu3");
    const cancelled = await post("/api/badminton-teams/" + sid + "/cancel", {}, tokenOwner);
    ok(cancelled.status === 200 && cancelled.body.session.status === "cancelled", "場主取消場次", cancelled.body);
    ok(creditsOf("stu1") === 20.25 && creditsOf("stu3") === Math.round((stu3BeforeCancel + 12.25) * 100) / 100, "取消後退回該場已扣的 12.25 Credits", { stu1: creditsOf("stu1"), stu3: creditsOf("stu3"), before: stu3BeforeCancel });
    ok(sameRow(snapLedger(spend.id), spendSnap), "取消只新增退款流水，原本扣款行不變", snapLedger(spend.id));
    ok(sameRow(snapLedger("opening-stu1"), opening), "取消後期初結餘行仍然不變");
    const refunds = db.prepare("SELECT COUNT(*) c FROM credit_transactions WHERE user_id='stu1' AND type='refund' AND source='badminton_team_refund'").get().c;
    ok(refunds === 1, "學員一有一筆退款流水", refunds);
    ok(findVenueConflict(db, "venue1", slot.start_time, slot.end_time) == null, "取消後不再佔用場地檔期");

    console.log("🧪 開場未滿退款");
    const early = atHour(72);
    const earlyRes = await post("/api/badminton-teams", {
      ...early, court: "2號場", skill_level: "初學", capacity: 4, price_credits: 12.25,
    }, tokenOwner);
    const eid = earlyRes.body.session.id;
    const earlyJoin = await post("/api/badminton-teams/" + eid + "/join", {}, token1);
    ok(earlyJoin.status === 200 && creditsOf("stu1") === 8, "未滿場次先扣 Credits", earlyJoin.body);
    const earlyStart = teams.parseTime(db.prepare("SELECT start_time FROM badminton_team_sessions WHERE id=?").get(eid).start_time).getTime();
    const tooSoon = teams.settleUnfilled(db, new Date(earlyStart - 60000));
    ok(db.prepare("SELECT status FROM badminton_team_sessions WHERE id=?").get(eid).status === "open" && creditsOf("stu1") === 8, "未到開場時間不會退", tooSoon);
    const due = teams.settleUnfilled(db, new Date(earlyStart + 1000));
    ok(due.unfilled >= 1 && due.refunded_joins >= 1, "開場仍未滿人會退款", due);
    ok(db.prepare("SELECT status FROM badminton_team_sessions WHERE id=?").get(eid).status === "unfilled", "狀態為 unfilled");
    ok(creditsOf("stu1") === 20.25, "未滿退款回到 20.25", creditsOf("stu1"));
    const hidden = await get("/api/badminton-teams/open");
    ok(!hidden.body.sessions.some((s) => s.id === eid), "未滿退款後不再公開");

    console.log("🧪 未滿可退出並退款");
    const leaveSlot = atHour(80);
    const leaveRes = await post("/api/badminton-teams", {
      ...leaveSlot, court: "4號場", skill_level: "不限", capacity: 4, price_credits: 12.25,
    }, tokenOwner);
    const lid = leaveRes.body.session.id;
    await post("/api/badminton-teams/" + lid + "/join", {}, token1);
    ok(creditsOf("stu1") === 8, "退出前已扣款");
    const left = await post("/api/badminton-teams/" + lid + "/leave", {}, token1);
    ok(left.status === 200 && left.body.balance === 20.25, "未滿退出即時退回", left.body);
    ok(db.prepare("SELECT status FROM badminton_team_sessions WHERE id=?").get(lid).status === "open", "退出後場次仍然開放");
    const rejoin = await post("/api/badminton-teams/" + lid + "/join", {}, token1);
    ok(rejoin.status === 200 && creditsOf("stu1") === 8, "退出後可以再加入", rejoin.body);

    console.log("🧪 檔期衝突");
    const rentalSlot = atHour(96);
    const rentalSqlStart = teams.toSqlUtc(new Date(rentalSlot.start_time));
    const rentalSqlEnd = teams.toSqlUtc(new Date(rentalSlot.end_time));
    db.prepare("INSERT INTO venue_rentals (id, venue_id, start_time, end_time, status) VALUES ('r1','venue1',?,?, 'confirmed')").run(rentalSqlStart, rentalSqlEnd);
    const rentalClash = await post("/api/badminton-teams", {
      ...rentalSlot, court: "1號場", skill_level: "中級", capacity: 4, price_credits: 10,
    }, tokenOwner);
    ok(rentalClash.status === 409 && rentalClash.body.code === "VENUE_RENTAL_CONFLICT", "與租場撞期被拒", rentalClash.body);

    const classSlot = atHour(108);
    const classSqlStart = teams.toSqlUtc(new Date(classSlot.start_time));
    const classSqlEnd = teams.toSqlUtc(new Date(classSlot.end_time));
    db.prepare("INSERT INTO classes (id, title, partner_venue_id, status) VALUES ('c1','羽毛球班','venue1','active')").run();
    db.prepare("INSERT INTO class_schedules (id, class_id, start_time, end_time, status) VALUES ('cs1','c1',?,?, 'available')").run(classSqlStart, classSqlEnd);
    const classClash = await post("/api/badminton-teams", {
      ...classSlot, court: "1號場", skill_level: "中級", capacity: 4, price_credits: 10,
    }, tokenOwner);
    ok(classClash.status === 409 && classClash.body.code === "VENUE_CLASS_CONFLICT", "與課堂撞期被拒", classClash.body);

    const courtSlot = atHour(120);
    const courtA = await post("/api/badminton-teams", {
      ...courtSlot, court: "A場", skill_level: "中級", capacity: 4, price_credits: 8,
    }, tokenOwner);
    ok(courtA.status === 201, "A場開立成功", courtA.body);
    const block = findVenueConflict(db, "venue1", courtSlot.start_time, courtSlot.end_time);
    ok(block && block.code === "VENUE_TEAM_SESSION_CONFLICT", "組隊佔用場地，租場／課堂檢查會撞期", block);
    const courtSame = await post("/api/badminton-teams", {
      ...courtSlot, court: "A場", skill_level: "初學", capacity: 4, price_credits: 8,
    }, tokenOwner);
    ok(courtSame.status === 409 && courtSame.body.code === "TEAM_COURT_CONFLICT", "同一場號撞期被拒", courtSame.body);
    const courtB = await post("/api/badminton-teams", {
      ...courtSlot, court: "B場", skill_level: "初學", capacity: 4, price_credits: 8,
    }, tokenOwner);
    ok(courtB.status === 201, "另一個場號同時段可以開", courtB.body);
    const next = {
      start_time: courtSlot.end_time,
      end_time: new Date(new Date(courtSlot.end_time).getTime() + 60 * 60000).toISOString(),
    };
    const adjacent = await post("/api/badminton-teams", {
      ...next, court: "A場", skill_level: "中級", capacity: 4, price_credits: 8,
    }, tokenOwner);
    ok(adjacent.status === 201, "緊接下一小時不算撞期", adjacent.body);

    const listed = await get("/api/badminton-teams/open", token1);
    ok(listed.status === 200 && listed.body.sessions.some((s) => s.id === courtB.body.session.id && s.venue_name === "青衣羽毛球場"), "學生睇到未滿場次", listed.body.sessions.map((s) => s.id));

    ok(sameRow(snapLedger("opening-stu1"), opening), "全部操作後，原有 ledger 行仍然沒有被改寫");
  } catch (err) {
    fail++;
    console.log("  ❌ 測試中斷 — " + err.stack);
  } finally {
    server.close();
    closeDb();
    try { fs.unlinkSync(process.env.DB_PATH); } catch (e) {}
    try { fs.unlinkSync(process.env.DB_PATH + "-wal"); } catch (e) {}
    try { fs.unlinkSync(process.env.DB_PATH + "-shm"); } catch (e) {}
    console.log(fail ? `\n❌ ${fail} 項失敗，${pass} 項通過` : `\n✅ 全部通過（${pass}）`);
    process.exit(fail ? 1 : 0);
  }
});

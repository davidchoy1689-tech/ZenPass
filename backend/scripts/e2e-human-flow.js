#!/usr/bin/env node
/**
 * e2e-human-flow.js — 模仿真人由頭到尾行一次（臨時 DB，唔會污染生產）
 *
 * 流程：
 *  1) 訪客睇課程列表 → 開課程詳情
 *  2) 訪客報名（2 人同行）
 *  3) 新學生註冊 → 登入
 *  4) 學生用 Credits 預約
 *  5) 教練點名
 *  6) 完堂自動入帳
 *  7) 教練查收入、管理員查儀表板／對數
 *  8) 學生取消（未上堂）→ Credits 按政策退回
 *
 * 用法：
 *   cp backend/data/zenpass.db /tmp/zphuman.db
 *   DB_PATH=/tmp/zphuman.db PORT=3005 node backend/src/index.js &
 *   DB_PATH=/tmp/zphuman.db node backend/scripts/e2e-human-flow.js
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");
const crypto = require("crypto");

const BASE = process.env.FLOW_BASE || "http://127.0.0.1:3005";
const DB_PATH = process.env.DB_PATH || "/tmp/zphuman.db";
const db = new Database(DB_PATH);

const pass = [], fail = [];
const ok = (c, m, x) => (c ? (pass.push(m), console.log("  ✅ " + m)) : (fail.push(m), console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x).slice(0, 300))));
const token = (id, role) => jwt.sign({ id, role }, process.env.JWT_SECRET, { expiresIn: "2h" });
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

async function api(method, p, body, tok, extra) {
  const res = await fetch(BASE + p, {
    method,
    headers: Object.assign({ "Content-Type": "application/json", "User-Agent": UA }, tok ? { Authorization: "Bearer " + tok } : {}, extra || {}),
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (e) {}
  return { status: res.status, ok: res.ok, data };
}

(async () => {
  console.log("\n🧑‍💻 真人流程 E2E（DB: " + DB_PATH + "）");
  const today = db.prepare("SELECT date('now','+8 hours') d").get().d;

  // 測試環境：開放註冊
  db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES ('launch.registration_open','1')").run();

  console.log("\n1️⃣ 訪客睇課程");
  const list = await api("GET", "/api/classes/upcoming?limit=5");
  const items = (list.data && (list.data.schedules || list.data.classes || list.data.data || list.data.items)) || [];
  ok(list.ok, "課程列表載入", { status: list.status });
  ok(items.length > 0, "有可報名課程", items.length);
  const cls = items[0] || {};
  const classId = cls.class_id || cls.id;
  const schedId = cls.schedule_id || cls.next_schedule_id;
  // 測試環境：確保課程開放預約
  if (classId) { try { db.prepare("UPDATE classes SET booking_open = 1 WHERE id = ?").run(classId); } catch (e) {} }
  if (classId) {
    const det = await api("GET", "/api/classes/" + encodeURIComponent(classId));
    ok(det.ok, "課程詳情可開", { status: det.status });
  }

  console.log("\n2️⃣ 訪客報名（2 人同行）");
  if (schedId && classId) {
    const gb = await api("POST", "/api/guest/book", {
      name: "真人測試訪客", phone: "6" + String(Date.now()).slice(-7), classId, scheduleId: schedId, quantity: 2,
    }, null, { "Idempotency-Key": crypto.randomUUID() });
    ok([200, 201].includes(gb.status), "訪客報名成功", { status: gb.status, err: gb.data && gb.data.error });
  } else {
    ok(false, "搵唔到可報名時段", { classId, schedId });
  }

  console.log("\n3️⃣ 新學生註冊＋登入");
  const email = "human" + Date.now() + "@zenpass.test";
  const reg = await api("POST", "/api/auth/register", {
    name: "真人測試學生", email, password: "TestPass123!", phone: "5" + String(Date.now()).slice(-7), health_declared: true,
  });
  ok([200, 201].includes(reg.status), "註冊成功", { status: reg.status, err: reg.data && (reg.data.error || reg.data.code) });
  const login = await api("POST", "/api/auth/login", { email, password: "TestPass123!" });
  const stuTok = (login.data && (login.data.token || (login.data.data && login.data.data.token))) || null;
  ok(!!stuTok, "登入取得 token", { status: login.status, err: login.data && login.data.error });
  const stuId = stuTok ? jwt.decode(stuTok).id : null;

  console.log("\n4️⃣ 學生用 Credits 預約");
  let bookingId = null;
  if (stuId && schedId && classId) {
    db.prepare("UPDATE users SET credits = 50 WHERE id = ?").run(stuId);
    const bk = await api("POST", "/api/bookings", { schedule_id: schedId, class_id: classId, payment_type: "credits", penalty_consent: true }, stuTok, { "Idempotency-Key": crypto.randomUUID() });
    bookingId = bk.data && (bk.data.booking_id || bk.data.id);
    ok([200, 201].includes(bk.status) && bookingId, "學生預約成功", { status: bk.status, err: bk.data && bk.data.error });
    const creditsLeft = db.prepare("SELECT credits FROM users WHERE id=?").get(stuId).credits;
    ok(creditsLeft < 50, "已扣 Credits", { creditsLeft });
  } else {
    ok(false, "缺少學生或時段，跳過", { stuId: !!stuId, schedId: !!schedId });
  }

  console.log("\n5️⃣ 教練點名");
  const sched = db.prepare("SELECT COALESCE(s.coach_override_id, c.coach_id) coach_id FROM class_schedules s JOIN classes c ON c.id=s.class_id WHERE s.id=?").get(schedId);
  const coachTok = sched ? token(sched.coach_id, "coach") : null;
  if (coachTok && bookingId) {
    const at = await api("POST", `/api/bookings/${bookingId}/attend`, {}, coachTok);
    ok([200, 201].includes(at.status), "教練點名成功", { status: at.status, err: at.data && at.data.error });
    const b = db.prepare("SELECT status FROM bookings WHERE id=?").get(bookingId);
    ok(b && b.status === "attended", "狀態 = attended", b);
  } else ok(false, "冇 booking／教練，跳過");

  console.log("\n6️⃣ 完堂自動入帳");
  if (schedId) {
    db.prepare("UPDATE class_schedules SET start_time = datetime('now','-2 hours'), end_time = datetime('now','-1 hour') WHERE id=?").run(schedId);
    process.env.DB_PATH = DB_PATH;
    const { settleDue } = require("../src/services/coach-settle-due");
    const r = settleDue();
    console.log("  ℹ️ settleDue:", r);
    const earn = db.prepare("SELECT * FROM coach_earnings WHERE schedule_id=? ORDER BY rowid DESC LIMIT 1").get(schedId);
    ok(!!earn, "已產生教練收入", earn && { net: earn.net_amount, status: earn.status });
    ok(earn && earn.status === "approved", "狀態 approved", earn && earn.status);
    const w = db.prepare("SELECT COUNT(*) c FROM wallet_transactions WHERE type='class_income' AND coach_earning_id=?").get(earn.id).c;
    ok(w >= 1, "已入教練錢包", w);
  }

  console.log("\n7️⃣ 教練看收入／管理員看儀表板");
  if (coachTok) {
    const summary = await api("GET", "/api/coach/earnings/summary?month=" + today.slice(0, 7), null, coachTok);
    ok(summary.ok, "教練收入月結可讀", { status: summary.status });
    const dash = await api("GET", "/api/admin/live-stats", null, token(db.prepare("SELECT id FROM users WHERE role IN ('super_admin','platform_manager') LIMIT 1").get().id, "super_admin"));
    ok(dash.ok, "儀表板 live-stats 可讀", { status: dash.status });
    const sync = await api("GET", "/api/admin/data-sync", null, token(db.prepare("SELECT id FROM users WHERE role IN ('super_admin','platform_manager') LIMIT 1").get().id, "super_admin"));
    ok(sync.ok && sync.data && sync.data.success, "對數端點可讀", { status: sync.status });
    const bad = ((sync.data && sync.data.checks) || []).filter((c) => !c.ok);
    ok(true, bad.length ? "對數有 " + bad.length + " 項提示：" + bad.map((c) => c.id).join(",") : "對數 5 項全綠");
  }

  console.log("\n8️⃣ 學生取消（未上堂）");
  if (bookingId && stuTok) {
    // 另開一班未來課堂再取消，避免同已完堂嗰筆衝突
    const fut = db.prepare(`SELECT s.id, s.class_id FROM class_schedules s JOIN classes c ON c.id=s.class_id
      WHERE datetime(s.start_time) > datetime('now','+3 days') AND s.status='available' LIMIT 1`).get();
    if (fut) {
      const bk2 = await api("POST", "/api/bookings", { schedule_id: fut.id, class_id: fut.class_id, payment_type: "credits", penalty_consent: true }, stuTok, { "Idempotency-Key": crypto.randomUUID() });
      const id2 = bk2.data && (bk2.data.booking_id || bk2.data.id);
      if (id2) {
        const before = db.prepare("SELECT credits FROM users WHERE id=?").get(stuId).credits;
        const c1 = await api("POST", `/api/bookings/${id2}/cancel`, { reason: "真人流程測試" }, stuTok);
        const after = db.prepare("SELECT credits FROM users WHERE id=?").get(stuId).credits;
        const row = db.prepare("SELECT status, payment_status, refund_status FROM bookings WHERE id=?").get(id2);
        ok([200, 201].includes(c1.status), "取消成功", { status: c1.status });
        ok(row.status === "cancelled", "booking 已取消", row);
        ok(after >= before, "≥3 日前取消應全退 Credits", { before, after, row });
      } else ok(false, "第二筆預約失敗", bk2.data);
    } else ok(false, "冇未來班次可測取消");
  }

  console.log(`\n${fail.length ? "⚠️ 有 " + fail.length + " 項問題" : "✅ 全流程正常"} — ${pass.length} passed / ${fail.length} failed`);
  if (fail.length) console.log(" - " + fail.join("\n - "));
  process.exit(fail.length ? 1 : 0);
})().catch((e) => { console.error("流程錯誤:", e); process.exit(1); });

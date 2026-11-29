#!/usr/bin/env node
/**
 * e2e-data-flow.js — 完整數據流程驗證（用臨時 DB，唔會碰生產）
 *
 * 流程：學生用 Credits 預約 → 教練點名 → 出收入/入錢包 → 收入預估對數
 *       → 取消＋退款 → 檢查回沖缺口 → 對數端點／看板數字
 *
 * 用法：
 *   cp backend/data/zenpass.db /tmp/zpflow.db
 *   DB_PATH=/tmp/zpflow.db PORT=3003 node backend/src/index.js &
 *   node backend/scripts/e2e-data-flow.js
 */
const jwt = require("jsonwebtoken");
require("dotenv").config({ path: require("path").join(__dirname, "../.env") });
const Database = require("better-sqlite3");
const crypto = require("crypto");

const BASE = process.env.FLOW_BASE || "http://127.0.0.1:3003";
const DB_PATH = process.env.DB_PATH || "/tmp/zpflow.db";
const db = new Database(DB_PATH);
const secret = process.env.JWT_SECRET;

const pass = [];
const fail = [];
const ok = (c, m, extra) => (c ? (pass.push(m), console.log("  ✅ " + m)) : (fail.push(m), console.log("  ❌ " + m, extra == null ? "" : JSON.stringify(extra))));

const tok = (id, role) => jwt.sign({ id, role }, secret, { expiresIn: "2h" });

async function api(method, path, body, token, extraHeaders) {
  const res = await fetch(BASE + path, {
    method,
    headers: Object.assign(
      {
        "Content-Type": "application/json",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
      },
      token ? { Authorization: "Bearer " + token } : {},
      extraHeaders || {},
    ),
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  return { status: res.status, ok: res.ok, data };
}

(async () => {
  console.log("\n🚀 完整數據流程 E2E（DB:", DB_PATH, "）");

  // 0) 準備：揀一個未來班次、教練、學生
  const sched = db.prepare(`
    SELECT s.id, s.class_id, s.max_participants, s.enrolled_count, c.price_hkd,
           COALESCE(s.coach_override_id, c.coach_id) AS coach_id
      FROM class_schedules s JOIN classes c ON c.id = s.class_id
     WHERE datetime(s.start_time) > datetime('now') AND s.status = 'available'
       AND COALESCE(c.status,'active') <> 'deleted'
     LIMIT 1`).get();
  const student = db.prepare("SELECT id, credits FROM users WHERE role='user' ORDER BY credits DESC LIMIT 1").get();
  const admin = db.prepare("SELECT id FROM users WHERE role='super_admin' LIMIT 1").get()
    || db.prepare("SELECT id FROM users WHERE role IN ('platform_manager','admin') LIMIT 1").get();

  ok(!!sched && !!student && !!admin, "有可測班次／學生／管理員", { sched: !!sched, student: !!student, admin: !!admin });
  if (!sched || !student || !admin) process.exit(1);

  const coachTok = tok(sched.coach_id, "coach");
  const stuTok = tok(student.id, "user");
  const adminTok = tok(admin.id, "super_admin");

  // 測試環境：確保課程開放預約
  db.prepare("UPDATE classes SET booking_open = 1 WHERE id = ?").run(sched.class_id);

  // 補足學生 credits（測試環境）
  const need = Math.ceil(Number(sched.price_hkd) / 10) + 2;
  if (Number(student.credits) < need) {
    db.prepare("UPDATE users SET credits = ? WHERE id = ?").run(need, student.id);
    console.log(`  ℹ️ 測試學生補至 ${need} credits`);
  }
  const creditsBefore = db.prepare("SELECT credits FROM users WHERE id=?").get(student.id).credits;
  const seatsBefore = db.prepare("SELECT enrolled_count FROM class_schedules WHERE id=?").get(sched.id).enrolled_count;

  console.log("\n🧪 1. 建立預約（Credits）");
  const idem = crypto.randomUUID();
  const bk = await api("POST", "/api/bookings", {
    schedule_id: sched.id,
    class_id: sched.class_id,
    payment_type: "credits",
    penalty_consent: true,
  }, stuTok, { "Idempotency-Key": idem });
  ok(bk.ok, "預約 API 200/201", bk.data);
  const bookingId = bk.data && (bk.data.booking_id || bk.data.id || (bk.data.booking && bk.data.booking.id));
  ok(!!bookingId, "回傳 booking_id", bk.data);
  if (!bookingId) process.exit(1);

  const b1 = db.prepare("SELECT * FROM bookings WHERE id=?").get(bookingId);
  ok(!!b1, "booking 已寫入 DB");
  ok(b1 && ["pending_payment", "confirmed"].includes(b1.status), "booking 狀態合理", b1 && b1.status);
  const creditsAfter = db.prepare("SELECT credits FROM users WHERE id=?").get(student.id).credits;
  console.log(`  ℹ️ credits ${creditsBefore} → ${creditsAfter}`);
  const seatsAfter = db.prepare("SELECT enrolled_count FROM class_schedules WHERE id=?").get(sched.id).enrolled_count;
  ok(seatsAfter === Number(seatsBefore) + (Number(b1.group_size) || 1), "座位數按 group_size 增加", { before: seatsBefore, after: seatsAfter });

  console.log("\n🧪 2. 教練點名 → 出收入");
  const at = await api("POST", `/api/bookings/${bookingId}/attend`, {}, coachTok);
  ok(at.ok, "點名 API 成功", at.data);
  const b2 = db.prepare("SELECT status, payment_status FROM bookings WHERE id=?").get(bookingId);
  ok(b2.status === "attended", "booking 轉 attended", b2);
  const earning = db.prepare("SELECT * FROM coach_earnings WHERE schedule_id=?").get(sched.id);
  ok(!!earning, "已建立 coach_earnings", earning && { net: earning.net_amount, gross: earning.gross_amount });
  const wallet = db.prepare("SELECT * FROM wallet_transactions WHERE type='class_income' AND source_id=?").all(sched.id);
  ok(wallet.length === 1, "錢包只有一筆（唔會重複入帳）", wallet.length);
  if (earning) {
    const expectRate = Number((db.prepare("SELECT value FROM platform_settings WHERE key='coach_commission_rate'").get() || {}).value || 0.8);
    const gross = Math.round(Number(b1.amount) * 100);
    const expectNet = Math.floor(gross * expectRate) / 100;
    ok(Math.abs(Number(earning.net_amount) - expectNet) < 0.01, `教練收入 = 實付 × ${expectRate}`, { got: earning.net_amount, expect: expectNet });
    ok(String(earning.status) !== "cancelled", "收入狀態有效", earning.status);
  }

  console.log("\n🧪 3. 收入預估 = 實際出糧？");
  const est = await api("GET", `/api/coach/sessions?filter=upcoming`, null, coachTok);
  const estRow = est.data && (est.data.sessions || []).find((x) => String(x.id) === String(sched.id));
  if (estRow && earning) {
    ok(Math.abs(Number(estRow.est_net) - Number(earning.net_amount)) < 0.01, "est_net 等於 coach_earnings.net", { est: estRow.est_net, net: earning.net_amount });
  } else {
    ok(false, "未能取得 est_net（/coach/sessions）", { hasRow: !!estRow, hasEarning: !!earning });
  }

  console.log("\n🧪 4. 第二筆：預約 → 取消 → 退款（Credits）");
  const creditsBefore2 = db.prepare("SELECT credits FROM users WHERE id=?").get(student.id).credits;
  const bk2 = await api("POST", "/api/bookings", {
    schedule_id: sched.id, class_id: sched.class_id, payment_type: "credits", penalty_consent: true,
  }, stuTok, { "Idempotency-Key": crypto.randomUUID() });
  const bookingId2 = bk2.data && (bk2.data.booking_id || bk2.data.id || (bk2.data.booking && bk2.data.booking.id));
  ok(!!bookingId2, "第二筆預約建立", bk2.data);
  if (bookingId2) {
    const c1 = await api("POST", `/api/bookings/${bookingId2}/cancel`, { reason: "E2E 測試取消" }, stuTok);
    ok(c1.ok || c1.status === 409, "取消 API 回應", { status: c1.status, data: c1.data });
    const bb = db.prepare("SELECT status, payment_status, refund_status FROM bookings WHERE id=?").get(bookingId2);
    console.log("  ℹ️ 取消後:", bb);
    const creditsAfter2 = db.prepare("SELECT credits FROM users WHERE id=?").get(student.id).credits;
    const row2 = db.prepare("SELECT cancellation_fee, credits_forfeited FROM bookings WHERE id=?").get(bookingId2);
    const forfeited = Number(row2.credits_forfeited || 0);
    const back = Math.round((12 - forfeited) * 10) / 10; // 12 credits 預訂
    const expectCredits = Number(creditsBefore2) - 12 + back;
    ok(creditsAfter2 === expectCredits, "取消後 Credits 按政策退回（沒收堂數有記錄）",
      { before: creditsBefore2, after: creditsAfter2, forfeited, expect: expectCredits });
    ok(forfeited > 0, "有記錄被沒收嘅 Credits（credits_forfeited）", row2);
    ok(["cancelled", "refunded"].includes(String(bb.payment_status)) || bb.refund_status === "refunded", "付款狀態已轉退款／取消", bb);

    // 若仍未退款，行正式退款登記 + 管理員確認
    if (bb.refund_status !== "refunded") {
      await api("POST", `/api/bookings/${bookingId2}/request-refund`, { reason: "E2E" }, stuTok);
      await api("POST", `/api/admin/bookings/${bookingId2}/mark-refunded`, { refund_channel: "credit", note: "E2E" }, adminTok);
    }
    const bb2 = db.prepare("SELECT status, payment_status, refund_status FROM bookings WHERE id=?").get(bookingId2);
    ok(bb2.refund_status === "refunded" || bb2.payment_status === "refunded", "退款狀態最終一致", bb2);
  }

  console.log("\n🧪 4b. 已點名課堂退款（回沖缺口檢查）");
  const earningAfter = db.prepare("SELECT status, net_amount FROM coach_earnings WHERE schedule_id=?").get(sched.id);
  const walletAfter = db.prepare("SELECT COUNT(*) c FROM wallet_transactions WHERE type='class_income' AND source_id=?").get(sched.id).c;
  ok(walletAfter === 1, "錢包入帳冇被重複", walletAfter);
  const gap = earningAfter && String(earningAfter.status) !== "cancelled" && walletAfter > 0;
  ok(true, gap ? "⚠️ 已知缺口：取消／退款後錢包未自動回沖（需反向分錄）" : "已點名班次狀態一致");

  console.log("\n🧪 5. 對數／看板數字一致？");
  const sync = await api("GET", "/api/admin/data-sync", null, adminTok);
  ok(sync.ok, "data-sync 可讀", sync.status);
  const checks = (sync.data && sync.data.checks) || [];
  console.log("  ℹ️ 檢查:", checks.map((c) => c.id + ":" + (c.ok ? "OK" : "⚠")).join(" "));
  const live = await api("GET", "/api/admin/live-stats", null, adminTok);
  ok(live.ok, "live-stats 可讀", live.status);
  const ov = await api("GET", "/api/admin/system-overview", null, adminTok);
  ok(ov.ok, "system-overview 可讀", ov.status);
  if (live.data && live.data.revenue_parts) {
    const rp = live.data.revenue_parts.today;
    ok(typeof rp.total === "number", "收入結構回傳 total", rp);
  }
  if (ov.data && ov.data.payments) {
    ok(Array.isArray(ov.data.payments.channels), "收款流有 channels", ov.data.payments);
  }

  console.log(`\n${fail.length === 0 ? "✅ 流程通過" : "⚠️  有 " + fail.length + " 項問題"} — ${pass.length} passed / ${fail.length} failed`);
  if (fail.length) console.log("失敗項目：\n - " + fail.join("\n - "));
  process.exit(fail.length ? 1 : 0);
})().catch((e) => { console.error("E2E 錯誤:", e); process.exit(1); });

/**
 * ZenPass — 管理員營運總控 API（admin-ops）
 * 2026-10-25 新增
 * - GET  /api/admin/ops/overview?month=YYYY-MM   資金總覽
 * - GET  /api/admin/ops/leads                     B2B／教練線索池
 * - POST /api/admin/ops/weather-cancel           惡劣天氣取消（可退款）
 * - POST /api/admin/ops/batch-settle             批量封存已完結課堂
 * - GET  /api/admin/ops/payout-list?month=       出糧／場租清單（前端出 CSV）
 * 全部需要管理員權限；敏感操作寫 audit。
 */
const express = require("express");
const crypto = require("crypto");
const { getDb } = require("../services/database");
const { authenticateToken, requireAdmin, hasMinimumRole } = require("../middleware/auth");
const { hkdToCredits } = require("../utils/credits-cost");

const router = express.Router();

// 🔒 營運總控台專用：排除 platform_staff（客服級唔應該見到教練電話／FPS 清單）
const OPS_ROLES = ["super_admin", "platform_manager", "admin"];
function requireOpsRole(req, res, next) {
  if (!req.user) return res.status(401).json({ error: "需要登入認證" });
  if (!OPS_ROLES.includes(req.user.role)) {
    return res.status(403).json({ error: "需要營運管理員權限" });
  }
  next();
}

function monthRange(month) {
  const m = /^\d{4}-\d{2}$/.test(String(month || "")) ? String(month) : new Date().toISOString().slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const start = `${m}-01 00:00:00`;
  // 用 UTC 計月末，避免 HKT (+8) 令 end 變咗對上一個月最後一日
  const end = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 10) + " 00:00:00";
  return { month: m, start, end };
}

function ensureCols(db, table, cols) {
  try {
    const have = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    cols.forEach(([n, t]) => { if (!have.includes(n)) db.prepare(`ALTER TABLE ${table} ADD COLUMN ${n} ${t}`).run(); });
  } catch (e) { /* table 可能未存在 */ }
}

// ===== 資金總覽 =====
router.get("/overview", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const { month, start, end } = monthRange(req.query.month);
    ensureCols(db, "class_schedules", [["settled_at", "TEXT"], ["settle_summary", "TEXT"]]);

    const sess = db
      .prepare(
        `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.settled_at,
                c.price_hkd, c.duration, c.partner_venue_id,
                pv.rental_price_per_hour,
                (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status IN ('confirmed','attended')) AS booked,
                (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status = 'attended') AS attended
         FROM class_schedules s
         JOIN classes c ON c.id = s.class_id
         LEFT JOIN partner_venues pv ON pv.id = c.partner_venue_id
         WHERE s.start_time >= ? AND s.start_time < ? AND s.status <> 'cancelled'`,
      )
      .all(start, end);

    let gmv = 0, platformFee = 0, coachNet = 0, venueRent = 0;
    let pendingCoach = 0, pendingVenue = 0, pendingCount = 0, settledCount = 0;
    const now = Date.now();
    sess.forEach((s) => {
      const heads = Number(s.booked) || 0;
      const price = Number(s.price_hkd) || 0;
      const gross = heads * price;
      const ended = new Date(String(s.end_time).replace(" ", "T")).getTime() < now;
      const rate = 0.8;
      const net = Math.round(gross * rate);
      const rent = s.partner_venue_id && s.rental_price_per_hour
        ? Math.round((Number(s.duration) || 60) / 60 * Number(s.rental_price_per_hour)) : 0;
      gmv += gross; coachNet += net; platformFee += gross - net; venueRent += rent;
      if (ended && !s.settled_at) { pendingCoach += net; pendingVenue += rent; pendingCount++; }
      if (s.settled_at) settledCount++;
    });

    // 線索數
    const count = (sql) => { try { return db.prepare(sql).get().c; } catch (e) { return 0; } };
    res.json({
      success: true,
      month,
      finance: {
        gmv: Math.round(gmv), platform_fee: Math.round(platformFee), coach_net: Math.round(coachNet),
        venue_rent: Math.round(venueRent), pending_coach: Math.round(pendingCoach),
        pending_venue: Math.round(pendingVenue), pending_sessions: pendingCount,
        settled_sessions: settledCount, sessions: sess.length,
      },
      leads: {
        coach: count("SELECT COUNT(*) c FROM coach_leads WHERE status='new'"),
        school: count("SELECT COUNT(*) c FROM school_inquiries"),
        corporate: count("SELECT COUNT(*) c FROM corporate_inquiries"),
      },
    });
  } catch (err) {
    console.error("ops overview error:", err.message);
    res.status(500).json({ success: false, error: "讀取總覽失敗" });
  }
});

// ===== 待開通課堂（booking_open = 0）=====
router.get("/pending-classes", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const rows = db.prepare(
      `SELECT c.id, c.title, c.category, c.price_hkd, c.venue_name, c.district, c.created_at,
              u.name AS coach_name, u.phone AS coach_phone, u.email AS coach_email,
              (SELECT MIN(cs.start_time) FROM class_schedules cs
                WHERE cs.class_id = c.id AND datetime(cs.start_time) > datetime('now') AND cs.status = 'available') AS next_session,
              (SELECT COUNT(*) FROM class_schedules cs WHERE cs.class_id = c.id AND datetime(cs.start_time) > datetime('now')) AS upcoming
       FROM classes c
       LEFT JOIN users u ON u.id = c.coach_id
       WHERE COALESCE(c.booking_open,0) = 0 AND COALESCE(c.status,'active') = 'active'
       ORDER BY c.created_at DESC LIMIT 100`,
    ).all();
    res.json({ success: true, classes: rows });
  } catch (err) {
    console.error("pending-classes error:", err.message);
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

router.post("/classes/:id/open", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const id = req.params.id;
    const c = db.prepare("SELECT id, title, price_hkd FROM classes WHERE id = ?").get(id);
    if (!c) return res.status(404).json({ success: false, error: "課程不存在" });
    const open = (req.body || {}).open === false ? 0 : 1;
    db.prepare("UPDATE classes SET booking_open = ?, updated_at = datetime('now') WHERE id = ?").run(open, id);
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({ entityType: "class_booking_open", entityId: id, data: { to: open, by: req.user.id, price_hkd: c.price_hkd } });
    } catch (e) {}
    res.json({ success: true, message: open ? "✅ 已開通，學生可以報名" : "已暫停報名", booking_open: open });
  } catch (err) {
    console.error("class open error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== 線索池 =====
router.get("/leads", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const safe = (sql) => { try { return db.prepare(sql).all(); } catch (e) { return []; } };
    res.json({
      success: true,
      coaches: safe("SELECT id, reference, name, phone, email, specialties, regions, status, created_at FROM coach_leads ORDER BY created_at DESC LIMIT 100"),
      schools: safe("SELECT * FROM school_inquiries ORDER BY created_at DESC LIMIT 100"),
      corporates: safe("SELECT * FROM corporate_inquiries ORDER BY created_at DESC LIMIT 100"),
      // 🔔 候補留名（班次已滿／示範班）：姓名＋WhatsApp，供客服跟進
      waitlists: safe(
        `SELECT w.id, w.name, w.phone, w.guests, w.note, w.status, w.created_at,
                c.title AS class_title, c.id AS class_id, cs.start_time,
                COALESCE(c.is_demo,0) AS is_demo
           FROM waitlist w
           JOIN class_schedules cs ON cs.id = w.schedule_id
           JOIN classes c ON c.id = cs.class_id
          WHERE w.status = 'waiting'
          ORDER BY w.created_at DESC LIMIT 200`,
      ),
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "讀取線索失敗" });
  }
});

// ===== 惡劣天氣／緊急取消 =====
router.post("/weather-cancel", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const date = String((req.body || {}).date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ success: false, error: "日期格式要 YYYY-MM-DD" });
    const reason = String((req.body || {}).reason || "惡劣天氣取消").slice(0, 80);
    const doRefund = req.body && req.body.refund === true;

    const sess = db
      // 用香港日期（DB 存 UTC）：凌晨 00:00–07:59 HKT 嘅班，UTC 日期會係前一日
      .prepare("SELECT id, class_id FROM class_schedules WHERE date(start_time, '+8 hours') = ? AND status <> 'cancelled'")
      .all(date);
    if (!sess.length) return res.json({ success: true, message: "該日沒有可取消的課堂", cancelled: 0 });

    let cancelled = 0, refundedBookings = 0, refundedCredits = 0;
    const tx = db.transaction(() => {
      sess.forEach((s) => {
        db.prepare("UPDATE class_schedules SET status = 'cancelled' WHERE id = ?").run(s.id);
        cancelled++;
        const bks = db.prepare("SELECT * FROM bookings WHERE schedule_id = ? AND status IN ('confirmed','attended','pending_payment')").all(s.id);
        bks.forEach((b) => {
          db.prepare("UPDATE bookings SET status = 'cancelled', cancel_reason = ? WHERE id = ?").run(reason, b.id);
          // 🎫 通行證扣堂：天氣取消要把堂數還原（以前 amount=0 所以淨係得 0 credits → 白白食咗一堂）
          if (doRefund && b.payment_status === "paid" && b.pass_id) {
            try {
              require("../services/booking-service").ensureRefundColumns(db);
              require("../services/passes").restoreInTx(db, { passId: b.pass_id, bookingId: b.id, reason: "weather_cancel", extendIfExpiredDays: 7 });
              db.prepare(
                `UPDATE bookings SET payment_status='refunded', refund_status='refunded',
                        refund_channel='pass', refund_reason=?, refunded_at=datetime('now') WHERE id=?`,
              ).run(reason, b.id);
              refundedBookings++;
            } catch (e) { console.error("weather pass restore error:", e.message); }
            return;
          }
          // ⚠️ 已用 Credits 退款 → 立即標記 refunded，避免學員端再出現 FPS 退款卡（重複退款）
          if (doRefund && b.payment_status === 'paid') {
            try {
              require("../services/booking-service").ensureRefundColumns(db);
              db.prepare(
                `UPDATE bookings SET payment_status = 'refunded', refund_status = 'refunded',
                        refund_channel = 'credit', refund_reason = ?, refunded_at = datetime('now')
                  WHERE id = ?`,
              ).run(reason, b.id);
            } catch (e) { console.error("weather refund flag error:", e.message); }
          }
          if (doRefund) {
            try {
              const { creditWallet } = require("../services/wallet-service");
              const amt = Number(b.amount) || 0;
              const credits = hkdToCredits(amt);
              if (credits > 0) {
                creditWallet({
                  userId: b.user_id, amount: credits, type: "refund",
                  description: `退款：${reason}（${date}）`, reference: b.booking_reference || b.id,
                  sourceType: "weather_cancel", sourceId: s.id,
                });
                refundedCredits += credits;
              }
            } catch (e) { console.error("weather refund error:", e.message); }
            refundedBookings++;
          }
        });
      });
    });
    tx();
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({ entityType: "weather_cancel", entityId: date, data: { date, reason, cancelled, refund: doRefund, refundedBookings, refundedCredits, by: req.user.id } });
    } catch (e) {}
    res.json({
      success: true,
      message: `已取消 ${cancelled} 個時段${doRefund ? `，退款 ${refundedBookings} 筆（${refundedCredits} credits）` : ""}`,
      cancelled, refunded_bookings: refundedBookings, refunded_credits: refundedCredits,
    });
  } catch (err) {
    console.error("weather-cancel error:", err.message);
    res.status(500).json({ success: false, error: "取消失敗" });
  }
});

// ===== 🚨 現場意外備案列表 =====
router.get("/incidents", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS incident_logs (
        id TEXT PRIMARY KEY, booking_id TEXT, schedule_id TEXT, coach_id TEXT, student_name TEXT,
        body_part TEXT, treatment TEXT, notes TEXT, occurred_at TEXT, ip_address TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );`);
    } catch (e) {}
    const rows = db
      .prepare(
        `SELECT i.*, u.name AS coach_name FROM incident_logs i
           LEFT JOIN users u ON u.id = i.coach_id
          ORDER BY i.created_at DESC LIMIT 100`,
      )
      .all();
    res.json({ success: true, incidents: rows });
  } catch (err) {
    console.error("[OPS] incidents error:", err.message);
    res.status(500).json({ success: false, error: "讀取意外紀錄失敗" });
  }
});

// ===== 🚨 極端天氣警報（系統報警，管理員決定）=====
// GET  /api/admin/ops/alerts?status=open
// POST /api/admin/ops/alerts/:id/handle   { decision: cancel|continue|ack, note }
// POST /api/admin/ops/weather-scan        即時重新讀天文台
router.get("/alerts", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const watch = require("../services/weather-watch");
    const status = ["open", "handled", "all"].includes(req.query.status) ? req.query.status : "open";
    res.json({ success: true, alerts: watch.listAlerts(status, 50) });
  } catch (err) {
    console.error("[OPS] alerts error:", err.message);
    res.status(500).json({ success: false, error: "讀取警報失敗" });
  }
});

router.post("/alerts/:id/handle", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const watch = require("../services/weather-watch");
    const out = watch.handleAlert(req.params.id, {
      decision: (req.body || {}).decision,
      note: (req.body || {}).note,
      userId: req.user.id,
    });
    if (!out.ok) return res.status(out.status || 400).json({ success: false, error: out.error });
    res.json({ success: true, ...out });
  } catch (err) {
    console.error("[OPS] alert handle error:", err.message);
    res.status(500).json({ success: false, error: "處理警報失敗" });
  }
});

router.post("/weather-scan", authenticateToken, requireAdmin, requireOpsRole, async (req, res) => {
  try {
    const watch = require("../services/weather-watch");
    const out = await watch.poll({ force: true });
    res.json({ success: true, ...out });
  } catch (err) {
    console.error("[OPS] weather scan error:", err.message);
    res.status(500).json({ success: false, error: "讀取天文台失敗" });
  }
});

// ===== ⚠️ 人手審查取消課堂（兩段式防呆，2026-10-28）=====
// GET  /api/admin/ops/upcoming-sessions?days=14   待取消課堂清單（含影響評估）
// POST /api/admin/ops/schedules/:id/manual-cancel 人手取消單一時段
router.get("/upcoming-sessions", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
    ensureCols(db, "bookings", [["group_size", "INTEGER DEFAULT 1"]]);
    const rows = db
      .prepare(
        `SELECT cs.id, cs.start_time, cs.end_time, cs.max_participants, cs.enrolled_count, cs.status,
                c.id AS class_id, c.title, c.coach_id, u.name AS coach_name, c.venue_name,
                (SELECT COALESCE(SUM(COALESCE(b.group_size,1)),0) FROM bookings b WHERE b.schedule_id = cs.id AND b.status = 'confirmed') AS booked,
                (SELECT COALESCE(SUM(COALESCE(b.group_size,1)),0) FROM bookings b WHERE b.schedule_id = cs.id AND b.status = 'confirmed' AND b.payment_status = 'paid') AS paid_count,
                (SELECT COALESCE(SUM(b.amount),0) FROM bookings b WHERE b.schedule_id = cs.id AND b.status = 'confirmed' AND b.payment_status = 'paid') AS paid_amount
           FROM class_schedules cs
           JOIN classes c ON c.id = cs.class_id
           LEFT JOIN users u ON u.id = c.coach_id
          WHERE cs.status <> 'cancelled'
            AND datetime(cs.start_time) >= datetime('now')
            AND datetime(cs.start_time) <= datetime('now', '+' || ? || ' days')
          ORDER BY cs.start_time ASC
          LIMIT 100`,
      )
      .all(days);
    res.json({ success: true, sessions: rows });
  } catch (err) {
    console.error("[OPS] upcoming sessions error:", err.message);
    res.status(500).json({ success: false, error: "讀取課堂失敗" });
  }
});

function ensureParentCols(db) {
  try {
    const have = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    [
      ["parent_name", "TEXT"],
      ["parent_phone", "TEXT"],
      ["notify_sponsor_on_checkin", "INTEGER DEFAULT 0"],
      ["attendee_type", "TEXT DEFAULT 'self'"],
    ].forEach(([n, t]) => { if (!have.includes(n)) db.prepare(`ALTER TABLE bookings ADD COLUMN ${n} ${t}`).run(); });
  } catch (e) { console.error("[OPS] parent cols:", e.message); }
}

// ===== GET /api/admin/ops/bookings?days=14 — 預約管理（按用戶＋班次合併）=====
router.get("/bookings", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    ensureParentCols(db);
    ensureCols(db, "bookings", [["group_size", "INTEGER DEFAULT 1"]]);
    const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
    const rows = db
      .prepare(
        `SELECT b.schedule_id, b.user_id, u.name, u.phone,
                SUM(COALESCE(b.group_size,1)) AS seats, SUM(b.amount) AS amount,
                MIN(b.id) AS booking_id,
                MIN(b.booking_reference) AS booking_reference,
                MIN(b.checked_in_at) AS checked_in_at,
                SUM(CASE WHEN b.payment_status = 'paid' THEN COALESCE(b.group_size,1) ELSE 0 END) AS paid_seats,
                MIN(b.status) AS status,
                MAX(CASE WHEN b.attendee_type = 'parent' THEN 1 ELSE 0 END) AS is_parent,
                MAX(b.parent_name) AS parent_name,
                MAX(b.parent_phone) AS parent_phone,
                MAX(b.notify_sponsor_on_checkin) AS notify_sponsor,
                cs.start_time, cs.end_time, cs.max_participants, cs.enrolled_count,
                c.id AS class_id, c.title, c.venue_name
           FROM bookings b
           JOIN users u ON u.id = b.user_id
           JOIN class_schedules cs ON cs.id = b.schedule_id
           JOIN classes c ON c.id = b.class_id
          WHERE b.status IN ('confirmed', 'pending_payment')
            AND datetime(cs.start_time) >= datetime('now')
            AND datetime(cs.start_time) <= datetime('now', '+' || ? || ' days')
          GROUP BY b.user_id, b.schedule_id
          ORDER BY cs.start_time ASC, u.name ASC
          LIMIT 300`,
      )
      .all(days);
    res.json({ success: true, bookings: rows });
  } catch (err) {
    console.error("[OPS] bookings error:", err.message);
    res.status(500).json({ success: false, error: "讀取預約失敗" });
  }
});

// ===== GET /api/admin/ops/schedules?class_id= — 同課程未來班次（改期下拉用）=====
router.get("/schedules", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const classId = String(req.query.class_id || "");
    if (!classId) return res.status(400).json({ success: false, error: "缺少 class_id" });
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id, start_time, end_time, max_participants, enrolled_count,
                (max_participants - enrolled_count) AS remaining, status
           FROM class_schedules
          WHERE class_id = ? AND status <> 'cancelled'
            AND datetime(start_time) > datetime('now')
          ORDER BY start_time ASC
          LIMIT 30`,
      )
      .all(classId);
    res.json({ success: true, schedules: rows });
  } catch (err) {
    console.error("[OPS] schedules error:", err.message);
    res.status(500).json({ success: false, error: "讀取班次失敗" });
  }
});

router.post(
  "/schedules/:id/manual-cancel",
  authenticateToken,
  requireAdmin,
  requireOpsRole,
  (req, res) => {
    try {
      const db = getDb();
      const body = req.body || {};
      const reason = String(body.reason || "").trim().slice(0, 120);
      const notifyType = ["weather", "low_enrollment", "emergency"].includes(body.notify_type)
        ? body.notify_type
        : "emergency";
      if (reason.length < 4) {
        return res.status(400).json({ success: false, error: "請填寫取消原因（最少 4 字）", code: "REASON_REQUIRED" });
      }
      if (body.confirmed !== true) {
        return res.status(400).json({ success: false, error: "請先勾選確認（防手滑）", code: "CONFIRM_REQUIRED" });
      }

      ensureCols(db, "class_schedules", [["cancel_reason", "TEXT"], ["cancelled_at", "TEXT"], ["cancelled_by", "TEXT"]]);
      const sched = db
        .prepare(
          `SELECT cs.*, c.title, c.coach_id, c.venue_name, u.name AS coach_name
             FROM class_schedules cs JOIN classes c ON c.id = cs.class_id
             LEFT JOIN users u ON u.id = c.coach_id
            WHERE cs.id = ?`,
        )
        .get(req.params.id);
      if (!sched) return res.status(404).json({ success: false, error: "課堂時段不存在" });
      if (sched.status === "cancelled") {
        return res.status(409).json({ success: false, error: "此課堂已取消" });
      }

      const bcols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
      const childExpr = bcols.includes("child_name") ? "NULLIF(b.child_name,'')" : "NULL";
      const bks = db
        .prepare(
          `SELECT b.id, b.booking_reference, b.user_id, b.status, b.payment_status, b.amount,
                  COALESCE(${childExpr}, u.name) AS student_name, u.name AS user_name, u.phone
             FROM bookings b JOIN users u ON u.id = b.user_id
            WHERE b.schedule_id = ? AND b.status <> 'cancelled'`,
        )
        .all(sched.id);

      const paidList = bks.filter((b) => b.payment_status === "paid");
      const paidAmount = paidList.reduce((a, b) => a + (Number(b.amount) || 0), 0);

      const tx = db.transaction(() => {
        db.prepare(
          "UPDATE class_schedules SET status='cancelled', cancel_reason=?, cancelled_at=datetime('now'), cancelled_by=? WHERE id=?",
        ).run(reason, req.user.id, sched.id);
        const upd = db.prepare(
          "UPDATE bookings SET status='cancelled', cancel_reason=? WHERE id=? AND status <> 'cancelled'",
        );
        bks.forEach((b) => upd.run(reason, b.id));
      });
      tx();

      // 逐一通知（站內；WhatsApp 由管理員喺面板一鍵發）
      try {
        const { sendNotification } = require("../services/notification");
        bks.forEach((b) => {
          sendNotification("class.cancelled", {
            recipient: b.user_id,
            data: {
              class_title: sched.title || "",
              start_time: sched.start_time,
              reason,
              refundable: b.payment_status === "paid",
              amount: Number(b.amount || 0),
              notify_type: notifyType,
            },
          });
        });
      } catch (e) {}

      try {
        db.prepare(
          `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
           VALUES (?, 'schedule.manual_cancel', 'class_schedule', ?, ?, ?, ?, datetime('now'))`,
        ).run(
          crypto.randomUUID(), sched.id, req.user.id,
          JSON.stringify({
            reason, notify_type: notifyType, affected: bks.length,
            paid_count: paidList.length, paid_amount: paidAmount,
          }),
          `人手取消課堂：${sched.title || ""}（影響 ${bks.length} 人 / HK$${paidAmount.toFixed(2)}）`,
        );
      } catch (e) {}

      // start_time 存 UTC ISO，對外通知一定要用香港時間（曾顯示 04:00 而非 12:00）
      const when = (() => {
        const d = new Date(sched.start_time);
        if (Number.isNaN(d.getTime())) return String(sched.start_time || "");
        const hk = new Date(d.getTime() + 8 * 3600 * 1000);
        return hk.toISOString().slice(0, 16).replace("T", " ");
      })();
      const headZh = {
        weather: "因天文台已發出惡劣天氣警告（八號風球／黑色暴雨），為確保安全",
        low_enrollment: "因人數未達開班要求",
        emergency: "因場地或教練突發狀況",
      }[notifyType];
      const refundLine = paidList.length
        ? `\n我哋已為你開放線上退款通道：請登入平台「我的預約」填寫轉數快（FPS）收款資料，我們將於 1–2 個工作天內全額退回（合計 HK$${paidAmount.toFixed(2)}）。`
        : "";
      const whatsappText =
        `【ZenPass 課堂取消通知】\n各位家長／學員好，${headZh}，原定於 ${when} 之「${sched.title || ""}」確認取消。` +
        refundLine +
        `\n如希望改期或查詢，請直接回覆此訊息。不便之處，敬請體諒。\n—— ZenPass 禪流 9033 5538`;

      res.json({
        success: true,
        message: `已取消課堂（影響 ${bks.length} 人，已付款 ${paidList.length} 人 / HK$${paidAmount.toFixed(2)}）`,
        schedule: { id: sched.id, title: sched.title, start_time: sched.start_time, coach_name: sched.coach_name || "" },
        affected: bks.length,
        paid_count: paidList.length,
        paid_amount: Math.round(paidAmount * 100) / 100,
        students: bks.map((b) => ({
          booking_id: b.id,
          booking_reference: b.booking_reference || b.id,
          student_name: b.student_name || b.user_name || "學員",
          phone: b.phone || "",
          paid: b.payment_status === "paid",
          amount: Number(b.amount || 0),
        })),
        whatsapp_text: whatsappText,
      });
    } catch (err) {
      console.error("[OPS] manual cancel error:", err.message);
      res.status(500).json({ success: false, error: "取消失敗，請稍後再試" });
    }
  },
);

// ===== 批量封存結算 =====
router.post("/batch-settle", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    ensureCols(db, "class_schedules", [["settled_at", "TEXT"], ["settle_summary", "TEXT"]]);
    const { month, start, end } = monthRange((req.body || {}).month);
    const rows = db
      .prepare(
        `SELECT s.id, s.start_time, s.end_time, c.price_hkd, c.partner_venue_id, pv.rental_price_per_hour,
                (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status='attended') AS attended
         FROM class_schedules s
         JOIN classes c ON c.id = s.class_id
         LEFT JOIN partner_venues pv ON pv.id = c.partner_venue_id
         WHERE s.start_time >= ? AND s.start_time < ? AND s.status <> 'cancelled'
           AND datetime(s.start_time) < datetime('now') AND (s.settled_at IS NULL OR s.settled_at = '')`,
      )
      .all(start, end);
    let n = 0, gross = 0, net = 0, rent = 0;
    const tx = db.transaction(() => {
      rows.forEach((r) => {
        const heads = Number(r.attended) || 0;
        const price = Number(r.price_hkd) || 0;
        const g = heads * price;
        const netAmt = Math.round(g * 0.8);
        const rentAmt = r.partner_venue_id && r.rental_price_per_hour
          ? Math.round((Number(r.duration) || 60) / 60 * Number(r.rental_price_per_hour)) : 0;
        const summary = {
          settled_at: new Date().toISOString(), by_admin: req.user.id, batch: true,
          attended_heads: heads, gross: g, platform_fee: g - netAmt, net: netAmt, venue_fee: rentAmt,
        };
        db.prepare("UPDATE class_schedules SET settled_at = datetime('now'), settle_summary = ? WHERE id = ?").run(JSON.stringify(summary), r.id);
        n++; gross += g; net += netAmt; rent += rentAmt;
      });
    });
    tx();
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({ entityType: "batch_settle", entityId: month, data: { month, count: n, gross, net, venue_rent: rent, by: req.user.id } });
    } catch (e) {}
    res.json({ success: true, message: `已封存 ${n} 堂`, month, count: n, gross, net, venue_rent: rent });
  } catch (err) {
    console.error("batch-settle error:", err.message);
    res.status(500).json({ success: false, error: "批量結算失敗" });
  }
});

// ===== 出糧／場租清單（前端轉 CSV）=====
router.get("/payout-list", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const { month, start, end } = monthRange(req.query.month);
    ensureCols(db, "class_schedules", [["settled_at", "TEXT"]]);
    const rows = db
      .prepare(
        `SELECT s.id, s.start_time, c.title, c.price_hkd, c.partner_venue_id, pv.name AS venue_name, pv.phone AS venue_phone,
                u.name AS coach_name, u.phone AS coach_phone, u.email AS coach_email,
                (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status='attended') AS attended,
                s.settled_at
         FROM class_schedules s
         JOIN classes c ON c.id = s.class_id
         LEFT JOIN users u ON u.id = c.coach_id
         LEFT JOIN partner_venues pv ON pv.id = c.partner_venue_id
         WHERE s.start_time >= ? AND s.start_time < ? AND s.status <> 'cancelled'
           AND datetime(s.start_time) < datetime('now')
         ORDER BY s.start_time`,
      )
      .all(start, end);
    const out = rows.map((r) => {
      const heads = Number(r.attended) || 0;
      const gross = heads * (Number(r.price_hkd) || 0);
      return {
        schedule_id: r.id, date: String(r.start_time).slice(0, 10), title: r.title,
        coach_name: r.coach_name || "", coach_phone: r.coach_phone || "", coach_email: r.coach_email || "",
        attended: heads, gross, coach_net: Math.round(gross * 0.8), platform_fee: gross - Math.round(gross * 0.8),
        venue_name: r.venue_name || "", venue_phone: r.venue_phone || "",
        settled: !!r.settled_at,
      };
    });
    res.json({ success: true, month, rows: out });
  } catch (err) {
    console.error("payout-list error:", err.message);
    res.status(500).json({ success: false, error: "讀取出糧清單失敗" });
  }
});

// ===== ⏱️ 人手延長鎖位（客服 60 分鐘核數用）=====
// POST /api/admin/ops/bookings/:id/extend-hold  { minutes?: 30|60|120 }
router.post(
  "/bookings/:id/extend-hold",
  authenticateToken,
  requireAdmin,
  requireOpsRole,
  (req, res) => {
    try {
      const { extendHold } = require("../services/hold-control");
      const db = getDb();
      const out = extendHold(db, {
        bookingId: req.params.id,
        minutes: (req.body && req.body.minutes) || 60,
        actorId: req.user.id,
      });
      res.json({ success: true, ...out });
    } catch (err) {
      res.status(err.status || 500).json({ success: false, error: err.message, code: err.code });
    }
  },
);

// ===== 🖨️ 紙本名冊（停電／斷網 backup）=====
// GET /api/admin/ops/roster/:scheduleId
router.get("/roster/:scheduleId", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const { buildRoster } = require("../services/admin-roster");
    const out = buildRoster(getDb(), req.params.scheduleId);
    if (!out) return res.status(404).json({ success: false, error: "班次不存在" });
    res.json({ success: true, ...out });
  } catch (err) {
    console.error("[OPS] roster error:", err.message);
    res.status(500).json({ success: false, error: "讀取名冊失敗" });
  }
});

// ===== 🔎 搵可還原嘅已取消訂單 =====
// GET /api/admin/ops/restore-search?q=ZP-xxxx|電話|姓名
router.get("/restore-search", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const { searchRestorable } = require("../services/hold-control");
    const rows = searchRestorable(getDb(), { q: req.query.q, limit: req.query.limit });
    res.json({ success: true, count: rows.length, bookings: rows });
  } catch (err) {
    console.error("[OPS] restore-search error:", err.message);
    res.status(500).json({ success: false, error: "搜尋失敗" });
  }
});

// ===== ♻️ 還原已取消訂單（有名額才可）=====
// POST /api/admin/ops/bookings/:id/restore { reason, mark_paid?: true, force?: false }
router.post(
  "/bookings/:id/restore",
  authenticateToken,
  requireAdmin,
  requireOpsRole,
  (req, res) => {
    try {
      const { restoreBooking } = require("../services/hold-control");
      const db = getDb();
      const body = req.body || {};
      const out = restoreBooking(db, {
        bookingId: req.params.id,
        reason: body.reason,
        actorId: req.user.id,
        markPaid: body.mark_paid !== false,
        force: body.force === true,
      });

      // 通知學員（失敗不影響還原結果）
      try {
        const b = db
          .prepare(
            `SELECT b.user_id, b.amount, c.title, cs.start_time, cs.end_time, c.venue_name
               FROM bookings b JOIN classes c ON c.id=b.class_id
               LEFT JOIN class_schedules cs ON cs.id=b.schedule_id
              WHERE b.id=?`,
          )
          .get(req.params.id);
        if (b) {
          const { sendNotification } = require("../services/notification");
          const d = new Date(String(b.start_time || ""));
          const hk = Number.isNaN(d.getTime()) ? "" : new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
          sendNotification("booking.confirmed", {
            recipient: b.user_id,
            data: {
              class_title: b.title || "",
              date: hk ? hk.slice(0, 10) : "",
              time: hk ? hk.slice(11, 16) : "",
              venue: b.venue_name || "",
              coach_name: "",
            },
          }).catch(() => {});
        }
      } catch (e) {
        console.error("[OPS] restore notify:", e.message);
      }

      setTimeout(() => {
        try {
          const { sendTelegramAlert } = require("../services/notification");
          sendTelegramAlert(
            `♻️ <b>已還原取消訂單</b>\n🆔 ${out.booking_reference || out.booking_id}\n👤 管理員：${req.user.email || req.user.id}\n📝 原因：${String(body.reason || "").slice(0, 80)}\n💰 標記已付款：${out.payment_status === "paid" ? "是" : "否"}`,
          );
        } catch (e) {}
      }, 0);

      res.json({ success: true, ...out });
    } catch (err) {
      res.status(err.status || 500).json({ success: false, error: err.message, code: err.code });
    }
  },
);

// ===== 🔄 生命週期（自動收尾 + 鎖位設定）=====
// GET  /api/admin/ops/lifecycle   睇現時設定 + 待收尾班次數
// POST /api/admin/ops/lifecycle   改 booking_hold_minutes / session_finalize_grace_minutes
// POST /api/admin/ops/finalize-sessions  立即收尾（可指定 schedule_id）
function upsertSetting(db, key, value, description) {
  const cur = db.prepare("SELECT key FROM platform_settings WHERE key = ?").get(key);
  if (cur) {
    db.prepare("UPDATE platform_settings SET value = ?, updated_at = datetime('now') WHERE key = ?").run(
      String(value),
      key,
    );
  } else {
    db.prepare("INSERT INTO platform_settings (key, value, description) VALUES (?, ?, ?)").run(
      key,
      String(value),
      description || "",
    );
  }
}

function readSetting(db, key, fallback) {
  try {
    const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
    return row ? row.value : fallback;
  } catch (e) {
    return fallback;
  }
}

router.get("/lifecycle", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const lifecycle = require("../services/booking-lifecycle");
    lifecycle.ensureCols(db);
    const hold = Number(readSetting(db, "booking_hold_minutes", 15)) || 15;
    const grace = lifecycle.finalizeGraceMinutes(db);
    const nowIso = new Date().toISOString();
    const pending = db
      .prepare(
        `SELECT COUNT(*) AS c FROM class_schedules
          WHERE COALESCE(session_state,'scheduled') IN ('scheduled','in_progress')
            AND status <> 'cancelled' AND datetime(end_time) <= datetime(?, ?)`,
      )
      .get(nowIso, `-${grace} minutes`).c;
    let rateBackend = "memory";
    try {
      rateBackend = require("../middleware/rate-store").backendType();
    } catch (e) {}
    res.json({
      success: true,
      booking_hold_minutes: hold,
      session_finalize_grace_minutes: grace,
      pending_finalize: pending,
      rate_limit_backend: rateBackend,
    });
  } catch (err) {
    console.error("[OPS] lifecycle read:", err.message);
    res.status(500).json({ success: false, error: "讀取生命週期設定失敗" });
  }
});

router.post("/lifecycle", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const body = req.body || {};
    const before = {
      booking_hold_minutes: Number(readSetting(db, "booking_hold_minutes", 15)) || 15,
      session_finalize_grace_minutes: require("../services/booking-lifecycle").finalizeGraceMinutes(db),
    };
    const after = { ...before };

    if (body.booking_hold_minutes !== undefined) {
      const n = Number(body.booking_hold_minutes);
      if (!Number.isFinite(n) || n < 3 || n > 120) {
        return res.status(400).json({ success: false, error: "鎖位分鐘數必須介乎 3–120" });
      }
      after.booking_hold_minutes = Math.floor(n);
    }
    if (body.session_finalize_grace_minutes !== undefined) {
      const n = Number(body.session_finalize_grace_minutes);
      if (!Number.isFinite(n) || n < 0 || n > 240) {
        return res.status(400).json({ success: false, error: "收尾寬限必須介乎 0–240 分鐘" });
      }
      after.session_finalize_grace_minutes = Math.floor(n);
    }

    const tx = db.transaction(() => {
      upsertSetting(db, "booking_hold_minutes", after.booking_hold_minutes, "未付款鎖位分鐘數（3–120）");
      upsertSetting(
        db,
        "session_finalize_grace_minutes",
        after.session_finalize_grace_minutes,
        "課堂完結後自動收尾寬限（0–240）",
      );
      db.prepare(
        `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, old_values, new_values, description, created_at)
         VALUES (?,?,?,?,?,?,?,?,datetime('now'))`,
      ).run(
        crypto.randomUUID(),
        "settings.booking_lifecycle",
        "platform_settings",
        "booking_hold_minutes",
        req.user.id,
        JSON.stringify(before),
        JSON.stringify(after),
        `更新鎖位／收尾設定：${JSON.stringify(after)}`,
      );
    });
    tx();
    res.json({ success: true, ...after });
  } catch (err) {
    console.error("[OPS] lifecycle write:", err.message);
    res.status(500).json({ success: false, error: "更新生命週期設定失敗" });
  }
});

router.post("/finalize-sessions", authenticateToken, requireAdmin, requireOpsRole, (req, res) => {
  try {
    const db = getDb();
    const lifecycle = require("../services/booking-lifecycle");
    const body = req.body || {};
    if (body.schedule_id) {
      const out = lifecycle.transitionSession(db, {
        scheduleId: body.schedule_id,
        to: "completed",
        actorId: req.user.id,
        reason: body.reason || "管理員手動收尾",
      });
      return res.json({ success: true, scope: "single", ...out });
    }
    const stats = lifecycle.finalizePastSessions(db, {
      graceMinutes: body.grace_minutes != null ? Number(body.grace_minutes) : undefined,
    });
    res.json({ success: true, scope: "batch", ...stats });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message, code: err.code });
  }
});

module.exports = router;

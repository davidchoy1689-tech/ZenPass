/**
 * ZenPass 禪流 — 管理員路由 (精簡版)
 * Business logic 已移至 services/admin-service.js
 */

const express = require("express");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../services/database");
const { authenticateToken, requireAdmin, requirePermission } = require("../middleware/auth");
const { queryAudit } = require("../services/audit");
const adminService = require("../services/admin-service");
const bookingActions = require("../services/admin-booking-actions");

const router = express.Router();

// ===== POST /api/admin/bookings/:id/reschedule — 改期（同課程另一個班次）=====
router.post(
  "/bookings/:id/reschedule",
  authenticateToken,
  requirePermission("ops.booking.write"),
  (req, res) => {
    try {
      const result = bookingActions.rescheduleBooking(getDb(), {
        bookingId: req.params.id,
        newScheduleId: req.body && req.body.new_schedule_id,
        reason: req.body && req.body.reason,
        actorId: req.user.id,
        ip: req.ip,
        ua: req.headers["user-agent"],
      });
      res.json({ success: true, ...result });
    } catch (err) {
      const status = err.status || (err.code ? 400 : 500);
      if (status >= 500) console.error("reschedule error:", err.message);
      res.status(status).json({ success: false, code: err.code || "RESCHEDULE_FAILED", error: err.message });
    }
  },
);

// ===== POST /api/admin/bookings/:id/checkin — 現場簽到（可發子女報平安連結）=====
router.post(
  "/bookings/:id/checkin",
  authenticateToken,
  requirePermission("ops.booking.write"),
  (req, res) => {
    try {
      const result = bookingActions.checkInBooking(getDb(), {
        bookingId: req.params.id,
        actorId: req.user.id,
        ip: req.ip,
        ua: req.headers["user-agent"],
      });
      res.json({ success: true, ...result });
    } catch (err) {
      const status = err.status || (err.code ? 400 : 500);
      if (status >= 500) console.error("checkin error:", err.message);
      res.status(status).json({ success: false, code: err.code || "CHECKIN_FAILED", error: err.message });
    }
  },
);

// ===== POST /api/admin/bookings/:id/upgrade-seats — 補 HK$100 升級二人同行 =====
router.post(
  "/bookings/:id/upgrade-seats",
  authenticateToken,
  requirePermission("ops.booking.write"),
  (req, res) => {
    try {
      const b = req.body || {};
      const result = bookingActions.upgradeSeats(getDb(), {
        bookingId: req.params.id,
        friendName: b.friend_name,
        friendPhone: b.friend_phone,
        topUpAmount: b.top_up_amount,
        paymentReference: b.payment_reference,
        actorId: req.user.id,
        ip: req.ip,
        ua: req.headers["user-agent"],
      });
      res.status(201).json({ success: true, ...result });
    } catch (err) {
      const status = err.status || (err.code ? 400 : 500);
      if (status >= 500) console.error("upgrade-seats error:", err.message);
      res.status(status).json({ success: false, code: err.code || "UPGRADE_FAILED", error: err.message });
    }
  },
);

// ===== POST /api/admin/run-migrations — 一鍵套用 DB migration（update-db.js，冪等）=====
router.post("/run-migrations", authenticateToken, requireAdmin, (req, res) => {
  try {
    const updateDatabase = require("../config/update-db");
    updateDatabase();
    const db = getDb();
    const clsCols = db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name);
    res.json({
      success: true,
      message: "migration 已執行",
      classes_has_sport_slug: clsCols.includes("sport_slug"),
    });
  } catch (err) {
    console.error("run-migrations error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== GET /api/admin/lead-notify-config — 睇加盟通知設定 =====
router.get("/lead-notify-config", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { config } = require("../services/lead-notify");
    const db = getDb();
    db.prepare(
      "CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))",
    ).run();
    const rows = db
      .prepare("SELECT key, value, updated_at FROM platform_settings WHERE key IN ('lead.webhook_url','lead.admin_email')")
      .all();
    res.json({ success: true, channels: config(), settings: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== POST /api/admin/lead-notify-config — 設定加盟通知（存 DB，唔使改 server .env）=====
router.post("/lead-notify-config", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    db.prepare(
      "CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))",
    ).run();
    const pairs = [
      ["lead.webhook_url", req.body && req.body.webhook_url, "加盟申請 Webhook（Google Sheet / Formspree）"],
      ["lead.admin_email", req.body && req.body.admin_email, "加盟申請通知 Email"],
      ["lead.whatsapp_key", req.body && req.body.whatsapp_key, "CallMeBot API key（WhatsApp 通知）"],
      ["lead.whatsapp_to", req.body && req.body.whatsapp_to, "收 WhatsApp 通知嘅電話（連國碼）"],
    ];
    let updated = 0;
    for (const [key, value, desc] of pairs) {
      if (value === undefined) continue;
      const existing = db.prepare("SELECT key FROM platform_settings WHERE key = ?").get(key);
      if (!existing) {
        db.prepare("INSERT INTO platform_settings (key, value, description) VALUES (?, ?, ?)").run(
          key, String(value || ""), desc,
        );
      } else {
        db.prepare(
          "UPDATE platform_settings SET value = ?, updated_at = datetime('now') WHERE key = ?",
        ).run(String(value || ""), key);
      }
      updated++;
    }
    const { config } = require("../services/lead-notify");
    res.json({ success: true, updated, channels: config() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== POST /api/admin/test-lead-notify — 測試加盟通知管道（唔會寫入任何申請紀錄）=====
router.post("/test-lead-notify", authenticateToken, requireAdmin, async (req, res) => {
  try {
    const { notifyNewApplication } = require("../services/lead-notify");
    const stamp = new Date().toISOString();
    const channels = await notifyNewApplication(
      "教練",
      {
        name: "【系統測試】加盟通知檢查",
        phone: (req.body && req.body.phone) || "0000 0000",
        email: (req.body && req.body.email) || "test@zenpass.hk",
        specialties: ["測試"],
        venue_address: "測試地址（可忽略）",
        bio: `呢條係通知管道測試，時間：${stamp}。收到即代表通知正常。`,
      },
      "TEST-" + Date.now().toString().slice(-6),
    );
    res.json({ success: true, tested: true, at: stamp, ...channels });
  } catch (err) {
    console.error("test-lead-notify error:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== GET /api/admin/pending-payments =====
router.get("/pending-payments", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.listPendingPayments();
    res.json(result);
  } catch (err) {
    console.error("取待確認付款錯誤:", err);
    res.status(500).json({ success: false, error: "無法取得待確認付款" });
  }
});

// ===== POST /api/admin/approve-payment =====
router.post("/approve-payment", authenticateToken, requirePermission("finance.payment.confirm"), (req, res) => {
  try {
    const result = adminService.approvePayment(req.body.booking_id, req.user.id, req);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("確認付款錯誤:", err);
    res.status(500).json({ success: false, error: "確認付款失敗" });
  }
});

// ===== POST /api/admin/reject-payment =====
router.post("/reject-payment", authenticateToken, requirePermission("finance.payment.reject"), (req, res) => {
  try {
    const result = adminService.rejectPayment(req.body.booking_id, req.body.reason, req.user.id, req);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("拒絕付款錯誤:", err);
    res.status(500).json({ success: false, error: "拒絕付款失敗" });
  }
});

// ===== 退款待轉賬（FPS／PayMe）=====
router.get("/refunds", authenticateToken, requirePermission("finance.refund.view"), (req, res) => {
  try {
    const db = getDb();
    const status = req.query.status || "pending";
    const rows = db
      .prepare(
        `SELECT r.*, b.booking_reference, b.payment_method AS booking_method,
                u.name AS user_name, u.email AS user_email, u.phone AS user_phone,
                c.title AS class_title, cs.start_time
         FROM refund_logs r
         JOIN bookings b ON r.booking_id = b.id
         JOIN users u ON r.user_id = u.id
         LEFT JOIN classes c ON b.class_id = c.id
         LEFT JOIN class_schedules cs ON b.schedule_id = cs.id
         WHERE r.status = ?
         ORDER BY r.created_at ASC LIMIT 200`,
      )
      .all(status);
    res.json({ success: true, refunds: rows });
  } catch (err) {
    console.error("[ADMIN] refunds list error:", err.message);
    res.status(500).json({ success: false, error: "無法讀取退款清單" });
  }
});

router.post("/refunds/:id/complete", authenticateToken, requirePermission("finance.refund.complete"), (req, res) => {
  try {
    const { transfer_reference, note } = req.body || {};
    const out = require("../services/refund").completeRefund(req.params.id, req.user.id, {
      transferReference: transfer_reference,
      note,
    });
    if (!out.success) return res.status(400).json({ success: false, error: out.error });
    res.json({ success: true, message: "✅ 已確認轉賬，退款完成", ...out });
  } catch (err) {
    console.error("[ADMIN] refund complete error:", err.message);
    res.status(500).json({ success: false, error: "確認退款失敗" });
  }
});

// ===== 💸 學員登記的 FPS 退款（2026-10-28）=====
// GET  /api/admin/pending-refunds          待處理退款清單（refund_status = requested／processing）
// POST /api/admin/bookings/:id/mark-refunded  確認已人手轉賬
router.get("/pending-refunds", authenticateToken, requirePermission("finance.refund.view"), (req, res) => {
  try {
    const db = getDb();
    require("../services/booking-service").ensureRefundColumns(db);
    const rows = db
      .prepare(
        `SELECT b.id, b.booking_reference, b.amount, b.payment_method, b.status, b.cancel_reason,
                COALESCE(b.refund_status,'none') AS refund_status, b.refund_channel,
                b.refund_fps_id, b.refund_fps_name, b.refund_reason, b.refund_reported_at,
                b.refunded_at,
                u.name AS user_name, u.phone AS user_phone, u.email AS user_email,
                c.title AS class_title, cs.start_time
           FROM bookings b
           JOIN users u ON u.id = b.user_id
           LEFT JOIN classes c ON c.id = b.class_id
           LEFT JOIN class_schedules cs ON cs.id = b.schedule_id
          WHERE COALESCE(b.refund_status,'none') IN ('requested','processing')
          ORDER BY COALESCE(b.refund_reported_at, b.created_at) ASC
          LIMIT 300`,
      )
      .all();
    res.json({ success: true, refunds: rows });
  } catch (err) {
    console.error("[ADMIN] pending refunds error:", err.message);
    res.status(500).json({ success: false, error: "無法讀取待退款清單" });
  }
});

router.post(
  "/bookings/:id/mark-refunded",
  authenticateToken,
  requirePermission("finance.refund.complete"),
  (req, res) => {
    try {
      const db = getDb();
      require("../services/booking-service").ensureRefundColumns(db);
      const b = db
        .prepare("SELECT * FROM bookings WHERE id = ?")
        .get(req.params.id);
      if (!b) return res.status(404).json({ success: false, error: "預約不存在" });
      const st = String(b.refund_status || "none");
      if (st === "refunded") {
        return res.status(409).json({ success: false, error: "此預約已標記為已退款" });
      }
      if (!["requested", "processing"].includes(st)) {
        return res.status(400).json({ success: false, error: "此預約未有退款申請" });
      }

      const transferRef = String((req.body && req.body.transfer_reference) || "").slice(0, 64) || null;
      const note = String((req.body && req.body.note) || "").slice(0, 200) || null;
      const crypto = require("crypto");

      // 金錢紀錄：已有 pending 退款（例如取消時自動開嘅 FPS 退款）就直接完成嗰筆，
      // 唔好再插一筆全額 → 對賬會變雙倍退款。
      try {
        const pendingRef = db
          .prepare(
            "SELECT id, amount FROM refund_logs WHERE booking_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1",
          )
          .get(b.id);
        if (pendingRef) {
          db.prepare(
            `UPDATE refund_logs
                SET status='completed', completed_at=datetime('now'), completed_by=?,
                    approved_by=?, transfer_reference=?, payment_method=?
              WHERE id=?`,
          ).run(req.user.id, req.user.id, transferRef, b.refund_channel === "credit" ? "credit" : "fps", pendingRef.id);
          try {
            db.prepare("UPDATE transactions SET status='completed' WHERE refund_id=?").run(pendingRef.id);
          } catch (e) {}
        } else {
          const done = db
            .prepare(
              "SELECT COALESCE(SUM(amount),0) t FROM refund_logs WHERE booking_id = ? AND status IN ('completed','pending')",
            )
            .get(b.id).t;
          const remaining = Math.round((Number(b.amount || 0) - Number(done || 0)) * 100) / 100;
          if (remaining <= 0) {
            return res.status(409).json({ success: false, error: "此預約退款額已全數處理，唔可以重複退款" });
          }
          const newRefundId = crypto.randomUUID();
          db.prepare(
            `INSERT INTO refund_logs (id, booking_id, user_id, amount, currency, payment_method, reason,
                                      initiated_by, approved_by, status, created_at, completed_at, completed_by, transfer_reference)
             VALUES (?,?,?,?, 'HKD', ?, ?, ?, ?, 'completed', datetime('now'), datetime('now'), ?, ?)`,
          ).run(
            newRefundId, b.id, b.user_id, remaining,
            b.refund_channel === "credit" ? "credit" : "fps",
            b.refund_reason || b.cancel_reason || "課堂取消退款",
            b.user_id, req.user.id, req.user.id, transferRef,
          );
          try {
            db.prepare(
              `INSERT INTO transactions (id, user_id, type, amount, payment_method, description, status, refund_id, created_at)
               VALUES (?, ?, 'refund', ?, ?, ?, 'completed', ?, datetime('now'))`,
            ).run(
              crypto.randomUUID(), b.user_id, remaining,
              b.refund_channel === "credit" ? "credit" : "fps",
              `退款 HK$${Number(remaining).toFixed(2)}（${b.booking_reference || b.id}）`,
              newRefundId,
            );
          } catch (e) {}
        }
      } catch (e) {
        console.error("[ADMIN] refund_logs write failed:", e.message);
        return res.status(500).json({ success: false, error: "寫入退款紀錄失敗，未有更改狀態" });
      }

      db.prepare(
        `UPDATE bookings
            SET refund_status = 'refunded', payment_status = 'refunded',
                refunded_at = datetime('now')
          WHERE id = ?`,
      ).run(b.id);

      // 💸 退款後向教練回沖（已入帳才會有動作；冪等）
      try {
        require("../services/coach-clawback").clawbackForBooking(db, b.id, "refund", req.user.id);
      } catch (e) { console.error("[CLAWBACK] refund:", e.message); }

      try {
        const { sendNotification } = require("../services/notification");
        sendNotification("booking.refunded", {
          recipient: b.user_id,
          data: {
            amount: Number(b.amount || 0),
            booking_reference: b.booking_reference || b.id,
            reason: b.refund_reason || b.cancel_reason || "課堂取消退款",
          },
        });
      } catch (e) {}

      try {
        db.prepare(
          `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
           VALUES (?, 'refund.completed', 'booking', ?, ?, ?, ?, datetime('now'))`,
        ).run(
          crypto.randomUUID(), b.id, req.user.id,
          JSON.stringify({
            amount: Number(b.amount || 0), fps_id: b.refund_fps_id, fps_name: b.refund_fps_name,
            transfer_reference: transferRef, note,
          }),
          `確認 FPS 退款 HK$${Number(b.amount || 0).toFixed(2)}`,
        );
      } catch (e) {}

      res.json({ success: true, message: "✅ 已確認退款", refund_status: "refunded" });
    } catch (err) {
      console.error("[ADMIN] mark refunded error:", err.message);
      res.status(500).json({ success: false, error: "確認退款失敗" });
    }
  },
);
// ===== GET /api/admin/stats =====
router.get("/stats", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const result = adminService.getDashboardStats();
    res.json(result);
  } catch (err) {
    console.error("取統計錯誤:", err);
    res.status(500).json({ success: false, error: "無法取得統計資料" });
  }
});

// ===== GET /api/admin/bookings =====
router.get("/bookings", authenticateToken, requirePermission("ops.booking.view"), (req, res) => {
  try {
    const result = adminService.listAllBookings(req.query);
    res.json(result);
  } catch (err) {
    console.error("取預約記錄錯誤:", err);
    res.status(500).json({ success: false, error: "無法取得預約記錄" });
  }
});

// ===== GET /api/admin/users =====
router.get("/users", authenticateToken, requirePermission("users.view"), (req, res) => {
  try {
    const result = adminService.listAllUsers({
      realOnly: String(req.query.real || "") === "1",
      role: req.query.role,
    });
    res.json(result);
  } catch (err) {
    console.error("取用戶列表錯誤:", err);
    res.status(500).json({ success: false, error: "無法取得用戶列表" });
  }
});

// ===== GET /api/admin/users/:id/credits — Credits 流水（審計用）=====
// ===== POST /api/admin/users/:id/revoke-sessions — 強制該用戶重新登入 =====
router.post("/users/:id/revoke-sessions", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const user = db.prepare("SELECT id, name, email FROM users WHERE id = ?").get(req.params.id);
    if (!user) return res.status(404).json({ success: false, error: "用戶不存在" });
    db.prepare("UPDATE users SET token_version = COALESCE(token_version,0) + 1, updated_at = datetime('now') WHERE id = ?")
      .run(user.id);
    try {
      require("../services/blockchain-audit").writeBlock({
        entityType: "user_session",
        entityId: user.id,
        data: { action: "revoke_sessions", by: req.user.id },
      });
    } catch (e) {}
    res.json({ success: true, message: `已強制 ${user.email} 重新登入` });
  } catch (err) {
    console.error("[ADMIN] revoke sessions error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

router.get("/users/:id/credits", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const user = db.prepare("SELECT id, name, email, credits FROM users WHERE id = ?").get(req.params.id);
    if (!user) return res.status(404).json({ success: false, error: "用戶不存在" });
    const { listCreditTransactions } = require("../services/credit-ledger");
    const limit = Math.min(500, parseInt(req.query.limit) || 100);
    const offset = Math.max(0, parseInt(req.query.offset) || 0);
    const transactions = listCreditTransactions(db, user.id, { limit, offset, type: req.query.type || null });
    res.json({ success: true, user, transactions, limit, offset });
  } catch (err) {
    console.error("[ADMIN] user credits error:", err.message);
    res.status(500).json({ success: false, error: "無法讀取 Credits 紀錄" });
  }
});

// ===== 會員等級：管理員手動設定 / 回復自動 =====
router.patch("/users/:id/loyalty-tier", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { setUserTierManually } = require("../services/loyalty");
    const { tier, reason } = req.body || {};
    const out = setUserTierManually(req.params.id, tier, {
      adminId: req.user.id,
      reason: reason || "",
    });
    res.json({ success: true, message: `已設定為 ${out.tier_info.icon} ${out.tier_info.name}（不再自動調整）`, data: out });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message || "設定失敗" });
  }
});

router.post("/users/:id/points", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { adjustPoints } = require("../services/points");
    const { points, reason } = req.body || {};
    const out = adjustPoints(req.params.id, points, {
      adminId: req.user.id,
      reason,
    });
    res.json({
      success: true,
      message: `已調整 ${out.delta > 0 ? "+" : ""}${out.delta} 分（餘額 ${out.balance}）`,
      data: out,
    });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message || "調整失敗" });
  }
});

router.delete("/users/:id/loyalty-tier", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { resetUserTierToAuto } = require("../services/loyalty");
    const out = resetUserTierToAuto(req.params.id, req.user.id);
    res.json({ success: true, message: `已回復自動計算（現為 ${out.tier_info.icon} ${out.tier_info.name}）`, data: out });
  } catch (err) {
    res.status(err.status || 500).json({ success: false, error: err.message || "回復失敗" });
  }
});

// ===== GET /api/admin/classes =====
router.get("/classes", authenticateToken, requirePermission("ops.class.view"), (req, res) => {
  try {
    const result = adminService.listAllClasses({ realOnly: String(req.query.real || "") === "1" });
    res.json(result);
  } catch (err) {
    console.error("取課程列表錯誤:", err);
    res.status(500).json({ success: false, error: "無法取得課程列表" });
  }
});

// ===== 👥 課程出席總覽（課程 → 每個時段 → 學員名單／出席／缺席）=====
// 2026-12-14：後台課程列表「👥 學員」按鈕用；唯讀
// 回傳：每個時段嘅已報人數（座位）、出席、缺席，同埋學員名單（可再跳去學員資料頁）
router.get("/course-attendance/:id", authenticateToken, requirePermission("ops.class.view"), (req, res) => {
  try {
    const db = getDb();
    const classId = String(req.params.id || "");
    const course = db
      .prepare("SELECT id, title, category, duration, max_participants, status FROM classes WHERE id = ?")
      .get(classId);
    if (!course) return res.status(404).json({ success: false, error: "課程不存在" });

    const sessions = db
      .prepare(
        `SELECT id, start_time, end_time, status,
                (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status IN ('confirmed','attended','no_show')) AS rows_count
           FROM class_schedules s WHERE class_id = ? ORDER BY start_time DESC`,
      )
      .all(classId);

    const rows = db
      .prepare(
        `SELECT b.id AS booking_id, b.schedule_id, b.user_id, b.status AS booking_status,
                COALESCE(b.group_size,1) AS seats, u.name, u.phone,
                (SELECT a.status FROM attendances a WHERE a.booking_id = b.id ORDER BY a.created_at DESC LIMIT 1) AS attendance_status,
                (SELECT a.checkin_time FROM attendances a WHERE a.booking_id = b.id ORDER BY a.created_at DESC LIMIT 1) AS checkin_time
           FROM bookings b JOIN users u ON u.id = b.user_id
          WHERE b.class_id = ? AND b.status IN ('confirmed','attended','no_show')
          ORDER BY b.schedule_id, u.name`,
      )
      .all(classId);

    const bySession = new Map();
    rows.forEach((r) => {
      if (!bySession.has(r.schedule_id)) bySession.set(r.schedule_id, []);
      bySession.get(r.schedule_id).push({
        booking_id: r.booking_id,
        user_id: r.user_id,
        name: r.name || "",
        phone_masked: r.phone ? String(r.phone).replace(/^(\d{4})\d{4}$/, "$1****") : "",
        seats: Number(r.seats) || 1,
        booking_status: r.booking_status,
        attendance_status: r.attendance_status || "",
        checkin_time: r.checkin_time || null,
      });
    });

    let totals = { booked_seats: 0, present: 0, absent: 0, unmarked: 0, students: 0 };
    const seen = new Set();
    const out = sessions.map((s) => {
      const students = bySession.get(s.id) || [];
      let booked = 0, present = 0, absent = 0, unmarked = 0;
      students.forEach((st) => {
        booked += st.seats;
        seen.add(st.user_id);
        const isPresent = st.attendance_status === "present" || st.booking_status === "attended";
        const isAbsent = st.attendance_status === "absent" || st.booking_status === "no_show";
        if (isPresent) present += 1;
        else if (isAbsent) absent += 1;
        else unmarked += 1;
      });
      totals.booked_seats += booked;
      totals.present += present;
      totals.absent += absent;
      totals.unmarked += unmarked;
      return {
        schedule_id: s.id,
        start_time: s.start_time,
        end_time: s.end_time,
        status: s.status,
        booked_seats: booked,
        present,
        absent,
        unmarked,
        students,
      };
    });
    totals.students = seen.size;

    res.json({ success: true, course, sessions: out, totals });
  } catch (e) {
    console.error("[COURSE-ATTENDANCE]", e.message);
    res.status(500).json({ success: false, error: "讀取課程出席紀錄失敗" });
  }
});

// ===== 🗄️ 資料庫管理台（唯讀，2026-12-02 擴充）=====
// 設計原則：
// 1. 只讀：冇 UPDATE／DELETE／DDL 入口，金錢表改動一律經 service 層 + audit_log
// 2. 表名／欄名一律先對 sqlite_master / PRAGMA 驗證，再以雙引號轉義，防 SQL injection
// 3. 敏感欄（密碼、token、銀行、API key）在 API 層遮蔽，唔會離開伺服器
const fs = require("fs");
const path = require("path");
const DB_SENSITIVE_RE = /^(password_hash|verification_token|reset_token|reset_token_expires|verification_code|stripe_|bank_account|bank_code|bank_name|api_key|secret)/i;
const DB_EXPORT_MAX = 20000;

function dbQuoteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function dbGetTable(db, table) {
  const t = String(table || "");
  if (!t || t.length > 64) return null;
  const row = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='table' AND name=? AND name NOT LIKE 'sqlite_%'")
    .get(t);
  return row || null;
}

function dbGetColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${dbQuoteIdent(table)})`).all();
}

function dbMaskRow(row) {
  const o = {};
  for (const [k, v] of Object.entries(row)) {
    if (DB_SENSITIVE_RE.test(k) && v != null && String(v) !== "") o[k] = "••••";
    else o[k] = v;
  }
  return o;
}

// 共用：由 query 組 WHERE + ORDER（欄名全部經 PRAGMA 驗證）
function dbBuildQuery(db, table, query) {
  const cols = dbGetColumns(db, table);
  const colNames = cols.map((c) => c.name);
  const params = [];
  const where = [];

  const rawQ = String(query.q || "").trim().slice(0, 100);
  if (rawQ) {
    const textCols = cols.filter((c) => /TEXT|CHAR|CLOB|BLOB|^$/i.test(String(c.type || ""))).map((c) => c.name);
    const searchCols = (textCols.length ? textCols : colNames).slice(0, 24);
    if (searchCols.length) {
      where.push("(" + searchCols.map((c) => `CAST(${dbQuoteIdent(c)} AS TEXT) LIKE ?`).join(" OR ") + ")");
      searchCols.forEach(() => params.push(`%${rawQ}%`));
    }
  }

  let filters = {};
  if (query.filters) {
    try {
      const parsed = typeof query.filters === "string" ? JSON.parse(query.filters) : query.filters;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) filters = parsed;
    } catch (e) {
      filters = {};
    }
  }
  Object.keys(filters).slice(0, 12).forEach((key) => {
    const like = key.endsWith("__like");
    const col = like ? key.slice(0, -6) : key;
    if (!colNames.includes(col)) return;
    const val = filters[key];
    if (like) {
      where.push(`CAST(${dbQuoteIdent(col)} AS TEXT) LIKE ?`);
      params.push(`%${String(val == null ? "" : val).slice(0, 100)}%`);
    } else if (val === null || val === "__null__") {
      where.push(`${dbQuoteIdent(col)} IS NULL`);
    } else {
      where.push(`${dbQuoteIdent(col)} = ?`);
      params.push(val);
    }
  });

  let sort = String(query.sort || "");
  if (!colNames.includes(sort)) sort = colNames.includes("id") ? "id" : colNames[0] || "rowid";
  const dir = String(query.dir || "asc").toLowerCase() === "desc" ? "DESC" : "ASC";

  return {
    cols,
    colNames,
    whereSql: where.length ? " WHERE " + where.join(" AND ") : "",
    params,
    orderSql: ` ORDER BY ${dbQuoteIdent(sort)} ${dir}`,
    sort,
    dir,
  };
}

// ----- GET /api/admin/db — 表清單 + 資料庫概況 -----
router.get("/db", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all()
      .map((r) => r.name);

    const result = [];
    for (const t of tables) {
      try {
        const row = db.prepare(`SELECT COUNT(*) AS c FROM ${dbQuoteIdent(t)}`).get();
        const colCount = dbGetColumns(db, t).length;
        result.push({ table: t, count: row ? row.c : 0, columns: colCount });
      } catch (e) {
        result.push({ table: t, count: -1, columns: 0, error: e.message });
      }
    }

    let meta = { engine: "sqlite" };
    try {
      const file = db.name;
      const st = fs.statSync(file);
      const journal = db.prepare("PRAGMA journal_mode").get();
      const pc = db.prepare("PRAGMA page_count").get();
      const fl = db.prepare("PRAGMA freelist_count").get();
      meta = {
        engine: "sqlite",
        file_size: st.size,
        modified_at: st.mtime.toISOString(),
        journal_mode: journal ? Object.values(journal)[0] : "unknown",
        page_count: pc ? Object.values(pc)[0] : null,
        freelist_count: fl ? Object.values(fl)[0] : null,
      };
    } catch (e) {
      meta.error = e.message;
    }

    res.json({ success: true, engine: "sqlite", table_count: result.length, total_rows: result.reduce((a, r) => a + Math.max(0, r.count), 0), tables: result, meta });
  } catch (err) {
    console.error("[DB] 列表失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db-meta/backups — 備份清單 -----
router.get("/db-meta/backups", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const dirs = [process.env.BACKUP_DIR || "/var/backups/zenpass", path.join(__dirname, "../../data")];
    const out = [];
    for (const dir of dirs) {
      let names = [];
      try {
        names = fs.readdirSync(dir);
      } catch (e) {
        continue;
      }
      for (const n of names) {
        if (!/\.(db|db\.gz|enc|gz)$/i.test(n)) continue;
        try {
          const st = fs.statSync(path.join(dir, n));
          out.push({ dir, name: n, size: st.size, modified_at: st.mtime.toISOString() });
        } catch (e) {
          /* 跳過讀取失敗 */
        }
      }
    }
    out.sort((a, b) => String(b.modified_at).localeCompare(String(a.modified_at)));
    res.json({ success: true, dirs, backups: out.slice(0, 40) });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db/:table/schema — 結構、索引、外鍵、DDL -----
router.get("/db/:table/schema", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const meta = dbGetTable(db, req.params.table);
    if (!meta) return res.status(404).json({ success: false, error: "表不存在" });
    const cols = dbGetColumns(db, meta.name).map((c) => ({
      name: c.name, type: c.type || "", notnull: !!c.notnull, pk: !!c.pk, dflt_value: c.dflt_value,
    }));
    let indexes = [];
    try {
      const list = db.prepare(`PRAGMA index_list(${dbQuoteIdent(meta.name)})`).all();
      indexes = list.map((ix) => {
        let cols2 = [];
        try {
          cols2 = db.prepare(`PRAGMA index_info(${dbQuoteIdent(ix.name)})`).all().map((c) => c.name);
        } catch (e) {
          /* 忽略單一索引錯誤 */
        }
        return { name: ix.name, unique: !!ix.unique, origin: ix.origin, columns: cols2 };
      });
    } catch (e) {
      /* 忽略 */
    }
    let foreign_keys = [];
    try {
      foreign_keys = db.prepare(`PRAGMA foreign_key_list(${dbQuoteIdent(meta.name)})`).all();
    } catch (e) {
      /* 忽略 */
    }
    res.json({ success: true, table: meta.name, columns: cols, indexes, foreign_keys, ddl: meta.sql || "" });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db/:table/export — CSV（沿用篩選，上限 20000 行）-----
router.get("/db/:table/export", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const meta = dbGetTable(db, req.params.table);
    if (!meta) return res.status(404).json({ success: false, error: "表不存在" });
    const q = dbBuildQuery(db, meta.name, req.query);
    const rows = db
      .prepare(`SELECT * FROM ${dbQuoteIdent(meta.name)}${q.whereSql}${q.orderSql} LIMIT ${DB_EXPORT_MAX}`)
      .all(...q.params);

    const colNames = q.cols.map((c) => c.name);
    const cell = (v) => (v == null ? "" : String(v));
    const csv =
      "\uFEFF" +
      colNames.join(",") +
      "\n" +
      rows
        .map((r) => {
          const m = dbMaskRow(r);
          return colNames.map((c) => `"${cell(m[c]).replace(/"/g, '""')}"`).join(",");
        })
        .join("\n") +
      (rows.length ? "\n" : "");
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="zenpass-${meta.name}-${stamp}.csv"`);
    res.send(csv);
  } catch (err) {
    console.error("[DB] 匯出失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db/:table — 唯讀瀏覽（分頁 + 排序 + 搜尋 + 欄位篩選）-----
router.get("/db/:table", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const meta = dbGetTable(db, req.params.table);
    if (!meta) return res.status(404).json({ success: false, error: "表不存在" });
    const table = meta.name;

    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    const q = dbBuildQuery(db, table, req.query);

    const total = db.prepare(`SELECT COUNT(*) AS c FROM ${dbQuoteIdent(table)}`).get().c;
    const filtered = q.whereSql
      ? db.prepare(`SELECT COUNT(*) AS c FROM ${dbQuoteIdent(table)}${q.whereSql}`).get(...q.params).c
      : total;

    const rows = db
      .prepare(`SELECT * FROM ${dbQuoteIdent(table)}${q.whereSql}${q.orderSql} LIMIT ? OFFSET ?`)
      .all(...q.params, limit, offset);

    res.json({
      success: true,
      table,
      total,
      filtered,
      limit,
      offset,
      sort: q.sort,
      dir: q.dir.toLowerCase(),
      columns: q.cols.map((c) => ({ name: c.name, type: c.type, notnull: c.notnull, pk: c.pk })),
      rows: rows.map(dbMaskRow),
    });
  } catch (err) {
    console.error("[DB] 讀表失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== 👥 角色資料檢視（2026-12-02）=====
// 目的：用「人」做單位睇資料（教練／學生／商戶／管理員），唔使逐張表拼
const DB_ROLE_META = {
  user: { label: "學員", icon: "🎓" },
  coach: { label: "教練", icon: "🧑‍🏫" },
  partner_owner: { label: "商戶（東主）", icon: "🏟️" },
  partner_admin: { label: "商戶（管理）", icon: "🏟️" },
  partner_staff: { label: "商戶（職員）", icon: "🏟️" },
  org_admin: { label: "機構／企業", icon: "🏢" },
  admin: { label: "客服管理員", icon: "🛟" },
  platform_manager: { label: "平台經理", icon: "🧭" },
  platform_staff: { label: "平台職員", icon: "🧰" },
  super_admin: { label: "超級管理員", icon: "👑" },
  auditor: { label: "核數", icon: "🔍" },
};

function dbMaskPhone(v) {
  const s = String(v == null ? "" : v);
  if (s.length < 7) return s ? "••••" : "";
  return s.slice(0, 4) + "•••" + s.slice(-2);
}
function dbMaskEmail(v) {
  const s = String(v == null ? "" : v);
  const at = s.indexOf("@");
  if (at < 2) return s ? "••••" : "";
  return s.slice(0, 2) + "•••" + s.slice(at);
}

// ----- GET /api/admin/db-roles — 角色概覽 -----
router.get("/db-roles", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const rows = db.prepare("SELECT role, COUNT(*) AS c FROM users GROUP BY role ORDER BY c DESC").all();
    const total = rows.reduce((a, r) => a + r.c, 0);
    const roles = rows.map((r) => ({
      role: r.role,
      label: (DB_ROLE_META[r.role] || {}).label || r.role,
      icon: (DB_ROLE_META[r.role] || {}).icon || "👤",
      count: r.c,
    }));
    res.json({ success: true, total, roles });
  } catch (err) {
    console.error("[DB-ROLES] 概覽失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db-roles/:role — 某角色成員（含角色專屬統計）-----
router.get("/db-roles/:role", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const role = String(req.params.role || "");
    if (!DB_ROLE_META[role] && !/^[a-z_]{2,32}$/.test(role)) {
      return res.status(400).json({ success: false, error: "角色無效" });
    }
    const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 200);
    const offset = Math.max(parseInt(req.query.offset) || 0, 0);
    const q = String(req.query.q || "").trim().slice(0, 60);

    let where = " WHERE role = ?";
    const params = [role];
    if (q) {
      where += " AND (name LIKE ? OR email LIKE ? OR phone LIKE ?)";
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    const total = db.prepare(`SELECT COUNT(*) AS c FROM users${where}`).get(...params).c;

    const selectExtras = {
      coach: `,
        (SELECT COUNT(*) FROM classes c WHERE c.coach_id = u.id) AS classes_count,
        (SELECT COUNT(*) FROM class_schedules s JOIN classes c2 ON c2.id=s.class_id WHERE c2.coach_id=u.id AND s.start_time >= datetime('now')) AS upcoming_sessions,
        (SELECT COUNT(*) FROM student_coach_affiliations a WHERE a.origin_coach_id=u.id AND a.status='active') AS students_count,
        (SELECT COALESCE(SUM(net_amount),0) FROM coach_earnings e WHERE e.coach_id=u.id AND e.status!='void') AS earnings_total`,
      user: `,
        (SELECT COUNT(*) FROM bookings b WHERE b.user_id=u.id) AS bookings_count,
        (SELECT COUNT(*) FROM bookings b2 WHERE b2.user_id=u.id AND b2.status IN ('attended','no_show')) AS attended_count,
        (SELECT COALESCE(SUM(remaining_credits),0) FROM user_passes p WHERE p.user_id=u.id AND p.status='active') AS passes_remaining`,
      partner_owner: `,
        (SELECT COUNT(*) FROM partner_venues v WHERE v.owner_id=u.id OR v.user_id=u.id) AS venues_count,
        (SELECT COUNT(*) FROM classes c3 WHERE c3.partner_id IN (SELECT id FROM partner_venues v2 WHERE v2.owner_id=u.id OR v2.user_id=u.id)) AS classes_count,
        (SELECT COALESCE(SUM(total_revenue),0) FROM partner_venues v3 WHERE v3.owner_id=u.id OR v3.user_id=u.id) AS revenue_total`,
      partner_admin: `, (SELECT COUNT(*) FROM partner_venues v WHERE v.user_id=u.id) AS venues_count`,
      partner_staff: `, (SELECT COUNT(*) FROM partner_venues v WHERE v.user_id=u.id) AS venues_count`,
    };
    const extras = selectExtras[role] || "";

    const hasSlug = dbGetColumns(db, "users").some((c) => c.name === "coach_slug");
    const rows = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.phone, u.role,${hasSlug ? " u.coach_slug," : ""} u.coach_verified, u.created_at, u.last_visit,
                u.credits, u.points, u.total_spent, u.total_visits,
                u.is_coach, u.rating, u.wallet_balance, u.pending_payout,
                u.membership_type, u.membership_expires_at, u.lead_source, u.referral_code${extras}
         FROM users u${where}
         ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset);

    const showContact = ["super_admin", "platform_manager"].includes(req.user && req.user.role);
    // 公開專頁能否打開：同 coach-profile.getPublicProfile 同一套規則（排除 demo／測試帳號）
    const publicOk = (r) => {
      const email = String(r.email || "").toLowerCase();
      const isTest = /e2e|\btest\b|demo/.test(email) || /測試|demo|e2e/i.test(String(r.name || ""));
      return r.role === "coach" && Number(r.coach_verified) === 1 && !!r.coach_slug && !isTest;
    };
    const out = rows.map((r) => ({
      ...r,
      email: showContact ? r.email : dbMaskEmail(r.email),
      phone: showContact ? r.phone : dbMaskPhone(r.phone),
      _masked: !showContact,
      public_page: r.role === "coach" && publicOk(r) ? "/c/" + encodeURIComponent(r.coach_slug) : "",
      guest_account: /guest\./i.test(String(r.email || "")),
    }));

    res.json({ success: true, role, label: (DB_ROLE_META[role] || {}).label || role, total, limit, offset, rows: out, masked: !showContact });
  } catch (err) {
    console.error("[DB-ROLES] 成員失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ----- GET /api/admin/db-users/:id/summary — 單一用戶全景 -----
router.get("/db-users/:id/summary", authenticateToken, requirePermission("system.db.view"), (req, res) => {
  try {
    const db = getDb();
    const u = db
      .prepare(
        `SELECT id,name,email,phone,role,created_at,last_visit,total_visits,total_spent,credits,points,
                is_coach,coach_verified,rating,wallet_balance,pending_payout,membership_type,membership_expires_at,
                lead_source,referral_code,commission_rate,notes
         FROM users WHERE id=?`,
      )
      .get(req.params.id);
    if (!u) return res.status(404).json({ success: false, error: "用戶不存在" });

    // 逐表安全計數：舊 DB／精簡測試 DB 可能缺表，唔好成個請求 500
    const countSafe = (sql, ...args) => {
      try {
        const row = db.prepare(sql).get(...args);
        return row ? row.c : 0;
      } catch (e) {
        return 0;
      }
    };
    const counts = {
      bookings: countSafe("SELECT COUNT(*) c FROM bookings WHERE user_id=?", u.id),
      attended: countSafe("SELECT COUNT(*) c FROM bookings WHERE user_id=? AND status='attended'", u.id),
      credits_tx: countSafe("SELECT COUNT(*) c FROM credit_transactions WHERE user_id=?", u.id),
      passes: countSafe("SELECT COUNT(*) c FROM user_passes WHERE user_id=?", u.id),
      certificates: countSafe("SELECT COUNT(*) c FROM certificates WHERE user_id=?", u.id),
    };

    let coach = null;
    try {
      const c = db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM classes WHERE coach_id=?) AS classes_count,
                  (SELECT COUNT(*) FROM class_schedules s JOIN classes cl ON cl.id=s.class_id WHERE cl.coach_id=? AND s.start_time>=datetime('now')) AS upcoming,
                  (SELECT COALESCE(SUM(net_amount),0) FROM coach_earnings WHERE coach_id=? AND status!='void') AS earnings_total,
                  (SELECT COUNT(*) FROM student_coach_affiliations WHERE origin_coach_id=? AND status='active') AS students`,
        )
        .get(u.id, u.id, u.id, u.id);
      if (c && (c.classes_count || c.students)) coach = c;
    } catch (e) {
      /* 表可能未存在 */
    }

    let venues = [];
    try {
      venues = db
        .prepare("SELECT id,name,district,status,total_revenue,rating FROM partner_venues WHERE owner_id=? OR user_id=? LIMIT 20")
        .all(u.id, u.id);
    } catch (e) {
      /* 忽略 */
    }

    const recent = { bookings: [], credits: [], earnings: [], passes: [] };
    try {
      recent.bookings = db
        .prepare(
          `SELECT b.id,b.status,b.payment_status,b.amount,b.created_at,cl.title
           FROM bookings b LEFT JOIN classes cl ON cl.id=b.class_id
           WHERE b.user_id=? ORDER BY b.created_at DESC LIMIT 8`,
        )
        .all(u.id);
    } catch (e) {
      /* 缺表時留空 */
    }
    try {
      recent.credits = db
        .prepare("SELECT type,credits,balance_after,description,created_at FROM credit_transactions WHERE user_id=? ORDER BY created_at DESC LIMIT 8")
        .all(u.id);
    } catch (e) {
      /* 缺表時留空 */
    }
    try {
      recent.earnings = db
        .prepare("SELECT class_title,date,net_amount,status FROM coach_earnings WHERE coach_id=? ORDER BY date DESC LIMIT 8")
        .all(u.id);
    } catch (e) {
      /* 忽略 */
    }
    try {
      recent.passes = db
        .prepare("SELECT id,pass_type,total_credits,remaining_credits,status,expires_at FROM user_passes WHERE user_id=? ORDER BY created_at DESC LIMIT 8")
        .all(u.id);
    } catch (e) {
      /* 忽略 */
    }

    const showContact = ["super_admin", "platform_manager"].includes(req.user && req.user.role);
    res.json({
      success: true,
      user: { ...u, email: showContact ? u.email : dbMaskEmail(u.email), phone: showContact ? u.phone : dbMaskPhone(u.phone) },
      masked: !showContact,
      counts,
      coach,
      venues,
      recent,
      role_label: (DB_ROLE_META[u.role] || {}).label || u.role,
    });
  } catch (err) {
    console.error("[DB-ROLES] 用戶全景失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== 📊 每日營運摘要（2026-12-03）=====
// 本機 cron／scheduler 可直接讀（唔需要 token）；外部必須 admin
function digestOrLocal(req, res, next) {
  const ip = String(req.ip || "").replace("::ffff:", "");
  if (ip === "127.0.0.1" || ip === "::1") return next();
  authenticateToken(req, res, () => requireAdmin(req, res, next));
}

router.get("/daily-digest", digestOrLocal, (req, res) => {
  try {
    const { runDailyDigest } = require("../services/daily-digest");
    const d = runDailyDigest(getDb(), { date: req.query.date });
    res.json({ success: true, digest: d });
  } catch (err) {
    console.error("[DIGEST] 失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== 📑 年度審計報告（2026-12-03）=====
router.get("/annual-report", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const { runAnnualReport } = require("../services/annual-report");
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    if (year < 2020 || year > 2100) return res.status(400).json({ success: false, error: "年份無效" });
    const report = runAnnualReport(getDb(), { year });
    res.json({ success: true, report });
  } catch (err) {
    console.error("[ANNUAL-REPORT] 產生失敗:", err.message);
    res.status(500).json({ success: false, error: err.message });
  }
});

router.get("/annual-report.csv", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const { runAnnualReport } = require("../services/annual-report");
    const year = parseInt(req.query.year, 10) || new Date().getFullYear();
    const report = runAnnualReport(getDb(), { year });
    const rows = report.trial_balance.rows;
    const head = ["科目編號", "科目名稱", "本期借方", "本期貸方", "本期餘額", "累計借方", "累計貸方", "期末餘額"];
    const csv =
      "\uFEFF" + head.join(",") + "\n" +
      rows.map((r) => [r.code, `"${String(r.name).replace(/"/g, '""')}"`, r.period_debit, r.period_credit, r.period_balance, r.closing_debit, r.closing_credit, r.closing_balance].join(",")).join("\n") +
      "\n" +
      ["合計", "", report.trial_balance.period_debit_total, report.trial_balance.period_credit_total, "", report.trial_balance.closing_debit_total, report.trial_balance.closing_credit_total, ""].join(",") +
      "\n";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="zenpass-trial-balance-${year}.csv"`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== POST /api/admin/process-payouts =====
router.post("/process-payouts", authenticateToken, requirePermission("finance.payout.process"), (req, res) => {
  try {
    const result = adminService.processCoachPayouts(req.user.id, req);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("批量出糧錯誤:", err);
    res.status(500).json({ success: false, error: "出糧處理失敗" });
  }
});

// ===== GET /api/admin/payouts =====
router.get("/payouts", authenticateToken, requirePermission("finance.payout.view"), (req, res) => {
  try {
    const result = adminService.listPayouts(req.query);
    res.json(result);
  } catch (err) {
    console.error("取 payout 記錄錯誤:", err);
    res.status(500).json({ success: false, error: "無法獲取出糧記錄" });
  }
});

// ===== Coach applications =====
router.get("/coach-applications", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.listCoachApplications(req.query.status);
    res.json(result);
  } catch (err) {
    console.error("取教練申請錯誤:", err);
    res.status(500).json({ success: false, error: "無法獲取教練申請" });
  }
});

// ===== POST /api/admin/classes/:id/status — 下架／上架單一課程 =====
router.post("/classes/:id/status", authenticateToken, requireAdmin, (req, res) => {
  try {
    const status = String((req.body || {}).status || "");
    if (!["active", "inactive", "deleted"].includes(status)) {
      return res.status(400).json({ success: false, error: "status 只可以係 active / inactive / deleted" });
    }
    const db = getDb();
    const c = db.prepare("SELECT id, title, status FROM classes WHERE id = ?").get(req.params.id);
    if (!c) return res.status(404).json({ success: false, error: "課程不存在" });
    db.prepare("UPDATE classes SET status = ?, updated_at = datetime('now') WHERE id = ?").run(status, c.id);
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({
        entityType: "class_status",
        entityId: c.id,
        data: { from: c.status, to: status, admin_user: req.user.id },
      });
    } catch (e) {}
    res.json({ success: true, message: `已設為 ${status}`, data: { id: c.id, status } });
  } catch (err) {
    console.error("admin/classes/:id/status error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== 分賬比率（教練分成）=====
// GET /api/admin/commission — 全域比率 + 各教練比率
router.get("/commission", authenticateToken, requirePermission("finance.pricing.view"), (req, res) => {
  try {
    const db = getDb();
    const row = db.prepare("SELECT value FROM platform_settings WHERE key = 'coach_commission_rate'").get();
    const globalRate = Number(row && row.value) || 0.8;
    const coaches = db
      .prepare("SELECT id, name, email, COALESCE(commission_rate, ?) as commission_rate FROM users WHERE is_coach = 1 ORDER BY name")
      .all(globalRate);
    res.json({ success: true, global_rate: globalRate, zenpass_rate: Math.round((1 - globalRate) * 1000) / 1000, coaches });
  } catch (err) {
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

// POST /api/admin/commission — { scope: "global"|"coach", rate, coach_id? }
router.post("/commission", authenticateToken, requirePermission("finance.pricing.write"), (req, res) => {
  try {
    const rate = Number(req.body && req.body.rate);
    if (!(rate > 0 && rate <= 1)) return res.status(400).json({ success: false, error: "比率要介乎 0–1（例：0.8 = 教練 80%）" });
    const scope = (req.body && req.body.scope) === "coach" ? "coach" : "global";
    const db = getDb();
    if (scope === "coach") {
      const coachId = req.body.coach_id;
      if (!coachId) return res.status(400).json({ success: false, error: "缺少教練 ID" });
      const r = db.prepare("UPDATE users SET commission_rate = ? WHERE id = ? AND is_coach = 1").run(rate, coachId);
      if (!r.changes) return res.status(404).json({ success: false, error: "教練不存在" });
      res.json({ success: true, message: `已更新該教練分成為 ${Math.round(rate * 100)}%`, scope, rate });
    } else {
      const cur = db.prepare("SELECT value FROM platform_settings WHERE key = 'coach_commission_rate'").get();
      if (cur) db.prepare("UPDATE platform_settings SET value = ? WHERE key = 'coach_commission_rate'").run(String(rate));
      else db.prepare("INSERT INTO platform_settings (key, value) VALUES ('coach_commission_rate', ?)").run(String(rate));
      const n = db.prepare("UPDATE users SET commission_rate = ? WHERE is_coach = 1").run(rate).changes;
      try {
        const { writeBlock } = require("../services/blockchain-audit");
        writeBlock({ entityType: "commission_rate", entityId: "global", data: { rate, coaches_updated: n, by: req.user.id } });
      } catch (e) {}
      res.json({ success: true, message: `已設全平台教練分成 ${Math.round(rate * 100)}%（${n} 位教練）`, scope, rate, updated: n });
    }
  } catch (err) {
    console.error("admin commission error:", err.message);
    res.status(500).json({ success: false, error: "儲存失敗" });
  }
});

// ===== GET /api/admin/search — 後台全域搜尋（課程／用戶／教練／預約）=====
router.get("/search", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const q = String(req.query.q || "").trim();
    if (q.length < 1) return res.json({ success: true, items: [] });
    const like = "%" + q.replace(/[%_]/g, "") + "%";
    const lim = 6;
    const out = [];

    try {
      db.prepare(`SELECT id, title, district, price_hkd, booking_open FROM classes
                   WHERE title LIKE ? OR COALESCE(district,'') LIKE ? ORDER BY created_at DESC LIMIT ?`)
        .all(like, like, lim)
        .forEach((r) => out.push({ type: "course", title: r.title, sub: (r.district || "—") + " · HK$" + (r.price_hkd || 0) + (r.booking_open ? "" : " · 未開放"), tab: "classes", id: r.id }));
    } catch (e) {}
    try {
      db.prepare(`SELECT id, COALESCE(NULLIF(name,''), email) AS nm, email, phone, role, credits, wallet_balance FROM users
                   WHERE COALESCE(name,'') LIKE ? OR COALESCE(email,'') LIKE ? OR COALESCE(phone,'') LIKE ? LIMIT ?`)
        .all(like, like, like, lim)
        .forEach((r) => out.push({ type: "user", title: r.nm || r.email || r.id, sub: (r.role || "") + (r.phone ? " · " + r.phone : "") + (r.role === "coach" ? " · 錢包 HK$" + (r.wallet_balance || 0) : " · " + (r.credits || 0) + " cr"), tab: r.role === "coach" ? "coach" : "users", id: r.id }));
    } catch (e) {}
    try {
      db.prepare(`SELECT b.id, b.booking_reference, b.status, b.amount, COALESCE(c.title,'') AS title
                    FROM bookings b LEFT JOIN classes c ON c.id=b.class_id
                   WHERE COALESCE(b.booking_reference,'') LIKE ? LIMIT ?`)
        .all(like, lim)
        .forEach((r) => out.push({ type: "booking", title: r.booking_reference, sub: (r.title || "") + " · " + r.status + " · HK$" + (r.amount || 0), tab: "bookings", id: r.id }));
    } catch (e) {}

    res.json({ success: true, query: q, items: out });
  } catch (err) {
    console.error("[SEARCH] error:", err.message);
    res.status(500).json({ success: false, error: "搜尋失敗" });
  }
});

// ===== GET /api/admin/classes/pending-open — 待開放預約課程 =====
router.get("/classes/pending-open", authenticateToken, requirePermission("ops.class.view"), (req, res) => {
  try {
    const db = getDb();
    const rows = db.prepare(
      `SELECT c.id, COALESCE(NULLIF(c.title,''),'課程') AS title, c.price_hkd, c.credits_cost,
              c.venue_name, c.district, c.created_at,
              COALESCE(NULLIF(u.name,''), u.email, '') AS coach_name,
              (SELECT MIN(cs.start_time) FROM class_schedules cs
                WHERE cs.class_id = c.id AND datetime(cs.start_time) > datetime('now') AND cs.status='available') AS next_session,
              (SELECT COUNT(*) FROM class_schedules cs
                WHERE cs.class_id = c.id AND datetime(cs.start_time) > datetime('now') AND cs.status='available') AS upcoming
         FROM classes c LEFT JOIN users u ON u.id = c.coach_id
        WHERE COALESCE(c.booking_open,0) = 0 AND COALESCE(c.status,'active') <> 'deleted'
        ORDER BY c.created_at DESC LIMIT 50`).all();
    res.json({ success: true, count: rows.length, classes: rows });
  } catch (err) {
    console.error("[PENDING OPEN] error:", err.message);
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

// ===== POST /api/admin/classes/:id/open — 開通／暫停教練自建班別（booking_open）=====
router.post("/classes/:id/open", authenticateToken, requirePermission("ops.class.write"), (req, res) => {
  try {
    const open = req.body && req.body.open === false ? 0 : 1;
    const db = getDb();
    const c = db.prepare("SELECT id, title, booking_open, price_hkd, coach_id FROM classes WHERE id = ?").get(req.params.id);
    if (!c) return res.status(404).json({ success: false, error: "課程不存在" });
    db.prepare("UPDATE classes SET booking_open = ?, updated_at = datetime('now') WHERE id = ?").run(open, c.id);
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({ entityType: "class_booking_open", entityId: c.id, data: { to: open, by: req.user.id, price_hkd: c.price_hkd } });
    } catch (e) {}
    res.json({ success: true, message: open ? "已開通公開預約" : "已暫停公開預約", data: { id: c.id, booking_open: open } });
  } catch (err) {
    console.error("admin class open error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== POST /api/admin/close-demo-classes — 下架 demo 課程（保留真實可預約課程）=====
router.post("/close-demo-classes", authenticateToken, requireAdmin, (req, res) => {
  try {
    if ((req.body || {}).confirm !== "CLOSE_DEMO_CLASSES") {
      return res.status(400).json({ success: false, error: "需要 confirm: CLOSE_DEMO_CLASSES" });
    }
    const db = getDb();
    const before = db.prepare("SELECT COUNT(*) c FROM classes WHERE status = 'active'").get().c;
    const keep = db.prepare("SELECT COUNT(*) c FROM classes WHERE status = 'active' AND booking_open = 1").get().c;
    // 只下架「未開放預約」嘅 demo 課程；真實可預約課程不動
    const r = db
      .prepare("UPDATE classes SET status = 'inactive', updated_at = datetime('now') WHERE status = 'active' AND COALESCE(booking_open,0) = 0")
      .run();
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({
        entityType: "admin_action",
        entityId: "close-demo-classes-" + Date.now(),
        data: { admin_user: req.user.id, action: "close_demo_classes", closed: r.changes, kept: keep },
      });
    } catch (e) {}
    console.log(`🧹 下架 demo 課程 ${r.changes} 個（保留 ${keep} 個真實）by`, req.user.email);
    res.json({ success: true, message: `已下架 ${r.changes} 個 demo 課程`, closed: r.changes, kept_bookable: keep, active_before: before });
  } catch (err) {
    console.error("close-demo-classes error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== 積分兌換：待履行清單 =====
router.get("/redemptions/pending", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT r.id, r.user_id, r.reward_name, r.points_spent, r.reward_value, r.status,
                r.created_at, r.fulfilled_at, u.name AS user_name, u.email AS user_email, u.phone AS user_phone
         FROM points_redemptions r JOIN users u ON r.user_id = u.id
         WHERE r.reward_value = 'pending_fulfilment' AND r.fulfilled_at IS NULL
         ORDER BY r.created_at ASC`,
      )
      .all();
    res.json({ success: true, data: rows });
  } catch (err) {
    console.error("admin/redemptions/pending error:", err.message);
    res.status(500).json({ success: false, error: "無法讀取" });
  }
});

// ===== 積分兌換：標記已履行 =====
router.post("/redemptions/:id/fulfil", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const r = db
      .prepare(
        "UPDATE points_redemptions SET fulfilled_at = datetime('now'), fulfilled_by = ?, status = 'used' WHERE id = ? AND fulfilled_at IS NULL",
      )
      .run(req.user.id, req.params.id);
    if (!r.changes) return res.status(409).json({ success: false, error: "此兌換已履行或不存在" });
    res.json({ success: true, message: "已標記為已履行" });
  } catch (err) {
    console.error("admin/redemptions/fulfil error:", err.message);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== 積分到期：預覽 / 手動執行 =====
router.get("/points-expiry/preview", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { listExpiring } = require("../services/points-expiry");
    res.json({ success: true, data: listExpiring() });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post("/points-expiry/run", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { expireInactivePoints } = require("../services/points-expiry");
    const out = expireInactivePoints({ dryRun: !!(req.body && req.body.dry_run) });
    res.json({ success: true, data: out });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== POST /api/admin/reset-review-data — 清空 demo 評分（需要 confirm）=====
router.post("/reset-review-data", authenticateToken, requireAdmin, (req, res) => {
  try {
    if ((req.body || {}).confirm !== "CLEAR_DEMO_REVIEWS") {
      return res.status(400).json({ success: false, error: "需要 confirm: CLEAR_DEMO_REVIEWS" });
    }
    const db = getDb();
    const counts = {};
    for (const t of ["mutual_reviews", "coach_ratings", "reviews"]) {
      try {
        const before = db.prepare(`SELECT COUNT(*) c FROM ${t}`).get().c;
        db.prepare(`DELETE FROM ${t}`).run();
        counts[t] = before;
      } catch (e) {
        counts[t] = "n/a";
      }
    }
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({
        entityType: "admin_action",
        entityId: "reset-review-data-" + Date.now(),
        data: { admin_user: req.user.id, action: "reset_review_data", counts },
      });
    } catch (e) {}
    console.log("🧹 清空 demo 評分:", counts, "by", req.user.email);
    res.json({ success: true, message: "已清空 demo 評分", counts });
  } catch (err) {
    console.error("reset-review-data error:", err.message);
    res.status(500).json({ success: false, error: "清空失敗" });
  }
});

// ===== GET /api/admin/coach-ratings — 教練評分總覽（內部）=====
router.get("/coach-ratings", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { coachComposite } = require("../services/mutual-review");
    const db = getDb();
    const coaches = db
      .prepare("SELECT id, name, coach_headline FROM users WHERE is_coach = 1 ORDER BY name")
      .all()
      .map((u) => {
        const c = coachComposite(u.id);
        return { ...u, score: c.score, count: c.student_count, student_rating: c.student_rating, venue_rating: c.venue_rating };
      })
      .sort((a, b) => a.score - b.score);
    res.json({ success: true, data: coaches });
  } catch (err) {
    console.error("admin/coach-ratings error:", err.message);
    res.status(500).json({ success: false, error: "無法讀取" });
  }
});

router.post("/coach-approve", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.approveCoach(req.body.application_id, req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("審批教練錯誤:", err);
    res.status(500).json({ success: false, error: "審批失敗" });
  }
});

router.post("/coach-reject", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.rejectCoach(req.body.application_id, req.body.reason, req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("拒絕教練錯誤:", err);
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

// ===== GET /api/admin/course-detail/:id =====
router.get("/course-detail/:id", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.getCourseDetail(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("取課程詳情錯誤:", err);
    res.status(500).json({ success: false, error: "無法獲取課程詳情" });
  }
});

// ===== GET /api/admin/user-detail/:id =====
router.get("/user-detail/:id", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.getUserDetail(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("取用戶詳情錯誤:", err);
    res.status(500).json({ success: false, error: "無法獲取用戶詳情" });
  }
});

// ===== GET /api/admin/coach-detail/:id =====
router.get("/coach-detail/:id", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.getCoachDetail(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("取教練詳情錯誤:", err);
    res.status(500).json({ success: false, error: "無法獲取教練詳情" });
  }
});

// ===== POST /api/admin/assign-coach =====
router.post("/assign-coach", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.assignCoach(req.body.class_id, req.body.coach_id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("指派教練錯誤:", err);
    res.status(500).json({ success: false, error: "指派教練失敗" });
  }
});

// ===== POST /api/admin/notify-course-spots =====
router.post("/notify-course-spots", authenticateToken, requireAdmin, (req, res) => {
  try {
    const result = adminService.notifyCourseSpots(req.body.class_id, req.body.message);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("通知課程空位錯誤:", err);
    res.status(500).json({ success: false, error: "通知失敗" });
  }
});

// ===== PUT /api/admin/update-course/:id =====
router.put("/update-course/:id", authenticateToken, requirePermission("ops.class.write"), (req, res) => {
  try {
    const result = adminService.updateCourse(req.params.id, req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("更新課程錯誤:", err);
    res.status(500).json({ success: false, error: "更新課程失敗" });
  }
});

// ===== POST /api/admin/generate-description =====
// AI 描述生成 - 範本系統（保留喺 route 因為係 UI helper）
const DESCRIPTION_TEMPLATES = {
  瑜伽: {
    keywords: {
      空中: ["%s 利用空中瑜伽吊床（Hammock）進行懸吊練習，透過反重力動作幫助脊柱減壓、改善血液循環。由導師從基本掛布動作教起，適合想挑戰新事物嘅學員。","%s 喺空中吊床上進行各種瑜伽動作，利用地心引力進行深度伸展同核心鍛鍊。課程由經驗導師指導，確保安全同正確姿勢。"],
      熱: ["%s 喺溫暖嘅課室中進行瑜伽練習，幫助肌肉更容易放鬆伸展。課堂包含流暢嘅體位法串聯，適合想排毒出汗、提升柔軟度嘅學員。"],
      "哈達|Hatha": ["%s 以傳統哈達瑜伽為基礎，每個動作停留幾個呼吸，專注於正確對位同身體覺察。課堂節奏較慢，適合想深入了解瑜伽基礎嘅學員。"],
      "Flow|流": ["%s 以流暢嘅動作串聯（Vinyasa）為主，將呼吸與動作同步，喺動態練習中提升肌力、柔韌度同心肺功能。"],
      "陰|Yin|深|深層": ["%s 以長時間停留的被動伸展為主，針對深層結締組織進行放鬆。課堂節奏緩慢，配合靜態保持，幫助釋放身體深層嘅緊張。"],
      "冥想|Meditation": ["%s 結合格位法練習與冥想引導，喺動與靜之間尋找平衡。課堂包含呼吸練習、體位法同靜坐環節，幫助身心整合。"],
      "初學|基礎|入門|Beginner": ["%s 專為瑜伽初學者設計，由基本體位法（Asana）開始教起，逐步建立正確姿勢同呼吸習慣。小班教學，確保每位學員得到足夠指導。"],
      "孕|產前|Prenatal": ["%s 專為孕期婦女設計，透過安全嘅瑜伽動作幫助舒緩懷孕期間嘅身體不適，強化骨盆底肌，為生產做好準備。"],
    },
    default: ["%s 透過瑜伽體位法、呼吸練習與放鬆技巧，幫助學員提升身體柔軟度、增強核心力量，同時舒緩壓力，讓身心達到平衡。","%s 由經驗導師帶領，透過流暢嘅動作串聯與靜態伸展，改善身體靈活性同姿勢，帶給你身心舒暢嘅體驗。","%s 融合傳統瑜伽練習與現代運動概念，幫助你喺安全嘅環境中探索身體嘅潛能，提升柔韌度與肌力。","%s 課堂包含呼吸協調、體位法練習同深層放鬆，適合任何程度嘅學員參加。由導師循序漸進引導，讓身體慢慢打開。","%s 透過有系統嘅瑜伽練習，逐步提升身體覺察力同控制能力。每堂課都會因應學員狀況調整內容，確保安全有效。","%s 提供一個寧靜嘅空間讓你暫時遠離日常煩囂，專注於身體同呼吸。適合任何想透過瑜伽放鬆身心嘅人士。"],
  },
  健身: {
    keywords: {
      "HIIT|高強度|間歇|燃脂": ["%s 以高強度間歇訓練（HIIT）為核心，短時間內進行高強度動作配合短暫休息，有效提升代謝率同燃脂效果。","%s 透過短時間高強度訓練，讓身體喺運動後持續燃燒卡路里。適合想用最短時間達到最佳效果嘅學員。"],
      "TRX|懸吊": ["%s 利用 TRX 懸吊系統，以自身體重進行多平面訓練，重點鍛鍊核心穩定性同全身肌力。"],
      "跑步|Run|Running": ["%s 由專業跑步教練帶領，學習正確跑姿、呼吸節奏同訓練方法，適合想提升跑步表現或開始跑步嘅學員。"],
      "CrossFit|Crossfit|綜合體能": ["%s 結合多種功能性動作，喺高效嘅訓練中全面提升肌力、爆發力、耐力同心肺功能。課堂氣氛積極，適合喜歡挑戰嘅學員。"],
      "街頭|Street|Calisthenics|徒手": ["%s 以自身體重進行街頭健身訓練，包括掌上壓、引體上升等經典動作，由教練從基本動作教起，逐步提升難度。"],
      "拳擊|Boxing|搏擊": ["%s 透過基本拳擊動作同組合訓練，有效提升心肺功能、手眼協調同全身協調性。由專業教練從基本拳法教起。"],
      "初學|入門|基礎|Beginner|新手": ["%s 專為健身初學者設計，從基本動作模式（深蹲、推拉、核心穩定）開始教起，建立安全有效嘅訓練基礎。"],
    },
    default: ["%s 透過不同訓練模式，幫助學員提升肌力、耐力同心肺功能。課堂由專業教練帶領，適合想改善體能同建立運動習慣嘅人士。","%s 結合多種訓練方式，包括肌力訓練、心肺訓練同核心鍛鍊，全面提升體能水平。每堂課都會因應學員程度調整強度。","%s 專為想提升體能嘅學員設計，透過系統化訓練提升肌力、爆發力同耐力。無論你係初學者定有經驗，都能搵到適合嘅挑戰。","%s 由教練根據學員能力設計訓練內容，確保每位學員都喺安全嘅環境中逐步進步。適合想持續鍛鍊嘅人士。","%s 課堂包含動態熱身、主訓練同靜態伸展，完整嘅訓練流程幫助學員有效提升體能同時預防受傷。","%s 透過團體訓練嘅互動氣氛，讓運動變得更有趣。教練會從旁指導動作，確保正確姿勢，適合任何程度學員。"],
  },
  default: {
    keywords: {},
    default: ["%s 由專業教練帶領，透過系統化教學幫助學員掌握基本技巧與知識。課程適合任何程度嘅參加者。","%s 專為對運動有興趣嘅人士設計，由教練循序漸進指導，讓學員喺安全嘅環境中學習同進步。","%s 透過實際練習與專業指導，幫助學員了解基本技巧與要領。課堂注重正確姿勢同安全。","%s 由經驗導師設計課程內容，按學員程度調整教學進度。適合想建立運動習慣嘅你。","%s 喺輕鬆嘅課堂氣氛中學習，由教練從旁指導矯正。無論你嘅目標係乜，我哋都會幫你一步步達成。"],
  },
};

router.post("/generate-description", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { title, category, difficulty, venue_name } = req.body;
    if (!title) return res.status(400).json({ success: false, error: "請提供課程名稱" });

    let catData = DESCRIPTION_TEMPLATES.default;
    if (category) {
      for (const [key, val] of Object.entries(DESCRIPTION_TEMPLATES)) {
        const keys = key.split("|");
        if (keys.some((k) => category.includes(k.trim()))) {
          catData = val;
          break;
        }
      }
    }

    let matchedTemplates = null;
    for (const [keyword, templates] of Object.entries(catData.keywords)) {
      const words = keyword.split("|");
      if (words.some((w) => title.toLowerCase().includes(w.toLowerCase().trim()))) {
        matchedTemplates = templates;
        break;
      }
    }

    const primaryPool = matchedTemplates || catData.default;
    let pool = primaryPool;
    if (primaryPool.length < 3 && catData.default) {
      pool = primaryPool.concat(catData.default);
    }

    let seed = 0;
    for (let chi = 0; chi < title.length; chi++) seed += title.charCodeAt(chi);

    const descriptions = [];
    const usedIndices = [];
    for (let gi = 0; gi < 3 && gi < pool.length; gi++) {
      let idx = (seed + gi * 7 + gi * gi) % pool.length;
      let attempts = 0;
      while (usedIndices.indexOf(idx) !== -1 && attempts < pool.length) {
        idx = (idx + 1) % pool.length;
        attempts++;
      }
      usedIndices.push(idx);
      let desc = pool[idx].replace("%s", title);
      if (venue_name) desc += " 📍 " + venue_name;
      if (difficulty === "beginner") desc = "【初學者友善】" + desc;
      else if (difficulty === "intermediate") desc = "【中級強度】" + desc;
      else if (difficulty === "advanced") desc = "【高階挑戰】" + desc;
      descriptions.push(desc);
    }

    res.json({ descriptions, generated: true });
  } catch (err) {
    console.error("生成描述錯誤:", err);
    res.status(500).json({ success: false, error: "生成描述失敗" });
  }
});

// ===== GET /api/admin/audit-log =====
router.get("/audit-log", authenticateToken, requirePermission("system.audit.view"), (req, res) => {
  try {
    const entries = queryAudit({
      limit: parseInt(req.query.limit) || 200,
      offset: parseInt(req.query.offset) || 0,
    });
    res.json({ entries });
  } catch (err) {
    console.error("[ADMIN] audit-log error:", err.message);
    res.status(500).json({ success: false, error: "load audit log failed" });
  }
});

// ===== GET /api/admin/live-stats — 即時營運看板（唯讀，15 秒 poll）=====
router.get("/live-stats", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const HK = "'+8 hours'";
    const today = db.prepare(`SELECT date('now', ${HK}) AS d`).get().d;

    const money = (sql, ...args) => {
      try { return Number(db.prepare(sql).get(...args).v) || 0; } catch (e) { return 0; }
    };

    // 今日收入（單一來源：services/revenue-metrics — 班堂實付＋其他收入−退款）
    const revToday = require("../services/revenue-metrics").today(db);
    const revMonth = require("../services/revenue-metrics").month(db);
    const revenueToday = revToday.total;
    // 今日預約（已付款／已確認）
    const bookingsToday = money(
      `SELECT COUNT(*) v FROM bookings
        WHERE status IN ('confirmed','attended','no_show')
          AND date(created_at, ${HK}) = ?`, today);
    const seatsToday = money(
      `SELECT COALESCE(SUM(COALESCE(group_size,1)),0) v FROM bookings
        WHERE status IN ('confirmed','attended','no_show')
          AND date(created_at, ${HK}) = ?`, today);
    const newUsersToday = money(
      `SELECT COUNT(*) v FROM users WHERE date(created_at, ${HK}) = ?`, today);
    const revenueMonth = revMonth.total;

    // 今日堂數 / 進行中 / 滿座率
    const sessionsToday = money(
      `SELECT COUNT(*) v FROM class_schedules WHERE date(start_time, ${HK}) = ? AND status <> 'cancelled'`, today);
    const liveNow = money(
      `SELECT COUNT(*) v FROM class_schedules
        WHERE status <> 'cancelled'
          AND datetime(start_time) <= datetime('now') AND datetime(end_time) >= datetime('now')`);
    const capToday = money(
      `SELECT COALESCE(SUM(max_participants),0) v FROM class_schedules
        WHERE date(start_time, ${HK}) = ? AND status <> 'cancelled'`, today);
    const bookedToday = money(
      `SELECT COALESCE(SUM(enrolled_count),0) v FROM class_schedules
        WHERE date(start_time, ${HK}) = ? AND status <> 'cancelled'`, today);
    const fillRate = capToday > 0 ? Math.round((bookedToday / capToday) * 100) : 0;

    // 14 日趨勢（收入＋預約）
    const revRows = db.prepare(
      `SELECT date(created_at, ${HK}) AS d, COALESCE(SUM(amount),0) AS v
         FROM transactions WHERE status='completed' AND date(created_at, ${HK}) >= date('now', ${HK}, '-13 days')
        GROUP BY d`).all();
    const bkRows = db.prepare(
      `SELECT date(created_at, ${HK}) AS d, COUNT(*) AS v
         FROM bookings WHERE status IN ('confirmed','attended','no_show')
          AND date(created_at, ${HK}) >= date('now', ${HK}, '-13 days')
        GROUP BY d`).all();
    const revMap = Object.fromEntries(revRows.map((r) => [r.d, Number(r.v) || 0]));
    const bkMap = Object.fromEntries(bkRows.map((r) => [r.d, Number(r.v) || 0]));
    const series = [];
    for (let i = 13; i >= 0; i--) {
      const d = db.prepare(`SELECT date('now', ${HK}, ?) AS d`).get(`-${i} days`).d;
      series.push({ date: d, revenue: revMap[d] || 0, bookings: bkMap[d] || 0 });
    }

    // 教練排行（本月座位數／收入）
    const topCoaches = db.prepare(
      `SELECT u.id, COALESCE(NULLIF(u.name,''), u.email, '教練') AS name,
              COUNT(DISTINCT b.schedule_id) AS classes,
              COALESCE(SUM(COALESCE(b.group_size,1)),0) AS seats,
              COALESCE(SUM(COALESCE(b.amount,0)),0) AS revenue
         FROM bookings b
         JOIN class_schedules s ON s.id = b.schedule_id
         JOIN classes c ON c.id = s.class_id
         JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
        WHERE b.status IN ('confirmed','attended','no_show')
          AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})
        GROUP BY u.id ORDER BY revenue DESC LIMIT 8`).all();

    // 最新動態
    const recent = db.prepare(
      `SELECT b.id, b.status, b.amount, b.created_at,
              COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title,
              COALESCE(u.name, u.email, '學員') AS who,
              COALESCE(SUM(COALESCE(b.group_size,1)),1) AS seats
         FROM bookings b
         LEFT JOIN class_schedules s ON s.id = b.schedule_id
         LEFT JOIN classes c ON c.id = s.class_id
         LEFT JOIN users u ON u.id = b.user_id
        WHERE b.status IN ('confirmed','attended','no_show')
        GROUP BY b.id ORDER BY b.created_at DESC LIMIT 8`).all();

    // 昨日對比
    const yRevenue = money(
      `SELECT COALESCE(SUM(amount),0) v FROM transactions
        WHERE status='completed' AND date(created_at, ${HK}) = date('now', ${HK}, '-1 day')`);
    const yBookings = money(
      `SELECT COUNT(*) v FROM bookings
        WHERE status IN ('confirmed','attended','no_show')
          AND date(created_at, ${HK}) = date('now', ${HK}, '-1 day')`);

    // 開班熱力：過去 28 日 × 07–22 時（每 2 小時一格）
    let heat = [];
    try {
      heat = db.prepare(
        `SELECT CAST(strftime('%w', start_time, ${HK}) AS INTEGER) AS dow,
                CAST(strftime('%H', start_time, ${HK}) AS INTEGER) AS hour,
                COALESCE(SUM(enrolled_count),0) AS seats,
                COUNT(*) AS sessions
           FROM class_schedules
          WHERE status <> 'cancelled'
            AND date(start_time, ${HK}) >= date('now', ${HK}, '-27 days')
          GROUP BY dow, hour`).all();
    } catch (e) {}

    // 即將開班
    let upcoming = [];
    try {
      upcoming = db.prepare(
        `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.max_participants,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title,
                c.venue_name,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
           FROM class_schedules s
           JOIN classes c ON c.id = s.class_id
           LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          WHERE s.status <> 'cancelled' AND datetime(s.end_time) >= datetime('now')
          ORDER BY s.start_time ASC LIMIT 6`).all();
    } catch (e) {}

    // 地區 Top 5（本月實付收入）
    let districts = [];
    try {
      districts = db.prepare(
        `SELECT COALESCE(NULLIF(c.district,''),'未分區') AS district,
                COUNT(DISTINCT b.schedule_id) AS classes,
                COALESCE(SUM(COALESCE(b.group_size,1)),0) AS seats,
                COALESCE(SUM(COALESCE(b.amount,0)),0) AS revenue
           FROM bookings b
           JOIN class_schedules s ON s.id=b.schedule_id
           JOIN classes c ON c.id=s.class_id
          WHERE b.status IN ('confirmed','attended','no_show')
            AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})
          GROUP BY district ORDER BY revenue DESC LIMIT 5`).all();
    } catch (e) {}

    // 待處理
    let ops = { pending_refunds: 0, low_enrollment: 0, pending_applications: 0, review_pending: 0 };
    try {
      ops.pending_refunds = money(
        `SELECT COUNT(*) v FROM bookings WHERE refund_status='requested'`);
    } catch (e) {}
    try {
      ops.low_enrollment = money(
        `SELECT COUNT(*) v FROM class_schedules s JOIN classes c ON c.id = s.class_id
          WHERE s.status <> 'cancelled'
            AND datetime(s.start_time) BETWEEN datetime('now') AND datetime('now','+72 hours')
            AND COALESCE(s.enrolled_count,0) < COALESCE(c.min_participants,1)`);
    } catch (e) {}
    try {
      ops.pending_applications = money(`SELECT COUNT(*) v FROM coach_applications WHERE status='pending'`);
    } catch (e) {}
    try {
      ops.review_pending = money(`SELECT COUNT(*) v FROM reviews WHERE COALESCE(is_flagged,0)=1 OR COALESCE(status,'')='pending'`);
    } catch (e) {}

    res.json({
      success: true,
      today,
      server_time: new Date().toISOString(),
      delta: { revenue_yesterday: yRevenue, bookings_yesterday: yBookings },
      heatmap: heat,
      upcoming,
      districts,
      ops,
      kpi: {
        revenue_today: revenueToday,
        revenue_month: revenueMonth,
        bookings_today: bookingsToday,
        seats_today: seatsToday,
        new_users_today: newUsersToday,
        sessions_today: sessionsToday,
        live_now: liveNow,
        fill_rate: fillRate,
        capacity_today: capToday,
        booked_today: bookedToday,
      },
      revenue_parts: { today: revToday, month: revMonth },
      sync: (() => { try { return require("../services/revenue-metrics").dataSyncChecks(db); } catch (e) { return []; } })(),
      series,
      top_coaches: topCoaches,
      recent,
    });
  } catch (err) {
    console.error("[LIVE STATS] error:", err.message);
    res.status(500).json({ success: false, error: "讀取即時數據失敗" });
  }
});

// ===== GET /api/admin/live-drill — 即時看板數字下鑽（唯讀）=====
router.get("/live-drill", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const HK = "'+8 hours'";
    const kind = String(req.query.kind || "").trim();
    const today = db.prepare(`SELECT date('now', ${HK}) AS d`).get().d;
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 60));
    const map = (rows, fn) => (rows || []).map(fn);

    let title = "明細";
    let items = [];

    if (kind === "revenue") {
      title = "今日收入明細";
      items = map(db.prepare(
        `SELECT t.id, t.amount, t.type, t.description, t.created_at,
                COALESCE(NULLIF(u.name,''), u.email, '用戶') AS who
           FROM transactions t LEFT JOIN users u ON u.id = t.user_id
          WHERE t.status='completed' AND date(t.created_at, ${HK}) = ?
          ORDER BY t.created_at DESC LIMIT ${limit}`).all(today),
        (r) => ({ id: r.id, title: r.who, sub: (r.type || "") + (r.description ? " · " + r.description : ""), amount: Number(r.amount) || 0, time: r.created_at, href: "admin-revenue.html" }));
    } else if (kind === "bookings") {
      title = "今日預約明細";
      items = map(db.prepare(
        `SELECT b.id, b.status, b.amount, b.created_at, COALESCE(SUM(COALESCE(b.group_size,1)),1) AS seats,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title,
                COALESCE(NULLIF(u.name,''), u.email, '學員') AS who
           FROM bookings b
           LEFT JOIN class_schedules s ON s.id=b.schedule_id
           LEFT JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id=b.user_id
          WHERE b.status IN ('confirmed','attended','no_show') AND date(b.created_at, ${HK}) = ?
          GROUP BY b.id ORDER BY b.created_at DESC LIMIT ${limit}`).all(today),
        (r) => ({ id: r.id, title: r.who, sub: r.title + " · " + (Number(r.seats) || 1) + " 位 · " + r.status, amount: Number(r.amount) || 0, time: r.created_at, href: "admin.html#bookings" }));
    } else if (kind === "sessions" || kind === "fill") {
      title = "今日班次（滿座率）";
      items = map(db.prepare(
        `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.max_participants,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title, c.venue_name,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          WHERE s.status <> 'cancelled' AND date(s.start_time, ${HK}) = ?
          ORDER BY s.start_time ASC LIMIT ${limit}`).all(today),
        (r) => ({ id: r.id, title: r.title, sub: (r.coach_name || "") + (r.venue_name ? " · " + r.venue_name : ""), badge: (Number(r.enrolled_count) || 0) + "/" + (Number(r.max_participants) || 0), time: r.start_time, href: "admin-schedules.html" }));
    } else if (kind === "live") {
      title = "進行中課堂";
      items = map(db.prepare(
        `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.max_participants,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title, c.venue_name,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          WHERE s.status <> 'cancelled'
            AND datetime(s.start_time) <= datetime('now') AND datetime(s.end_time) >= datetime('now')
          ORDER BY s.start_time ASC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.title, sub: (r.coach_name || "") + (r.venue_name ? " · " + r.venue_name : ""), badge: (Number(r.enrolled_count) || 0) + "/" + (Number(r.max_participants) || 0), time: r.start_time, href: "admin-schedules.html" }));
    } else if (kind === "new_users") {
      title = "今日新註冊";
      items = map(db.prepare(
        `SELECT id, COALESCE(NULLIF(name,''), email, '用戶') AS who, email, phone, role, created_at
           FROM users WHERE date(created_at, ${HK}) = ?
          ORDER BY created_at DESC LIMIT ${limit}`).all(today),
        (r) => ({ id: r.id, title: r.who, sub: [r.email, r.phone].filter(Boolean).join(" · "), time: r.created_at, href: "admin.html#users" }));
    } else if (kind === "students") {
      title = "學生名單";
      const hasAff = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='student_coach_affiliations'").get();
      items = map(db.prepare(
        `SELECT u.id, COALESCE(NULLIF(u.name,''), u.email, '學生') AS who, u.phone, u.email, u.created_at,
                ${hasAff ? "(SELECT 1 FROM student_coach_affiliations f WHERE f.student_user_id=u.id AND f.status='active')" : "NULL"} AS is_private
           FROM users u WHERE u.role='user'
          ORDER BY u.created_at DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.who, sub: (r.is_private ? "私域" : "公域") + " · " + [r.phone, r.email].filter(Boolean).join(" · "), time: r.created_at, href: "admin.html#users" }));
    } else if (kind === "coaches") {
      title = "教練名單";
      items = map(db.prepare(
        `SELECT u.id, COALESCE(NULLIF(u.name,''), u.email, '教練') AS who, u.email, u.phone,
                (SELECT COUNT(DISTINCT COALESCE(s.coach_override_id, c.coach_id))
                   FROM bookings b JOIN class_schedules s ON s.id=b.schedule_id JOIN classes c ON c.id=s.class_id
                  WHERE b.status IN ('confirmed','attended','no_show')
                    AND COALESCE(s.coach_override_id,c.coach_id)=u.id
                    AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})) AS active
           FROM users u WHERE u.role='coach' OR COALESCE(u.is_coach,0)=1
          ORDER BY active DESC, u.created_at DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.who, sub: [r.email, r.phone].filter(Boolean).join(" · "), badge: Number(r.active) ? "本月有班" : "本月未開班", href: "admin-coaches.html" }));
    } else if (kind === "venues") {
      title = "場地名單";
      items = map(db.prepare(
        `SELECT id, COALESCE(NULLIF(name,''),'場地') AS nm, district, address, status
           FROM partner_venues ORDER BY created_at DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.nm, sub: [r.district || "未分區", r.address].filter(Boolean).join(" · "), badge: r.status || "", href: "admin-venues.html" }));
    } else if (kind === "classes") {
      title = "課程名單";
      items = map(db.prepare(
        `SELECT c.id, COALESCE(NULLIF(c.title,''),'課程') AS title, c.district, c.status, c.price_hkd,
                (SELECT COUNT(*) FROM class_schedules s WHERE s.class_id=c.id AND s.status<>'cancelled' AND datetime(s.end_time)>=datetime('now')) AS upcoming
           FROM classes c WHERE COALESCE(c.status,'active')<>'deleted'
          ORDER BY upcoming DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.title, sub: (r.district || "未分區") + " · 即將 " + (Number(r.upcoming) || 0) + " 堂", amount: Number(r.price_hkd) || 0, href: "admin.html#classes" }));
    } else if (kind === "bookings_all") {
      title = "預約紀錄（最近）";
      items = map(db.prepare(
        `SELECT b.id, b.status, b.amount, b.created_at, COALESCE(SUM(COALESCE(b.group_size,1)),1) AS seats,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title,
                COALESCE(NULLIF(u.name,''), u.email, '學員') AS who
           FROM bookings b
           LEFT JOIN class_schedules s ON s.id=b.schedule_id
           LEFT JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id=b.user_id
          WHERE b.status IN ('confirmed','attended','no_show')
          GROUP BY b.id ORDER BY b.created_at DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.who, sub: r.title + " · " + (Number(r.seats) || 1) + " 位 · " + r.status, amount: Number(r.amount) || 0, time: r.created_at, href: "admin.html#bookings" }));
    } else if (kind === "revenue_all") {
      title = "收入紀錄（最近）";
      items = map(db.prepare(
        `SELECT t.id, t.amount, t.type, t.created_at, COALESCE(NULLIF(u.name,''), u.email, '用戶') AS who
           FROM transactions t LEFT JOIN users u ON u.id=t.user_id
          WHERE t.status='completed' ORDER BY t.created_at DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.who, sub: r.type || "", amount: Number(r.amount) || 0, time: r.created_at, href: "admin-revenue.html" }));
    } else if (kind === "payments") {
      const ch = String(req.query.channel || "");
      title = "收款明細 · " + (ch || "全部");
      const mapCh = { credits: "credits", pass: "pass", stripe: "stripe", fps: "fps", payme: "payme", cash: "cash" };
      let where = "b.status IN ('confirmed','attended','no_show') AND strftime('%Y-%m', b.created_at, " + HK + ") = strftime('%Y-%m','now'," + HK + ")";
      const args = [];
      if (mapCh[ch] === "credits" || mapCh[ch] === "pass") { where += " AND COALESCE(b.payment_type,'') = ?"; args.push(mapCh[ch]); }
      else if (mapCh[ch]) { where += " AND COALESCE(b.payment_method,'') = ?"; args.push(mapCh[ch]); }
      items = map(db.prepare(
        `SELECT b.id, b.amount, b.created_at, COALESCE(SUM(COALESCE(b.group_size,1)),1) AS seats,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title,
                COALESCE(NULLIF(u.name,''), u.email, '學員') AS who
           FROM bookings b
           LEFT JOIN class_schedules s ON s.id=b.schedule_id
           LEFT JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id=b.user_id
          WHERE ${where} GROUP BY b.id ORDER BY b.created_at DESC LIMIT ${limit}`).all(...args),
        (r) => ({ id: r.id, title: r.who, sub: r.title + " · " + (Number(r.seats) || 1) + " 位", amount: Number(r.amount) || 0, time: r.created_at, href: "admin.html#bookings" }));
    } else if (kind === "sessions_status") {
      const st = String(req.query.status || "completed");
      const map2 = {
        completed: `s.status<>'cancelled' AND datetime(s.end_time) < datetime('now')`,
        upcoming: `s.status<>'cancelled' AND datetime(s.start_time) > datetime('now')`,
        ongoing: `s.status<>'cancelled' AND datetime(s.start_time) <= datetime('now') AND datetime(s.end_time) >= datetime('now')`,
        cancelled: `s.status='cancelled'`,
      };
      const cond = map2[st] || map2.completed;
      title = "班次 · " + ({ completed: "已開班", upcoming: "未開班", ongoing: "進行中", cancelled: "已取消" }[st] || st);
      items = map(db.prepare(
        `SELECT s.id, s.start_time, s.enrolled_count, s.max_participants, s.status,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title, c.venue_name,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          WHERE ${cond} ORDER BY s.start_time DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.title, sub: (r.coach_name || "") + (r.venue_name ? " · " + r.venue_name : ""), badge: (Number(r.enrolled_count) || 0) + "/" + (Number(r.max_participants) || 0), time: r.start_time, href: "admin-schedules.html" }));
    } else if (kind === "earnings") {
      const sc = String(req.query.scope || "pending");
      const cond = sc === "paid" ? "ce.status='paid'" : sc === "cancelled" ? "ce.status='cancelled'" : "ce.status IN ('pending','approved')";
      title = "教練收入 · " + ({ pending: "待出糧", paid: "已出糧", cancelled: "已取消" }[sc] || sc);
      items = map(db.prepare(
        `SELECT ce.id, ce.net_amount, ce.gross_amount, ce.status, COALESCE(ce.date, ce.created_at) AS dt,
                COALESCE(NULLIF(ce.class_title,''),'課堂') AS title,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach
           FROM coach_earnings ce LEFT JOIN users u ON u.id = ce.coach_id
          WHERE ${cond} AND ce.voided_at IS NULL
          ORDER BY dt DESC LIMIT ${limit}`).all(),
        (r) => ({ id: r.id, title: r.coach + " · " + r.title, sub: "gross HK$" + (Math.round((Number(r.gross_amount) || 0) * 100) / 100) + " · " + r.status, amount: Number(r.net_amount) || 0, time: r.dt, href: "admin-coaches.html" }));
    } else if (kind === "wallet_role") {
      const role = String(req.query.role || "students");
      if (role === "students") {
        title = "學生 Credits（餘額最多）";
        items = map(db.prepare(
          `SELECT id, COALESCE(NULLIF(name,''), email, '學生') AS who, credits, email, phone
             FROM users WHERE role='user' ORDER BY credits DESC LIMIT ${limit}`).all(),
          (r) => ({ id: r.id, title: r.who, sub: [r.email, r.phone].filter(Boolean).join(" · "), amount: (Number(r.credits) || 0) * 10, badge: (Number(r.credits) || 0) + " cr", href: "admin.html#users" }));
      } else if (role === "coaches") {
        title = "教練錢包餘額";
        items = map(db.prepare(
          `SELECT id, COALESCE(NULLIF(name,''), email, '教練') AS who, wallet_balance, email
             FROM users WHERE role='coach' ORDER BY wallet_balance DESC LIMIT ${limit}`).all(),
          (r) => ({ id: r.id, title: r.who, sub: r.email || "", amount: Number(r.wallet_balance) || 0, href: "admin-coaches.html" }));
      } else if (role === "venues") {
        title = "場地應收";
        items = map(db.prepare(
          `SELECT COALESCE(b.venue_partner_id,'未分配') AS vid, COUNT(*) c,
                  COALESCE(SUM(COALESCE(b.venue_earned_amount,0)),0) amt
             FROM bookings b
            WHERE b.status IN ('confirmed','attended','no_show') AND COALESCE(b.venue_partner_id,'') <> ''
            GROUP BY vid ORDER BY amt DESC LIMIT ${limit}`).all(),
          (r) => ({ id: r.vid, title: r.vid, sub: r.c + " 筆", amount: Number(r.amt) || 0, href: "admin-venues.html" }));
      } else {
        title = "平台錢包組成";
        const rr = require("../services/revenue-metrics").month(db);
        items = [
          { id: "r1", title: "班堂實付（本月）", sub: "已收款", amount: rr.class_revenue, href: "admin-revenue.html" },
          { id: "r2", title: "其他收入（增值／會籍）", sub: "本月", amount: rr.other_revenue, href: "admin-revenue.html" },
          { id: "r3", title: "退款", sub: "本月", amount: -rr.refunds, href: "admin-ops.html" },
        ];
      }
    } else if (kind === "coach") {
      const coachId = String(req.query.id || "");
      title = "教練本月明細";
      items = map(db.prepare(
        `SELECT b.id, b.schedule_id, b.amount, b.created_at, COALESCE(SUM(COALESCE(b.group_size,1)),1) AS seats,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title
           FROM bookings b
           JOIN class_schedules s ON s.id=b.schedule_id
           JOIN classes c ON c.id=s.class_id
          WHERE b.status IN ('confirmed','attended','no_show')
            AND COALESCE(s.coach_override_id, c.coach_id) = ?
            AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})
          GROUP BY b.id ORDER BY b.created_at DESC LIMIT ${limit}`).all(coachId),
        (r) => ({ id: r.id, title: r.title, sub: (Number(r.seats) || 1) + " 位", amount: Number(r.amount) || 0, time: r.created_at, href: "admin-coaches.html" }));
    } else if (kind === "district") {
      const d0 = String(req.query.name || "");
      title = "地區班次 · " + d0;
      items = map(db.prepare(
        `SELECT s.id, s.start_time, s.enrolled_count, s.max_participants,
                COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title, c.venue_name,
                COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
           LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          WHERE s.status <> 'cancelled'
            AND COALESCE(NULLIF(c.district,''),'未分區') = ?
            AND strftime('%Y-%m', s.start_time, ${HK}) = strftime('%Y-%m','now',${HK})
          ORDER BY s.start_time ASC LIMIT ${limit}`).all(d0),
        (r) => ({ id: r.id, title: r.title, sub: (r.coach_name || "") + (r.venue_name ? " · " + r.venue_name : ""), badge: (Number(r.enrolled_count) || 0) + "/" + (Number(r.max_participants) || 0), time: r.start_time, href: "admin-schedules.html" }));
    } else if (kind === "heat") {
      const dow = Number(req.query.dow);
      const hour = Number(req.query.hour);
      title = "熱門時段班次";
      if (Number.isFinite(dow) && Number.isFinite(hour)) {
        items = map(db.prepare(
          `SELECT s.id, s.start_time, s.enrolled_count, s.max_participants,
                  COALESCE(NULLIF(c.title,''), s.title, '課堂') AS title, c.venue_name,
                  COALESCE(NULLIF(u.name,''), u.email, '教練') AS coach_name
             FROM class_schedules s JOIN classes c ON c.id=s.class_id
             LEFT JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
            WHERE s.status <> 'cancelled'
              AND CAST(strftime('%w', s.start_time, ${HK}) AS INTEGER) = ?
              AND CAST(strftime('%H', s.start_time, ${HK}) AS INTEGER) >= ?
              AND CAST(strftime('%H', s.start_time, ${HK}) AS INTEGER) < ?
              AND date(s.start_time, ${HK}) >= date('now', ${HK}, '-27 days')
            ORDER BY s.start_time DESC LIMIT ${limit}`).all(dow, hour, hour + 2),
          (r) => ({ id: r.id, title: r.title, sub: (r.coach_name || "") + (r.venue_name ? " · " + r.venue_name : ""), badge: (Number(r.enrolled_count) || 0) + "/" + (Number(r.max_participants) || 0), time: r.start_time, href: "admin-schedules.html" }));
      }
    } else {
      return res.status(400).json({ success: false, error: "未知的 kind" });
    }

    res.json({ success: true, kind, title, count: items.length, items });
  } catch (err) {
    console.error("[LIVE DRILL] error:", err.message);
    res.status(500).json({ success: false, error: "讀取下鑽資料失敗" });
  }
});

// ===== GET /api/admin/data-sync — 數據同步檢查（唯讀）=====
router.get("/data-sync", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const checks = require("../services/revenue-metrics").dataSyncChecks(db);
    const rev = { today: require("../services/revenue-metrics").today(db), month: require("../services/revenue-metrics").month(db) };
    res.json({ success: true, revenue: rev, checks, all_ok: checks.every((c) => c.ok) });
  } catch (err) {
    console.error("[DATA SYNC] error:", err.message);
    res.status(500).json({ success: false, error: "讀取同步狀態失敗" });
  }
});

// ===== GET /api/admin/system-overview — 整個系統數據總覽（唯讀）=====
router.get("/system-overview", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const HK = "'+8 hours'";
    const n = (sql, ...args) => {
      try { const r = db.prepare(sql).get(...args); return Number(r && r.v) || 0; } catch (e) { return 0; }
    };
    const has = (t) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);

    const studentsTotal = n("SELECT COUNT(*) v FROM users WHERE role='user'");
    const guests = n("SELECT COUNT(*) v FROM users WHERE COALESCE(lead_source,'') IN ('guest_checkout','waitlist_guest')");
    const studentsPrivate = has("student_coach_affiliations")
      ? n("SELECT COUNT(DISTINCT student_user_id) v FROM student_coach_affiliations WHERE status='active'")
      : 0;
    const studentsPublic = Math.max(0, studentsTotal - studentsPrivate);

    const coachesTotal = n("SELECT COUNT(*) v FROM users WHERE role='coach' OR COALESCE(is_coach,0)=1");
    const coachesActiveMonth = n(
      `SELECT COUNT(DISTINCT COALESCE(s.coach_override_id, c.coach_id)) v
         FROM bookings b JOIN class_schedules s ON s.id=b.schedule_id JOIN classes c ON c.id=s.class_id
        WHERE b.status IN ('confirmed','attended','no_show')
          AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})`);

    const venuesTotal = has("partner_venues") ? n("SELECT COUNT(*) v FROM partner_venues") : 0;
    const venuesWithPli = has("partner_venues")
      ? n("SELECT COUNT(*) v FROM partner_venues WHERE COALESCE(pli_status,'')='verified'")
      : 0;
    const venuesDistricts = has("partner_venues")
      ? n("SELECT COUNT(DISTINCT COALESCE(NULLIF(district,''),'未分區')) v FROM partner_venues")
      : 0;

    const classesTotal = n("SELECT COUNT(*) v FROM classes WHERE COALESCE(status,'active')<>'deleted'");
    const classesActive = n("SELECT COUNT(*) v FROM classes WHERE COALESCE(status,'active') IN ('active','published','approved')");
    const schedulesUpcoming = n(
      "SELECT COUNT(*) v FROM class_schedules WHERE status<>'cancelled' AND datetime(end_time) >= datetime('now')");

    const bookingsAll = n("SELECT COUNT(*) v FROM bookings WHERE status IN ('confirmed','attended','no_show')");
    const seatsAll = n("SELECT COALESCE(SUM(COALESCE(group_size,1)),0) v FROM bookings WHERE status IN ('confirmed','attended','no_show')");

    let revenueAll = 0;
    try { revenueAll = require("../services/revenue-metrics").revenueFor(db, "1=1").total; } catch (e) {}

    // 分區分佈（課程數、本月收入、本月預約座位）
    let districts = [];
    try {
      districts = db.prepare(
        `SELECT COALESCE(NULLIF(c.district,''),'未分區') AS district,
                COUNT(DISTINCT c.id) AS classes,
                COUNT(DISTINCT CASE WHEN s.status<>'cancelled' AND datetime(s.end_time)>=datetime('now') THEN s.id END) AS upcoming,
                COALESCE(SUM(CASE WHEN b.status IN ('confirmed','attended','no_show')
                          AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})
                          THEN COALESCE(b.group_size,1) ELSE 0 END),0) AS seats_month,
                COALESCE(SUM(CASE WHEN b.status IN ('confirmed','attended','no_show')
                          AND strftime('%Y-%m', b.created_at, ${HK}) = strftime('%Y-%m','now',${HK})
                          THEN COALESCE(b.amount,0) ELSE 0 END),0) AS revenue_month
           FROM classes c
           LEFT JOIN class_schedules s ON s.class_id = c.id
           LEFT JOIN bookings b ON b.schedule_id = s.id
          WHERE COALESCE(c.status,'active') <> 'deleted'
          GROUP BY 1 ORDER BY classes DESC`).all();
    } catch (e) {}

    // 💳 收款流（本月，按渠道）
    let payments = { month_total: 0, month_count: 0, channels: [] };
    try {
      const rows = db.prepare(
        `SELECT COALESCE(payment_type,'') AS ptype, COALESCE(payment_method,'') AS pm,
                COUNT(*) AS cnt, COALESCE(SUM(amount),0) AS amt
           FROM bookings
          WHERE status IN ('confirmed','attended','no_show')
            AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})
          GROUP BY ptype, pm`).all();
      const bucket = {};
      const labelOf = (r) => {
        if (r.ptype === "credits") return { label: "課堂點數 Credits", key: "credits" };
        if (r.ptype === "pass") return { label: "通行卡 Pass", key: "pass" };
        if (r.pm === "stripe") return { label: "信用卡 Stripe", key: "stripe" };
        if (r.pm === "fps") return { label: "FPS 轉帳", key: "fps" };
        if (r.pm === "payme") return { label: "PayMe", key: "payme" };
        if (r.pm === "cash" || r.pm === "walkin_cash") return { label: "現場現金", key: "cash" };
        return { label: "其他／未標示", key: "other" };
      };
      for (const r of rows) {
        const L = labelOf(r);
        const k = L.label;
        bucket[k] = bucket[k] || { label: k, key: L.key, count: 0, amount: 0 };
        bucket[k].count += Number(r.cnt) || 0;
        bucket[k].amount += Number(r.amt) || 0;
      }
      payments = {
        month_total: Object.values(bucket).reduce((a, b) => a + b.amount, 0),
        month_count: Object.values(bucket).reduce((a, b) => a + b.count, 0),
        channels: Object.values(bucket).sort((a, b) => b.amount - a.amount),
      };
    } catch (e) {}

    // 📚 班次狀態
    let sessions = { completed: 0, upcoming: 0, ongoing: 0, cancelled: 0, month_completed: 0 };
    try {
      sessions.completed = n("SELECT COUNT(*) v FROM class_schedules WHERE status<>'cancelled' AND datetime(end_time) < datetime('now')");
      sessions.upcoming = n("SELECT COUNT(*) v FROM class_schedules WHERE status<>'cancelled' AND datetime(start_time) > datetime('now')");
      sessions.ongoing = n("SELECT COUNT(*) v FROM class_schedules WHERE status<>'cancelled' AND datetime(start_time) <= datetime('now') AND datetime(end_time) >= datetime('now')");
      sessions.cancelled = n("SELECT COUNT(*) v FROM class_schedules WHERE status='cancelled'");
      sessions.month_completed = n(`SELECT COUNT(*) v FROM class_schedules WHERE status<>'cancelled' AND datetime(end_time) < datetime('now') AND strftime('%Y-%m', start_time, ${HK}) = strftime('%Y-%m','now',${HK})`);
    } catch (e) {}

    // 💸 佣金／出糧
    let commission = { month_gross: 0, month_coach_net: 0, month_platform_fee: 0, pending_payout: 0, paid_payout: 0 };
    try {
      const ce = db.prepare(
        `SELECT COALESCE(SUM(gross_amount),0) gross, COALESCE(SUM(net_amount),0) net
           FROM coach_earnings WHERE status IN ('approved','paid')
             AND strftime('%Y-%m', COALESCE(date, created_at), ${HK}) = strftime('%Y-%m','now',${HK})`).get();
      commission.month_gross = Math.round((Number(ce.gross) || 0) * 100) / 100;
      commission.month_coach_net = Math.round((Number(ce.net) || 0) * 100) / 100;
      commission.month_platform_fee = Math.round((commission.month_gross - commission.month_coach_net) * 100) / 100;
      commission.pending_payout = n("SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status IN ('pending','approved')");
      commission.paid_payout = n("SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status='paid'");
    } catch (e) {}

    res.json({
      success: true,
      payments,
      sessions,
      commission,
      students: { total: studentsTotal, public: studentsPublic, private: studentsPrivate, guests },
      coaches: { total: coachesTotal, active_month: coachesActiveMonth },
      venues: { total: venuesTotal, pli_verified: venuesWithPli, districts: venuesDistricts },
      classes: { total: classesTotal, active: classesActive, upcoming_sessions: schedulesUpcoming },
      bookings: { total: bookingsAll, seats: seatsAll },
      revenue_all: revenueAll,
      districts,
    });
  } catch (err) {
    console.error("[SYSTEM OVERVIEW] error:", err.message);
    res.status(500).json({ success: false, error: "讀取系統總覽失敗" });
  }
});

// ===== GET /api/admin/platform-wallet — 平台錢包（唯讀，由帳目推導）=====
router.get("/platform-wallet", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const HK = "'+8 hours'";
    const v = (sql, ...a) => { try { const r = db.prepare(sql).get(...a); return Number(r && r.v) || 0; } catch (e) { return 0; } };
    const r2 = (n) => Math.round(n * 100) / 100;

    // 1) 實收現金（已入袋）：增值＋會籍＋企業＋直接付款班堂
    const topups = v(`SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE status='completed' AND type IN ('credits_topup','membership','corporate')`);
    const directClass = v(
      `SELECT COALESCE(SUM(amount),0) v FROM bookings
        WHERE status IN ('confirmed','attended','no_show') AND COALESCE(payment_status,'paid')='paid'
          AND COALESCE(payment_type,'single') NOT IN ('credits','pass','free')
          AND COALESCE(payment_method,'') IN ('stripe','fps','payme','cash','walkin_cash')`);
    const refundsPaid = v(`SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE status='completed' AND type='refund'`);
    const cashIn = topups + directClass - refundsPaid;

    // 2) 已付出去：教練出糧（coach_payouts 已付）＋ 場地結算（partner settlements 已付）
    const coachPaid = v(`SELECT COALESCE(SUM(amount),0) v FROM coach_payouts WHERE status IN ('paid','completed')`);
    let venuePaid = 0;
    try { venuePaid = v(`SELECT COALESCE(SUM(total_amount),0) v FROM partner_settlements WHERE status IN ('paid','completed')`); } catch (e) {}

    // 3) 應收／應付
    const stripePending = v(`SELECT COALESCE(SUM(debit_cents),0) v FROM ledger WHERE account_code='1100'`);
    const payableCoach = v(`SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status IN ('pending','approved') AND voided_at IS NULL`);
    const payableVenue = v(`SELECT COALESCE(SUM(credit_cents),0) v FROM ledger WHERE account_code='2002'`)
      - v(`SELECT COALESCE(SUM(debit_cents),0) v FROM ledger WHERE account_code='2002'`);
    const clawbackOwed = v(`SELECT COALESCE(SUM(amount_cents - recovered_cents),0)/100.0 v FROM coach_clawbacks WHERE status='owed'`);
    const refundsPending = v(`SELECT COUNT(*) v FROM bookings WHERE refund_status='requested'`);

    // 4) 平台已賺（佣金＋取消費）
    const commission = v(
      `SELECT COALESCE(SUM(gross_amount - net_amount),0) v FROM coach_earnings WHERE status IN ('approved','paid') AND voided_at IS NULL`);
    const cancelFees = v(`SELECT COALESCE(SUM(cancellation_fee),0) v FROM bookings WHERE status='cancelled'`);
    const creditsForfeitedValue = v(`SELECT COALESCE(SUM(COALESCE(credits_forfeited,0))*10,0) v FROM bookings`);

    res.json({
      success: true,
      cash: {
        in: r2(cashIn),
        topups: r2(topups),
        class_direct: r2(directClass),
        refunds: r2(refundsPaid),
        paid_coach: r2(coachPaid),
        paid_venue: r2(venuePaid),
        available: r2(cashIn - coachPaid - venuePaid),
      },
      receivable: { stripe_pending: r2(stripePending / 100) },
      payable: { coach: r2(payableCoach), venue: r2(Math.max(0, payableVenue / 100)), clawback_owed: r2(clawbackOwed), refunds_pending: refundsPending },
      earned: { commission: r2(commission), cancellation_fees: r2(cancelFees), credits_forfeited_value: r2(creditsForfeitedValue) },
      ledger_accounts: (() => { try { return db.prepare("SELECT account_code, account_name, COALESCE(SUM(debit_cents),0) d, COALESCE(SUM(credit_cents),0) c FROM ledger GROUP BY account_code ORDER BY account_code").all(); } catch (e) { return []; } })(),
    });
  } catch (err) {
    console.error("[PLATFORM WALLET] error:", err.message);
    res.status(500).json({ success: false, error: "讀取平台錢包失敗" });
  }
});

// ===== GET /api/admin/wallets — 四個角色錢包（學生／教練／場地／平台）=====
router.get("/wallets", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const HK = "'+8 hours'";
    const v = (sql, ...a) => { try { const r = db.prepare(sql).get(...a); return Number(r && r.v) || 0; } catch (e) { return 0; } };
    const r2 = (n) => Math.round(n * 100) / 100;

    // 👩‍🎓 學生：Credits 錢包（1 credit = HK$10）
    const studentCredits = v("SELECT COALESCE(SUM(credits),0) v FROM users WHERE role='user'");
    const studentCount = v("SELECT COUNT(*) v FROM users WHERE role='user'");
    const studentMonthIn = v(`SELECT COALESCE(SUM(credits),0) v FROM credit_transactions WHERE credits > 0 AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`);
    const studentMonthOut = v(`SELECT COALESCE(SUM(-credits),0) v FROM credit_transactions WHERE credits < 0 AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`);

    // 🧑‍🏫 教練：現金錢包
    const coachBalance = v("SELECT COALESCE(SUM(wallet_balance),0) v FROM users WHERE role='coach' OR COALESCE(is_coach,0)=1");
    const coachPending = v("SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status IN ('pending','approved') AND voided_at IS NULL");
    const coachPaid = v("SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status='paid' AND voided_at IS NULL");
    const coachOwed = v("SELECT COALESCE(SUM(amount_cents - recovered_cents),0)/100.0 v FROM coach_clawbacks WHERE status='owed'");

    // 🏟️ 場地：應收（已出席班次）− 已結算
    const venueEarned = v(`SELECT COALESCE(SUM(COALESCE(venue_earned_amount,0)),0) v FROM bookings
      WHERE status IN ('confirmed','attended','no_show') AND COALESCE(venue_partner_id,'') <> ''`);
    const venuePaid = v("SELECT COALESCE(SUM(COALESCE(net_hkd,0)),0) v FROM venue_settlements WHERE status IN ('paid','completed')");
    const venueCount = v("SELECT COUNT(*) v FROM partner_venues");

    // 🏦 平台：交易完成才確認
    const classPaidTotal = v(`SELECT COALESCE(SUM(amount),0) v FROM bookings
      WHERE status IN ('confirmed','attended','no_show') AND COALESCE(payment_status,'paid')='paid'
        AND COALESCE(payment_type,'single') NOT IN ('credits','pass','free')
        AND COALESCE(payment_method,'') IN ('stripe','fps','payme','cash','walkin_cash')`);
    const classPendingRecog = v(`SELECT COALESCE(SUM(b.amount),0) v FROM bookings b
      JOIN class_schedules s ON s.id=b.schedule_id
      WHERE b.status IN ('confirmed','attended','no_show') AND COALESCE(b.payment_status,'paid')='paid'
        AND COALESCE(b.payment_type,'single') NOT IN ('credits','pass','free')
        AND COALESCE(b.payment_method,'') IN ('stripe','fps','payme','cash','walkin_cash')
        AND datetime(s.end_time) > datetime('now')`);
    const platformCommission = v("SELECT COALESCE(SUM(gross_amount - net_amount),0) v FROM coach_earnings WHERE status IN ('approved','paid') AND voided_at IS NULL");
    const platformCancelFees = v("SELECT COALESCE(SUM(cancellation_fee),0) v FROM bookings WHERE status='cancelled'");
    const platformPaidCoach = v("SELECT COALESCE(SUM(amount),0) v FROM coach_payouts WHERE status IN ('paid','completed')");
    const platformRefunds = v("SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE status='completed' AND type='refund'");
    const platformTopups = v("SELECT COALESCE(SUM(amount),0) v FROM transactions WHERE status='completed' AND type IN ('credits_topup','membership','corporate')");
    let platformPaidVenue = 0;
    try { platformPaidVenue = v("SELECT COALESCE(SUM(COALESCE(net_hkd,0)),0) v FROM venue_settlements WHERE status IN ('paid','completed')"); } catch (e) {}
    const platformCashIn = platformTopups + classPaidTotal - platformRefunds;

    res.json({
      success: true,
      students: { holders: studentCount, credits: r2(studentCredits), value_hkd: r2(studentCredits * 10), month_in: r2(studentMonthIn), month_out: r2(studentMonthOut) },
      coaches: { balance: r2(coachBalance), pending: r2(coachPending), paid: r2(coachPaid), owed: r2(coachOwed) },
      venues: { count: venueCount, earned: r2(venueEarned), paid: r2(venuePaid), payable: r2(Math.max(0, venueEarned - venuePaid)) },
      platform: {
        confirmed: r2(classPaidTotal - classPendingRecog),
        pending_recognition: r2(classPendingRecog),
        commission: r2(platformCommission),
        cancellation_fees: r2(platformCancelFees),
        paid_coach: r2(platformPaidCoach),
        refunds: r2(platformRefunds),
        cash_in: r2(platformCashIn),
        // 與 /admin/platform-wallet 同一口徑：實收現金 − 已付教練 − 已付場地
        available: r2(platformCashIn - platformPaidCoach - platformPaidVenue),
      },
      rule: "平台收入於課堂完結後才確認（pending_recognition = 未完堂已收款）",
    });
  } catch (err) {
    console.error("[WALLETS] error:", err.message);
    res.status(500).json({ success: false, error: "讀取錢包失敗" });
  }
});

// ===== 定價訓練資料（ML ready）=====
router.get("/pricing/training-data", authenticateToken, requirePermission("finance.pricing.view"), (req, res) => {
  try {
    const db = getDb();
    const pe = require("../services/pricing-events");
    const st = pe.stats(db);
    if ((req.query.format || "") === "csv") {
      const rows = pe.exportRows(db);
      const cols = ["schedule_id","class_id","snap_date","start_time","base_credits","shown_credits","source","fill_rate","seats_left","capacity","days_to_class","attendance_30d","popularity","venue_rating","day_type","hour_hk","outcome_fill_rate","outcome_revenue"];
      const csv = "\uFEFF" + cols.join(",") + "\n" + rows.map((r) => cols.map((c) => {
        const v = r[c];
        return v == null ? "" : '"' + String(v).replace(/"/g, '""') + '"';
      }).join(",")).join("\n");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", 'attachment; filename="zenpass-pricing-training.csv"');
      return res.send(csv);
    }
    res.json({ success: true, stats: st });
  } catch (e) {
    console.error("[PRICING TRAINING]", e.message);
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

// ===== 人手調價（2026-11-30）：GET 清單 / POST 設定 / DELETE 清除 =====
router.get("/pricing/manual", authenticateToken, requirePermission("finance.pricing.view"), (req, res) => {
  try {
    const db = getDb();
    const ep = require("../services/effective-price");
    ep.ensureColumns(db);
    const rows = db.prepare(
      `SELECT c.id, c.title, c.credits_cost, c.price_hkd, c.manual_credits_cost, c.manual_price_hkd,
              c.manual_price_note, c.manual_price_at, c.status,
              (SELECT MIN(s.start_time) FROM class_schedules s WHERE s.class_id=c.id AND datetime(s.start_time)>datetime('now')) AS next_session
         FROM classes c WHERE COALESCE(c.status,'active') <> 'deleted'
         ORDER BY (c.manual_credits_cost IS NULL), c.title LIMIT 200`).all();
    res.json({
      success: true,
      items: rows.map((r) => ({
        id: r.id, title: r.title, credits: Number(r.credits_cost) || 0, price_hkd: Number(r.price_hkd) || 0,
        manual_credits: r.manual_credits_cost != null ? Number(r.manual_credits_cost) : null,
        manual_price_hkd: r.manual_price_hkd != null ? Number(r.manual_price_hkd) : null,
        manual_note: r.manual_price_note || null, manual_at: r.manual_price_at || null,
        next_session: r.next_session || null,
      })),
    });
  } catch (e) {
    console.error("[PRICING MANUAL] list:", e.message);
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

router.post("/pricing/manual", authenticateToken, requirePermission("finance.pricing.write"), (req, res) => {
  try {
    const db = getDb();
    const ep = require("../services/effective-price");
    const { class_id, credits, price, note } = req.body || {};
    if (!class_id) return res.status(400).json({ success: false, error: "缺少 class_id" });
    const out = ep.setManual(db, class_id, { credits, price, note, by: req.user.id });
    try {
      const { writeBlock } = require("../services/blockchain-audit");
      writeBlock({ entityType: "class_manual_price", entityId: class_id, data: { credits: out.credits_cost, price_hkd: out.price_hkd, by: req.user.id, note: note || null } });
    } catch (e) {}
    try {
      db.prepare(`INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
                  VALUES (?, 'pricing.manual_set', 'class', ?, ?, ?, ?, datetime('now'))`)
        .run(require("crypto").randomUUID(), class_id, req.user.id, JSON.stringify({ credits: out.credits_cost, price_hkd: out.price_hkd, note: note || null }), "人手調價");
    } catch (e) {}
    res.json({ success: true, item: out });
  } catch (e) {
    console.error("[PRICING MANUAL] set:", e.message);
    res.status(400).json({ success: false, error: e.message || "設定失敗" });
  }
});

router.delete("/pricing/manual/:id", authenticateToken, requirePermission("finance.pricing.write"), (req, res) => {
  try {
    const db = getDb();
    const out = require("../services/effective-price").clearManual(db, req.params.id);
    try {
      db.prepare(`INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
                  VALUES (?, 'pricing.manual_clear', 'class', ?, ?, '{}', '清除人手調價', datetime('now'))`)
        .run(require("crypto").randomUUID(), req.params.id, req.user.id);
    } catch (e) {}
    res.json({ success: true, item: out });
  } catch (e) {
    res.status(400).json({ success: false, error: e.message || "清除失敗" });
  }
});

// ===== GET /api/admin/pricing/preview — 動態定價試算（唯讀；未啟用）=====
router.get("/pricing/preview", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const db = getDb();
    const dp = require("../services/dynamic-pricing");
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
    const rows = db.prepare(
      `SELECT s.id FROM class_schedules s
        WHERE s.status <> 'cancelled' AND datetime(s.start_time) > datetime('now')
        ORDER BY s.start_time ASC LIMIT ?`).all(limit);
    const out = [];
    for (const r of rows) {
      const inp = dp.inputsFromDb(db, r.id);
      if (!inp) continue;
      const calc = dp.calculate(inp.params);
      out.push({
        schedule_id: r.id,
        title: inp.schedule.title,
        start_time: inp.schedule.start_time,
        base_credits: inp.params.baseCredits,
        params: {
          fill_rate: +Number(inp.params.fillRate).toFixed(2),
          attendance: +Number(inp.params.historicalAttendanceRate).toFixed(2),
          popularity: +Number(inp.params.popularityScore).toFixed(2),
          days_in_advance: inp.params.daysInAdvance,
          venue_rating: inp.params.venueRating || null,
        },
        dynamic_credits: calc.finalCredits,
        dynamic_price_hkd: calc.price_hkd,
        delta_pct: Math.round(((calc.finalCredits - inp.params.baseCredits) / Math.max(1, inp.params.baseCredits)) * 100),
        breakdown: calc.breakdown,
      });
    }
    res.json({ success: true, enabled: false, note: "只供試算，未影響現行價格（需 platform_settings.pricing.dynamic_enabled=1 才生效）", items: out });
  } catch (err) {
    console.error("[PRICING PREVIEW] error:", err.message);
    res.status(500).json({ success: false, error: "試算失敗" });
  }
});

// ===== GET /api/admin/revenue-dashboard =====
router.get("/revenue-dashboard", authenticateToken, requirePermission("finance.view"), (req, res) => {
  try {
    const result = adminService.getRevenueDashboard();
    res.json(result);
  } catch (err) {
    console.error("[REVENUE DASHBOARD] Error:", err.message);
    res.status(500).json({ success: false, error: "讀取收入 Dashboard 失敗" });
  }
});

// ===== POST /api/admin/merge-guest — 合併訪客帳號（人手核實身份後）=====
router.post("/merge-guest", authenticateToken, requirePermission("users.merge"), (req, res) => {
  try {
    const db = getDb();
    const norm = (x) => String(x || "").replace(/[^\d]/g, "").replace(/^852/, "").replace(/^0/, "");
    let guestId = String((req.body || {}).guest_user_id || "").trim();
    const phone = norm((req.body || {}).phone);
    const targetId = String((req.body || {}).target_user_id || "").trim();
    if (!targetId) return res.status(400).json({ success: false, error: "缺少 target_user_id" });

    if (!guestId && phone) {
      const g = db
        .prepare("SELECT id FROM users WHERE lead_source = 'guest_checkout' AND phone IS NOT NULL")
        .all()
        .find((u) => norm(u.phone) === phone);
      if (g) guestId = g.id;
    }
    if (!guestId) return res.status(404).json({ success: false, error: "搵唔到訪客帳號" });
    if (guestId === targetId) return res.status(400).json({ success: false, error: "同一帳號唔可以合併" });

    const guest = db.prepare("SELECT id, name, phone, lead_source FROM users WHERE id = ?").get(guestId);
    const target = db.prepare("SELECT id, name, email FROM users WHERE id = ?").get(targetId);
    if (!guest || !target) return res.status(404).json({ success: false, error: "帳號不存在" });
    if (guest.lead_source !== "guest_checkout") {
      return res.status(400).json({ success: false, error: "只可以合併『免註冊』訪客帳號" });
    }

    let moved = 0;
    const tx = db.transaction(() => {
      moved = db.prepare("UPDATE bookings SET user_id = ? WHERE user_id = ?").run(targetId, guestId).changes;
      // 交易／退款紀錄一齊轉（保持 audit 連續）
      for (const t of ["transactions", "refund_logs", "wallet_transactions", "notifications"]) {
        try { db.prepare(`UPDATE ${t} SET user_id = ? WHERE user_id = ?`).run(targetId, guestId); } catch (e) {}
      }
      try { db.prepare("UPDATE guest_sessions SET user_id = ? WHERE user_id = ?").run(targetId, guestId); } catch (e) {}
      // 舊訪客帳號標記為已合併（保留 row 作審計）
      db.prepare("UPDATE users SET lead_source = 'merged_guest', notes = COALESCE(notes,'') || ? WHERE id = ?")
        .run(`\n[merged into ${targetId}]`, guestId);
      db.prepare(
        "INSERT INTO account_merges (id, guest_user_id, target_user_id, moved_bookings, merged_by, note) VALUES (?,?,?,?,?,?)",
      ).run(uuidv4(), guestId, targetId, moved, req.user.id, "admin merge");
    });
    tx();

    try {
      require("../services/audit").audit({
        actionType: "ACCOUNT_MERGE",
        entityType: "user",
        entityId: targetId,
        userId: req.user.id,
        oldValues: { guest_user_id: guestId, guest_name: guest.name, guest_phone: guest.phone },
        newValues: { target_user_id: targetId, moved_bookings: moved },
        description: "合併訪客帳號",
        ipAddress: req.ip,
      });
    } catch (e) {}

    return res.json({ success: true, moved_bookings: moved, guest_user_id: guestId, target_user_id: targetId });
  } catch (err) {
    console.error("[ADMIN] merge-guest error:", err.message);
    return res.status(500).json({ success: false, error: "合併失敗" });
  }
});

// ===== GET /api/admin/guest-merges — 列出可合併嘅訪客帳號 =====
router.get("/guest-merges", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const norm = (x) => String(x || "").replace(/[^\d]/g, "").replace(/^852/, "").replace(/^0/, "");
    const rows = db
      .prepare("SELECT id, name, email, phone, lead_source, created_at FROM users WHERE phone IS NOT NULL AND phone != ''")
      .all();
    const guests = rows.filter((u) => u.lead_source === "guest_checkout");
    const out = [];
    for (const g of guests) {
      const p = norm(g.phone);
      if (p.length !== 8) continue;
      const target = rows.find((u) => u.id !== g.id && u.lead_source !== "guest_checkout" && norm(u.phone) === p);
      if (!target) continue;
      const cnt = db.prepare("SELECT COUNT(*) AS n FROM bookings WHERE user_id = ?").get(g.id).n;
      out.push({ guest: g, target, bookings: cnt });
    }
    return res.json({ success: true, merges: out });
  } catch (err) {
    return res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

// ===== POST /api/admin/attend-booking — 代客人標記出席（訪客／無 App 客人）=====
router.post("/attend-booking", authenticateToken, requirePermission("ops.booking.write"), (req, res) => {
  try {
    const db = getDb();
    const bookingId = String((req.body || {}).booking_id || "").trim();
    if (!bookingId) return res.status(400).json({ success: false, error: "缺少 booking_id" });

    const b = db.prepare("SELECT id, status, user_id, schedule_id FROM bookings WHERE id = ?").get(bookingId);
    if (!b) return res.status(404).json({ success: false, error: "預約不存在" });
    if (!["confirmed", "attended"].includes(b.status)) {
      return res.status(400).json({ success: false, error: "只可以標記已確認嘅預約" });
    }
    const before = b.status;
    db.prepare("UPDATE bookings SET status = 'attended', checked_in_at = COALESCE(checked_in_at, datetime('now')), checkin_method = 'admin' WHERE id = ?")
      .run(bookingId);

    try {
      require("../services/audit").audit({
        actionType: "ADMIN_ATTEND",
        entityType: "booking",
        entityId: bookingId,
        userId: req.user.id,
        oldValues: { status: before },
        newValues: { status: "attended" },
        description: "管理員代標記出席",
        ipAddress: req.ip,
      });
    } catch (e) {}

    try {
      const { syncCoachEarningsForSchedule } = require("./coach-earnings");
      syncCoachEarningsForSchedule(b.schedule_id);
    } catch (e) {}

    return res.json({ success: true, booking_id: bookingId, status: "attended" });
  } catch (err) {
    console.error("[ADMIN] attend-booking error:", err.message);
    return res.status(500).json({ success: false, error: "標記失敗" });
  }
});

// ===== 課程時段管理（2026-10-24）=====
// 公開網站顯示嘅時段必須可以由後台管理，否則「後台 ↔ 網站」斷鏈。

// GET /api/admin/classes/:id/schedules
router.get("/classes/:id/schedules", authenticateToken, requirePermission("ops.class.view"), (req, res) => {
  try {
    const db = getDb();
    const cls = db.prepare("SELECT id, title, max_participants FROM classes WHERE id = ?").get(req.params.id);
    if (!cls) return res.status(404).json({ success: false, error: "課程不存在" });
    const rows = db
      .prepare(
        `SELECT id, start_time, end_time, max_participants, enrolled_count, status, notes
         FROM class_schedules WHERE class_id = ? ORDER BY start_time ASC`,
      )
      .all(req.params.id);
    return res.json({ success: true, class: cls, schedules: rows });
  } catch (err) {
    console.error("[ADMIN] list schedules error:", err.message);
    return res.status(500).json({ success: false, error: "讀取時段失敗" });
  }
});

// POST /api/admin/classes/:id/schedules
router.post("/classes/:id/schedules", authenticateToken, requirePermission("ops.class.write"), (req, res) => {
  try {
    const db = getDb();
    const cls = db.prepare("SELECT id, title, max_participants FROM classes WHERE id = ?").get(req.params.id);
    if (!cls) return res.status(404).json({ success: false, error: "課程不存在" });

    const { start_time, end_time, max_participants, notes } = req.body || {};
    const st = new Date(start_time);
    const en = new Date(end_time);
    if (isNaN(st) || isNaN(en)) return res.status(400).json({ success: false, error: "時間格式不正確" });
    if (en <= st) return res.status(400).json({ success: false, error: "結束時間必須遲過開始時間" });
    if (st.getTime() < Date.now()) return res.status(400).json({ success: false, error: "唔可以新增過去嘅時段" });
    const cap = Number(max_participants || cls.max_participants || 12);
    if (!(cap > 0)) return res.status(400).json({ success: false, error: "人數上限必須大於 0" });

    const dup = db
      .prepare("SELECT id FROM class_schedules WHERE class_id = ? AND start_time = ?")
      .get(cls.id, st.toISOString());
    if (dup) return res.status(409).json({ success: false, error: "同一時間已經有呢個時段" });

    const id = uuidv4();
    db.prepare(
      `INSERT INTO class_schedules (id, class_id, start_time, end_time, max_participants, enrolled_count, status, notes)
       VALUES (?, ?, ?, ?, ?, 0, 'available', ?)`,
    ).run(id, cls.id, st.toISOString(), en.toISOString(), cap, notes || null);

    try {
      require("../services/audit").audit({
        actionType: "SCHEDULE_CREATE",
        entityType: "class_schedule",
        entityId: id,
        userId: req.user.id,
        newValues: { class_id: cls.id, start_time: st.toISOString(), end_time: en.toISOString(), max_participants: cap },
        description: "新增課堂時段",
        ipAddress: req.ip,
      });
    } catch (e) {}

    return res.json({ success: true, id });
  } catch (err) {
    console.error("[ADMIN] create schedule error:", err.message);
    return res.status(500).json({ success: false, error: "新增時段失敗" });
  }
});

// POST /api/admin/schedules/:sid/cancel — 取消時段（有報名會全數退款）
router.post("/schedules/:sid/cancel", authenticateToken, requirePermission("ops.class.write"), (req, res) => {
  try {
    const db = getDb();
    const sid = req.params.sid;
    const reason = String((req.body || {}).reason || "課堂取消").slice(0, 200);
    const sch = db.prepare("SELECT * FROM class_schedules WHERE id = ?").get(sid);
    if (!sch) return res.status(404).json({ success: false, error: "時段不存在" });
    if (sch.status === "cancelled") return res.json({ success: true, message: "時段已經取消" });

    const active = db
      .prepare("SELECT * FROM bookings WHERE schedule_id = ? AND status IN ('confirmed','pending_payment')")
      .all(sid);

    let refunded = 0;
    for (const b of active) {
      db.prepare(
        "UPDATE bookings SET status = 'cancelled', cancel_reason = ?, payment_status = CASE WHEN payment_status = 'paid' THEN payment_status ELSE 'cancelled' END WHERE id = ?",
      ).run(`課程取消：${reason}`, b.id);

      if (b.payment_status === "paid" && Number(b.amount) > 0) {
        try {
          const out = require("../services/refund").processRefund({
            bookingId: b.id,
            amount: Number(b.amount),
            reason: `課程取消全額退款：${reason}`,
            initiatedBy: req.user.id,
            approvedBy: req.user.id,
            method: b.payment_method || (b.stripe_payment_intent_id ? "stripe" : "fps"),
          });
          if (out && out.success) refunded++;
        } catch (e) {
          console.error("[ADMIN] schedule cancel refund error:", e.message);
        }
      }
      try {
        require("../services/notification").sendNotification("booking.cancelled", {
          recipient: b.user_id,
          data: {
            booking_reference: b.booking_reference,
            class_title: "",
            date: String(sch.start_time || "").slice(0, 10),
            reason,
          },
        });
      } catch (e) {}
    }

    db.prepare("UPDATE class_schedules SET status = 'cancelled', enrolled_count = 0 WHERE id = ?").run(sid);

    try {
      require("../services/audit").audit({
        actionType: "SCHEDULE_CANCEL",
        entityType: "class_schedule",
        entityId: sid,
        userId: req.user.id,
        oldValues: { status: sch.status, enrolled_count: sch.enrolled_count },
        newValues: { status: "cancelled", affected_bookings: active.length, refunded },
        description: `取消時段：${reason}`,
        ipAddress: req.ip,
      });
    } catch (e) {}

    return res.json({ success: true, affected: active.length, refunded, message: `已取消，處理 ${active.length} 筆預約（${refunded} 筆退款）` });
  } catch (err) {
    console.error("[ADMIN] cancel schedule error:", err.message);
    return res.status(500).json({ success: false, error: "取消時段失敗" });
  }
});

// ===== POST /api/admin/users/:id/role — 修改角色（需 users.role.write）=====
router.post("/users/:id/role", authenticateToken, requirePermission("users.role.write"), (req, res) => {
  try {
    const { ROLE_HIERARCHY } = require("../middleware/auth");
    const db = getDb();
    const targetRole = String((req.body || {}).role || "");
    const targetId = req.params.id;
    if (!ROLE_HIERARCHY.hasOwnProperty(targetRole)) {
      return res.status(400).json({ success: false, error: "無效角色" });
    }
    if (targetId === req.user.id) {
      return res.status(400).json({ success: false, error: "唔可以改自己嘅角色（防止鎖死）" });
    }
    const target = db.prepare("SELECT id, email, role FROM users WHERE id = ?").get(targetId);
    if (!target) return res.status(404).json({ success: false, error: "用戶不存在" });

    const myLevel = ROLE_HIERARCHY[req.user.role];
    const theirLevel = ROLE_HIERARCHY[target.role];
    const newLevel = ROLE_HIERARCHY[targetRole];
    // 👑 super_admin 可以任命任何角色（包括第二位主要管理員）
    if (req.user.role !== "super_admin" && newLevel <= myLevel) {
      return res.status(403).json({ success: false, error: "唔可以設定同等或更高權限嘅角色" });
    }
    if (req.user.role !== "super_admin" && theirLevel <= myLevel) {
      return res.status(403).json({ success: false, error: "唔可以修改同等或更高權限嘅帳號" });
    }

    db.prepare("UPDATE users SET role = ?, token_version = COALESCE(token_version,0) + 1, updated_at = datetime('now') WHERE id = ?")
      .run(targetRole, targetId);

    try {
      require("../services/audit").audit({
        actionType: "ROLE_CHANGE",
        entityType: "user",
        entityId: targetId,
        userId: req.user.id,
        oldValues: { role: target.role },
        newValues: { role: targetRole },
        description: `角色變更：${target.role} → ${targetRole}`,
        ipAddress: req.ip,
      });
    } catch (e) {}
    try {
      require("../services/blockchain-audit").writeBlock({
        entityType: "user_role",
        entityId: targetId,
        data: { from: target.role, to: targetRole, by: req.user.id },
      });
    } catch (e) {}

    return res.json({ success: true, role: targetRole, message: `已改為 ${targetRole}（該用戶需重新登入）` });
  } catch (err) {
    console.error("[ADMIN] role change error:", err.message);
    return res.status(500).json({ success: false, error: "修改角色失敗" });
  }
});

// ===== GET /api/admin/permissions — 權限矩陣（參考用）=====
router.get("/permissions", authenticateToken, requirePermission("users.role.write"), (req, res) => {
  const { ROLE_PERMISSIONS, PERMISSIONS } = require("../config/permissions");
  return res.json({ success: true, roles: ROLE_PERMISSIONS, permissions: PERMISSIONS });
});

// ===================================================================
// 🛡️ 員工／管理員帳號管理（2026-10-24）
// 主要管理員（super_admin／有 users.role.write）可以：
//   建立帳號、改角色、重設密碼、停用／啟用、刪除
// 所有操作都寫 audit_log（＋區塊鏈），金錢相關紀錄永不因刪除帳號而消失。
// ===================================================================

const bcrypt = require("bcryptjs");

const STAFF_ROLES = [
  "super_admin",
  "platform_manager",
  "platform_staff",
  "admin",
  "auditor",
  "partner_owner",
  "partner_admin",
  "partner_staff",
  "coach",
];

function genTempPassword() {
  // 14 字元，含大小寫／數字／符號（避開易混淆字元）
  const abc = "abcdefghjkmnpqrstuvwxyz";
  const ABC = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const num = "23456789";
  const sym = "!@#$%&*?";
  const crypto = require("crypto");
  const pick = (s) => s[crypto.randomInt(0, s.length)];
  let p = pick(ABC) + pick(abc) + pick(num) + pick(sym);
  const all = abc + ABC + num + sym;
  while (p.length < 14) p += pick(all);
  return p
    .split("")
    .sort(() => crypto.randomInt(0, 3) - 1)
    .join("");
}

function writeAudit(req, actionType, entityId, oldValues, newValues, description) {
  try {
    require("../services/audit").audit({
      actionType,
      entityType: "user",
      entityId,
      userId: req.user.id,
      oldValues: oldValues || null,
      newValues: newValues || null,
      description,
      ipAddress: req.ip,
    });
  } catch (e) {}
  try {
    require("../services/blockchain-audit").writeBlock({
      entityType: "staff_account",
      entityId,
      data: { action: actionType, by: req.user.id, old: oldValues || null, new: newValues || null },
    });
  } catch (e) {}
}

// ===== GET /api/admin/staff — 後台帳號清單 =====
// ===== GET /api/admin/user-lookup?q= — 用 email／名／電話搵用戶（預覽身份用）=====
// ===== 🚀 上線開關（2026-10-24）=====
// ===== 👥 學生資料表（2026-10-24）— 只列學生，欄位已整理，可匯出 CSV =====
// ===== 🧪 系統自檢（2026-10-24）— 一頁睇齊上架前健康狀況 =====
// ===== 📣 推廣 QR Code（2026-10-24）=====
// 掃 QR → /join.html?src=<campaign> → 姓名＋電話即完成登記（自動登入）
router.get(
  "/promo-qr",
  authenticateToken,
  requirePermission("content.marketing.write"),
  async (req, res) => {
    try {
      const QRCode = require("qrcode");
      const campaign = String(req.query.campaign || "qr").slice(0, 40).replace(/[^\w-]/g, "-");
      // 可選：登記後直接去指定課程頁（只接受站內相對路徑）
      const nextRaw = String(req.query.next || "").trim();
      const next = /^[a-zA-Z0-9._?=&\/-]+$/.test(nextRaw) && !nextRaw.startsWith("//") ? nextRaw : "";
      const base = process.env.PUBLIC_BASE_URL || "https://zenpass.hk";
      const url = `${base}/join.html?src=${encodeURIComponent(campaign)}${next ? "&next=" + encodeURIComponent(next) : ""}`;
      const dataUrl = await QRCode.toDataURL(url, { width: 720, margin: 2 });
      res.json({ success: true, url, campaign, next, qr: dataUrl });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// ===== 📊 推廣來源成效（2026-10-24）=====
router.get(
  "/campaign-stats",
  authenticateToken,
  requirePermission("content.marketing.write"),
  (req, res) => {
    try {
      const db = getDb();
      const groups = db
        .prepare(
          `SELECT COALESCE(NULLIF(lead_source,''),'(直接／其他)') AS source,
                  COUNT(*) AS members,
                  SUM(CASE WHEN COALESCE(email_verified,0)=1 THEN 1 ELSE 0 END) AS verified
           FROM users
           WHERE role='user' AND email NOT LIKE '%@guest.zenpass.local'
           GROUP BY source
           ORDER BY members DESC`,
        )
        .all();
      const sources = groups.map((g) => {
        const b = db
          .prepare(
            `SELECT COUNT(*) c,
                    COALESCE(SUM(CASE WHEN b.payment_status='paid' AND b.status IN ('confirmed','attended') THEN b.amount ELSE 0 END),0) revenue
             FROM bookings b JOIN users u ON u.id=b.user_id
             WHERE COALESCE(NULLIF(u.lead_source,''),'(直接／其他)') = ?`,
          )
          .get(g.source);
        return {
          source: g.source,
          members: g.members,
          verified: g.verified,
          bookings: b.c,
          revenue: Math.round(Number(b.revenue) * 100) / 100,
        };
      });
      res.json({ success: true, sources });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.get(
  "/self-check",
  authenticateToken,
  requirePermission("system.audit.view"),
  (req, res) => {
    const checks = [];
    const add = (key, label, ok, detail) => checks.push({ key, label, ok: !!ok, detail: String(detail ?? "") });
    try {
      const db = getDb();

      // 1) DB
      const tables = db
        .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .get().c;
      add("db", "資料庫連線", tables > 20, `${tables} 張表`);

      // 2) 金錢防刪 trigger
      const trig = db
        .prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger' AND name LIKE 'protect_%'")
        .get().c;
      add("triggers", "金錢紀錄防刪保護", trig >= 10, `${trig} 個 trigger`);

      // 3) 對帳（wallet vs pending）
      const bad = db
        .prepare(
          `SELECT COUNT(*) c FROM users
           WHERE ABS(COALESCE(wallet_balance,0) - COALESCE(pending_payout,0)) > 0.009`,
        )
        .get().c;
      add("reconcile", "錢包對帳", bad === 0, bad === 0 ? "0 個不一致" : `${bad} 個帳戶不一致`);

      // 4) 待處理付款
      const pend = db
        .prepare("SELECT COUNT(*) c FROM credit_topup_orders WHERE status='pending'")
        .get().c;
      const memPend = (() => {
        try {
          return db.prepare("SELECT COUNT(*) c FROM membership_orders WHERE status='pending'").get().c;
        } catch (e) {
          return 0;
        }
      })();
      add("pending", "待確認付款／會籍", pend + memPend === 0, `${pend} 增值、${memPend} 會籍`);

      // 5) 註冊開關
      try {
        const { getLaunchSettings } = require("../services/launch-mode");
        const s = getLaunchSettings();
        add(
          "launch",
          "註冊模式",
          true,
          s.registration_open ? "🟢 全面開放" : `🔒 暫停（白名單／邀請碼 ${s.invite_code}）`,
        );
      } catch (e) {
        add("launch", "註冊模式", false, e.message);
      }

      // 6) SMTP 電郵
      const smtp = process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS;
      add("smtp", "電郵發送（SMTP）", !!smtp, smtp ? "已設定" : "未設定");

      // 7) 課程／時段
      const activeClasses = db.prepare("SELECT COUNT(*) c FROM classes WHERE status='active'").get().c;
      const upcoming = db
        .prepare(
          `SELECT COUNT(*) c FROM class_schedules cs JOIN classes c2 ON c2.id=cs.class_id
           WHERE c2.status='active' AND datetime(cs.start_time) >= datetime('now')`,
        )
        .get().c;
      add("classes", "可報名課程", activeClasses > 0 && upcoming > 0, `${activeClasses} 個課程／${upcoming} 個未來時段`);

      // 8) 審計紀錄
      const audit24 = db
        .prepare("SELECT COUNT(*) c FROM audit_log WHERE created_at >= datetime('now','-1 day')")
        .get().c;
      add("audit", "最近 24 小時審計", audit24 >= 0, `${audit24} 筆`);

      // 8b) 證書防偽存證完整性（重算 SHA-256 對比封存值）
      try {
        const svc = require("../services/certificate-service");
        const rows = db
          .prepare(
            `SELECT id, code, student_name, coach_id, issued_at, verify_hash
               FROM certificates WHERE COALESCE(revoked,0) = 0 LIMIT 5000`,
          )
          .all();
        const unsealed = rows.filter((r) => !r.verify_hash).length;
        const broken = rows.filter((r) => r.verify_hash && svc.certHash(r) !== r.verify_hash).length;
        add(
          "cert_integrity",
          "證書存證完整性",
          rows.length === 0 || (broken === 0 && unsealed === 0),
          rows.length === 0
            ? "暫未簽發證書"
            : `${rows.length} 張 · ${broken} 張竄改 · ${unsealed} 張未封存`,
        );
      } catch (e) {
        add("cert_integrity", "證書存證完整性", false, e.message);
      }

      // 9) 備份（本機 archive 資料夾）
      let backupDetail = "未見到備份檔";
      let backupOk = false;
      try {
        const fs = require("fs");
        const dir = require("path").join(__dirname, "..", "..", "data", "archive");
        if (fs.existsSync(dir)) {
          const files = fs.readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
          if (files.length) {
            const st = fs.statSync(require("path").join(dir, files[files.length - 1]));
            const hours = (Date.now() - st.mtimeMs) / 3600000;
            backupOk = hours < 36;
            backupDetail = `${files[files.length - 1]}（${hours.toFixed(1)} 小時前）`;
          }
        }
      } catch (e) {
        backupDetail = e.message;
      }
      add("backup", "本地備份", backupOk, backupDetail);

      // 10) no-show 自動處理（VPS crontab 每 15 分鐘寫 log）
      try {
        const fs = require("fs");
        const p = "/var/log/zenpass/no-show.log";
        if (fs.existsSync(p)) {
          const st = fs.statSync(p);
          const mins = (Date.now() - st.mtimeMs) / 60000;
          add("nshow", "缺席自動處理", mins < 40, `上次執行 ${mins.toFixed(0)} 分鐘前`);
        } else {
          add("nshow", "缺席自動處理", false, "未見 /var/log/zenpass/no-show.log（cron 未跑過？）");
        }
      } catch (e) {
        add("nshow", "缺席自動處理", false, e.message);
      }

      const failed = checks.filter((c) => !c.ok).length;
      res.json({ success: true, ready: failed === 0, failed, checks });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message, checks });
    }
  },
);

// ===== GET /api/admin/audit-reconcile — 對數報告（C1–C7，唯讀）=====
router.get(
  "/audit-reconcile",
  authenticateToken,
  requirePermission("system.audit.view"),
  (req, res) => {
    try {
      const { runAuditReconcile } = require("../services/audit-reconcile");
      const includeItems = req.query.items !== "0";
      const report = runAuditReconcile(getDb());
      if (!includeItems) {
        report.groups = report.groups.map((g) => ({ ...g, items: [] }));
        report.findings = [];
      }
      res.json({ success: true, ...report });
    } catch (err) {
      console.error("[AUDIT-RECONCILE]", err.message);
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

function studentWhere(q) {
  const base = `u.role = 'user'
    AND u.email NOT LIKE '%@guest.zenpass.local'
    AND u.email NOT LIKE '%e2e%'
    AND u.email NOT LIKE '%@zenpass.test'`;
  if (!q) return { sql: base, params: [] };
  const like = `%${String(q).toLowerCase()}%`;
  return {
    sql: `${base} AND (LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ? OR COALESCE(u.phone,'') LIKE ?)`,
    params: [like, like, like],
  };
}

const STUDENT_SELECT = `
  SELECT u.id, u.name, u.email, u.phone, u.user_reference,
         u.created_at AS registered_at, COALESCE(u.email_verified,0) AS email_verified,
         COALESCE(u.credits,0) AS credits, COALESCE(u.points,0) AS points,
         u.membership_type, u.last_visit,
         u.birth_year, u.gender, u.emergency_name, u.emergency_phone,
         COALESCE(u.health_declared,0) AS health_declared,
         (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.id AND b.status IN ('confirmed','attended')) AS classes_booked,
         (SELECT COUNT(*) FROM bookings b WHERE b.user_id = u.id AND b.status = 'attended') AS classes_attended,
         (SELECT COALESCE(SUM(amount),0) FROM bookings b WHERE b.user_id = u.id AND b.payment_status='paid' AND b.status IN ('confirmed','attended')) AS spend_hkd
  FROM users u`;

router.get(
  "/students",
  authenticateToken,
  requirePermission("users.view"),
  (req, res) => {
    try {
      const db = getDb();
      const limit = Math.min(Math.max(parseInt(req.query.limit) || 50, 1), 500);
      const offset = Math.max(parseInt(req.query.offset) || 0, 0);
      const { sql, params } = studentWhere((req.query.q || "").trim());
      const total = db.prepare(`SELECT COUNT(*) AS c FROM users u WHERE ${sql}`).get(...params).c;
      const rows = db
        .prepare(`${STUDENT_SELECT} WHERE ${sql} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
      res.json({ success: true, total, limit, offset, students: rows });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.get(
  "/students.csv",
  authenticateToken,
  requirePermission("users.view"),
  (req, res) => {
    try {
      const db = getDb();
      const { sql, params } = studentWhere((req.query.q || "").trim());
      const rows = db.prepare(`${STUDENT_SELECT} WHERE ${sql} ORDER BY u.created_at DESC`).all(...params);
      const cols = [
        ["name", "姓名"],
        ["email", "電郵"],
        ["phone", "電話"],
        ["user_reference", "會員編號"],
        ["registered_at", "註冊日期"],
        ["email_verified", "已驗證電郵"],
        ["credits", "Credits"],
        ["points", "積分"],
        ["membership_type", "會籍"],
        ["birth_year", "出生年份"],
        ["gender", "性別"],
        ["emergency_name", "緊急聯絡人"],
        ["emergency_phone", "緊急聯絡人電話"],
        ["health_declared", "健康聲明已同意"],
        ["classes_booked", "預約數"],
        ["classes_attended", "已出席"],
        ["spend_hkd", "消費總額(HKD)"],
        ["last_visit", "最後到訪"],
      ];
      const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
      const csv =
        "\uFEFF" +
        cols.map(([, label]) => esc(label)).join(",") +
        "\n" +
        rows.map((r) => cols.map(([k]) => esc(r[k])).join(",")).join("\n");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader(
        "Content-Disposition",
        `attachment; filename="zenpass-students-${new Date().toISOString().slice(0, 10)}.csv"`,
      );
      res.send(csv);
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.get(
  "/launch-mode",
  authenticateToken,
  requirePermission("system.settings.write"),
  (req, res) => {
    try {
      const { getLaunchSettings } = require("../services/launch-mode");
      res.json({ success: true, ...getLaunchSettings() });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.post(
  "/launch-mode",
  authenticateToken,
  requirePermission("system.settings.write"),
  (req, res) => {
    try {
      const { getLaunchSettings, set } = require("../services/launch-mode");
      const b = req.body || {};
      if (b.registration_open !== undefined) {
        set("launch.registration_open", b.registration_open ? "1" : "0");
      }
      if (Array.isArray(b.allow_domains)) {
        set(
          "launch.allow_domains",
          b.allow_domains
            .map((d) => String(d).trim().toLowerCase().replace(/^@/, ""))
            .filter(Boolean)
            .join(","),
        );
      }
      if (b.notice !== undefined) set("launch.notice", String(b.notice).slice(0, 300));
      if (b.rotate_invite) {
        const crypto = require("crypto");
        set("launch.invite_code", "ZP-" + crypto.randomBytes(3).toString("hex").toUpperCase());
      }
      const s = getLaunchSettings();
      writeAudit(req, "LAUNCH_MODE_UPDATE", "platform", null, s,
        `上線開關：註冊${s.registration_open ? "全面開放" : "暫停（白名單／邀請碼）"}`);
      res.json({ success: true, ...s });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.get(
  "/user-lookup",
  authenticateToken,
  requirePermission("users.role.write"),
  (req, res) => {
    try {
      const q = String(req.query.q || "").trim();
      if (!q) return res.json({ success: true, users: [] });
      const db = getDb();
      const like = `%${q.toLowerCase()}%`;
      const users = db
        .prepare(
          `SELECT id, name, email, phone, role, COALESCE(is_active,1) AS active
           FROM users
           WHERE LOWER(email) LIKE ? OR LOWER(COALESCE(name,'')) LIKE ? OR COALESCE(phone,'') LIKE ?
           ORDER BY CASE WHEN LOWER(email) = ? THEN 0 ELSE 1 END, created_at DESC
           LIMIT 10`,
        )
        .all(like, like, like, q.toLowerCase());
      res.json({ success: true, users });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

router.get("/staff", authenticateToken, requirePermission("users.role.write"), (req, res) => {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id, email, name, phone, role, is_active, coach_verified, partner_id,
                created_at, last_visit, COALESCE(is_active,1) AS active
         FROM users
         WHERE role NOT IN ('user','guest')
         ORDER BY
           CASE role
             WHEN 'super_admin' THEN 0 WHEN 'platform_manager' THEN 1
             WHEN 'platform_staff' THEN 2 WHEN 'admin' THEN 3
             WHEN 'partner_owner' THEN 4 WHEN 'partner_admin' THEN 5
             WHEN 'partner_staff' THEN 6 ELSE 7 END,
           created_at ASC`,
      )
      .all();
    res.json({ success: true, staff: rows, roles: STAFF_ROLES });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== POST /api/admin/staff — 建立後台帳號 =====
router.post("/staff", authenticateToken, requirePermission("users.role.write"), (req, res) => {
  try {
    const { ROLE_HIERARCHY } = require("../middleware/auth");
    const db = getDb();
    const email = String((req.body || {}).email || "").trim().toLowerCase();
    const name = String((req.body || {}).name || "").trim();
    const role = String((req.body || {}).role || "");
    const phone = (req.body || {}).phone || null;

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "請輸入有效電郵" });
    }
    if (!name) return res.status(400).json({ success: false, error: "請輸入姓名" });
    if (!ROLE_HIERARCHY.hasOwnProperty(role) || role === "user" || role === "guest") {
      return res.status(400).json({ success: false, error: "無效角色" });
    }
    // 👑 主要管理員可以建立任何角色；其他人唔可以建立同等或更高權限
    if (req.user.role !== "super_admin" && ROLE_HIERARCHY[role] <= ROLE_HIERARCHY[req.user.role]) {
      return res
        .status(403)
        .json({ success: false, error: "唔可以建立同等或更高權限嘅帳號" });
    }
    const exists = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
    if (exists) return res.status(409).json({ success: false, error: "此電郵已被使用" });

    const tempPassword = genTempPassword();
    const id = uuidv4();
    const now = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (id, email, password_hash, name, phone, auth_provider, role,
                          email_verified, is_active, created_at, updated_at, token_version)
       VALUES (?, ?, ?, ?, ?, 'email', ?, 1, 1, ?, ?, 0)`,
    ).run(id, email, bcrypt.hashSync(tempPassword, 10), name, phone, role, now, now);

    writeAudit(req, "STAFF_CREATE", id, null, { email, name, role }, `建立後台帳號 ${email}（${role}）`);

    res.status(201).json({
      success: true,
      message: "✅ 帳號已建立，請將臨時密碼交予對方並要求首次登入後更改",
      staff: { id, email, name, role },
      temp_password: tempPassword,
    });
  } catch (err) {
    console.error("[ADMIN] staff create error:", err.message);
    res.status(500).json({ success: false, error: "建立帳號失敗" });
  }
});

// ===== POST /api/admin/staff/:id/password — 重設密碼 =====
router.post(
  "/staff/:id/password",
  authenticateToken,
  requirePermission("users.role.write"),
  (req, res) => {
    try {
      const { ROLE_HIERARCHY } = require("../middleware/auth");
      const db = getDb();
      const target = db.prepare("SELECT id, email, role FROM users WHERE id = ?").get(req.params.id);
      if (!target) return res.status(404).json({ success: false, error: "帳號不存在" });
      if (target.id !== req.user.id &&
          ROLE_HIERARCHY[target.role] <= ROLE_HIERARCHY[req.user.role]) {
        return res.status(403).json({ success: false, error: "唔可以重設同等或更高權限嘅帳號" });
      }

      const tempPassword = genTempPassword();
      db.prepare(
        "UPDATE users SET password_hash = ?, token_version = COALESCE(token_version,0)+1, updated_at = datetime('now') WHERE id = ?",
      ).run(bcrypt.hashSync(tempPassword, 10), target.id);

      writeAudit(req, "STAFF_PASSWORD_RESET", target.id, null, { email: target.email },
        `重設 ${target.email} 密碼（舊 session 已失效）`);

      res.json({ success: true, temp_password: tempPassword, message: "✅ 已重設，舊登入即刻失效" });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// ===== POST /api/admin/staff/:id/status — 停用／啟用 =====
router.post(
  "/staff/:id/status",
  authenticateToken,
  requirePermission("users.role.write"),
  (req, res) => {
    try {
      const { ROLE_HIERARCHY } = require("../middleware/auth");
      const db = getDb();
      const active = req.body && req.body.active ? 1 : 0;
      const target = db.prepare("SELECT id, email, role, COALESCE(is_active,1) AS is_active FROM users WHERE id = ?").get(req.params.id);
      if (!target) return res.status(404).json({ success: false, error: "帳號不存在" });
      if (target.id === req.user.id) {
        return res.status(400).json({ success: false, error: "唔可以停用自己" });
      }
      if (ROLE_HIERARCHY[target.role] <= ROLE_HIERARCHY[req.user.role]) {
        return res.status(403).json({ success: false, error: "唔可以停用同等或更高權限嘅帳號" });
      }
      if (target.role === "super_admin" && active === 0) {
        const others = db
          .prepare("SELECT COUNT(*) AS c FROM users WHERE role='super_admin' AND id<>? AND COALESCE(is_active,1)=1")
          .get(target.id).c;
        if (!others) return res.status(400).json({ success: false, error: "最少要保留一個啟用中嘅主要管理員" });
      }

      db.prepare(
        "UPDATE users SET is_active = ?, token_version = COALESCE(token_version,0)+1, updated_at = datetime('now') WHERE id = ?",
      ).run(active, target.id);

      writeAudit(req, active ? "STAFF_ENABLE" : "STAFF_DISABLE", target.id,
        { is_active: target.is_active }, { is_active: active },
        `${active ? "啟用" : "停用"}帳號 ${target.email}`);

      res.json({ success: true, message: active ? "✅ 已啟用" : "🚫 已停用（該用戶即刻被登出）" });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// ===== DELETE /api/admin/staff/:id — 刪除帳號（有金錢／審計紀錄則拒絕）=====
router.delete(
  "/staff/:id",
  authenticateToken,
  requirePermission("users.role.write"),
  (req, res) => {
    try {
      const { ROLE_HIERARCHY } = require("../middleware/auth");
      const db = getDb();
      const target = db.prepare("SELECT id, email, role FROM users WHERE id = ?").get(req.params.id);
      if (!target) return res.status(404).json({ success: false, error: "帳號不存在" });
      if (target.id === req.user.id) {
        return res.status(400).json({ success: false, error: "唔可以刪除自己" });
      }
      if (ROLE_HIERARCHY[target.role] <= ROLE_HIERARCHY[req.user.role]) {
        return res.status(403).json({ success: false, error: "唔可以刪除同等或更高權限嘅帳號" });
      }

      // 金錢／審計紀錄永久保存 → 有紀錄一律唔准硬刪，改用停用
      const checks = [
        ["bookings", "user_id"],
        ["wallet_transactions", "user_id"],
        ["coach_earnings", "coach_id"],
        ["coach_payouts", "coach_id"],
        ["ledger", "user_id"],
        ["audit_log", "user_id"],
      ];
      const blockers = [];
      for (const [tbl, col] of checks) {
        try {
          const c = db.prepare(`SELECT COUNT(*) AS c FROM ${tbl} WHERE ${col} = ?`).get(target.id).c;
          if (c > 0) blockers.push(`${tbl}(${c})`);
        } catch (e) {}
      }
      if (target.role === "super_admin") {
        const others = db
          .prepare("SELECT COUNT(*) AS c FROM users WHERE role='super_admin' AND id<>? AND COALESCE(is_active,1)=1")
          .get(target.id).c;
        if (!others) blockers.push("最後一個主要管理員");
      }
      if (blockers.length) {
        return res.status(409).json({
          success: false,
          code: "HAS_RECORDS",
          error: `此帳號有歷史紀錄（${blockers.join("、")}），為保留審計鏈唔可以刪除，請改用「停用」。`,
          blockers,
        });
      }

      writeAudit(req, "STAFF_DELETE", target.id, { email: target.email, role: target.role }, null,
        `刪除後台帳號 ${target.email}`);
      db.prepare("DELETE FROM users WHERE id = ?").run(target.id);
      res.json({ success: true, message: `🗑️ 已刪除 ${target.email}` });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

// ===== POST /api/admin/impersonate/:userId — 主要管理員「試用身份」=====
// 只限 users.role.write（即主要管理員）。簽發 30 分鐘 token，並限制唔可以進行金錢／權限操作。
router.post(
  "/impersonate/:userId",
  authenticateToken,
  requirePermission("users.role.write"),
  (req, res) => {
    try {
      const jwt = require("jsonwebtoken");
      const db = getDb();
      const target = db
        .prepare("SELECT id, email, name, role, partner_id, is_coach, membership_type, token_version FROM users WHERE id = ?")
        .get(req.params.userId);
      if (!target) return res.status(404).json({ success: false, error: "用戶不存在" });
      if (target.role !== "user" && target.role !== "guest" && target.role !== "coach" &&
          !String(target.role).startsWith("partner_")) {
        return res
          .status(403)
          .json({ success: false, error: "只可以預覽一般用戶／教練／商戶身份" });
      }

      const token = jwt.sign(
        {
          id: target.id,
          email: target.email,
          name: target.name,
          role: target.role || "user",
          partner_id: target.partner_id || null,
          is_coach: target.is_coach || 0,
          membership_type: target.membership_type || "none",
          tv: Number(target.token_version) || 0,
          imp: req.user.id,
        },
        process.env.JWT_SECRET,
        { expiresIn: "30m" },
      );

      writeAudit(req, "IMPERSONATE_START", target.id, null,
        { impersonated_email: target.email }, `預覽身份：${target.email}（30 分鐘）`);

      res.json({
        success: true,
        token,
        expires_in: 1800,
        user: { id: target.id, name: target.name, email: target.email, role: target.role },
        read_only_note: "預覽模式：唔可以出糧、改價、改角色、刪帳號",
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message });
    }
  },
);

module.exports = router;

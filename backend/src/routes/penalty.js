/**
 * ZenPass 禪流 - 缺席/罰款處理（ClassPass 模式）
 *
 * 規則：
 * ✅ 正常取消（> 12 小時前）→ 全退 Credits
 * 🟡 遲取消（2-12 小時前）→ 唔退 Credits（蝕該堂）
 * ❌ 遲取消（< 2 小時前）→ 阻住不可取消
 * ❌ No-show → 蝕該堂 Credits + 罰 2 Credits
 * 
 * 試玩 / 免 Credit 預約 → 戶口必須有足夠 Credits 先 book 得
 * 任何 booking 都需要用戶同意扣款規則
 */

const express = require("express");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../services/database");
const { authenticateToken, requireAdmin, requirePermission } = require("../middleware/auth");

// 只准本機 scheduler 或 admin 觸發全體缺席處理
function adminOrLocal(req, res, next) {
  const ip = String(req.ip || "").replace("::ffff:", "");
  if (ip === "127.0.0.1" || ip === "::1") return next();
  authenticateToken(req, res, () => requireAdmin(req, res, next));
}
const { sendNotification } = require("../services/notification");
const { trackBookingChange } = require("../services/audit");

const router = express.Router();

// ===== Helper: 讀取罰款設定 =====
function getPenaltyConfig() {
  const db = getDb();
  // 2026-11-17：單一來源 = platform_settings（後台 ⚙️ 系統參數可改）
  const settingsSvc = require("../services/settings-service");
  return {
    noShowPenalty: settingsSvc.num(db, "penalty.no_show_credits", 2),
    graceMinutes: settingsSvc.num(db, "penalty.grace_minutes", 30),
  };
}

// ===== Helper: 扣罰款 + 記錄 =====
function applyPenalty(userId, bookingId, penaltyCredits, reason, type = 'no_show') {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  try {
    // === Grace Period: 首次免罰 ===
    const prevPenalties = db.prepare(
      "SELECT COUNT(*) as c FROM penalty_logs WHERE user_id = ? AND status = 'applied'"
    ).get(userId);
    const isFirstOffense = prevPenalties ? prevPenalties.c === 0 : true;
    const graceEnabled = db.prepare(
      "SELECT value FROM pricing_config WHERE key = 'grace_period_enabled'"
    ).get();
    if (isFirstOffense && (graceEnabled?.value === '1' || !graceEnabled)) {
      // 首次違規：記錄但唔扣 Credits
      console.log(`[PENALTY] Grace period: user=${userId}, waived ${penaltyCredits}cr for ${type}`);
      const penaltyId = uuidv4();
      db.prepare(
        "INSERT INTO penalty_logs (id, booking_id, user_id, type, class_cost, penalty_credits, status, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, 'waived', ?, datetime('now'))"
      ).run(penaltyId, bookingId, userId, type, 0, penaltyCredits,
        `首次違規豁免：${reason}`);
      db.prepare(
        `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
         VALUES (?, 'penalty.waived', 'booking', ?, ?, ?, ?, datetime('now'))`
      ).run(
        uuidv4(), bookingId, userId,
        JSON.stringify({ penaltyCredits, reason, waived: true, type }),
        `首次違規豁免罰款：${reason}`,
      );

      return { waived: true, penaltyId };
    }

    const before = db.prepare("SELECT credits FROM users WHERE id = ?").get(userId);
    const actualDeduct = Math.min(penaltyCredits, Math.max(0, Number(before && before.credits) || 0));
    if (actualDeduct <= 0) {
      console.error(`[PENALTY] Cannot deduct: user=${userId}, credits=${penaltyCredits}`);

      return { waived: false, applied: false };
    }
    // 🧾 2026-10-19：罰款扣分寫入 credit ledger
    require("../services/credit-ledger").applyCredits(db, {
      userId,
      credits: -actualDeduct,
      type: "spend",
      source: "penalty",
      referenceId: bookingId,
      description: reason || "缺席／遲取消罰款",
    });
    const user = db.prepare("SELECT credits FROM users WHERE id = ?").get(userId);
    const newCredits = user ? user.credits : 0;
    const txId = uuidv4();
    db.prepare(`
      INSERT INTO transactions (id, user_id, type, amount, currency, payment_method, status, description, created_at)
      VALUES (?, ?, 'penalty', ?, 'HKD', 'credits', 'completed', ?, datetime('now'))
    `).run(txId, userId, -actualDeduct, reason);

    // === 50/50 分拆：罰款收入 50%→平台, 50%→教練 ===
    try {
      const booking = db.prepare(
        "SELECT b.class_id, cs.id as schedule_id FROM bookings b JOIN class_schedules cs ON b.schedule_id = cs.id WHERE b.id = ?"
      ).get(bookingId);
      if (booking) {
        const coach = db.prepare(
          "SELECT c.user_id FROM classes cl JOIN coaches c ON cl.coach_id = c.id WHERE cl.id = ?"
        ).get(booking.class_id);
        if (coach) {
          const penaltyHalf = Math.floor(actualDeduct / 2);
          if (penaltyHalf > 0) {
            // 給教練 50%
            require("../services/credit-ledger").applyCredits(db, {
              userId: coach.user_id,
              credits: penaltyHalf,
              type: "earn",
              source: "penalty_split",
              referenceId: bookingId,
              description: `罰款分拆 50%：${reason}`,
            });
            db.prepare(
              "INSERT INTO coach_earnings (id, coach_id, amount, type, source, description, created_at) VALUES (?, ?, ?, 'penalty_split', 'penalty', ?, datetime('now'))"
            ).run(uuidv4(), coach.user_id, penaltyHalf,
              `罰款分拆 50%：${reason}`);
            console.log(`[PENALTY] Split ${penaltyHalf}cr to coach ${coach.user_id}`);
          }
        }
      }
    } catch(splitErr) {
      console.error('[PENALTY] Split error:', splitErr.message);
    }

    // 記錄到 penalty_logs
    try {
      const bc = db.prepare("SELECT credits_cost FROM bookings b JOIN classes c ON b.class_id = c.id WHERE b.id = ?").get(bookingId);
      db.prepare(
        'INSERT INTO penalty_logs (id, booking_id, user_id, type, class_cost, penalty_credits, status, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, \'applied\', ?, datetime(\'now\'))'
      ).run(uuidv4(), bookingId, userId, type, bc?.credits_cost || 0, penaltyCredits, reason);
    } catch(e) { console.error('[PENALTY] log error:', e.message); }
    db.prepare(`
      INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, new_values, description, created_at)
      VALUES (?, ?, 'booking', ?, ?, ?, ?, datetime('now'))
    `).run(
      uuidv4(), 'penalty.apply', bookingId, userId,
      JSON.stringify({ penaltyCredits, reason, newCredits, bookingId }),
      `扣罰 ${penaltyCredits} credits：${reason}`,
    );

    return { waived: false, applied: true, penaltyCredits };
  } catch (err) {
    console.error("[PENALTY] applyPenalty error:", err);

    return false;
  }
}

// ===== 1. POST /api/penalty/process-no-shows — 自動處理缺席 =====
// 🔒 單飛互斥鎖：crontab（每 15 分鐘）同 zenpass-scheduler（每 5 分鐘）會同時打呢個 API，
//    之前兩個請求同一秒入嚟，同一個 better-sqlite3 連線被重入 →「This database connection is busy executing a query」。
let __noShowInFlight = false;

router.post("/process-no-shows", adminOrLocal, (req, res) => {
  if (__noShowInFlight) {
    return res.json({ success: true, skipped: true, processed: 0, reason: "another run in progress" });
  }
  __noShowInFlight = true;
  try {
    const config = getPenaltyConfig();
    const db = getDb();
    try { db.pragma("foreign_keys = ON"); } catch (e) { /* busy：另一個查詢進行中，外鍵已喺連線層開咗 */ }

    const cutoffTime = new Date(Date.now() - config.graceMinutes * 60 * 1000).toISOString();

    const expiredBookings = db
      .prepare(`
        SELECT b.id, b.user_id, b.schedule_id, b.class_id, b.payment_type, b.group_size,
               cs.start_time, cs.end_time,
               c.title as class_title, c.credits_cost
        FROM bookings b
        JOIN class_schedules cs ON b.schedule_id = cs.id
        JOIN classes c ON b.class_id = c.id
        WHERE b.status = 'confirmed'
          AND cs.end_time < ?
        ORDER BY cs.start_time
      `).all(cutoffTime);

    if (expiredBookings.length === 0) {
      return res.json({ processed: 0, message: "冇需要處理嘅缺席" });
    }

    const processed = [];
    const notifyQueue = [];

    // ⚠️ 純同步 transaction：入面絕對唔可以有 await／async callback
    const runAll = db.transaction((rows) => {
      for (const booking of rows) {
        const current = db.prepare("SELECT status FROM bookings WHERE id = ?").get(booking.id);
        if (!current || current.status !== "confirmed") continue;

        db.prepare("UPDATE bookings SET status = 'no_show' WHERE id = ?").run(booking.id);

        const noShowSeats = Math.max(1, Number(booking.group_size) || 1);
        db.prepare("UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?")
          .run(noShowSeats, booking.schedule_id);

        const classCost = booking.credits_cost || 12;
        const penaltyTotal = config.noShowPenalty;

        const penaltyResult = applyPenalty(
          booking.user_id,
          booking.id,
          penaltyTotal,
          `缺席罰款附加費：${booking.class_title}（${booking.start_time}）— 已蝕 ${classCost} Credits + 罰 ${penaltyTotal} Credits`,
          'no_show'
        );

        if (penaltyResult && (penaltyResult.applied || penaltyResult.waived)) {
          const isWaived = penaltyResult.waived;
          const notifyMsg = isWaived
            ? `「${booking.class_title}」你已缺席。由於係首次違規，今次豁免罰款。下次缺席會扣 ${penaltyTotal} Credits。`
            : `「${booking.class_title}」你已缺席。該次預約嘅 ${classCost} Credits 已扣除，另加 ${penaltyTotal} Credits 缺席罰款。`;

          // 通知唔喺 transaction 內發，收集後喺 commit 之後逐個發
          notifyQueue.push({
            userId: booking.user_id,
            type: isWaived ? "no_show_waived" : "no_show_penalty",
            data: { booking_id: booking.id, class_cost: classCost, penalty: isWaived ? 0 : penaltyTotal, message: notifyMsg },
          });

          try {
            trackBookingChange(booking.id, "system", "confirmed", isWaived ? 'no_show_waived' : 'no_show', req);
          } catch (e) {}

          console.log(`[PENALTY] No-show: user=${booking.user_id} booking=${booking.id} cost=${classCost} penalty=${isWaived ? 'WAIVED' : penaltyTotal}`);
        }

        processed.push({
          booking_id: booking.id,
          user_id: booking.user_id,
          class_title: booking.class_title,
          class_cost: classCost,
          penalty_deducted: penaltyTotal,
        });
      }
    });

    runAll(expiredBookings);

    // DB 已 commit：通知改為獨立 try/catch，失敗絕不影響回傳
    for (const n of notifyQueue) {
      try {
        sendNotification(n.type, { recipient: n.userId, data: n.data });
      } catch (notifyErr) {
        console.error("[PENALTY] notify error:", notifyErr.message);
      }
    }

    res.json({
      processed: processed.length,
      details: processed,
      penalty_credits_per_occurrence: config.noShowPenalty,
      grace_minutes: config.graceMinutes,
    });
  } catch (err) {
    console.error("[PENALTY] process-no-shows error:", err);
    res.status(500).json({ success: false, error: "處理缺席失敗", details: err.message });
  } finally {
    __noShowInFlight = false;
  }
});

// ===== 2. POST /api/penalty/settings — 更新罰款設定（Admin only）=====
// 🔒 2026-10-24：罰則影響金錢 → finance.penalty.write（admin 客服級唔可以改罰款）
router.post("/settings", authenticateToken, requirePermission("finance.penalty.write"), (req, res) => {
  try {
    const { no_show_penalty_credits, no_show_grace_minutes } = req.body;
    const db = getDb();
    const settingsSvc = require("../services/settings-service");
    const updates = {};
    if (no_show_penalty_credits !== undefined) updates["penalty.no_show_credits"] = no_show_penalty_credits;
    if (no_show_grace_minutes !== undefined) updates["penalty.grace_minutes"] = no_show_grace_minutes;
    if (Object.keys(updates).length) settingsSvc.setMany(db, updates, { actorId: req.user.id });

    res.json({ message: "罰款設定已更新", settings: getPenaltyConfig() });
  } catch (err) {
    console.error("[PENALTY] settings error:", err);
    res.status(500).json({ success: false, error: "更新設定失敗" });
  }
});

// ===== 3. GET /api/penalty/settings — 讀取罰款設定 =====
router.get("/settings", (req, res) => {
  res.json(getPenaltyConfig());
});

// ===== 4. GET /api/penalty/stats — 罰款統計（Admin only）=====
router.get("/stats", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const user = db.prepare("SELECT role FROM users WHERE id = ?").get(req.user.id);
    if (!user || !["admin", "super_admin"].includes(user.role)) {

      return res.status(403).json({ success: false, error: "只限管理員" });
    }

    const stats = db.prepare(`
      SELECT
        COUNT(*) as total_no_shows,
        COUNT(DISTINCT user_id) as unique_users,
        (SELECT COUNT(*) FROM bookings WHERE status = 'no_show' AND created_at >= datetime('now', '-30 days')) as last_30_days,
        (SELECT COUNT(*) FROM bookings WHERE status = 'no_show' AND created_at >= datetime('now', '-7 days')) as last_7_days
      FROM bookings WHERE status = 'no_show'
    `).get();

    const topNoShowUsers = db.prepare(`
      SELECT u.id, u.name, u.email, COUNT(*) as no_show_count
      FROM bookings b JOIN users u ON b.user_id = u.id
      WHERE b.status = 'no_show'
      GROUP BY b.user_id ORDER BY no_show_count DESC LIMIT 10
    `).all();

    // 最近 30 日取消統計
    const recentCancels = db.prepare(`
      SELECT COUNT(*) as cancelled_2_12hr FROM bookings
      WHERE status = 'cancelled'
        AND created_at >= datetime('now', '-30 days')
    `).get();

    const penalty = getPenaltyConfig();

    res.json({
      stats: {
        total_no_shows: stats.total_no_shows,
        unique_users: stats.unique_users,
        last_30_days: stats.last_30_days,
        last_7_days: stats.last_7_days,
        estimated_penalty_credits: stats.total_no_shows * penalty.noShowPenalty,
      },
      top_users: topNoShowUsers,
      last_30_days_cancellations: recentCancels?.cancelled_2_12hr || 0,
      penalty_config: penalty,
    });
  } catch (err) {
    console.error("[PENALTY] stats error:", err);
    res.status(500).json({ success: false, error: "讀取統計失敗" });
  }
});

// ===== 5. POST /api/penalty/late-cancel/:bookingId — 遲取消（2-12hr，罰款 = 蝕該堂 Credits）=====
router.post("/late-cancel/:bookingId", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    db.pragma("foreign_keys = ON");

    const booking = db.prepare(`
      SELECT b.*, cs.start_time, c.title as class_title, c.credits_cost
      FROM bookings b
      JOIN class_schedules cs ON b.schedule_id = cs.id
      JOIN classes c ON b.class_id = c.id
      WHERE b.id = ? AND b.user_id = ? AND b.status = 'confirmed'
    `).get(req.params.bookingId, req.user.id);

    if (!booking) {

      return res.status(404).json({ success: false, error: "預約不存在或已取消" });
    }

    const now = new Date();
    const classTime = new Date(booking.start_time);
    const hoursUntilClass = (classTime - now) / (1000 * 60 * 60);

    // < 2 小時 → 阻住
    if (hoursUntilClass < 2) {

      return res.status(400).json({ success: false, error: "開課前 2 小時內無法取消預約" });
    }

    // 2-12 小時：蝕該堂 Credits（不另扣罰款），因為 credits 已於 booking 時扣咗
    // 唔退 = 蝕咗
    const classCost = booking.credits_cost || 12;

    // 1. 取消 booking（唔退 credits）
    db.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(booking.id);

    // 2. 釋放名額
    const lateSeats = Math.max(1, Number(booking.group_size) || 1);
    db.prepare("UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?")
      .run(lateSeats, booking.schedule_id);

    // 3. 檢查候補名單
    try {
      const { autoNotifyOnCancel } = require("./waitlist");
      autoNotifyOnCancel(booking.schedule_id, Math.max(1, Number(booking.group_size) || 1));
    } catch (e) {}

    // 4. Audit
    try {
      trackBookingChange(booking.id, req.user.id, "confirmed", "cancelled", req);
    } catch (e) {}

    // 5. 通知
    try {
      sendNotification(req.user.id, "late_cancel_penalty", "⚠️ 遲取消通知",
        `「${booking.class_title}」已取消。由於取消時間距離開課不足 12 小時，已使用的 ${classCost} Credits 將唔會退還（等同遲取消罰款）。`,
        { booking_id: booking.id, class_cost: classCost }
      );
    } catch (e) {}

    res.json({
      message: `已取消預約。由於距離開課不足 12 小時，${classCost} Credits 唔會退還。`,
      class_cost_forfeited: classCost,
    });
  } catch (err) {
    console.error("[PENALTY] late-cancel error:", err);
    res.status(500).json({ success: false, error: "遲取消失敗" });
  }
});

// ===== 6. POST /api/penalty/process-specific/:bookingId — 手動標記 no-show（Admin/Coach）=====
router.post("/process-specific/:bookingId", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const user = db.prepare("SELECT role, is_coach FROM users WHERE id = ?").get(req.user.id);
    if (!user || (!["admin", "super_admin"].includes(user.role) && !user.is_coach)) {

      return res.status(403).json({ success: false, error: "只限管理員/教練" });
    }

    const booking = db.prepare(
      "SELECT b.*, c.title, c.credits_cost, c.coach_id FROM bookings b JOIN classes c ON b.class_id = c.id WHERE b.id = ? AND b.status = 'confirmed'"
    ).get(req.params.bookingId);

    if (!booking) {

      return res.status(404).json({ success: false, error: "預約不存在或已處理" });
    }

    // 教練只可以標記自己班嘅學生（唔可以罰其他教練嘅學生）
    if (!["admin", "super_admin"].includes(user.role) && booking.coach_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "只可以處理自己課程嘅學生" });
    }

    const config = getPenaltyConfig();
    const classCost = booking.credits_cost || 12;

    db.prepare("UPDATE bookings SET status = 'no_show' WHERE id = ?").run(booking.id);
    const adminNoShowSeats = Math.max(1, Number(booking.group_size) || 1);
    db.prepare("UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?")
      .run(adminNoShowSeats, booking.schedule_id);

    applyPenalty(booking.user_id, booking.id, config.noShowPenalty,
      `缺席罰款附加費（管理員手動）：${booking.title}`);

    try {
      sendNotification(booking.user_id, "no_show_penalty", "⚠️ 缺席罰款通知",
        `「${booking.title}」你已被標記為缺席。已使用的 ${classCost} Credits + ${config.noShowPenalty} Credits 罰款。`,
        { booking_id: booking.id, penalty: config.noShowPenalty }
      );
    } catch (e) {}

    try {
      trackBookingChange(booking.id, req.user.id, "confirmed", "no_show", req);
    } catch (e) {}

    res.json({
      message: `已標記缺席。蝕 ${classCost} Credits + 罰 ${config.noShowPenalty} Credits`,
      class_cost_forfeited: classCost,
      penalty_deducted: config.noShowPenalty,
    });
  } catch (err) {
    console.error("[PENALTY] process-specific error:", err);
    res.status(500).json({ success: false, error: "標記缺席失敗" });
  }
});

module.exports = router;

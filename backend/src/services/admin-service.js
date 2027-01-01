/**
 * ZenPass 禪流 — 管理員服務層
 * 從 routes/admin.js 抽出嘅所有 Business Logic
 */

const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./database");
const { ensureCols: ensureClaimCols } = require("./payment-claim");
const { sendNotification, sendTelegramAlert } = require("./notification");
const {
  audit,
  trackAdminAction,
  trackBookingChange,
  trackPaymentChange,
  queryAudit,
} = require("./audit");
const { writeBlock } = require("./blockchain-audit");

// ==================== Payment Management ====================

/** bookings.payment_reported_at 係 2026-10-26 新增，舊 DB 可能未有 */
function hasReportedCol(db) {
  try {
    return !!db
      .prepare("PRAGMA table_info('bookings')")
      .all()
      .find((c) => c.name === "payment_reported_at");
  } catch (e) {
    return false;
  }
}

function listPendingPayments() {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  try { ensureClaimCols(db); } catch (e) {}
  try { require("./hold-control").ensureHoldCols(db); } catch (e) {}

  const pending = db
    .prepare(
      `SELECT b.id as booking_id, b.booking_reference, b.user_id,
              u.user_reference, b.amount,
              b.fps_reference, b.payme_reference, b.receipt_image,
              COALESCE(b.payment_claimed,0) AS payment_claimed, b.payment_claimed_at,
              b.hold_until,
              ${hasReportedCol(db) ? "b.payment_reported_at" : "NULL as payment_reported_at"},
              COALESCE(b.payment_method,
                CASE WHEN b.fps_reference IS NOT NULL THEN 'fps'
                     WHEN b.payme_reference IS NOT NULL THEN 'payme'
                     ELSE 'unknown' END
              ) as payment_method,
              b.class_id, b.created_at as booked_at,
              u.name as user_name, u.email as user_email, u.phone as user_phone,
              c.title as class_title, c.category, cs.start_time, cs.end_time
       FROM bookings b
       JOIN users u ON b.user_id = u.id
       JOIN classes c ON b.class_id = c.id
       LEFT JOIN class_schedules cs ON b.schedule_id = cs.id
       WHERE b.status = 'pending_payment'
         AND (b.fps_reference IS NOT NULL OR b.payme_reference IS NOT NULL OR COALESCE(b.payment_claimed,0) = 1)
         AND b.payment_status = 'pending'
       ORDER BY b.created_at ASC`
    )
    .all();

  return { pending_payments: pending };
}

function approvePayment(bookingId, adminId, req) {
  if (!bookingId) {
    return { status: 400, body: { success: false, error: "缺少預約 ID" } };
  }

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const booking = db
    .prepare("SELECT * FROM bookings WHERE id = ? AND status = ?")
    .get(bookingId, "pending_payment");
  if (!booking) {
    return { status: 404, body: { success: false, error: "預約不存在或已處理" } };
  }

  db.prepare("UPDATE bookings SET status = 'confirmed', payment_status = 'paid' WHERE id = ?")
    .run(bookingId);
  try { require("./term-booking-link").safeLinkBooking(db, bookingId); } catch (e) {}

  // Auto coach earnings
  try {
    const { syncCoachEarningsForSchedule } = require("../routes/coach-earnings");
    syncCoachEarningsForSchedule(booking.schedule_id);
  } catch (e) {
    console.error("auto coach earnings:", e.message);
  }

  db.prepare(
    `UPDATE transactions SET status = 'completed', description = '管理員已確認付款'
     WHERE (fps_reference = ? OR payme_reference = ?) AND status = 'pending'`
  ).run(booking.fps_reference, booking.payme_reference);

  // Notification
  const classTitleNotif = db.prepare("SELECT title FROM classes WHERE id = ?").get(booking.class_id);
  try {
    sendNotification("payment.approved", {
      recipient: booking.user_id,
      data: { amount: booking.amount, class_title: classTitleNotif?.title || "—" },
    });
  } catch (notifErr) { console.error("⚠️ 發送通知失敗:", notifErr.message); }

  const userName = db.prepare("SELECT name, email, phone, lead_source FROM users WHERE id = ?").get(booking.user_id);
  // ⚡ 訪客冇登入介面 → 通知 admin 用 WhatsApp 通知客人（閉環）
  try {
    if (userName && userName.lead_source === "guest_checkout") {
      require("./admin-alerts").notifyAdmins("guest.payment_result", {
        message: `✅ 訪客付款已確認，請 WhatsApp 通知客人\n姓名：${userName.name}\n電話：${userName.phone}\n課程：${classTitleNotif?.title || "—"}\n金額：HK$${booking.amount || 0}`,
      });
    }
  } catch (e) {}
  setTimeout(() => {
    sendTelegramAlert(
      `✅ <b>管理員已確認付款</b>\n👤 用戶：${userName?.name || userName?.email || booking.user_id}\n💰 金額：HK$${booking.amount || 0}\n💳 方式：${booking.fps_reference ? "FPS" : "PayMe"}\n📚 課程：${classTitleNotif?.title || "—"}\n🆔 Booking：${bookingId}\n⏰ ${new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" })}`
    );
  }, 0);

  // Accounting (double-entry, idempotent)
  try {
    const { postBookingLedger } = require("./accounting");
    postBookingLedger(
      bookingId,
      booking.user_id,
      booking.amount || 0,
      booking.fps_reference ? "fps" : "payme",
      booking.platform_commission_rate,
    );
  } catch (acctErr) {
    console.error("⚠️ Accounting entry failed:", acctErr.message);
    try {
      audit({
        actionType: "ledger_write_failed",
        entityType: "booking",
        entityId: bookingId,
        userId: booking.user_id,
        description: `Ledger 寫入失敗 (admin approve): ${acctErr.message}`,
      });
    } catch (_e) {}
    try {
      sendTelegramAlert(
        `⚠️ <b>Ledger 寫入失敗</b>\n🆔 Booking：${bookingId}\n⚠️ 錯誤：${acctErr.message}`,
      );
    } catch (_e) {}
  }

  // Audit — 狀態轉換逐條記（booking.confirmed / payment.paid），確保資金鏈可追溯
  try {
    trackBookingChange(bookingId, adminId, "pending_payment", "confirmed", req);
    trackPaymentChange(
      bookingId,
      adminId,
      "pending",
      "paid",
      booking.amount,
      booking.fps_reference ? "fps" : "payme",
      req,
    );
  } catch (auditErr) {
    console.error("⚠️ Audit record failed (status):", auditErr.message);
  }

  // Audit
  try { trackAdminAction(adminId, "approve_payment", { booking_id: bookingId, amount: booking?.amount }, req); }
  catch (auditErr) { console.error("⚠️ Audit record failed:", auditErr.message); }

  // Blockchain
  try {
    writeBlock({
      entityType: "admin_action", entityId: bookingId,
      data: { admin_user: adminId, action: "approve_payment", target_type: "booking", target_id: bookingId, details: { amount: booking?.amount, payment_method: booking?.fps_reference ? "fps" : "payme" } },
    });
  } catch (bcErr) { console.error("⚠️ Blockchain write failed (admin approve):", bcErr.message); }

  return { status: 200, body: { message: "✅ 付款已確認，預約已生效", booking_id: bookingId } };
}

function rejectPayment(bookingId, reason, adminId, req) {
  if (!bookingId) {
    return { status: 400, body: { success: false, error: "缺少預約 ID" } };
  }

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const booking = db.prepare("SELECT * FROM bookings WHERE id = ? AND status = ?")
    .get(bookingId, "pending_payment");
  if (!booking) {
    return { status: 404, body: { success: false, error: "預約不存在或已處理" } };
  }

  // 拒絕付款 = 從來冇收到錢，唔應該標「已退款」（學員會以為退咗錢）
  db.prepare("UPDATE bookings SET status = 'cancelled', payment_status = 'cancelled' WHERE id = ?")
    .run(bookingId);
  // 三人同行／同行票佔多個位：拒絕付款要釋放實際座位數，唔可以固定 -1
  const rejSeats = Math.max(1, Number(booking.group_size) || 1);
  db.prepare("UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?")
    .run(rejSeats, booking.schedule_id);
  db.prepare("UPDATE transactions SET status = 'failed', description = ? WHERE (fps_reference = ? OR payme_reference = ?) AND status = 'pending'")
    .run(reason || "管理員拒絕付款", booking.fps_reference, booking.payme_reference);

  const classTitleNotifRej = db.prepare("SELECT title FROM classes WHERE id = ?").get(booking.class_id);
  try {
    sendNotification("payment.rejected", {
      recipient: booking.user_id,
      data: { amount: booking.amount, class_title: classTitleNotifRej?.title || "—", reason: reason || "請聯絡管理員查詢" },
    });
  } catch (notifErr) { console.error("⚠️ 發送通知失敗:", notifErr.message); }

  const userNameRej = db.prepare("SELECT name, email, phone, lead_source FROM users WHERE id = ?").get(booking.user_id);
  try {
    if (userNameRej && userNameRej.lead_source === "guest_checkout") {
      require("./admin-alerts").notifyAdmins("guest.payment_result", {
        message: `❌ 訪客付款被拒，請 WhatsApp 通知客人\n姓名：${userNameRej.name}\n電話：${userNameRej.phone}\n課程：${classTitleNotifRej?.title || "—"}\n原因：${reason || "無提供原因"}`,
      });
    }
  } catch (e) {}
  setTimeout(() => {
    sendTelegramAlert(
      `❌ <b>管理員已拒絕付款</b>\n👤 用戶：${userNameRej?.name || userNameRej?.email || booking.user_id}\n💰 金額：HK$${booking.amount || 0}\n💳 方式：${booking.fps_reference ? "FPS" : "PayMe"}\n📚 課程：${classTitleNotifRej?.title || "—"}\n📝 原因：${reason || "無提供原因"}\n🆔 Booking：${bookingId}\n⏰ ${new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" })}`
    );
  }, 0);

  try { trackAdminAction(adminId, "reject_payment", { booking_id: bookingId, reason: reason || "無原因" }, req); }
  catch (auditErr) { console.error("⚠️ Audit record failed:", auditErr.message); }

  try {
    writeBlock({
      entityType: "admin_action", entityId: bookingId,
      data: { admin_user: adminId, action: "reject_payment", target_type: "booking", target_id: bookingId, details: { reason: reason || "無原因" } },
    });
  } catch (bcErr) { console.error("⚠️ Blockchain write failed (admin reject):", bcErr.message); }

  return { status: 200, body: { message: "❌ 付款已拒絕，預約已取消", booking_id: bookingId } };
}

// ==================== Stats / Dashboard ====================

function getDashboardStats() {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const stats = {
    total_users: db.prepare("SELECT COUNT(*) as count FROM users").get().count,
    total_bookings: db.prepare("SELECT COUNT(*) as count FROM bookings").get().count,
    confirmed_bookings: db.prepare("SELECT COUNT(*) as count FROM bookings WHERE status = 'confirmed'").get().count,
    pending_payments: db.prepare("SELECT COUNT(*) as count FROM bookings WHERE status = 'pending_payment' AND (fps_reference IS NOT NULL OR payme_reference IS NOT NULL)").get().count,
    total_classes: db.prepare("SELECT COUNT(*) as count FROM classes WHERE status = 'active'").get().count,
    // 2026-10-24：只計仍然有效嘅預約（取消／缺席唔算收入）
    // 💵 現場現金 walk-in 由教練直接收取，唔入平台資金流 → 唔計平台收入
    total_revenue: db
      .prepare(
        `SELECT COALESCE(SUM(amount), 0) as total FROM bookings
          WHERE payment_status = 'paid' AND status IN ('confirmed','attended')
            ${db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name).includes("is_walkin") && db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name).includes("payment_method")
              ? "AND NOT (COALESCE(is_walkin,0)=1 AND COALESCE(payment_method,'')='walkin_cash')"
              : ""}`,
      )
      .get().total +
      // 💰 取消保留費用（按政策）全數歸平台
      (function () {
        try {
          const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
          if (!cols.includes("cancellation_fee")) return 0;
          return Number(
            db.prepare("SELECT COALESCE(SUM(cancellation_fee),0) t FROM bookings WHERE status='cancelled'").get().t || 0,
          );
        } catch (e) {
          return 0;
        }
      })(),
    recent_bookings: (function () {
      var data = [];
      for (var i = 6; i >= 0; i--) {
        var day = new Date();
        day.setDate(day.getDate() - i);
        var ds = day.toISOString().split("T")[0];
        var count = db.prepare("SELECT COUNT(*) as c FROM bookings WHERE date(created_at) = ?").get(ds).c;
        data.push(count);
      }
      return data;
    })(),
  };

  return { stats };
}

function getRevenueDashboard() {
  const db = getDb();

  const activeSubscribers = db.prepare(
    "SELECT COUNT(DISTINCT user_id) as count FROM memberships WHERE status = 'active'"
  ).get().count;

  const totalBookingRevenue = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) as total FROM booking_payments WHERE status = 'completed'"
  ).get().total;

  const membershipRevenue = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE type = 'membership' AND status = 'completed'"
  ).get().total;

  const topupRevenue = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE type = 'credits_topup' AND status = 'completed'"
  ).get().total;

  const corporateRevenue = db.prepare(
    "SELECT COALESCE(SUM(amount), 0) as total FROM transactions WHERE type = 'single_booking' AND status = 'completed' AND description LIKE '%corporate%'"
  ).get().total;

  // 🧮 單一來源：services/revenue-metrics（班堂實付 + 其他收入 − 退款）
  //    以前用 transactions + booking_payments 相加，會漏現場現金、亦可能同單次預約重複。
  const _rev = require("./revenue-metrics").revenueFor(db, "1=1");
  const totalRevenue = _rev.total;
  const totalUsers = db.prepare("SELECT COUNT(*) as count FROM users").get().count;
  const avgRevenuePerUser = totalUsers > 0 ? Math.round((totalRevenue / totalUsers) * 100) / 100 : 0;

  const monthlyRevenue = db.prepare(
    `SELECT strftime('%Y-%m', created_at) as month,
            SUM(CASE WHEN type = 'membership' THEN amount ELSE 0 END) as subscription,
            SUM(CASE WHEN type = 'credits_topup' THEN amount ELSE 0 END) as topup,
            SUM(CASE WHEN type = 'single_booking' AND description LIKE '%corporate%' THEN amount ELSE 0 END) as corporate,
            SUM(amount) as total
     FROM transactions WHERE status = 'completed' AND created_at >= datetime('now', '-12 months')
     GROUP BY strftime('%Y-%m', created_at) ORDER BY month`
  ).all();

  const rev = _rev;
  const totalForPct = rev.total || 1;
  const revenueBreakdown = [
    { source: "booking", label: "班堂預約", amount: rev.class_revenue, percentage: Math.round((rev.class_revenue / totalForPct) * 100 * 100) / 100 },
    { source: "membership", label: "會籍", amount: membershipRevenue, percentage: Math.round((membershipRevenue / totalForPct) * 100 * 100) / 100 },
    { source: "topup", label: "增值", amount: topupRevenue, percentage: Math.round((topupRevenue / totalForPct) * 100 * 100) / 100 },
    { source: "corporate", label: "企業", amount: corporateRevenue, percentage: Math.round((corporateRevenue / totalForPct) * 100 * 100) / 100 },
    { source: "refund", label: "退款", amount: -rev.refunds, percentage: Math.round((-rev.refunds / totalForPct) * 100 * 100) / 100 },
  ];

  const recentTransactions = db.prepare(
    `SELECT t.id, t.user_id, u.name as user_name, u.email as user_email,
            t.type, t.amount, t.payment_method, t.status, t.description, t.created_at
     FROM transactions t JOIN users u ON t.user_id = u.id
     WHERE t.status = 'completed' ORDER BY t.created_at DESC LIMIT 20`
  ).all();

  const mrr = db.prepare(
    "SELECT COALESCE(SUM(price_hkd), 0) as total FROM memberships WHERE status = 'active' AND start_date <= datetime('now') AND end_date >= datetime('now')"
  ).get().total;

  return { mrr, totalRevenue, activeSubscribers, avgRevenuePerUser, monthlyRevenue, revenueBreakdown, recentTransactions };
}

// ==================== Booking Management ====================

function listAllBookings(query) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const { status, page = 1, limit = 50, real } = query;
  let whereConditions = ["1=1"];
  let params = [];

  if (status) {
    whereConditions.push("b.status = ?");
    params.push(status);
  }
  // real=1：只計真實班（剔除示範班），同「📈 流量與真實營運」KPI 定義一致
  if (String(real) === "1") {
    whereConditions.push("COALESCE(c.is_demo,0) = 0");
  }

  const offset = (parseInt(page) - 1) * parseInt(limit);
  const whereClause = whereConditions.join(" AND ");

  const bookings = db
    .prepare(
      `SELECT b.id, b.user_id, b.amount, b.payment_type, b.payment_status, b.status,
              b.booking_reference, b.fps_reference, b.payme_reference, b.stripe_payment_intent_id,
              b.created_at, u.name as user_name, u.email as user_email, u.user_reference,
              u.phone as user_phone, u.lead_source,
              c.title as class_title, c.category, cs.start_time, cs.end_time
       FROM bookings b
       JOIN users u ON b.user_id = u.id
       JOIN classes c ON b.class_id = c.id
       LEFT JOIN class_schedules cs ON b.schedule_id = cs.id
       WHERE ${whereClause}
       ORDER BY b.created_at DESC
       LIMIT ? OFFSET ?`
    )
    .all(...params, parseInt(limit), offset);

  const total = db
    .prepare(`SELECT COUNT(*) as count FROM bookings b JOIN classes c ON b.class_id = c.id WHERE ${whereClause}`)
    .get(...params).count;

  return { bookings, total, page: parseInt(page), limit: parseInt(limit) };
}

// ==================== User Management ====================

// 示範／測試／自動建立帳號（同 admin-analytics KPI 用同一套定義）
const NOT_REAL_EMAIL = `email NOT LIKE '%demo%' AND email NOT LIKE '%prodtest%' AND email NOT LIKE '%guest%'
  AND email NOT LIKE '%e2e%' AND email NOT LIKE '%test%' AND email NOT LIKE '%sandbox%'
  AND email NOT LIKE '%walkin%' AND email NOT LIKE '%walk.%'`;

function listAllUsers(opts) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  const realOnly = !!(opts && (opts.realOnly === true || String(opts.realOnly) === "1"));
  const role = String((opts && opts.role) || "").trim();
  const conds = [];
  if (realOnly) conds.push(NOT_REAL_EMAIL);
  if (/^[a-z_]{3,20}$/.test(role)) conds.push("role = '" + role + "'");

  const users = db
    .prepare(
      `SELECT id, user_reference, email, name, phone, credits, membership_type,
              is_coach, coach_verified, lead_source, created_at
       FROM users
       ${conds.length ? "WHERE " + conds.join(" AND ") : ""}
       ORDER BY created_at DESC`
    )
    .all();

  return { users, total: users.length, real_only: realOnly, role: role || null };
}

function getUserDetail(userId) {
  const db = getDb();
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);
  if (!user) return { status: 404, body: { success: false, error: "用戶不存在" } };

  const bookings = db
    .prepare(
      `SELECT b.*, c.title as class_title, cs.start_time, cs.end_time
       FROM bookings b JOIN classes c ON c.id = b.class_id
       LEFT JOIN class_schedules cs ON cs.id = b.schedule_id
       WHERE b.user_id = ? ORDER BY b.created_at DESC`
    )
    .all(userId);

  const transactions = db
    .prepare("SELECT * FROM transactions WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId);

  const membership = db
    .prepare("SELECT * FROM memberships WHERE user_id = ? ORDER BY created_at DESC")
    .all(userId);

  // 唔好將密碼 hash／驗證 token 傳去前端
  const {
    password_hash,
    verification_token,
    verification_token_expires,
    reset_token,
    reset_token_expires,
    ...safeUser
  } = user;

  return { status: 200, body: { user: safeUser, bookings, transactions, membership } };
}

// ==================== Course Management ====================

function listAllClasses(opts) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  const realOnly = !!(opts && (opts.realOnly === true || String(opts.realOnly) === "1"));

  const classes = db
    .prepare(
      `SELECT c.*, c.class_reference, u.name as coach_name, u.user_reference as coach_reference,
              (SELECT COUNT(*) FROM class_schedules WHERE class_id = c.id) as total_schedules,
              (SELECT COUNT(*) FROM bookings WHERE class_id = c.id) as total_bookings,
              (SELECT COUNT(*) FROM class_schedules WHERE class_id = c.id AND start_time > datetime('now')) as upcoming_schedules,
              (SELECT MAX(start_time) FROM class_schedules WHERE class_id = c.id) as last_start
       FROM classes c JOIN users u ON c.coach_id = u.id
       ${realOnly ? "WHERE COALESCE(c.is_demo,0) = 0" : ""}
       ORDER BY c.created_at DESC`
    )
    .all();

  return { classes, total: classes.length, real_only: realOnly };
}

function getCourseDetail(courseId) {
  const db = getDb();
  const course = db.prepare("SELECT * FROM classes WHERE id = ?").get(courseId);
  if (!course) return { status: 404, body: { success: false, error: "課程不存在" } };

  const schedules = db
    .prepare(
      `SELECT s.*, (SELECT COUNT(*) FROM bookings b WHERE b.schedule_id = s.id AND b.status IN ('confirmed','attended')) as enrolled
       FROM class_schedules s WHERE s.class_id = ? AND datetime(s.start_time) >= datetime('now') ORDER BY s.start_time`
    )
    .all(courseId);

  const scheduleStudents = {};
  for (const s of schedules) {
    const students = db
      .prepare(
        `SELECT u.id, u.name, u.email, u.phone, b.booking_reference, b.status, b.payment_status, b.created_at, b.amount
         FROM bookings b JOIN users u ON u.id = b.user_id
         WHERE b.schedule_id = ? AND b.status IN ('confirmed','attended','pending_payment')
         ORDER BY b.created_at`
      )
      .all(s.id);
    scheduleStudents[s.id] = students;
  }

  return { status: 200, body: { course, schedules, scheduleStudents, total_schedules: schedules.length } };
}

function updateCourse(courseId, body) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const classData = db.prepare("SELECT * FROM classes WHERE id = ?").get(courseId);
  if (!classData) return { status: 404, body: { success: false, error: "課程不存在" } };

  const allowedFields = [
    "title", "title_en", "description", "description_en", "category", "difficulty",
    "duration", "max_participants", "price_hkd", "credits_cost", "venue_name",
    "venue_address", "venue_district", "latitude", "longitude", "image_url", "status",
    "booking_open", "district", "target_audience", "equipment",
  ];

  const updates = [];
  const params = [];
  // 🛡️ 後台改課程時同步修正 credits_cost（0 = Credits 免費預約）
  {
    const { normalizeCreditsCost } = require("../utils/credits-cost");
    const effectivePrice = body.price_hkd !== undefined ? body.price_hkd : classData.price_hkd;
    if (body.credits_cost !== undefined) {
      body.credits_cost = normalizeCreditsCost(body.credits_cost, effectivePrice);
    } else if (Number(classData.credits_cost || 0) <= 0 && Number(effectivePrice) > 0) {
      body.credits_cost = normalizeCreditsCost(0, effectivePrice);
    }
  }
  for (const field of allowedFields) {
    if (body[field] !== undefined) {
      updates.push(`${field} = ?`);
      params.push(body[field]);
    }
  }

  if (updates.length === 0) {
    return { status: 400, body: { success: false, error: "沒有要更新的欄位" } };
  }

  updates.push("updated_at = datetime('now')");
  params.push(courseId);
  db.prepare(`UPDATE classes SET ${updates.join(", ")} WHERE id = ?`).run(...params);

  return { status: 200, body: { success: true, message: "✅ 課程資料已更新" } };
}

function assignCoach(classId, coachId) {
  if (!classId || !coachId) {
    return { status: 400, body: { success: false, error: "缺少課程編號或教練編號" } };
  }

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const classData = db.prepare("SELECT * FROM classes WHERE id = ?").get(classId);
  if (!classData) return { status: 404, body: { success: false, error: "課程不存在" } };

  const coach = db.prepare("SELECT id, name FROM users WHERE id = ? AND is_coach = 1").get(coachId);
  if (!coach) return { status: 404, body: { success: false, error: "教練不存在或未通過認證" } };

  db.prepare("UPDATE classes SET coach_id = ?, updated_at = datetime('now') WHERE id = ?")
    .run(coachId, classId);

  return { status: 200, body: { success: true, message: `✅ 已將「${classData.title}」指派給 ${coach.name}` } };
}

// ==================== Coach Management ====================

function listCoachApplications(status) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  const filterStatus = status || "pending";

  const applications = db
    .prepare(
      `SELECT ca.*, u.email as user_email, u.name as user_name
       FROM coach_applications ca JOIN users u ON u.id = ca.user_id
       WHERE ca.status = ? ORDER BY ca.created_at DESC`
    )
    .all(filterStatus);

  return { applications, total: applications.length };
}

function approveCoach(applicationId, adminId) {
  if (!applicationId) return { status: 400, body: { success: false, error: "缺少申請編號" } };

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const app = db.prepare("SELECT * FROM coach_applications WHERE id = ?").get(applicationId);
  if (!app) return { status: 404, body: { success: false, error: "申請不存在" } };
  if (app.status !== "pending") return { status: 400, body: { success: false, error: "申請已處理" } };

  db.prepare("UPDATE coach_applications SET status = 'approved', reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?")
    .run(adminId, applicationId);

  // 2026-12-07：批核必須同時開通「教練」身份。
  // 前端 roles.js、登入導向、收款戶口 API 都以 role 為準；只設 is_coach=1
  // 會令教練被「此頁只供教練使用」擋住（P0）。只升級普通學員，唔會降級職員／管理員。
  let promotedRole = false;
  try {
    const applicant = db.prepare("SELECT role FROM users WHERE id = ?").get(app.user_id);
    const currentRole = String((applicant && applicant.role) || "user");
    if (["user", "org_member"].includes(currentRole)) {
      db.prepare(
        "UPDATE users SET role = 'coach', token_version = COALESCE(token_version, 0) + 1, updated_at = datetime('now') WHERE id = ?",
      ).run(app.user_id);
      promotedRole = true;
    }
  } catch (e) {
    console.error("⚠️ 批核升級 role=coach 失敗:", e.message);
  }

  // 批核 → 自動把申請資料寫入教練公開 profile（開班後自動顯示於課程頁）
  const tags = [app.specialties, app.certificates]
    .filter(Boolean)
    .join(",")
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .filter((t, i, a) => a.indexOf(t) === i)
    .join(",");
  db.prepare(
    `UPDATE users SET is_coach = 1, coach_verified = 1,
       coach_headline = COALESCE(NULLIF(?, ''), coach_headline),
       coach_bio = COALESCE(NULLIF(?, ''), coach_bio),
       coach_tags = COALESCE(NULLIF(?, ''), coach_tags),
       coach_languages = COALESCE(NULLIF(?, ''), coach_languages),
       coach_years = COALESCE(?, coach_years),
       avatar_url = COALESCE(NULLIF(?, ''), avatar_url),
       updated_at = datetime('now')
     WHERE id = ?`,
  ).run(
    app.headline || "",
    app.bio || "",
    tags,
    app.languages || "",
    app.years_experience ? parseInt(app.years_experience, 10) || null : null,
    app.avatar_url || "",
    app.user_id,
  );

  sendNotification("coach.approved", {
    recipient: app.user_id,
    data: {
      message: promotedRole
        ? "✅ 教練申請已獲批！我哋已開通你嘅教練身份，請重新登入一次，再入「教練中心」開班。"
        : "✅ 教練申請已獲批！現在可以開班授課啦！",
    },
  });

  try {
    writeBlock({
      entityType: "admin_action", entityId: applicationId,
      data: { admin_user: adminId, action: "coach_approve", target_type: "coach_application", target_id: applicationId, details: { coach_user_id: app.user_id, coach_name: app.name } },
    });
  } catch (bcErr) { console.error("⚠️ Blockchain write failed (coach approve):", bcErr.message); }

  return { status: 200, body: { message: "✅ 教練申請已通過", coach_name: app.name } };
}

function rejectCoach(applicationId, reason, adminId) {
  if (!applicationId) return { status: 400, body: { success: false, error: "缺少申請編號" } };

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const app = db.prepare("SELECT * FROM coach_applications WHERE id = ?").get(applicationId);
  if (!app) return { status: 404, body: { success: false, error: "申請不存在" } };
  if (app.status !== "pending") return { status: 400, body: { success: false, error: "申請已處理" } };

  db.prepare("UPDATE coach_applications SET status = 'rejected', reviewed_by = ?, reviewed_at = datetime('now') WHERE id = ?")
    .run(adminId, applicationId);

  sendNotification("coach.rejected", { recipient: app.user_id, data: { message: reason || "❌ 教練申請未獲批，如有疑問請聯絡我們。" } });

  try {
    writeBlock({
      entityType: "admin_action", entityId: applicationId,
      data: { admin_user: adminId, action: "coach_reject", target_type: "coach_application", target_id: applicationId, details: { reason: reason || "無原因" } },
    });
  } catch (bcErr) { console.error("⚠️ Blockchain write failed (coach reject):", bcErr.message); }

  return { status: 200, body: { message: "✅ 已拒絕申請", coach_name: app.name } };
}

function getCoachDetail(coachId) {
  const db = getDb();
  const coach = db.prepare("SELECT * FROM users WHERE id = ? AND is_coach = 1").get(coachId);
  if (!coach) return { status: 404, body: { success: false, error: "教練不存在" } };

  const classes = db
    .prepare(
      `SELECT c.*,
              (SELECT COUNT(*) FROM class_schedules WHERE class_id = c.id AND datetime(start_time) >= datetime('now')) as future_schedules,
              (SELECT COUNT(*) FROM bookings b JOIN class_schedules s ON b.schedule_id = s.id WHERE s.class_id = c.id AND b.status = 'confirmed') as total_bookings
       FROM classes c WHERE c.coach_id = ? ORDER BY c.created_at DESC`
    )
    .all(coachId);

  const earnings = db.prepare("SELECT * FROM coach_earnings WHERE coach_id = ? ORDER BY created_at DESC").all(coachId);
  const payouts = db.prepare("SELECT * FROM coach_payouts WHERE coach_id = ? ORDER BY created_at DESC").all(coachId);

  return { status: 200, body: { coach, classes, earnings, payouts } };
}

// ==================== Payout Processing ====================

function processCoachPayouts(adminId, req) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const coaches = db
    .prepare(
      `SELECT ce.coach_id, u.name as coach_name, u.email as coach_email,
              SUM(ce.net_amount) as total_pending
       FROM coach_earnings ce JOIN users u ON ce.coach_id = u.id
       WHERE ce.status = 'pending'
       GROUP BY ce.coach_id HAVING total_pending > 0`
    )
    .all();

  let processed = 0;
  const results = [];

  for (const coach of coaches) {
    const payoutId = uuidv4();
    const poRef = "PO-" + new Date().toISOString().slice(0, 10).replace(/-/g, "") + "-" + Math.random().toString(36).substring(2, 6).toUpperCase();
    const fee = Math.max(0, coach.total_pending * 0.01);
    const netAmount = coach.total_pending - fee;

    // 單一餘額：先預留（wallet_balance = pending_payout）
    const { reservePayout } = require("./wallet-service");
    const reserved = reservePayout(coach.coach_id, Number(coach.total_pending), poRef);
    if (!reserved.success) {
      results.push({ coach_name: coach.coach_name, error: reserved.error || "餘額不足，跳過" });
      continue;
    }

    db.prepare("INSERT INTO coach_payouts (id, payout_reference, coach_id, amount, fee, net_amount, payment_method, status) VALUES (?, ?, ?, ?, ?, ?, 'bank', 'processing')")
      .run(payoutId, poRef, coach.coach_id, coach.total_pending, fee, netAmount);
    db.prepare("UPDATE coach_earnings SET status = 'paid', payout_id = ? WHERE coach_id = ? AND status = 'pending'")
      .run(payoutId, coach.coach_id);
    db.prepare("UPDATE users SET total_earnings = COALESCE(total_earnings, 0) + ? WHERE id = ?")
      .run(netAmount, coach.coach_id);

    try {
      sendNotification("coach.payout_processed", {
        recipient: coach.coach_id,
        data: { amount: coach.total_pending, status: "processing", reason: "管理員批量出糧", eta: "3-5 個工作日" },
      });
    } catch (notifErr) { console.error("⚠️ 發送出糧通知失敗:", notifErr.message); }

    processed++;
    results.push({ coach_name: coach.coach_name, amount: coach.total_pending, fee, net_amount: netAmount, payout_reference: poRef });
  }

  // Audit
  try {
    audit({
      actionType: "payout.create", entityType: "payout_batch",
      entityId: "batch-" + Date.now(), userId: adminId,
      newValues: { total: results.length, processed, results },
      description: `管理員批量出糧：${processed} 位教練，共 HK$${results.reduce((s, r) => s + (r.amount || 0), 0)}`,
      ipAddress: req.ip, userAgent: req.headers["user-agent"],
    });
  } catch (auditErr) { console.error("⚠️ Audit record failed:", auditErr.message); }

  // Blockchain
  try {
    writeBlock({
      entityType: "admin_action", entityId: `payout-batch-${Date.now()}`,
      data: { admin_user: adminId, action: "process_payouts", target_type: "coach_payout", target_id: `batch-${Date.now()}`, details: { coaches_processed: processed, total_amount: results.reduce((s, r) => s + (r.amount || 0), 0) } },
    });
  } catch (bcErr) { console.error("⚠️ Blockchain write failed (process payouts):", bcErr.message); }

  return {
    status: 200,
    body: { message: processed > 0 ? `已爲 ${processed} 位教練處理出糧` : "沒有待出糧的教練", processed, results },
  };
}

function listPayouts(query) {
  const db = getDb();
  const { status, page = 1, limit = 50 } = query;
  let where = "WHERE 1=1";
  const params = [];

  if (status) { where += " AND cp.status = ?"; params.push(status); }

  const offset = (parseInt(page) - 1) * parseInt(limit);

  const payouts = db
    .prepare(
      `SELECT cp.*, u.name as coach_name, u.email as coach_email
       FROM coach_payouts cp JOIN users u ON cp.coach_id = u.id ${where}
       ORDER BY cp.created_at DESC LIMIT ? OFFSET ?`
    )
    .all(...params, parseInt(limit), offset);

  const total = db.prepare(`SELECT COUNT(*) as count FROM coach_payouts cp ${where}`).get(...params).count;

  const summary = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN cp.status IN ('pending','processing') THEN cp.net_amount ELSE 0 END), 0) as pending_total,
              COALESCE(SUM(CASE WHEN cp.status = 'paid' THEN cp.net_amount ELSE 0 END), 0) as paid_total,
              COUNT(DISTINCT cp.coach_id) as total_coaches
       FROM coach_payouts cp`
    )
    .get();

  return { payouts, total, summary, page: parseInt(page), limit: parseInt(limit) };
}

// ==================== Notify Course Spots ====================

function notifyCourseSpots(classId, message) {
  if (!classId) return { status: 400, body: { success: false, error: "缺少課程編號" } };

  const db = getDb();
  db.pragma("foreign_keys = ON");

  const course = db.prepare("SELECT * FROM classes WHERE id = ?").get(classId);
  if (!course) return { status: 404, body: { success: false, error: "課程不存在" } };

  const category = course.category;
  const title = course.title;

  const interestedUsers = db
    .prepare(
      `SELECT DISTINCT b.user_id FROM bookings b JOIN classes c ON b.class_id = c.id
       WHERE c.category = ? AND b.status IN ('confirmed', 'attended') AND b.user_id IS NOT NULL
       UNION
       SELECT DISTINCT ua.user_id FROM user_actions ua
       WHERE ua.category = ? AND ua.action IN ('view_class', 'book_class', 'favorite') AND ua.user_id IS NOT NULL`
    )
    .all(category, category);

  if (interestedUsers.length === 0) {
    return { status: 200, body: { notified: 0, message: "暫無有興趣嘅學員" } };
  }

  let notifiedCount = 0;
  const finalMessage = message || `📢 「${title}」有大量空位，快啲預約啦！`;

  for (const ui of interestedUsers) {
    try {
      sendNotification("booking.confirmed", { recipient: ui.user_id, data: { message: finalMessage } });
      notifiedCount++;
    } catch (notifErr) { console.error("通知發送失敗:", notifErr.message); }
  }

  return { status: 200, body: { notified: notifiedCount, message: `已通知 ${notifiedCount} 位有興趣學員` } };
}

// ==================== Exports ====================

module.exports = {
  // Payment
  listPendingPayments,
  approvePayment,
  rejectPayment,

  // Dashboard / Stats
  getDashboardStats,
  getRevenueDashboard,

  // Booking management
  listAllBookings,

  // User management
  listAllUsers,
  getUserDetail,

  // Course management
  listAllClasses,
  getCourseDetail,
  updateCourse,
  assignCoach,

  // Coach management
  listCoachApplications,
  approveCoach,
  rejectCoach,
  getCoachDetail,

  // Payout management
  processCoachPayouts,
  listPayouts,

  // Notifications
  notifyCourseSpots,
};

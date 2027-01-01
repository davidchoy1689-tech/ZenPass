/**
 * ZenPass 禪流 - 預約服務層
 * 從 routes/bookings.js 抽出嘅所有 Business Logic
 */

const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./database");
const Booking = require("../models/Booking");
const { sendNotification } = require("./notification");
const { processRefund } = require("./refund");
const { audit, trackBookingChange, trackPaymentChange } = require("./audit");
const { writeBlock } = require("./blockchain-audit");
const { postBookingLedger } = require("./accounting");
const { splitByRate } = require("../lib/money");
const { validatePromo, redeemPromo } = require("./promo");
const { awardPointsOnce, EARN_RULES } = require("./points");
const { resolvePrivateUnits, classIsPrivate, hasColumn } = require("../utils/private-units");
const { parseDbTime, localPartsOf, HK_TZ } = require("../utils/tz");
const settingsSvc = require("./settings-service");
const demoMode = require("./demo-mode");
const {
  normalizeCreditsCost,
  atLeastPriceCredits,
  roundCredits,
  hkdToCredits,
} = require("../utils/credits-cost");


/**
 * createBooking 流程中止錯誤：攜帶要回傳嘅 response。
 * 喺 db.transaction 內拋出 → 會令整個 transaction 回滾（
 * 避免 enrolled_count / credits 因中途失敗而洩漏）。
 */
class BookingFlowError extends Error {
  constructor(response) {
    super("booking_flow_aborted");
    this.name = "BookingFlowError";
    this.response = response;
  }
}


// ==================== Helpers ====================

// 2026-10-25：家長代報名／未成年人免責（idempotent ALTER）
function ensureAttendeeColumns(db) {
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    const add = [
      ["attendee_type", "TEXT DEFAULT 'self'"],
      ["parent_name", "TEXT"],
      ["parent_phone", "TEXT"],
      ["notify_sponsor_on_checkin", "INTEGER DEFAULT 0"],
      ["child_name", "TEXT"],
      ["child_age", "INTEGER"],
      ["emergency_phone", "TEXT"],
      ["medical_notes", "TEXT"],
      ["guardian_name", "TEXT"],
      ["guardian_hkid4", "TEXT"],
      ["waiver_at", "TEXT"],
      ["terms_version", "TEXT"],
    ];
    add.forEach(([n, t]) => { if (!cols.includes(n)) db.prepare(`ALTER TABLE bookings ADD COLUMN ${n} ${t}`).run(); });
  } catch (e) {
    console.error("attendee 欄位遷移失敗:", e.message);
  }
}

// 2026-10-28：退款登記欄位（學員填 FPS，管理員確認轉賬）
function ensureRefundColumns(db) {
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    const add = [
      ["refund_status", "TEXT DEFAULT 'none'"],
      ["refund_channel", "TEXT DEFAULT 'fps'"],
      ["refund_fps_id", "TEXT"],
      ["refund_fps_name", "TEXT"],
      ["refund_reason", "TEXT"],
      ["refund_reported_at", "TEXT"],
      ["refunded_at", "TEXT"],
      ["refund_requested_at", "TEXT"],
      ["cancelled_at", "TEXT"],
      ["credits_forfeited", "REAL DEFAULT 0"],
      ["cancelled_by_user_id", "TEXT"],
      ["attendance_status", "TEXT"],
      ["cancellation_fee", "REAL DEFAULT 0"],
    ];
    add.forEach(([n, t]) => { if (!cols.includes(n)) db.prepare(`ALTER TABLE bookings ADD COLUMN ${n} ${t}`).run(); });
    try {
      db.exec("CREATE INDEX IF NOT EXISTS idx_bookings_cancel_guard ON bookings(id, status, pass_id)");
    } catch (e) {}
  } catch (e) {
    console.error("refund 欄位遷移失敗:", e.message);
  }
}

// 2026-10-28：法律存證欄位（Volenti 抗辯：具體風險披露 + IP/UA + 版本）
function ensureLegalColumns(db) {
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    const add = [
      ["ip_address", "TEXT"],
      ["user_agent", "TEXT"],
      ["risk_version", "TEXT"],
      ["risk_ack_at", "TEXT"],
    ];
    add.forEach(([n, t]) => { if (!cols.includes(n)) db.prepare(`ALTER TABLE bookings ADD COLUMN ${n} ${t}`).run(); });
  } catch (e) {
    console.error("legal 欄位遷移失敗:", e.message);
  }
}

const crypto = require("crypto");

// 🎫 4 位現場驗證碼：由 booking id + server secret 派生，穩定、唔可猜
function checkinCodeFor(booking) {
  const secret = process.env.CHECKIN_SECRET || "zenpass-checkin-v1";
  const h = crypto
    .createHmac("sha256", secret)
    .update(String(booking.id))
    .digest();
  const n = ((h[0] << 8) | h[1]) % 10000;
  return String(n).padStart(4, "0");
}

function generateBookingRef() {
  const db = getDb();
  const max =
    db
      .prepare(
        "SELECT MAX(CAST(SUBSTR(booking_reference, 4) AS INTEGER)) as m FROM bookings WHERE booking_reference GLOB 'ZP-[0-9]*'",
      )
      .get().m || 0;
  return "ZP-" + String(max + 1).padStart(4, "0");
}

// 迎新優惠參數改由後台「⚙️ 系統參數」控制（booking.trial_*）
const TRIAL_DEFAULTS = { windowDays: 7, maxCount: 1, discount: 0.5 };

function trialParams(db) {
  if (!db) return TRIAL_DEFAULTS;
  return {
    windowDays: settingsSvc.num(db, "booking.trial_window_days", TRIAL_DEFAULTS.windowDays),
    maxCount: settingsSvc.num(db, "booking.trial_max_count", TRIAL_DEFAULTS.maxCount),
    discount: settingsSvc.num(db, "booking.trial_discount_rate", TRIAL_DEFAULTS.discount),
  };
}

function trialCreditsCost(classCredits, db) {
  const base = Number(classCredits) || 12;
  const rate = trialParams(db).discount;
  return Math.max(0.01, roundCredits(base * rate));
}

// ==================== Penalty Consent ====================

function checkPenaltyConsent(db, userId, penaltyConsent) {
  const userConsent = db
    .prepare("SELECT penalty_consent FROM users WHERE id = ?")
    .get(userId);
  if (!userConsent || !userConsent.penalty_consent) {
    if (penaltyConsent) {
      db.prepare("UPDATE users SET penalty_consent = 1 WHERE id = ?").run(
        userId,
      );
      return { ok: true };
    }
    return {
      ok: false,
      error: "請先同意缺席/遲取消罰款規則",
      code: "PENALTY_CONSENT_REQUIRED",
    };
  }
  return { ok: true };
}

// ==================== Trial Checks ====================

function checkTrialCreditEligibility(db, userId, classId) {
  const classData = db
    .prepare("SELECT credits_cost FROM classes WHERE id = ?")
    .get(classId);
  const fullCredits = classData?.credits_cost || 12;
  const neededCredits = trialCreditsCost(fullCredits, db);
  const userCredits = db
    .prepare("SELECT credits FROM users WHERE id = ?")
    .get(userId);
  if (!userCredits || userCredits.credits < neededCredits) {
    return {
      ok: false,
      error: `迎新半價優惠需要 ${neededCredits} Credits（原價 ${fullCredits}），你目前有 ${userCredits?.credits || 0} Credits。請先購買 Credits。`,
      required_credits: neededCredits,
      current_credits: userCredits?.credits || 0,
    };
  }
  return { ok: true, neededCredits };
}

function checkTrialEligibility(db, userId) {
  const tp = trialParams(db);
  const user = db
    .prepare("SELECT role, created_at FROM users WHERE id = ?")
    .get(userId);
  if (!user || user.role !== "user") {
    return { ok: false, error: "試玩只限學生帳號" };
  }
  const regDate = new Date(user.created_at);
  const now = new Date();
  const daysSinceReg = Math.floor((now - regDate) / (1000 * 60 * 60 * 24));
  if (daysSinceReg >= tp.windowDays) {
    return { ok: false, error: `試玩期已過（${tp.windowDays} 天限）` };
  }
  const trialCount = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM bookings WHERE user_id = ? AND payment_type = 'membership_trial' AND status != 'cancelled'`,
    )
    .get(userId);
  if (trialCount.cnt >= tp.maxCount) {
    return {
      ok: false,
      error: "試玩次數已滿，請聯絡 info@hklfcl.com",
    };
  }
  return { ok: true };
}

function getTrialStatus(db, userId) {
  const tp = trialParams(db);
  const user = db
    .prepare("SELECT id, role, created_at FROM users WHERE id = ?")
    .get(userId);
  if (!user || user.role !== "user") {
    return { eligible: false, reason: "只限學生帳號試玩" };
  }
  const regDate = new Date(user.created_at);
  const now = new Date();
  const daysSinceReg = Math.floor((now - regDate) / (1000 * 60 * 60 * 24));
  const withinWindow = daysSinceReg < tp.windowDays;
  const trialCount = db
    .prepare(
      `SELECT COUNT(*) as cnt FROM bookings WHERE user_id = ? AND payment_type = 'membership_trial' AND status != 'cancelled'`,
    )
    .get(userId);
  const usedCount = trialCount.cnt;
  const remainingCount = Math.max(0, tp.maxCount - usedCount);
  const hasRemaining = remainingCount > 0;
  const expiryDate = new Date(regDate);
  expiryDate.setDate(expiryDate.getDate() + tp.windowDays);

  return {
    eligible: withinWindow && hasRemaining,
    trial_used: usedCount > 0,
    days_remaining: Math.max(0, tp.windowDays - daysSinceReg),
    trial_window_days: tp.windowDays,
    expires_at: expiryDate.toISOString(),
    reason: !withinWindow ? "試玩期已過" : !hasRemaining ? "" : "",
  };
}

/** 未付款鎖位分鐘數（platform_settings.booking_hold_minutes，預設 15，範圍 3–120） */
function holdMinutes(db) {
  const n = settingsSvc.num(db, "booking_hold_minutes", 10);
  if (Number.isFinite(n) && n >= 3 && n <= 120) return Math.floor(n);
  return 10;
}

// ==================== Schedule / Capacity ====================

function releaseExpiredHolds(db, scheduleId) {
  try { require("./payment-claim").ensureCols(db); } catch (e) {}
  try { require("./hold-control").ensureHoldCols(db); } catch (e) {}
  let stripeGuard = "1=1";
  try {
    const stripeHold = require("./stripe-hold");
    stripeHold.ensureCols(db);
    if (stripeHold.hasExpiryColumn(db)) stripeGuard = stripeHold.payableGuardSql("");
  } catch (e) {}
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    if (!cols.includes("group_size")) db.exec("ALTER TABLE bookings ADD COLUMN group_size INTEGER DEFAULT 1");
  } catch (e) {}
  // 先攞要釋放嘅 booking（連 group_size），因為 UPDATE 嘅 changes 係「筆數」，
  // 唔係「座位數」：三人同行過期只減 1 位會永遠漏 2 個位。
  // 已開 Stripe Checkout 嘅單，要等 Checkout 到期加 webhook 寬限先釋放。
  const expiredRows = db
    .prepare(
      `SELECT id, group_size FROM bookings
       WHERE schedule_id = ? AND status = 'pending_payment'
       AND fps_reference IS NULL AND payme_reference IS NULL
       AND ${stripeGuard}
       AND (
         (hold_until IS NOT NULL AND hold_until < datetime('now'))
         OR (hold_until IS NULL AND created_at < datetime('now', '-30 minutes'))
       )
       AND (
         COALESCE(payment_claimed,0) = 0
         OR (COALESCE(payment_claimed,0) = 1 AND payment_claimed_at < datetime('now', '-60 minutes'))
       )`,
    )
    .all(scheduleId);
  if (!expiredRows.length) return { changes: 0, seats: 0 };
  const seats = expiredRows.reduce((s, r) => s + Math.max(1, Number(r.group_size) || 1), 0);
  const ids = expiredRows.map((r) => r.id);
  const placeholders = ids.map(() => "?").join(",");
  const expiredHolds = db
    .prepare(
      // 冇收到錢 → payment_status='cancelled'（唔好標『已退款』誤導學員）
      `UPDATE bookings SET status = 'cancelled', payment_status = 'cancelled'
       WHERE id IN (${placeholders})`,
    )
    .run(...ids);
  if (expiredHolds.changes > 0) {
    db.prepare(
      "UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?",
    ).run(seats, scheduleId);
  }
  return { changes: expiredHolds.changes, seats };
}

function incrementEnrolledCount(db, scheduleId, seats = 1) {
  const n = Math.max(1, Number(seats) || 1);
  try { require("./class-seats").ensureSeatSchema(db); } catch (e) {}
  try { require("./coach-term").ensureSchema(db); } catch (e) {}
  try { require("./term-booking-link").ensureSchema(db); } catch (e) {}
  let classId = "";
  let termMode = false;
  try {
    const row = db.prepare(
      `SELECT s.class_id, COALESCE(c.term_operating_mode,0) AS term_operating_mode
         FROM class_schedules s JOIN classes c ON c.id = s.class_id WHERE s.id=?`,
    ).get(scheduleId);
    classId = row ? row.class_id : "";
    termMode = !!(row && Number(row.term_operating_mode) === 1);
  } catch (e) {}
  if (termMode && classId) {
    try { require("./term-booking-link").safeSyncClass(db, classId); } catch (e) {}
    const sched = db.prepare(
      "SELECT enrolled_count, max_participants, COALESCE(own_reserved,0) AS own_reserved FROM class_schedules WHERE id=?",
    ).get(scheduleId);
    if (!sched) return { changes: 0 };
    const occupied = require("./class-seats").occupiedSeats(db, scheduleId);
    const cap = Number(sched.max_participants) || 0;
    if (occupied + n > cap) return { changes: 0 };
    return db.prepare(
      "UPDATE class_schedules SET enrolled_count = enrolled_count + ? WHERE id = ?",
    ).run(n, scheduleId);
  }
  return db
    .prepare(
      `UPDATE class_schedules SET enrolled_count = enrolled_count + ? WHERE id = ? AND enrolled_count + ? <= max_participants - COALESCE(own_reserved,0) - COALESCE((SELECT COUNT(*) FROM coach_term_enrollments e WHERE e.class_id = class_schedules.class_id),0)`,
    )
    .run(n, scheduleId, n);
}

function findExistingBookingForUser(db, userId, scheduleId) {
  return db
    .prepare(
      `SELECT id, booking_reference, amount, status, payment_status, hold_until,
              fps_reference, payme_reference, payment_reported_at FROM bookings
       WHERE user_id = ? AND schedule_id = ? AND (status = 'confirmed' OR status = 'pending_payment')`,
    )
    .get(userId, scheduleId);
}

// ==================== Payment Processing ====================

function deductCredits(db, userId, classId, overrideCost, meta = {}) {
  const classData = db
    .prepare("SELECT credits_cost FROM classes WHERE id = ?")
    .get(classId);
  if (!classData) return { ok: false, error: "課程不存在" };
  const baseCost = overrideCost != null ? Number(overrideCost) : classData.credits_cost;
  // 🌗 高峰附加費（預設關閉；有 premium_peak 權益則豁免）
  let peakInfo = { cost: baseCost, surcharge: 0, waived: false, peak: false };
  if (meta.applyPeak !== false) {
    try {
      peakInfo = require("./peak-pricing").applyPeakSurcharge(db, userId, baseCost, meta.startTime);
    } catch (e) {}
  }
  const cost = peakInfo.cost;
  const user = db.prepare("SELECT credits FROM users WHERE id = ?").get(userId);
  if (user.credits < cost) {
    return { ok: false, error: "點數不足，請先購買點數" };
  }
  const peakNote = peakInfo.surcharge > 0 ? `（含高峰附加 ${peakInfo.surcharge} cr）` : "";
  // 🧾 2026-10-19：所有 credits 變動寫入流水
  require("./credit-ledger").applyCredits(db, {
    userId,
    credits: -cost,
    type: "spend",
    source: meta.source || "booking",
    referenceId: meta.referenceId || null,
    description: (meta.description || "預約課堂扣除 Credits") + peakNote,
  });
  return { ok: true, creditsCost: cost, peak: peakInfo };
}

function processCorporatePayment(db, userId, classId) {
  const classData = db
    .prepare("SELECT credits_cost FROM classes WHERE id = ?")
    .get(classId);
  if (!classData) return { ok: false, error: "課程不存在" };
  const needed = classData.credits_cost || 12;
  const user = db.prepare("SELECT * FROM users WHERE id = ?").get(userId);

  const corpMember = db
    .prepare(
      `SELECT cm.*, cc.name as company_name, cc.credit_pool, cc.credit_used
       FROM corporate_members cm
       JOIN corporate_companies cc ON cm.company_id = cc.id
       WHERE cm.user_id = ? AND cm.status = 'active' AND cc.status = 'active'`,
    )
    .get(userId);

  if (!corpMember) {
    return { ok: false, error: "你不是企業員工" };
  }

  let fromCompany = 0;
  let fromPersonal = 0;
  const availablePool = corpMember.credit_pool - corpMember.credit_used;
  const monthlyLimit = corpMember.monthly_credit_limit || 999999;
  const monthlyUsed = corpMember.monthly_credit_used || 0;
  const monthlyRemaining = monthlyLimit - monthlyUsed;

  if (availablePool <= 0 && (user.credits || 0) < needed) {
    return {
      ok: false,
      error: "公司 Credits 不足，你的個人 Credits 亦不足夠",
    };
  }

  if (availablePool > 0 && monthlyRemaining > 0) {
    fromCompany = Math.min(needed, availablePool, monthlyRemaining);
  }

  if (fromCompany < needed) {
    const remaining = needed - fromCompany;
    if ((user.credits || 0) >= remaining) {
      fromPersonal = remaining;
    } else {
      return {
        ok: false,
        error: `公司 Credits 不足（可用 ${availablePool} cr，月剩 ${monthlyRemaining} cr），你亦只有 ${user.credits || 0} 個人 Credits`,
      };
    }
  }

  if (fromCompany > 0) {
    db.prepare(
      "UPDATE corporate_companies SET credit_used = credit_used + ?, updated_at = datetime('now') WHERE id = ?",
    ).run(fromCompany, corpMember.company_id);
    db.prepare(
      "UPDATE corporate_members SET monthly_credit_used = COALESCE(monthly_credit_used, 0) + ?, updated_at = datetime('now') WHERE user_id = ? AND company_id = ?",
    ).run(fromCompany, userId, corpMember.company_id);
  }

  if (fromPersonal > 0) {
    require("./credit-ledger").applyCredits(db, {
      userId,
      credits: -fromPersonal,
      type: "spend",
      source: "corporate",
      referenceId: classId,
      description: "企業混合付款：個人 Credits 補足",
    });
  }

  return {
    ok: true,
    deduction: {
      from_company: fromCompany,
      from_personal: fromPersonal,
      company_name: corpMember.company_name,
    },
  };
}

// ==================== Partner Commission ====================

function computePartnerCommission(db, classId, amount) {
  try {
    const partnerVenue = db
      .prepare(
        `SELECT pv.id, pv.commission_rate, pv.commission_plan, pv.name as venue_name
         FROM classes c
         JOIN partner_venues pv ON c.partner_venue_id = pv.id
         WHERE c.id = ? AND pv.status = 'active'`,
      )
      .get(classId);
    if (partnerVenue) {
      const planKey = partnerVenue.commission_plan || "basic";
      const planRates = { basic: 0.25, standard: 0.18, premium: 0.12 };
      const planRate =
        planRates[planKey] || partnerVenue.commission_rate || 0.25;
      // 用整數 cents 拆賬，餘額歸場地 → platform + venue 必定等於原額（審計用）
      const split = splitByRate(amount, planRate);
      return {
        venue: partnerVenue,
        commissionRate: planRate,
        venueEarned: split.venue,
        platformEarned: split.platform,
      };
    }
  } catch (e) {
    // Non-critical
  }
  return null;
}

// ==================== Insert Booking ====================

function insertBookingRow(db, bookingData, partnerInfo) {
  const {
    bookingId,
    bookingRef,
    userId,
    scheduleId,
    classId,
    paymentType,
    paymentStatus,
    bookingStatus,
    amount,
    groupSize = 1,
    groupInviteCode = null,
    attendee = null,
    meta = null,
  } = bookingData;

  const A = attendee || {};
  const aVals = [
    ["child", "parent"].includes(A.type) ? A.type : "self",
    A.childName || null,
    A.childAge ? Number(A.childAge) : null,
    A.emergencyPhone || null,
    A.medicalNotes || null,
    (A.waiver && A.waiver.guardianName) || null,
    (A.waiver && A.waiver.guardianHKIDLast4) || null,
    A.waiver && A.waiver.agreed ? (A.waiver.timestamp || new Date().toISOString()) : null,
    A.waiver && A.waiver.agreed ? "v2026.1_hk_minor" : null,
    (meta && meta.ip) || null,
    (meta && meta.ua) || null,
    (A.waiver && A.waiver.riskVersion) || null,
    A.waiver && A.waiver.riskAcknowledged ? new Date().toISOString() : null,
  ];

  if (partnerInfo) {
    db.prepare(
      `INSERT INTO bookings (id, booking_reference, user_id, schedule_id, class_id, payment_type, payment_status, status, amount, venue_partner_id, platform_commission_rate, venue_earned_amount, platform_earned_amount, group_size, group_invite_code,
        attendee_type, child_name, child_age, emergency_phone, medical_notes, guardian_name, guardian_hkid4, waiver_at, terms_version,
        ip_address, user_agent, risk_version, risk_ack_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      bookingId,
      bookingRef,
      userId,
      scheduleId,
      classId,
      paymentType,
      paymentStatus,
      bookingStatus,
      amount,
      partnerInfo.venue.id,
      partnerInfo.commissionRate,
      partnerInfo.venueEarned,
      partnerInfo.platformEarned,
      groupSize,
      groupInviteCode,
      ...aVals,
    );
  } else {
    db.prepare(
      `INSERT INTO bookings (id, booking_reference, user_id, schedule_id, class_id, payment_type, payment_status, status, amount, group_size, group_invite_code,
        attendee_type, child_name, child_age, emergency_phone, medical_notes, guardian_name, guardian_hkid4, waiver_at, terms_version,
        ip_address, user_agent, risk_version, risk_ack_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      bookingId,
      bookingRef,
      userId,
      scheduleId,
      classId,
      paymentType,
      paymentStatus,
      bookingStatus,
      amount,
      groupSize,
      groupInviteCode,
      ...aVals,
    );
  }

  // 👨‍👩‍👧 子女代長者報名：父母資料另外寫入（避免改動兩條 INSERT 的欄位數）
  if (A.type === "parent") {
    db.prepare(
      "UPDATE bookings SET parent_name=?, parent_phone=?, notify_sponsor_on_checkin=? WHERE id=?",
    ).run(
      (A.parentName || "").trim() || null,
      String(A.parentPhone || "").replace(/\D/g, "") || null,
      A.notifySponsorOnCheckin ? 1 : 0,
      bookingId,
    );
  }

  // ⏱️ 未付款鎖位（2026-11-17）：明確寫 hold_until（客服延長／自動釋放都用同一欄）
  let holdUntil = null;
  if (bookingStatus === "pending_payment") {
    try {
      require("./hold-control").ensureHoldCols(db);
      const holdMin = holdMinutes(db);
      db.prepare(
        "UPDATE bookings SET hold_until = datetime(created_at, '+' || ? || ' minutes') WHERE id = ?",
      ).run(holdMin, bookingId);
      holdUntil = (db.prepare("SELECT hold_until FROM bookings WHERE id = ?").get(bookingId) || {}).hold_until || null;
    } catch (e) {
      console.error("[BOOKING] hold_until 設定失敗:", e.message);
    }
  }

  // 🕒 v2.1：兩階段 hold（落單即 hold，付款/取消再 commit/void）
  if (bookingStatus === "pending_payment") {
    try {
      require("./ledger-holds").createHold(
        bookingId,
        userId,
        amount,
        paymentType === "credits" ? "credits" : "hkd",
      );
    } catch (e) {
      console.error("⚠️ [HOLD] create failed:", e.message);
    }
  }

  // 💳 v2.1：PaymentIntent（統一支付編排）
  if (bookingStatus === "pending_payment") {
    try {
      require("./payment-intents").upsertIntent({
        bookingId,
        userId,
        amount,
        method: paymentType,
        state: "requires_payment",
      });
    } catch (e) {
      console.error("⚠️ [PAYINTENT] create failed:", e.message);
    }
  }

  // 🧾 v2.1：booking timeline（append-only）
  try {
    require("./booking-events").logBookingEvent({
      bookingId,
      event: "created",
      toStatus: bookingStatus,
    });
  } catch (e) {}

  // 🕒💳 credits 即時付款：補記 committed hold + succeeded intent（審計完整性，零行為改動）
  if (bookingStatus === "confirmed" && paymentType === "credits") {
    try {
      const lh = require("./ledger-holds");
      lh.createHold(bookingId, userId, amount, "credits");
      lh.commitHold(bookingId);
    } catch (e) {
      console.error("⚠️ [HOLD] credits record failed:", e.message);
    }
    try {
      require("./payment-intents").upsertIntent({
        bookingId,
        userId,
        amount,
        method: "credits",
        state: "succeeded",
      });
    } catch (e) {
      console.error("⚠️ [PAYINTENT] credits record failed:", e.message);
    }
    try {
      let ledAmt = Number(amount) || 0;
      if (ledAmt <= 0) {
        const cr = db.prepare("SELECT credits_cost FROM classes WHERE id = ?").get(classId);
        ledAmt = (cr && cr.credits_cost ? cr.credits_cost : 0) * 10; // 1 credit = HK$10
      }
      if (ledAmt > 0) require("./accounting").postBookingSplitLedger(bookingId, userId, ledAmt, "credits");
    } catch (e) {
      console.error("⚠️ [LEDGER] credits split failed:", e.message);
    }
  }

  return holdUntil;
}

// ==================== Notifications (fire-and-forget) ====================

function sendBookingNotifications(req, bookingId, classInfo, coachInfo, scheduleTimes, className, bookingStatus, amount) {
  if (classInfo) {
    setTimeout(async () => {
      try {
        sendNotification("booking.confirmed", {
          recipient: req.user.id,
          data: {
            class_title: classInfo?.title || "—",
            date: scheduleTimes?.start_time
              ? localPartsOf(parseDbTime(scheduleTimes.start_time)).date || "—"
              : "—",
            time: scheduleTimes?.start_time
              ? localPartsOf(parseDbTime(scheduleTimes.start_time)).time || "—"
              : "—",
            venue: classInfo?.venue_name || "—",
            coach_name: coachInfo?.name || "—",
          },
        });
      } catch (notifErr) {
        console.error("⚠️ 發送通知失敗:", notifErr.message);
      }

      if (bookingStatus !== "pending_payment" && classInfo?.coach_id) {
        try {
          sendNotification("coach.new_booking", {
            recipient: classInfo.coach_id,
            data: {
              student_name: req.user.name || "學生",
              class_title: classInfo?.title || "—",
              date: scheduleTimes?.start_time
                ? localPartsOf(parseDbTime(scheduleTimes.start_time)).date || "—"
                : "—",
              time: scheduleTimes?.start_time
                ? localPartsOf(parseDbTime(scheduleTimes.start_time)).time || "—"
                : "—",
              amount: amount || classInfo?.price_hkd || "—",
            },
          });
        } catch (notifErr) {
          console.error("⚠️ 發送教練通知失敗:", notifErr.message);
        }
      }
    }, 0);
  }
}

function trackUserActionAsync(userId, classId, category) {
  try {
    const { trackUserAction } = require("./recommendation");
    trackUserAction(userId, "book_class", {
      class_id: classId,
      category: category || null,
    });
  } catch (trackErr) {
    // Non-critical
  }
}

function trackBookingAudit(bookingId, userId, oldStatus, newStatus, req) {
  try {
    trackBookingChange(bookingId, userId, oldStatus, newStatus, req);
  } catch (auditErr) {
    console.error("⚠️ Audit record failed:", auditErr.message);
  }
}

function writeBookingBlock(data) {
  try {
    writeBlock({
      entityType: "booking",
      entityId: data.entityId,
      data: data.blockData,
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }
}

// ==================== VIP 優先預約 ====================

/**
 * 是否 VIP（只計付費 VIP Pass；鉑金會員等級唔算）
 * - users.membership_type = 'gold' 且未過期，或
 * - memberships 表有生效中 gold 會籍
 */
function isVipCustomer(db, userId) {
  try {
    // 權益單一來源：會籍授予嘅 priority_booking（VIP Pass）
    try {
      const { hasEntitlement } = require("./membership-catalog");
      if (hasEntitlement(userId, "priority_booking")) return true;
    } catch (e) {}
    const u = db
      .prepare("SELECT membership_type, membership_expires_at FROM users WHERE id = ?")
      .get(userId);
    if (u && u.membership_type === "gold") {
      const exp = u.membership_expires_at ? new Date(u.membership_expires_at) : null;
      if (!exp || isNaN(exp) || exp >= new Date()) return true;
    }
    const m = db
      .prepare(
        `SELECT 1 FROM memberships
         WHERE user_id = ? AND type = 'gold' AND status = 'active'
           AND date(end_date) >= date('now') LIMIT 1`,
      )
      .get(userId);
    return !!m;
  } catch (e) {
    return false;
  }
}

/**
 * 新課 VIP 優先窗口檢查
 * @returns {{allowed:boolean, until?:Date}}
 */
function checkVipPriorityWindow(db, cls, userId, now = new Date()) {
  const hours = Number(cls && cls.vip_priority_hours) || 0;
  if (!hours) return { allowed: true };
  // SQLite datetime('now') 係 UTC 但冇時區標記 → 補 Z，避免當成本地時間
  const raw = String((cls && cls.created_at) || "");
  const iso = /Z$|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(" ", "T") + "Z";
  const created = new Date(iso);
  if (isNaN(created)) return { allowed: true };
  const until = new Date(created.getTime() + hours * 3600 * 1000);
  if (now >= until) return { allowed: true };
  if (isVipCustomer(db, userId)) return { allowed: true };
  return { allowed: false, until };
}

// ==================== 通行證改期（原子轉移） ====================

/**
 * 改期：只限通行證扣堂預約、原班開課前 ≥24 小時、同一個課程、目標班有位。
 * 唔會退回再重扣堂數（remaining_credits 不變），只係席位原子轉移。
 */
function rescheduleBooking({ bookingId, userId, targetScheduleId, isAdmin = false }) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  try { require("./class-seats").ensureSeatSchema(db); } catch (e) {}
  const passes = require("./passes");
  try { passes.ensureSchema(db); } catch (e) {}

  // 舊 DB 可能冇 updated_at
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    if (!cols.includes("updated_at")) db.exec("ALTER TABLE bookings ADD COLUMN updated_at TEXT");
  } catch (e) {}

  const fail = (status, error, code) => ({ status, body: { success: false, error, code } });

  const booking = db
    .prepare(
      `SELECT b.*, cs.start_time AS old_start, cs.end_time AS old_end
         FROM bookings b JOIN class_schedules cs ON cs.id = b.schedule_id
        WHERE b.id = ?`,
    )
    .get(bookingId);
  if (!booking) return fail(404, "找唔到呢個預約", "BOOKING_NOT_FOUND");
  if (!isAdmin && booking.user_id !== userId) return fail(403, "呢個預約唔屬於你", "FORBIDDEN");
  if (booking.status !== "confirmed") return fail(400, "只有已確認嘅預約可以改期", "NOT_CONFIRMED");
  if (!booking.pass_id) return fail(400, "只有通行證預約可以自助改期", "NOT_PASS_BOOKING");

  const target = db
    .prepare(
      `SELECT id, class_id, start_time, end_time, status, max_participants, enrolled_count, own_reserved
         FROM class_schedules WHERE id = ?`,
    )
    .get(targetScheduleId);
  if (!target) return fail(404, "目標班次不存在", "TARGET_NOT_FOUND");
  if (target.id === booking.schedule_id) return fail(400, "已經係呢個班次", "SAME_SCHEDULE");
  if (target.class_id !== booking.class_id) return fail(400, "只可以改去同一個課程嘅班次", "TARGET_CLASS_MISMATCH");

  const hoursTo = (t) => {
    const raw = String(t || "");
    const iso = /Z|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(" ", "T") + "+08:00";
    return (new Date(iso).getTime() - Date.now()) / 3600000;
  };
  if (!(hoursTo(booking.old_start) >= 24)) {
    return fail(400, "開課前 24 小時內不可改期", "RESCHEDULE_WINDOW_CLOSED");
  }
  if (target.status === "cancelled" || hoursTo(target.start_time) <= 0) {
    return fail(409, "目標班次已取消或已開始", "TARGET_UNAVAILABLE");
  }
  const seats = Math.max(1, Number(booking.group_size) || 1);
  let termHold = 0;
  try { termHold = require("./coach-term").termCountForSchedule(db, target.id); } catch (e) {}
  if (Number(target.enrolled_count) + seats > Number(target.max_participants) - (Number(target.own_reserved) || 0) - termHold) {
    return fail(409, "目標班次已滿額", "TARGET_FULL");
  }
  const dup = db
    .prepare(
      "SELECT id FROM bookings WHERE user_id = ? AND schedule_id = ? AND status IN ('confirmed','pending_payment') AND id <> ? LIMIT 1",
    )
    .get(booking.user_id, targetScheduleId, bookingId);
  if (dup) return fail(409, "你已經預約咗目標班次", "DUPLICATE_TARGET");

  const move = db.transaction(() => {
    const dec = db
      .prepare("UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ? AND enrolled_count > 0")
      .run(seats, booking.schedule_id);
    if (dec.changes !== 1) throw Object.assign(new Error("舊班次名額異常"), { http: 409, code: "OLD_SLOT_INVALID" });

    const inc = db
      .prepare(
        `UPDATE class_schedules SET enrolled_count = enrolled_count + ? WHERE id = ? AND enrolled_count + ? <= max_participants - COALESCE(own_reserved,0) - COALESCE((SELECT COUNT(*) FROM coach_term_enrollments e WHERE e.class_id = class_schedules.class_id),0)`,
      )
      .run(seats, target.id, seats);
    if (inc.changes !== 1) throw Object.assign(new Error("目標班次已滿額"), { http: 409, code: "TARGET_FULL" });

    db.prepare("UPDATE bookings SET schedule_id = ?, updated_at = datetime('now') WHERE id = ?").run(target.id, bookingId);
  });

  try {
    move.immediate();
  } catch (e) {
    return fail(e.http || 500, e.message || "改期失敗", e.code || "RESCHEDULE_FAILED");
  }

  // 非關鍵：審計 + timeline（失敗唔影響改期結果）
  try {
    const { audit } = require("./audit");
    audit({
      actionType: "booking.rescheduled",
      entityType: "booking",
      entityId: bookingId,
      userId,
      oldValues: { schedule_id: booking.schedule_id, start_time: booking.old_start },
      newValues: { schedule_id: target.id, start_time: target.start_time },
      description: `通行證改期：${booking.old_start} → ${target.start_time}（不扣堂）`,
    });
  } catch (e) {}
  try {
    require("./booking-events").logBookingEvent({
      bookingId,
      event: "rescheduled",
      fromStatus: "confirmed",
      toStatus: "confirmed",
      actor: userId,
      meta: { from_schedule: booking.schedule_id, to_schedule: target.id },
    });
  } catch (e) {}

  return {
    status: 200,
    body: {
      success: true,
      message: "改期成功",
      new_schedule_id: target.id,
      start_time: target.start_time,
      end_time: target.end_time,
      remaining_credits: booking.pass_id
        ? (db.prepare("SELECT remaining_credits FROM user_passes WHERE id = ?").get(booking.pass_id) || {}).remaining_credits
        : null,
    },
  };
}

// ==================== Core: Create Booking ====================

function createBooking(req, options = {}) {
  const { schedule_id, class_id, payment_type, penalty_consent } = req.body;
  // 👨‍👩‍👧 家長代報名（未成年人）
  const attendee = req.body.attendee || null;
  const attendeeType = attendee && attendee.type === "child" ? "child" : "self";
  // 👨‍👩‍👧 家長代報名法律一致性（2026-10-27）：
  // 未成年人報名必須有「學員姓名」＋「法定監護人姓名」＋「監護人同意」，
  // 否則免責聲明等於由未成年人自行簽署，合約效力有瑕疵。
  if (attendeeType === "child") {
    const childName = String((attendee && attendee.childName) || "").trim();
    const childAge = Number(attendee && attendee.childAge);
    const guardianName = String(
      (attendee && attendee.waiver && attendee.waiver.guardianName) || "",
    ).trim();
    const agreed = !!(attendee && attendee.waiver && attendee.waiver.agreed);
    if (childName.length < 2) {
      return {
        status: 400,
        body: { success: false, error: "請填寫學員（子女）全名，將用於證書印製", code: "CHILD_NAME_REQUIRED" },
      };
    }
    if (!(childAge >= 3 && childAge <= 17)) {
      return {
        status: 400,
        body: { success: false, error: "請填寫學員年齡（3–17 歲）", code: "CHILD_AGE_INVALID" },
      };
    }
    if (guardianName.length < 2) {
      return {
        status: 400,
        body: {
          success: false,
          error: "未成年人報名必須由家長／法定監護人代簽，請填寫監護人全名",
          code: "GUARDIAN_NAME_REQUIRED",
        },
      };
    }
    if (!agreed) {
      return {
        status: 400,
        body: { success: false, error: "請由監護人勾選確認免責聲明及風險條款", code: "GUARDIAN_CONSENT_REQUIRED" },
      };
    }
  }
  let amount = req.body.amount;
  const promo_code = req.body.promo_code || req.body.promoCode;
  // credits override 只可以由伺服器內部（batch promo）傳入，唔可以信 req.body
  let creditsOverride =
    options.creditsOverride != null ? Number(options.creditsOverride) : undefined;

  if (!schedule_id || !class_id || !payment_type) {
    return { status: 400, body: { success: false, error: "缺少預約資料" } };
  }

  // 🔒 2026-10-19：只接受已知付款方式（原本傳 "free" 或其他字串 → 直接 confirmed + paid，金額 0）
  const ALLOWED_PAYMENT_TYPES = ["single", "credits", "corporate", "membership_trial", "free", "pass"];
  if (!ALLOWED_PAYMENT_TYPES.includes(payment_type)) {
    return { status: 400, body: { success: false, error: "付款方式無效" } };
  }
  if (payment_type === "pass") {
    return {
      status: 410,
      body: {
        success: false,
        code: "PRODUCT_DISCONTINUED",
        error: "通行證已停售，新預約不可以扣堂。請改用 Credits（堂費 ÷ 10，保留兩位小數）。",
      },
    };
  }

  // 👥 三人同行（2026-10-20）：只限單次付款／Credits
  const groupSize = Number(req.body.group_size) === 3 ? 3 : 1;
  if (groupSize === 3 && !["single", "credits"].includes(payment_type)) {
    return { status: 400, body: { success: false, error: "三人同行只適用於單次付款或 Credits" } };
  }

  const db = getDb();
  db.pragma("foreign_keys = ON");
  ensureAttendeeColumns(db);
  ensureLegalColumns(db);

  // 🧪 示範班次報名開關（2026-11-30 David：要跑到付款頁）
  // 預設開放報名；platform_settings.demo.bookable=0 才回復候補模式。
  if (demoMode.demoBookingBlocked(db, class_id)) {
    return {
      status: 409,
      body: {
        success: false,
        code: "DEMO_CLASS",
        error: "呢班係示範班次，暫未開放報名。想第一時間知幾時正式開班，請 WhatsApp 我哋留位。",
      },
    };
  }

  // 🎫 4 堂通行證：先驗證擁有權／有效期／餘額（真正扣堂喺 transaction 內原子執行）
  const passes = require("./passes");
  try { passes.ensureSchema(db); } catch (e) {}
  let passId = null;
  if (payment_type === "pass") {
    passId = String(req.body.pass_id || "").trim();
    if (!passId) {
      return { status: 400, body: { success: false, error: "缺少通行證編號", code: "PASS_ID_REQUIRED" } };
    }
    const chk = passes.findUsable(db, passId, req.user);
    if (!chk.ok) {
      return { status: chk.code === "PASS_FORBIDDEN" ? 403 : 400, body: { success: false, error: chk.error, code: chk.code } };
    }
    amount = 0;
  }

  // 1. Penalty consent
  const consent = checkPenaltyConsent(db, req.user.id, penalty_consent);
  if (!consent.ok) {
    return { status: 400, body: { error: consent.error, code: consent.code } };
  }

  // 2. Trial checks
  if (payment_type === "membership_trial") {
    const creditCheck = checkTrialCreditEligibility(db, req.user.id, class_id);
    if (!creditCheck.ok) {
      return { status: 400, body: { error: creditCheck.error, required_credits: creditCheck.required_credits, current_credits: creditCheck.current_credits } };
    }
    const trialCheck = checkTrialEligibility(db, req.user.id);
    if (!trialCheck.ok) {
      return { status: 403, body: { success: false, error: trialCheck.error } };
    }
  }

  // 3. Validate schedule
  const schedule = db
    .prepare(
      "SELECT * FROM class_schedules WHERE id = ? AND status = 'available'",
    )
    .get(schedule_id);
  if (!schedule) {
    return { status: 404, body: { success: false, error: "該時段不存在或已滿" } };
  }

  // 🔒 2026-10-19：時段必須屬於同一課程（否則可以用平班價錢 book 貴班嘅位）
  if (schedule.class_id !== class_id) {
    return { status: 400, body: { success: false, error: "時段與課程不相符" } };
  }

  // 3.1 課程狀態 / 是否已開放預約（資料未齊嘅活動只展示、唔收預約）
  const clsGuard = db
    .prepare("SELECT status, booking_open, created_at, vip_priority_hours FROM classes WHERE id = ?")
    .get(class_id);
  if (!clsGuard || clsGuard.status !== "active") {
    return { status: 400, body: { success: false, error: "此課程已完結或已下架" } };
  }
  // 時段明確開放（放出剩餘席位）可以預約，即使課程本身仍係內部。
  // 時段明確關閉就唔收，同探索頁 COALESCE(schedule, class) 一致。
  const scheduleExplicit = schedule.booking_open;
  const scheduleOpen = scheduleExplicit == null
    ? Number(clsGuard.booking_open == null ? 1 : clsGuard.booking_open) === 1
    : Number(scheduleExplicit) === 1;
  if (!scheduleOpen) {
    return { status: 400, body: { success: false, error: "此課程暫未開放預約，敬請期待" } };
  }

  // 3.1.1 VIP 優先預約：新課開放頭 24 小時只限 VIP
  const vipWin = checkVipPriorityWindow(db, clsGuard, req.user.id);
  if (!vipWin.allowed) {
    const untilStr = vipWin.until
      ? vipWin.until.toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong", hour12: false })
      : "";
    return {
      status: 403,
      body: {
        success: false,
        error: `此課程設 VIP 優先預約，${untilStr} 起開放給所有會員`,
        code: "VIP_PRIORITY",
        vip_only_until: vipWin.until ? vipWin.until.toISOString() : null,
      },
    };
  }

  // 3.2 預約期：只接受「未開始」而且「未來 2 個月內」嘅課堂
  {
    // 統一時間解析：DB 冇時區標記時當 UTC（同 API 一致），避免本機時區落差 8 小時
    const _raw = String(schedule.start_time || "");
    const _iso = /Z|[+-]\d\d:?\d\d$/.test(_raw) ? _raw : _raw.replace(" ", "T") + "Z";
    const _start = new Date(_iso);
    const _max = new Date();
    _max.setMonth(_max.getMonth() + 2);
    if (isNaN(_start)) {
      return { status: 400, body: { success: false, error: "時段資料有誤" } };
    }
    // 已開始／已過去嘅堂唔可以 book（容許 1 分鐘網絡延遲）
    if (_start.getTime() < Date.now() - 60 * 1000) {
      return { status: 400, body: { success: false, error: "此課堂已開始或已過去，無法預約" } };
    }
    if (_start > _max) {
      return { status: 400, body: { success: false, error: "課程只開放未來 2 個月內預約" } };
    }
  }

  // 3.5 優惠碼（只適用於單次付款；用伺服器端課程價計算，唔信 client amount）
  let promoApply = null;
  let promoFinalPrice = null; // 每位／每 booking 折後價（用於三人同行一次折扣）
  if (promo_code && (payment_type === "single" || payment_type === "credits")) {
    const clsRow = db.prepare("SELECT price_hkd FROM classes WHERE id = ?").get(class_id);
    const v = validatePromo(db, {
      code: promo_code,
      basePrice: clsRow ? clsRow.price_hkd : 0,
      classId: class_id,
      userId: req.user.id,
      // 批量落單已用整張單人數校驗過門檻，逐堂建立時沿用同一數量
      // 三人同行套票 = 3 位；最少年齡／人數門檻要計埋
      quantity: options.promoQuantity != null ? Number(options.promoQuantity) : groupSize,
    });
    if (!v.ok) return { status: 400, body: { success: false, error: v.error } };
    amount = v.final_price;
    promoFinalPrice = Number(v.final_price) || 0;
    promoApply = v.promo;
    // 用 credits 付款：扣折後應付金額 ÷ 10（$95 → 9.5；$72.5 → 7.25），保留 2 位小數
    if (payment_type === "credits") creditsOverride = hkdToCredits(v.final_price);
  }

  // 4-9. 原子化：釋放過期 hold → 佔位 → 重複檢查 → 扣款 → 寫 booking row
  //      任何一步失敗 → 成個 transaction 回滾（避免 enrolled_count / credits 洩漏）
  //      （fire-and-forget 嘅通知/審計/ledger 留喺 commit 之後）
  const bookingId = uuidv4();
  const bookingRef = generateBookingRef();
  let holdUntilOuter = null; // 由 transaction 內寫入，回應用
  const bookingStatus =
    payment_type === "single" ? "pending_payment" : "confirmed";
  const paymentStatus = payment_type === "single" ? "pending" : "paid";

  let partnerInfo = null;
  let corporateDeduction = null;
  let usedCredits = null;
  let groupInviteCode = null;
  // 💰 人手調價優先（後台可隨時改；冇調價就用原價）
  const _eff = require("./effective-price").getEffective(db, class_id);
  const clsPricing = _eff
    ? { price_hkd: _eff.price_hkd, credits_cost: _eff.credits_cost }
    : db.prepare("SELECT price_hkd, credits_cost FROM classes WHERE id = ?").get(class_id);

  // 🔒 2026-10-19：只有真正免費（HK$0 + 0 credits）嘅活動可以用 free 預約
  if (payment_type === "free") {
    const p = Number(clsPricing && clsPricing.price_hkd) || 0;
    const c = Number(clsPricing && clsPricing.credits_cost) || 0;
    if (p > 0 || c > 0) {
      return { status: 400, body: { success: false, error: "此課程需要付費，請選擇付款方式" } };
    }
  }

  const bookingFlow = db.transaction(() => {
    // 4. Release expired holds
    releaseExpiredHolds(db, schedule_id);

    // 5. Capacity check (atomic conditional update)
    const capResult = incrementEnrolledCount(db, schedule_id, groupSize);
    if (capResult.changes === 0) {
      // 併發超賣防線：條件式 UPDATE 失敗 = 名額已滿（原子性，唔會出現 11 人上 10 人場）
      throw new BookingFlowError({
        status: 409,
        body: { success: false, error: "該時段名額已滿", code: "CLASS_FULL" },
      });
    }

    // 6. Duplicate check
    //    同行加位（同一張單第二個位）由訪客流程明確開啟，其他入口維持封鎖
    const existing = options.allowDuplicateSeat ? null : findExistingBookingForUser(db, req.user.id, schedule_id);
    if (existing) {
      if (existing.status === "pending_payment") {
        if (existing.fps_reference || existing.payme_reference || existing.payment_reported_at) {
          throw new BookingFlowError({
            status: 409,
            body: {
              success: false,
              code: "PAYMENT_REVIEW_PENDING",
              error: "你已提交付款資料，正等待核實（一般 10–15 分鐘），請勿重複轉帳。",
              booking_reference: existing.booking_reference,
            },
          });
        }
        throw new BookingFlowError({
          status: 200,
          body: {
            message: "你有一個未完成付款的預約，請繼續付款",
            booking_id: existing.id,
            // 續付時前端要計「實際應付總額」同顯示轉帳備註，
            // 缺呢兩個欄位會令付款頁顯示 HK$0.00 及冇預約編號。
            booking_reference: existing.booking_reference,
            amount: Number(existing.amount) || 0,
            hold_until: existing.hold_until || null,
            status: "pending_payment",
            requires_payment: true,
          },
        });
      }
      throw new BookingFlowError({
        status: 409,
        body: { success: false, error: "你已經預約了此課程時段" },
      });
    }

    // 7. Payment processing
    if (payment_type === "credits") {
      // 應付港幣 ÷ 10，保留 2 位小數。
      // 舊資料 credits_cost = Math.round(price/10)（$145 存成 15）唔可以覆蓋 price/10。
      // credits_cost 為 0／空仍然用價錢，唔會變免費。人手設定而且唔係舊四捨五入嘅值保留。
      const priceHkd = Number(clsPricing && clsPricing.price_hkd) || 0;
      const storedRaw = Number(clsPricing && clsPricing.credits_cost) || 0;
      const normalizedStored = storedRaw > 0 ? normalizeCreditsCost(storedRaw, priceHkd) : 0;
      // 優惠碼可以令應付變成 0。0 係有效 override；冇傳 override 先至用正價。
      const hasOverride = creditsOverride != null && Number.isFinite(Number(creditsOverride));
      const override = hasOverride ? roundCredits(Number(creditsOverride)) : null;
      let baseCost = override != null && override > 0
        ? override
        : (normalizedStored > 0 ? normalizedStored : normalizeCreditsCost(0, priceHkd));
      // 🔒 私人時段：credits 成本最少 = 價錢（1 credit = HK$10，2 位小數），
      // 防「HK$280 私人班用 3 credits（HK$30）就買到」
      const privClass = classIsPrivate(db, class_id);
      if (privClass.isPrivate) {
        const floor = atLeastPriceCredits(baseCost, priceHkd);
        if (floor > baseCost) {
          console.warn(
            `⚑ [CREDITS] private class ${class_id} credits_cost=${baseCost} < 價錢 ${priceHkd}，已用 ${floor} credits`,
          );
          baseCost = floor;
        }
      }
      if (storedRaw <= 0 && !(override > 0) && baseCost > 0) {
        console.warn(
          `⚠️ [CREDITS] class ${class_id} credits_cost=${storedRaw} 但 price=${priceHkd}，已用 ${baseCost} credits 計價`,
        );
      }
      // 三人同行：先計 3 位總額（8 折），優惠碼只折一次（唔好被 ×2.4 放大）
      // 有優惠碼時正價用正規化後嘅 credits（舊整數 15 → 14.5），唔好用未修正嘅儲存值。
      // credits_cost 為 0 時沿用今次 baseCost，同以前「冇正價就用 override」一致。
      const listCost = normalizedStored > 0 ? normalizedStored : baseCost;
      const grossUnit = override != null ? Math.max(listCost, override) : baseCost;
      const promoDiscountCr = override != null ? Math.max(0, listCost - override) : 0;
      const groupCost = roundCredits(
        grossUnit * groupSize * (groupSize === 3 ? 0.8 : 1) - promoDiscountCr,
      );
      const result = deductCredits(db, req.user.id, class_id, groupCost, {
        source: "booking",
        referenceId: bookingId,
        description: `預約課堂（${class_id}）`,
        startTime: schedule && schedule.start_time,
      });
      if (!result.ok) {
        throw new BookingFlowError({
          status: 400,
          body: { success: false, error: result.error },
        });
      }
      usedCredits = result.creditsCost;
    }

    // 🎁 迎新半價：扣一半 credits（每次新用戶只限一次）
    if (payment_type === "membership_trial") {
      const baseCredits = normalizeCreditsCost(
        Number(clsPricing && clsPricing.credits_cost) || 0,
        clsPricing && clsPricing.price_hkd,
      ) || 12;
      const half = trialCreditsCost(baseCredits, db);
      const result = deductCredits(db, req.user.id, class_id, half, {
        source: "trial",
        referenceId: bookingId,
        description: `迎新半價優惠（原價 ${baseCredits} credits）`,
        applyPeak: false,
      });
      if (!result.ok) {
        throw new BookingFlowError({
          status: 400,
          body: { success: false, error: result.error },
        });
      }
      usedCredits = result.creditsCost;
    }

    if (payment_type === "corporate") {
      const result = processCorporatePayment(db, req.user.id, class_id);
      if (!result.ok) {
        throw new BookingFlowError({
          status: 400,
          body: { error: result.error },
        });
      }
      corporateDeduction = result.deduction;
    }

    // 7.5 金額以伺服器計算為準（唔信 client amount）
    if (payment_type === "credits" && usedCredits != null) {
      amount = Math.round(usedCredits * 10 * 100) / 100;
    } else if (payment_type === "membership_trial" && usedCredits != null) {
      amount = Math.round(usedCredits * 10 * 100) / 100;
    } else if (payment_type === "single") {
      const unitPrice = Number(clsPricing && clsPricing.price_hkd) || 0;
      const unitAmount = promoApply ? promoFinalPrice : unitPrice;
      if (groupSize === 3) {
        const gross = unitPrice * 3 * 0.8;
        const disc = promoApply ? Math.max(0, unitPrice - promoFinalPrice) : 0;
        amount = Math.round(Math.max(0, gross - disc) * 100) / 100;
      } else {
        amount = unitAmount;
      }
    }
    if (groupSize === 3 && !groupInviteCode) {
      const abc = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
      let code = "ZP";
      for (let i = 0; i < 5; i++) code += abc[Math.floor(Math.random() * abc.length)];
      groupInviteCode = code;
    }

    // 8. Partner commission
    partnerInfo = computePartnerCommission(db, class_id, amount || 0);

    // 9. Create booking record
    holdUntilOuter = insertBookingRow(
      db,
      { bookingId, bookingRef, userId: req.user.id, scheduleId: schedule_id, classId: class_id, paymentType: payment_type, paymentStatus, bookingStatus, amount: amount || 0, groupSize, groupInviteCode, attendee,
        meta: { ip: req.ip || (req.headers && (req.headers["x-forwarded-for"] || "").split(",")[0].trim()) || "", ua: (req.headers && req.headers["user-agent"]) || "" } },
      partnerInfo,
    );
    if (promoApply) redeemPromo(db, promoApply.id, req.user.id, bookingId, amount);

    // 🎫 新預約不再扣 Pass 堂數。上面已拒絕 payment_type=pass；這裡再擋一次，避免扣堂。
    if (payment_type === "pass") {
      throw new BookingFlowError({
        status: 410,
        body: {
          success: false,
          code: "PRODUCT_DISCONTINUED",
          error: "通行證已停售，新預約不可以扣堂。請改用 Credits（堂費 ÷ 10，保留兩位小數）。",
        },
      });
      const priv = classIsPrivate(db, class_id);
      const passUnits = priv.isPrivate ? resolvePrivateUnits(priv.maxAttendees, null) : 1;
      passes.redeemUnitsInTx(db, { passId, userId: req.user.id, bookingId, units: passUnits });
      if (hasColumn(db, "bookings", "units_consumed")) {
        db.prepare("UPDATE bookings SET pass_id = ?, units_consumed = ? WHERE id = ?").run(passId, passUnits, bookingId);
      } else {
        db.prepare("UPDATE bookings SET pass_id = ? WHERE id = ?").run(passId, bookingId);
      }
      amount = 0;
    }
  });

  try {
    bookingFlow();
  } catch (e) {
    if (e instanceof BookingFlowError) return e.response;
    throw e;
  }

  if (bookingStatus === "confirmed") {
    try { require("./term-booking-link").safeLinkBooking(db, bookingId); } catch (e) {}
  }

  // 10. Read related info
  let classInfo, coachInfo, scheduleTimes;
  try {
    classInfo = db
      .prepare(
        "SELECT title, venue_name, coach_id, price_hkd, category FROM classes WHERE id = ?",
      )
      .get(class_id);
    coachInfo = db
      .prepare("SELECT name FROM users WHERE id = ?")
      .get(classInfo?.coach_id || null);
    scheduleTimes = db
      .prepare("SELECT start_time, end_time FROM class_schedules WHERE id = ?")
      .get(schedule_id);
  } catch (e) {
    // Non-critical
  }

  // 11. Fire-and-forget: notifications, tracking, audit, blockchain
  sendBookingNotifications(req, bookingId, classInfo, coachInfo, scheduleTimes, null, bookingStatus, amount);
  trackUserActionAsync(req.user.id, class_id, classInfo?.category);
  trackBookingAudit(bookingId, req.user.id, null, bookingStatus, req);

  // Include pricing formula version in booking blockchain record
  const creditConversion = {
    version: 2,
    rate: "1 Credit = HK$10",
    formula: "credits = round(hkd / 10, 2dp), 1 Credit = HK$10",
    effective_from: "2026-07-05",
  };

  writeBookingBlock({
    entityId: bookingId,
    blockData: {
      booking_reference: bookingRef,
      user_id: req.user.id,
      class_id,
      schedule_id,
      amount: amount || 0,
      payment_type,
      status: bookingStatus,
      payment_status: paymentStatus,
      action: "created",
      credit_conversion: creditConversion,
      calculation: classInfo?.credits_cost
        ? `${classInfo.credits_cost}cr × HK$10 = HK$${classInfo.credits_cost * 10}`
        : `HK$${amount || 0} ÷ 10 = ${hkdToCredits(amount || 0)}cr`,
    },
  });

  // 11b. Ledger double-entry（非 single 已即時 confirmed/paid 嘅 booking）
  if (bookingStatus === "confirmed" && (amount || 0) > 0) {
    try {
      postBookingLedger(
        bookingId,
        req.user.id,
        amount || 0,
        payment_type === "credits" ? "credits" : "cash",
        partnerInfo?.platform_commission_rate,
      );
    } catch (ledgerErr) {
      console.error("⚠️ Ledger entry failed (createBooking):", ledgerErr.message);
      try {
        audit({
          actionType: "ledger_write_failed",
          entityType: "booking",
          entityId: bookingId,
          userId: req.user.id,
          description: `Ledger 寫入失敗 (createBooking): ${ledgerErr.message}`,
        });
      } catch (_e) {}
    }
  }

  return {
    status: 201,
    body: {
      message:
        "預約成功" +
        (bookingStatus === "pending_payment" ? "，請完成付款" : ""),
      booking_id: bookingId,
      booking_reference: bookingRef,
      status: bookingStatus,
      payment_status: paymentStatus,
      requires_payment: bookingStatus === "pending_payment",
      class: classInfo
        ? {
            title: classInfo.title,
            venue: classInfo.venue_name,
            price: classInfo.price_hkd,
          }
        : null,
      amount: amount,
      original_amount: Number((classInfo && classInfo.price_hkd) || 0),
      schedule: scheduleTimes
        ? (() => {
            const lp = localPartsOf(parseDbTime(scheduleTimes.start_time));
            const le = localPartsOf(parseDbTime(scheduleTimes.end_time));
            return {
              start_time: scheduleTimes.start_time,
              end_time: scheduleTimes.end_time,
              local_date: lp.date,
              local_time: lp.time,
              local_end_time: le.time,
              timezone: HK_TZ,
            };
          })()
        : null,
      corporate: corporateDeduction || null,
      group_size: groupSize,
      group_invite_code: groupInviteCode,
      pass: payment_type === "pass"
        ? passes.shape(db.prepare("SELECT * FROM user_passes WHERE id = ?").get(passId))
        : null,
      payment_type,
      ...(bookingStatus === "pending_payment"
        ? { hold_until: holdUntilOuter, hold_minutes: holdMinutes(db) }
        : {}),
    },
  };
}

// ==================== Complete Payment ====================

function completePayment(req) {
  // 🚫 安全（2026-10-19）：唔可以靠客戶自行提交參考編號就確認付款
  // FPS/PayMe 必須經管理員核對銀行紀錄；Stripe 必須經 webhook 驗證。
  return {
    status: 403,
    body: {
      success: false,
      code: "MANUAL_PAYMENT_REVIEW_REQUIRED",
      error: "付款需要管理員核實。請使用「我已付款，提交核實」功能（FPS／PayMe），或信用卡付款。",
    },
  };

  /* eslint-disable no-unreachable */
  const { payment_method, payment_reference, amount } = req.body;
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const booking = db
    .prepare(
      "SELECT * FROM bookings WHERE id = ? AND user_id = ? AND status = 'pending_payment'",
    )
    .get(req.params.id, req.user.id);

  if (!booking) {
    return { status: 404, body: { success: false, error: "未找到待付款的預約" } };
  }

  // Update booking
  const updateFields = [
    "status = 'confirmed'",
    "payment_status = 'paid'",
    "amount = ?",
  ];
  const updateParams = [amount || booking.amount || 0];

  if (payment_method === "stripe" && payment_reference) {
    updateFields.push("stripe_payment_intent_id = ?");
    updateParams.push(payment_reference);
  } else if (payment_method === "fps" && payment_reference) {
    updateFields.push("fps_reference = ?");
    updateParams.push(payment_reference);
  } else if (payment_method === "payme" && payment_reference) {
    updateFields.push("payme_reference = ?");
    updateParams.push(payment_reference);
  }

  updateParams.push(req.params.id);
  db.prepare(
    `UPDATE bookings SET ${updateFields.join(", ")} WHERE id = ?`,
  ).run(...updateParams);
  try { require("./term-booking-link").safeLinkBooking(db, req.params.id); } catch (e) {}

  // Record transaction
  const refField =
    payment_method === "stripe"
      ? "stripe_payment_intent_id"
      : payment_method === "fps"
        ? "fps_reference"
        : "payme_reference";

  db.prepare(
    `INSERT INTO transactions (id, user_id, type, amount, payment_method, ${refField}, status)
     VALUES (?, ?, 'single_booking', ?, ?, ?, 'completed')`,
  ).run(
    uuidv4(),
    req.user.id,
    amount || booking.amount || 0,
    payment_method || "fps",
    payment_reference || null,
  );

  // Ledger double-entry
  try {
    postBookingLedger(
      req.params.id,
      req.user.id,
      amount || booking.amount || 0,
      payment_method || "fps",
    );
  } catch (ledgerErr) {
    console.error("⚠️ Ledger entry failed (completePayment):", ledgerErr.message);
    try {
      audit({
        actionType: "ledger_write_failed",
        entityType: "booking",
        entityId: req.params.id,
        userId: req.user.id,
        description: `Ledger 寫入失敗 (completePayment): ${ledgerErr.message}`,
      });
    } catch (_e) {}
  }

  // Notifications
  const classDataNotif = db
    .prepare("SELECT title FROM classes WHERE id = ?")
    .get(booking.class_id);
  try {
    sendNotification("booking.confirmed", {
      recipient: req.user.id,
      data: {
        class_title: classDataNotif?.title || "—",
        date: "—",
        time: "—",
        venue: "—",
        coach_name: "—",
      },
    });
    sendNotification("coach.new_booking", {
      recipient: null,
      data: {
        student_name: req.user.name || "學生",
        class_title: classDataNotif?.title || "—",
      },
    });
  } catch (notifErr) {
    console.error("⚠️ 發送通知失敗:", notifErr.message);
  }

  // Audit
  try {
    trackPaymentChange(
      req.params.id,
      req.user.id,
      "pending",
      "paid",
      amount || booking.amount || 0,
      payment_method || "fps",
      req,
    );
  } catch (auditErr) {
    console.error("⚠️ Audit record failed:", auditErr.message);
  }

  // Blockchain
  try {
    writeBlock({
      entityType: "booking",
      entityId: booking.id,
      data: {
        booking_reference: booking.booking_reference,
        user_id: req.user.id,
        class_id: booking.class_id,
        schedule_id: booking.schedule_id,
        amount: amount || booking.amount || 0,
        payment_method: payment_method || "fps",
        payment_reference: payment_reference || null,
        status: "confirmed",
        payment_status: "paid",
        action: "payment_completed",
      },
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // 📒 v2.1 影子複式帳（ledger）：與現有流程並行，idempotent、永不影響結果
  if (process.env.LEDGER_SHADOW !== "0") {
    try {
      const { postBookingLedger } = require("./accounting");
      postBookingLedger(
        booking.id,
        req.user.id,
        amount || booking.amount || 0,
        payment_method || "fps",
      );
    } catch (ledErr) {
      console.error("⚠️ [LEDGER] shadow write failed:", ledErr.message);
    }
  }

  // 🕒 v2.1：付款成功 → commit hold
  try {
    require("./ledger-holds").commitHold(booking.id);
  } catch (holdErr) {
    console.error("⚠️ [HOLD] commit failed:", holdErr.message);
  }

  // 💳 v2.1：PaymentIntent 標記成功
  try {
    require("./payment-intents").upsertIntent({
      bookingId: booking.id,
      userId: booking.user_id,
      amount: amount || booking.amount || 0,
      method: payment_method || "fps",
      pspRef: payment_reference || null,
      state: "succeeded",
    });
  } catch (piErr) {
    console.error("⚠️ [PAYINTENT] update failed:", piErr.message);
  }

  // 🧾 v2.1：booking timeline
  try {
    require("./booking-events").logBookingEvent({
      bookingId: booking.id,
      event: "paid",
      fromStatus: "pending_payment",
      toStatus: "confirmed",
      actor: req.user.id,
      meta: { method: payment_method || "fps", amount: amount || booking.amount || 0 },
    });
  } catch (e) {}

  return {
    status: 200,
    body: {
      message: "付款成功，預約已確認！",
      booking_id: booking.id,
      status: "confirmed",
      payment_status: "paid",
    },
  };
}

// ==================== Cancel Booking ====================

/**
 * 取消費用比率（2026-10-17 David 定）：
 *   ≥72 小時（3 日）→ 0%
 *   24–72 小時（1–3 日）→ 50%
 *   <24 小時（當日）→ 100%
 */
function cancellationFeeRate(hoursUntil, db) {
  const freeHours = settingsSvc.num(db, "booking.cancel_free_hours", 72);
  const halfHours = settingsSvc.num(db, "booking.cancel_half_hours", 24);
  const halfRate = settingsSvc.num(db, "booking.cancel_half_rate", 0.5);
  const h = Number(hoursUntil);
  if (!isFinite(h)) return 1;
  if (h >= freeHours) return 0;
  if (h >= halfHours) return halfRate;
  return 1;
}

/**
 * 會籍權益：免費取消
 * - unlimited_cancel（高階/VIP Pass）→ 任何時間免罰
 * - free_cancel（所有 Pass，符合「開課前 3 日免費取消」）→ ≥72 小時免罰（<72 小時仍可免罰，屬 Pass 權益）
 * 未持有有效會籍 → 按原本政策收費
 */
function resolveCancellationFeeRate(_userId, _hoursUntilClass, baseRate) {
  // 會籍 free_cancel / unlimited_cancel 已停用。所有人用標準政策：
  // ≥72 小時 0%、24–72 小時 50%、不足 24 小時 100%。
  return baseRate;
}

function cancelBooking(req) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  const { reason } = req.body;
  ensureRefundColumns(db);

  const booking = db
    .prepare(
      `SELECT b.*, cs.start_time FROM bookings b
       JOIN class_schedules cs ON b.schedule_id = cs.id
       WHERE b.id = ?`,
    )
    .get(req.params.id);

  if (!booking) {
    return { status: 404, body: { success: false, error: "預約不存在" } };
  }

  const isOwner = booking.user_id === req.user.id;
  let isFamilyOwner = false;
  if (!isOwner) {
    isFamilyOwner = !!db
      .prepare(
        `SELECT 1 FROM family_members fm
           JOIN family_groups fg ON fg.id = fm.family_group_id
          WHERE fm.member_user_id = ? AND fg.owner_user_id = ? LIMIT 1`,
      )
      .get(booking.user_id, req.user.id);
  }
  if (!isOwner && !isFamilyOwner) {
    return { status: 403, body: { success: false, error: "你無權取消此預約" } };
  }

  // 🚫 安全（2026-10-19）：只可以取消未上堂嘅預約。原本重複取消會再次退 credits／退款、
  // 再減 enrolled_count（booking 已 cancelled 都照做）。
  if (!["pending_payment", "confirmed"].includes(booking.status)) {
    return {
      status: 400,
      body: { success: false, error: "此預約已經取消或已完成，唔可以再取消" },
    };
  }
  // 已提交付款證明、等 admin 核實：唔可以自助取消（錢可能已轉，取消會令退款冇人跟）
  if (
    booking.status === "pending_payment" &&
    (booking.fps_reference || booking.payme_reference || booking.payment_reported_at)
  ) {
    return {
      status: 409,
      body: {
        success: false,
        code: "PAYMENT_REVIEW_PENDING",
        error: "你已提交付款資料，正等待核實。如需取消，請 WhatsApp 9033 5538 由客服處理退款。",
      },
    };
  }

  // 🎫 次數 Pass：開課前 24 小時可自助取消，全額返還 1 堂（Phase 2.3）
  if (booking.payment_type === "pass" && booking.pass_id) {
    if (booking.status !== "confirmed") {
      return { status: 400, body: { success: false, error: "此預約尚未確認，無需取消" } };
    }
    const rawStart = String(booking.start_time);
    const startIso = /Z|[+-]\d\d:?\d\d$/.test(rawStart) ? rawStart : rawStart.replace(" ", "T") + "Z";
    const hoursUntil = (new Date(startIso) - Date.now()) / 3600000;
    if (hoursUntil < 24) {
      return {
        status: 400,
        body: {
          success: false,
          code: "LATE_CANCEL_REJECTED",
          error: "開課前 24 小時內不接受線上取消，堂數將不予返還",
          hours_until: Math.max(0, Math.round(hoursUntil * 10) / 10),
        },
      };
    }
    return _processPassCancel(db, booking, reason, req);
  }

  const isPendingPayment = booking.status === "pending_payment";

  // 取消政策（2026-10-17 David 定）：
  //   開課前 ≥3 日：免費取消（全退）
  //   開課前 1–3 日：扣 50%
  //   開課前 <1 日（含當日）：扣 100%
  let feeRate = 0;
  if (!isPendingPayment) {
    const now = new Date();
    const rawStart = String(booking.start_time);
    const classTime = new Date(/Z|[+-]\d\d:?\d\d$/.test(rawStart) ? rawStart : rawStart.replace(" ", "T") + "Z");
    const hoursUntilClass = (classTime - now) / (1000 * 60 * 60);
    if (hoursUntilClass < 0) {
      return { status: 400, body: { success: false, error: "課程已開始，無法取消" } };
    }
    feeRate = resolveCancellationFeeRate(
      req.user.id,
      hoursUntilClass,
      cancellationFeeRate(hoursUntilClass, db),
    );
  }

  return _processNormalCancel(db, booking, reason, req, feeRate);
}

function releasePrivateSlot(db, booking) {
  if (!booking || !booking.slot_id) return;
  try {
    db.prepare("UPDATE coach_availability_slots SET status='available' WHERE id=? AND status='booked'").run(booking.slot_id);
    db.prepare("UPDATE class_schedules SET status='available', booking_open=1 WHERE id=?").run(booking.schedule_id);
  } catch (e) {}
}

function _processLateCancel(db, booking, hoursUntilClass, reason, req) {
  db.prepare(
    "UPDATE bookings SET status = 'cancelled', cancel_reason = ?, cancelled_at = datetime('now') WHERE id = ?",
  ).run(reason || null, booking.id);
  db.prepare(
    "UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?",
  ).run(Number(booking.group_size) || 1, booking.schedule_id);
  releasePrivateSlot(db, booking);

  // Notify waitlist
  try {
    const { autoNotifyOnCancel } = require("../routes/waitlist");
    autoNotifyOnCancel(booking.schedule_id, Math.max(1, Number(booking.group_size) || 1));
  } catch (e) {}

  // Penalty log
  try {
    const classCost = db
      .prepare("SELECT credits_cost FROM classes WHERE id = ?")
      .get(booking.class_id);
    db.prepare(
      `INSERT INTO penalty_logs (id, booking_id, user_id, type, class_cost, penalty_credits, status, reason, created_at)
       VALUES (?, ?, ?, 'late_cancel', ?, 0, 'applied', ?, datetime('now'))`,
    ).run(
      uuidv4(),
      booking.id,
      req.user.id,
      classCost?.credits_cost || 0,
      `遲取消（${hoursUntilClass.toFixed(1)}小時前）：已使用的 ${classCost?.credits_cost || 0} Credits 唔退還`,
    );
  } catch (e) {
    console.error("[PENALTY] late-cancel log error:", e.message);
  }

  // Audit
  try {
    trackBookingChange(booking.id, req.user.id, booking.status, "cancelled", req);
  } catch (e) {}

  // Blockchain
  try {
    writeBlock({
      entityType: "booking",
      entityId: booking.id,
      data: {
        booking_reference: booking.booking_reference,
        user_id: req.user.id,
        class_id: booking.class_id,
        schedule_id: booking.schedule_id,
        amount: booking.amount || 0,
        status: "cancelled",
        action: "late_cancelled",
        hours_before_class: hoursUntilClass,
        credits_forfeited: true,
        refunded: false,
      },
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // Notification
  try {
    sendNotification("booking.cancelled", {
      recipient: req.user.id,
      data: {
        booking_reference: booking.booking_reference,
        class_title: booking.class_title || "your class",
        date: booking.start_time || "",
      },
    });
  } catch (e) {}

  // 🕒 v2.1：遲取消 → void hold
  try {
    require("./ledger-holds").voidHold(booking.id, "late_cancelled");
  } catch (e) {}
  // 🧾 v2.1：booking timeline
  try {
    require("./booking-events").logBookingEvent({
      bookingId: booking.id, event: "cancelled", fromStatus: booking.status,
      toStatus: "cancelled", actor: req.user.id, meta: { late: true },
    });
  } catch (e) {}

  try { require("./term-booking-link").safeReleaseBooking(db, booking.id); } catch (e) {}

  return {
    status: 200,
    body: {
      message:
        "預約已取消（遲取消）。由於距離開課不足 12 小時，已使用的 Credits 唔會退還。",
      late_cancel: true,
      credits_forfeited: true,
    },
  };
}

function _processPassCancel(db, booking, reason, req) {
  const passes = require("./passes");
  const { audit } = require("./audit");
  let inTx = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTx = true;
    const upd = db
      .prepare(
        `UPDATE bookings
            SET status='cancelled', cancel_reason=?, cancelled_at=datetime('now'),
                attendance_status='leave_excused', cancelled_by_user_id=?
          WHERE id=? AND status='confirmed'`,
      )
      .run(reason || "user_self_cancel", req.user.id, booking.id);
    if (upd.changes !== 1) {
      db.exec("ROLLBACK");
      inTx = false;
      return { status: 409, body: { success: false, error: "此預約已被取消" } };
    }
    db.prepare(
      "UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?",
    ).run(Number(booking.group_size) || 1, booking.schedule_id);

    const restored = passes.restoreInTx(db, { passId: booking.pass_id, bookingId: booking.id });
    if (booking.slot_id) {
      try {
        db.prepare("UPDATE coach_availability_slots SET status='available' WHERE id=?").run(booking.slot_id);
        db.prepare("UPDATE class_schedules SET status='available', booking_open=1 WHERE id=?").run(booking.schedule_id);
      } catch (e) {}
    }
    const passRow = db
      .prepare("SELECT remaining_credits,status,expires_at FROM user_passes WHERE id=?")
      .get(booking.pass_id);
    db.exec("COMMIT");
    inTx = false;

    try {
      audit({
        actionType: "booking.cancelled_with_refund",
        entityType: "booking",
        entityId: booking.id,
        userId: req.user.id,
        newValues: {
          attendee_user_id: booking.user_id,
          pass_id: booking.pass_id,
          pass_refunded: restored,
          remaining_credits: passRow ? passRow.remaining_credits : null,
        },
        description: "學員 24 小時前自助取消，返還 1 堂",
      });
    } catch (e) {}
    try {
      const { autoNotifyOnCancel } = require("../routes/waitlist");
      autoNotifyOnCancel(booking.schedule_id, Math.max(1, Number(booking.group_size) || 1));
    } catch (e) {}
    try {
      const { sendNotification } = require("./notification");
      sendNotification("booking.cancelled", {
        recipient: booking.user_id,
        data: { booking_id: booking.id, message: "預約已取消，1 堂已退回 Pass。" },
      });
    } catch (e) {}

    try { require("./term-booking-link").safeReleaseBooking(db, booking.id); } catch (e) {}
    return {
      status: 200,
      body: {
        success: true,
        message: restored ? "預約已取消，1 堂已退回你的 Pass。" : "預約已取消。",
        pass_refunded: !!restored,
        remaining_credits: passRow ? passRow.remaining_credits : null,
      },
    };
  } catch (e) {
    if (inTx) {
      try { db.exec("ROLLBACK"); } catch (x) {}
    }
    console.error("[PASS CANCEL]", e.message);
    return { status: 500, body: { success: false, error: "取消預約失敗" } };
  }
}

function _processNormalCancel(db, booking, reason, req, feeRate) {
  feeRate = feeRate === 0.5 || feeRate === 1 ? feeRate : 0;
  // Credits／Pass／免費單唔會產生現金收入，取消費都唔可以計平台現金收入
  const _nonCash = ["credits", "pass", "free"].includes(String(booking.payment_type || ""));
  // 💰 取消保留費用（按政策）→ 100% 歸平台，教練零分成
  const _cancellationFee =
    feeRate > 0 && booking.payment_status === "paid" && Number(booking.amount) > 0 && !_nonCash
      ? Math.round(Number(booking.amount) * feeRate * 100) / 100
      : 0;
  db.prepare(
    "UPDATE bookings SET status = 'cancelled', cancel_reason = ?, cancelled_at = datetime('now'), cancellation_fee = ? WHERE id = ?",
  ).run(reason || null, _cancellationFee, booking.id);

  // 🕒 v2.1：取消 → void hold
  try {
    require("./ledger-holds").voidHold(booking.id, "cancelled");
  } catch (e) {}
  // 🧾 v2.1：booking timeline
  try {
    require("./booking-events").logBookingEvent({
      bookingId: booking.id, event: "cancelled", fromStatus: booking.status,
      toStatus: "cancelled", actor: req.user.id, meta: { reason: reason || null },
    });
  } catch (e) {}

  db.prepare(
    "UPDATE class_schedules SET enrolled_count = MAX(0, enrolled_count - ?) WHERE id = ?",
  ).run(Number(booking.group_size) || 1, booking.schedule_id);
  releasePrivateSlot(db, booking);

  // Notify waitlist
  try {
    const { autoNotifyOnCancel } = require("../routes/waitlist");
    autoNotifyOnCancel(booking.schedule_id);
  } catch (e) {}

  // Refund credits（按今次實付港幣 ÷ 10 退，2 位小數。$145 → 14.5；50% → 7.25）
  if (booking.payment_type === "credits") {
    const classData = db
      .prepare("SELECT credits_cost, price_hkd FROM classes WHERE id = ?")
      .get(booking.class_id);
    const chargedCredits =
      Number(booking.amount) > 0
        ? hkdToCredits(booking.amount)
        : normalizeCreditsCost(classData && classData.credits_cost, classData && classData.price_hkd);
    const refundCredits = roundCredits(chargedCredits * (1 - feeRate));
    if (refundCredits > 0) {
      require("./credit-ledger").applyCredits(db, {
        userId: req.user.id,
        credits: refundCredits,
        type: "refund",
        source: "cancel",
        referenceId: booking.id,
        description: `取消預約退款${feeRate > 0 ? `（扣 ${feeRate * 100}% 手續費）` : ""}`,
      });
    }
    if (feeRate > 0) {
      try {
        const full = chargedCredits;
        const forfeited = roundCredits(Math.max(0, chargedCredits - refundCredits));
        // 🧾 記錄被沒收嘅 Credits（booking.cancellation_fee 只計現金，Credits 另存）
        db.prepare("UPDATE bookings SET credits_forfeited = ? WHERE id = ?").run(forfeited, booking.id);
        db.prepare(
          `INSERT INTO penalty_logs (id, booking_id, user_id, type, class_cost, penalty_credits, status, reason, created_at)
           VALUES (?, ?, ?, 'late_cancel', ?, ?, 'applied', ?, datetime('now'))`,
        ).run(uuidv4(), booking.id, req.user.id, full, forfeited, `取消費用 ${feeRate * 100}%（政策扣費）`);
      } catch (e) {
        console.error("[PENALTY] cancel fee log error:", e.message);
      }
    }
    // Credits 退款已入帳：標記 refund_channel=credit，避免學員端再出 FPS 退款卡
    try {
      ensureRefundColumns(db);
      db.prepare(
        `UPDATE bookings SET payment_status=?, refund_status='refunded', refund_channel='credit',
                refund_reason=?, refunded_at=datetime('now')
          WHERE id=?`,
      ).run(
        feeRate > 0 ? "partial_refund" : "refunded",
        `取消預約：按政策退回 Credits${feeRate > 0 ? `（扣 ${feeRate * 100}% 手續費）` : ""}`,
        booking.id,
      );
    } catch (e) { console.error("[REFUND] credit refund flag:", e.message); }
  }

  // 🎫 通行證：準時取消（免手續費）回滾 1 堂；逾期取消則照政策沒收
  if (booking.payment_type === "pass" && booking.pass_id) {
    if (feeRate === 0) {
      try { require("./passes").restoreInTx(db, { passId: booking.pass_id, bookingId: booking.id }); }
      catch (e) { console.error("[PASS] restore failed:", e.message); }
    } else {
      try {
        db.prepare(
          `INSERT INTO penalty_logs (id, booking_id, user_id, type, class_cost, penalty_credits, status, reason, created_at)
           VALUES (?, ?, ?, 'late_cancel', 1, 1, 'applied', ?, datetime('now'))`,
        ).run(uuidv4(), booking.id, req.user.id, `通行證逾期取消（扣 ${feeRate * 100}% ）`);
      } catch (e) {}
    }
  }

  // 💸 已入帳後取消：向教練回沖（唔會負數，欠款自動記錄）
  try {
    require("./coach-clawback").clawbackForBooking(db, booking.id, "cancel", req.user && req.user.id);
  } catch (e) { console.error("[CLAWBACK] cancel:", e.message); }

  // Refund money if paid（按政策扣減）
  // ⚠️ Credits／Pass 已經喺上面用 Credits／堂數退回，唔可以再開現金退款，
  //    否則客人會同時收返 Credits 同 FPS 現金（雙重退款）。
  if (booking.payment_status === "paid" && booking.amount > 0 && !_nonCash) {
    const refundAmount = Math.round(booking.amount * (1 - feeRate) * 100) / 100;
    if (refundAmount > 0) try {
      // 已寫明 fps／payme 就照人手退款。只有方式空白但有 Stripe intent 先當卡退款。
      const refundMethod = booking.payment_method || (booking.stripe_payment_intent_id ? "stripe" : "fps");
      const refundResult = processRefund({
        bookingId: req.params.id,
        amount: refundAmount,
        reason: feeRate > 0 ? `用戶取消預約（扣 ${feeRate * 100}%）` : "用戶取消預約",
        initiatedBy: req.user.id,
        approvedBy: "system",
        method: refundMethod,
      });
      console.log("[REFUND] Auto-refund:", refundResult.refund_id);

      if (refundResult.success) {
        try {
          writeBlock({
            entityType: "refund",
            entityId: refundResult.refund_id,
            data: {
              refund_id: refundResult.refund_id,
              booking_id: req.params.id,
              user_id: req.user.id,
              amount: refundAmount,
              currency: "HKD",
              payment_method: refundMethod,
              reason: "用戶取消預約",
              initiated_by: req.user.id,
              approved_by: "system",
              status: "completed",
            },
          });
        } catch (bcErr) {
          console.error(
            "⚠️ Blockchain write failed (auto-refund):",
            bcErr.message,
          );
        }
      }
    } catch (refundErr) {
      console.error("⚠️ Auto-refund failed:", refundErr.message);
    }
  }

  // Audit
  try {
    trackBookingChange(booking.id, req.user.id, booking.status, "cancelled", req);
  } catch (auditErr) {
    console.error("⚠️ Audit record failed:", auditErr.message);
  }

  // Blockchain
  try {
    writeBlock({
      entityType: "booking",
      entityId: booking.id,
      data: {
        booking_reference: booking.booking_reference,
        user_id: req.user.id,
        class_id: booking.class_id,
        schedule_id: booking.schedule_id,
        amount: booking.amount || 0,
        payment_type: booking.payment_type,
        status: "cancelled",
        action: "cancelled",
      },
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // Notification
  try {
    sendNotification("booking.cancelled", {
      recipient: req.user.id,
      data: {
        booking_reference: booking.booking_reference,
        class_title: booking.class_title || "your class",
        date: booking.start_time || "",
      },
    });
  } catch (e) {}

  try { require("./term-booking-link").safeReleaseBooking(db, booking.id); } catch (e) {}

  return {
    status: 200,
    body: {
      message:
        feeRate === 0
          ? "預約已取消（開課前 3 日（72 小時）以上，全數退回）"
          : feeRate === 0.5
            ? "預約已取消（開課前 1–3 日（24–72 小時），退回 50%）"
            : "預約已取消（開課當日或不足 24 小時，不設退款／扣 100%）",
      fee_rate: feeRate,
    },
  };
}

// ==================== Check-in Status ====================

function getCheckinStatus(bookingId, userId) {
  const db = getDb();
  const booking = db
    .prepare(
      `SELECT b.*, s.start_time, c.title AS class_title,
              c.venue_name, c.venue_address, c.latitude, c.longitude
       FROM bookings b
       JOIN class_schedules s ON b.schedule_id = s.id
       JOIN classes c ON s.class_id = c.id
       WHERE b.id = ? AND b.user_id = ?`,
    )
    .get(bookingId, userId);

  if (!booking) {
    return { status: 404, body: { success: false, error: "找不到該預約" } };
  }

  const now = new Date();
  const startTime = new Date(booking.start_time);
  const windowStart = new Date(startTime.getTime() - 15 * 60 * 1000);
  const windowEnd = new Date(startTime.getTime() + 60 * 60 * 1000);

  const canCheckin =
    booking.status === "confirmed" &&
    !booking.checked_in_at &&
    now >= windowStart &&
    now <= windowEnd;

  return {
    status: 200,
    body: {
      can_checkin: canCheckin,
      venue_name: booking.venue_name || "",
      venue_lat: booking.latitude,
      venue_lng: booking.longitude,
      venue_address: booking.venue_address || "",
      checkin_window_start: windowStart.toISOString(),
      checkin_window_end: windowEnd.toISOString(),
      checked_in: !!booking.checked_in_at,
      status: booking.status,
    },
  };
}

// ==================== Attend / Check-in ====================

/**
 * 兩點距離（米）— 用於簽到 geofence 伺服器端驗證
 */
function distanceMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const r = Math.PI / 180;
  const dLat = (lat2 - lat1) * r;
  const dLon = (lon2 - lon1) * r;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// 簽到距離上限（米）：後台可調（class.checkin_max_distance_m），預設 150 容忍 GPS 誤差
const CHECKIN_DEFAULT_DISTANCE_M = 150;
function checkinMaxDistance(db) {
  const n = settingsSvc.num(db, "class.checkin_max_distance_m", CHECKIN_DEFAULT_DISTANCE_M);
  return Number.isFinite(n) && n >= 30 && n <= 2000 ? n : CHECKIN_DEFAULT_DISTANCE_M;
}


/**
 * 完成一堂 → 發積分（同一 booking 只發一次）
 * @returns {number} 實際發放分數（0 = 已發過／失敗）
 */
function awardBookingPoints(bookingId, userId, bookingReference) {
  try {
    const award = awardPointsOnce(userId, {
      points: EARN_RULES.booking,
      source: "booking",
      referenceId: bookingId,
      description: `✅ 完成課堂（${bookingReference || bookingId}）`,
    });
    return award && award.awarded ? award.awarded : 0;
  } catch (e) {
    console.error("⚠️ Points award failed (booking):", e.message);
    return 0;
  }
}

function attendBooking(req) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const user = db
    .prepare("SELECT is_coach, coach_verified, role FROM users WHERE id = ?")
    .get(req.user.id);
  const isCoachOrAdmin =
    user && (user.is_coach || user.role === "admin" || user.coach_verified);
  const isAdmin = user && (user.role === "admin" || user.role === "super_admin");

  // 非管理員嘅教練：只可以為「自己嘅班」簽到（防止亂簽其他人嘅學生）
  if (isCoachOrAdmin && !isAdmin) {
    const owned = db
      .prepare(
        `SELECT c.coach_id AS coach_id
         FROM bookings b JOIN classes c ON b.class_id = c.id
         WHERE b.id = ?`,
      )
      .get(req.params.id);
    if (!owned || owned.coach_id !== req.user.id) {
      return {
        status: 403,
        body: { success: false, error: "無權限為此課堂簽到" },
      };
    }
  }

  let booking;
  if (!isCoachOrAdmin) {
    booking = db
      .prepare("SELECT * FROM bookings WHERE id = ? AND user_id = ?")
      .get(req.params.id, req.user.id);
    if (!booking) {
      return { status: 403, body: { success: false, error: "無權限執行此操作" } };
    }

    const bookingWithSchedule = db
      .prepare(
        `SELECT b.*, s.start_time
         FROM bookings b
         JOIN class_schedules s ON b.schedule_id = s.id
         WHERE b.id = ?`,
      )
      .get(req.params.id);

    if (bookingWithSchedule) {
      const now = new Date();
      const startTime = new Date(bookingWithSchedule.start_time);
      const windowStart = new Date(startTime.getTime() - 15 * 60 * 1000);
      const windowEnd = new Date(startTime.getTime() + 60 * 60 * 1000);

      if (now < windowStart) {
        return {
          status: 400,
          body: {
            success: false,
            error: "簽到時間未到（可於上課前 15 分鐘開始簽到）",
          },
        };
      }
      if (now > windowEnd) {
        return {
          status: 400,
          body: { success: false, error: "簽到時間已過" },
        };
      }
    }

    // 🔒 伺服器端 geofence：場地有座標就一定要喺範圍內（唔靠前端）
    const loc = db
      .prepare(
        `SELECT c.latitude, c.longitude
         FROM bookings b JOIN classes c ON b.class_id = c.id
         WHERE b.id = ?`,
      )
      .get(req.params.id);
    if (loc && loc.latitude != null && loc.longitude != null) {
      const lat = Number(req.body && req.body.latitude);
      const lng = Number(req.body && req.body.longitude);
      const maxDist = checkinMaxDistance(db);
      if (!Number.isFinite(lat) || !Number.isFinite(lng) || (!lat && !lng)) {
        return {
          status: 400,
          body: {
            success: false,
            error: `請開啟定位後再簽到（需喺場地 ${maxDist} 米範圍內）`,
          },
        };
      }
      const d = distanceMeters(lat, lng, loc.latitude, loc.longitude);
      if (d > maxDist) {
        return {
          status: 400,
          body: {
            success: false,
            error: `你距離場地約 ${Math.round(d)} 米，需喺 ${maxDist} 米範圍內先可簽到`,
            distance_m: Math.round(d),
          },
        };
      }
    }
  }

  const checkinMethod =
    req.body.checkin_method || (isCoachOrAdmin ? "coach" : "self");

  const result = db
    .prepare(
      "UPDATE bookings SET status = 'attended', checked_in_at = datetime('now'), checkin_method = ? WHERE id = ? AND status = 'confirmed'",
    )
    .run(checkinMethod, req.params.id);

  if (result.changes === 0) {
    return {
      status: 400,
      body: { error: "無法簽到，預約可能已取消或已完成" },
    };
  }

  // Update user stats
  const bookingData = db
    .prepare("SELECT user_id, schedule_id, amount FROM bookings WHERE id = ?")
    .get(req.params.id);
  if (bookingData) {
    db.prepare(
      "UPDATE users SET last_visit = datetime('now'), total_visits = COALESCE(total_visits, 0) + 1, total_spent = COALESCE(total_spent, 0) + COALESCE(?, 0) WHERE id = ?",
    ).run(bookingData.amount || 0, bookingData.user_id);

    try {
      const { syncCoachEarningsForSchedule } = require("../routes/coach-earnings");
      syncCoachEarningsForSchedule(bookingData.schedule_id);
    } catch (e) {}

    // 🎓 完課電子證書：簽到即自動發證（idempotent；失敗唔影響簽到）
    try {
      const certSvc = require("./certificate-service");
      certSvc.issueForBooking(req.params.id);
    } catch (certErr) {
      console.error("⚠️ 證書發證失敗:", certErr.message);
    }
  }

  // Audit + Blockchain
  try {
    trackBookingChange(req.params.id, req.user.id, "confirmed", "attended", req);
  } catch (auditErr) {
    console.error("⚠️ Audit record failed:", auditErr.message);
  }

  try {
    const b = db.prepare("SELECT * FROM bookings WHERE id = ?").get(req.params.id);
    if (b) {
      writeBlock({
        entityType: "booking",
        entityId: req.params.id,
        data: {
          booking_reference: b.booking_reference,
          user_id: b.user_id,
          amount: b.amount || 0,
          status: "attended",
          action: "checked_in",
          checkin_method: checkinMethod,
        },
      });
    }
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // 完成一堂 → 賺積分
  let pointsAwarded = 0;
  if (bookingData) {
    const ref = db
      .prepare("SELECT booking_reference FROM bookings WHERE id = ?")
      .get(req.params.id);
    pointsAwarded = awardBookingPoints(
      req.params.id,
      bookingData.user_id,
      ref && ref.booking_reference,
    );
  }

  return {
    status: 200,
    body: {
      message: pointsAwarded
        ? `✅ 簽到成功！+${pointsAwarded} 積分 🎁`
        : "✅ 簽到成功！",
      points_awarded: pointsAwarded,
    },
  };
}

// ==================== QR Check-in ====================

function oneTimeError(v) {
  const messages = {
    TOKEN_ALREADY_USED: "此憑證已使用，請重新開啟你的預約",
    TOKEN_EXPIRED: "憑證已過期，請在課堂前重新開啟",
    TOKEN_NOT_YET_VALID: "未到可入場時間，請於開課前 2 小時內再開啟",
    TOKEN_INVALID: "憑證無效",
    TOKEN_REQUIRED: "缺少憑證",
  };
  return {
    status: v.code === "TOKEN_ALREADY_USED" ? 403 : 400,
    body: {
      success: false,
      code: v.code,
      error: messages[v.code] || "憑證無效",
      not_before: v.not_before || null,
      window_end: v.window_end || null,
    },
  };
}

function processQRCheckin(req) {
  let { qr_data, booking_reference, schedule_id, code } = req.body || {};
  const checkinAccessToken = require("./checkin-access-token");
  let tokenRowId = null;
  let tokenMode = null;

  const rawQr = qr_data === undefined || qr_data === null ? "" : String(qr_data).trim();
  if (rawQr.startsWith("{")) {
    let access = "";
    try {
      access = String((JSON.parse(rawQr) || {}).access_token || "");
    } catch (e) {
      access = "";
    }
    if (!access) {
      return { status: 400, body: { success: false, error: "無效的 QR Code 格式" } };
    }
    const v = checkinAccessToken.validate(getDb(), access);
    if (!v.ok) return oneTimeError(v);
    tokenRowId = v.id;
    tokenMode = "one_time";
    qr_data = null;
    booking_reference = v.booking_id;
    schedule_id = null;
    code = null;
  } else if (rawQr.startsWith("zenpass-checkin:")) {
    return {
      status: 400,
      body: {
        success: false,
        code: "QR_UNSIGNED_REJECTED",
        error: "此 QR 碼未簽名，已停用。請使用一次性入場碼、預約編號或 4 位驗證碼",
      },
    };
  }

  // 2026-10-25：支援「只輸入 4 位核銷碼」→ 喺近期班次比對派生碼
  if (!qr_data && !booking_reference && !schedule_id && code) {
    const cleanCode = String(code).replace(/\D/g, "");
    if (cleanCode.length === 4) {
      const db2 = getDb();
      const rows = db2
        .prepare(
          `SELECT b.* FROM bookings b
           JOIN class_schedules cs ON cs.id = b.schedule_id
           WHERE b.status <> 'cancelled'
             AND cs.start_time BETWEEN datetime('now','-7 day') AND datetime('now','+14 day')
           LIMIT 500`,
        )
        .all();
      const matches = rows.filter((r) => checkinCodeFor(r) === cleanCode);
      if (matches.length > 1) {
        const refs = matches.slice(0, 3).map((r) => r.booking_reference).join("、");
        return {
          status: 409,
          body: { success: false, code: "CODE_AMBIGUOUS", error: "多過一個預約符合此 4 位碼（例：" + refs + "），請改用 QR 或提供預約編號，以免簽錯人" },
        };
      }
      const hit = matches[0];
      if (hit) {
        booking_reference = hit.booking_reference;
        req.body.booking_reference = hit.booking_reference;
      } else {
        return { status: 404, body: { success: false, error: "搵唔到對應核銷碼（請確認係近期班次嘅憑證）" } };
      }
    }
  }

  if (!qr_data && !booking_reference && !schedule_id && !tokenRowId) {
    return {
      status: 400,
      body: { success: false, error: "請提供 QR Code 資料或預約參考編號" },
    };
  }

  let parsedBookingRef = null;
  let parsedScheduleId = null;

  if (qr_data) {
    const parts = qr_data.split(":");
    if (parts.length >= 3 && parts[0] === "zenpass-checkin") {
      parsedBookingRef = parts[1];
      parsedScheduleId = parts[2];
    } else {
      return {
        status: 400,
        body: { success: false, error: "無效的 QR Code 格式" },
      };
    }
  }

  const ref = parsedBookingRef || booking_reference;
  if (!ref) {
    return {
      status: 400,
      body: { success: false, error: "無法識別預約" },
    };
  }

  const db = getDb();
  db.pragma("foreign_keys = ON");

  let booking;
  if (ref.startsWith("ZP-")) {
    booking = db
      .prepare("SELECT * FROM bookings WHERE booking_reference = ?")
      .get(ref);
  } else {
    booking = db.prepare("SELECT * FROM bookings WHERE id = ?").get(ref);
  }

  if (!booking) {
    return { status: 404, body: { success: false, error: "預約不存在" } };
  }

  // 🎫 教練手動輸入 4 位驗證碼（無 QR 掃描器時用）
  if (!qr_data && !tokenRowId && code !== undefined && code !== null && String(code).trim() !== "") {
    if (String(code).trim() !== checkinCodeFor(booking)) {
      return { status: 401, body: { success: false, error: "驗證碼不正確" } };
    }
    tokenMode = "checkin_code";
  }
  if (!tokenMode) tokenMode = "booking_reference";

  if (booking.status === "attended") {
    // 2026-10-25：回傳完整資料俾教練端顯示「已於 xx:xx 簽到」
    let extra = {};
    try {
      const stu = db.prepare("SELECT name, phone FROM users WHERE id = ?").get(booking.user_id) || {};
      const info = db
        .prepare(
          `SELECT c.title, cs.start_time, cs.end_time FROM classes c LEFT JOIN class_schedules cs ON cs.id = ? WHERE c.id = ?`,
        )
        .get(booking.schedule_id, booking.class_id) || {};
      extra = {
        student_name: stu.name || "學員",
        phone_last4: stu.phone ? String(stu.phone).slice(-4) : null,
        guests: Number(booking.group_size) || 1,
        title: info.title || null,
        start_time: info.start_time || null,
        checked_in_at: booking.checked_in_at || null,
        booking_reference: booking.booking_reference,
      };
    } catch (e) {}
    return {
      status: 200,
      body: Object.assign(
        { message: "⚠️ 此憑證已經簽到過", already_checked_in: true, booking },
        extra,
      ),
    };
  }

  if (booking.status !== "confirmed") {
    return {
      status: 400,
      body: {
        error: `無法簽到，預約狀態為「${booking.status}」`,
        current_status: booking.status,
      },
    };
  }

  const checkinMethod = tokenMode === "one_time" ? "one_time" : "qr";
  const result = db
    .prepare(
      "UPDATE bookings SET status = 'attended', checked_in_at = datetime('now'), checkin_method = ? WHERE id = ? AND status = 'confirmed'",
    )
    .run(checkinMethod, booking.id);

  if (result.changes === 0) {
    return { status: 400, body: { success: false, error: "簽到失敗" } };
  }

  // 一次性憑證：簽到成功後先標記已用（失敗唔好燒掉 token）
  if (tokenRowId) {
    try {
      checkinAccessToken.markUsed(db, tokenRowId);
    } catch (e) {
      console.error("[CHECKIN] mark one-time used:", e.message);
    }
  }

  // Update user stats
  db.prepare(
    "UPDATE users SET last_visit = datetime('now'), total_visits = COALESCE(total_visits, 0) + 1, total_spent = COALESCE(total_spent, 0) + COALESCE(?, 0) WHERE id = ?",
  ).run(booking.amount || 0, booking.user_id);

  // Audit
  try {
    const auditId = uuidv4();
    db.prepare(
      `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, old_values, new_values, description, ip_address, user_agent, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`,
    ).run(
      auditId,
      "booking.checkin_qr",
      "booking",
      booking.id,
      req.user.id,
      JSON.stringify({ status: "confirmed" }),
      JSON.stringify({ status: "attended" }),
      `QR 簽到：${booking.booking_reference}`,
      req.ip || "",
      req.headers["user-agent"] || "",
    );
  } catch (e) {}

  // Blockchain
  try {
    writeBlock({
      entityType: "booking",
      entityId: booking.id,
      data: {
        booking_reference: booking.booking_reference,
        user_id: booking.user_id,
        class_id: booking.class_id,
        schedule_id: booking.schedule_id,
        amount: booking.amount || 0,
        status: "attended",
        action: "qr_checked_in",
        checkin_method: checkinMethod,
        token_mode: tokenMode,
      },
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // Sync coach earnings
  try {
    const { syncCoachEarningsForSchedule } = require("../routes/coach-earnings");
    syncCoachEarningsForSchedule(booking.schedule_id);
  } catch (e) {
    console.error("⚠️ Coach earnings sync failed:", e.message);
  }

  // 完成一堂 → 賺積分（同一 booking 只發一次）
  const pointsAwarded = awardBookingPoints(
    booking.id,
    booking.user_id,
    booking.booking_reference,
  );

  let extra2 = {};
  try {
    const stu = db.prepare("SELECT name, phone FROM users WHERE id = ?").get(booking.user_id) || {};
    const info = db
      .prepare(
        `SELECT c.title, cs.start_time, cs.end_time FROM classes c LEFT JOIN class_schedules cs ON cs.id = ? WHERE c.id = ?`,
      )
      .get(booking.schedule_id, booking.class_id) || {};
    const counts = db
      .prepare(
        `SELECT COUNT(*) total, SUM(CASE WHEN status = 'attended' THEN 1 ELSE 0 END) attended
         FROM bookings WHERE schedule_id = ? AND status IN ('confirmed','attended')`,
      )
      .get(booking.schedule_id) || {};
    extra2 = {
      student_name: stu.name || "學員",
      phone_last4: stu.phone ? String(stu.phone).slice(-4) : null,
      guests: Number(booking.group_size) || 1,
      title: info.title || null,
      start_time: info.start_time || null,
      checked_in_at: new Date().toISOString(),
      attended_count: Number(counts.attended) || 0,
      total_count: Number(counts.total) || 0,
    };
  } catch (e) {}

  return {
    status: 200,
    body: Object.assign(
      {
        message: pointsAwarded
          ? `✅ 簽到成功！+${pointsAwarded} 積分 🎁`
          : "✅ 簽到成功！",
        booking_id: booking.id,
        booking_reference: booking.booking_reference,
        status: "attended",
        points_awarded: pointsAwarded,
        token_mode: tokenMode,
        checkin_method: checkinMethod,
      },
      extra2,
    ),
  };
}

// ==================== No-show ====================

function markNoShow(req) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const user = db
    .prepare("SELECT is_coach, coach_verified, role FROM users WHERE id = ?")
    .get(req.user.id);
  const isCoachOrAdmin =
    user && (user.is_coach || user.role === "admin" || user.coach_verified);
  if (!isCoachOrAdmin) {
    return {
      status: 403,
      body: { success: false, error: "Only coach/admin can mark no-show" },
    };
  }

  const booking = db
    .prepare("SELECT * FROM bookings WHERE id = ? AND status = 'confirmed'")
    .get(req.params.id);
  if (!booking) {
    return {
      status: 404,
      body: {
        success: false,
        error: "Booking not found or already processed",
      },
    };
  }

  const result = db
    .prepare(
      "UPDATE bookings SET status = 'no_show', checked_in_at = datetime('now'), checkin_method = 'coach' WHERE id = ? AND status = 'confirmed'",
    )
    .run(req.params.id);

  if (result.changes === 0) {
    return { status: 400, body: { success: false, error: "Cannot mark no-show" } };
  }

  try {
    writeBlock({
      entityType: "booking",
      entityId: booking.id,
      data: {
        booking_reference: booking.booking_reference,
        user_id: booking.user_id,
        class_id: booking.class_id,
        schedule_id: booking.schedule_id,
        amount: booking.amount || 0,
        status: "no_show",
        action: "no_show",
      },
    });
  } catch (bcErr) {
    console.error("⚠️ Blockchain write failed (booking):", bcErr.message);
  }

  // 🛡️ Phase 4.4：no-show 照計教練帶班收益（教練保底，學員爽約不扣導師費）
  try {
    require("../routes/coach-earnings").syncCoachEarningsForSchedule(booking.schedule_id);
  } catch (e) {
    console.error("[EARNINGS] no-show sync failed:", e.message);
  }

  return { status: 200, body: { success: true, message: "Marked as no-show" } };
}

// ==================== Exports ====================

module.exports = {
  rescheduleBooking,
  // Helpers / core
  generateBookingRef,
  cancellationFeeRate,
  checkPenaltyConsent,
  checkTrialEligibility,
  getTrialStatus,
  releaseExpiredHolds,
  holdMinutes,
  incrementEnrolledCount,
  findExistingBookingForUser,
  deductCredits,
  processCorporatePayment,
  computePartnerCommission,
  insertBookingRow,

  // Main operations
  createBooking,
  completePayment,
  cancelBooking,
  getCheckinStatus,
  attendBooking,
  checkinCodeFor,
  ensureAttendeeColumns,
  ensureRefundColumns,
  ensureLegalColumns,
  processQRCheckin,
  markNoShow,
  resolveCancellationFeeRate,
  isVipCustomer,
  checkVipPriorityWindow,
};

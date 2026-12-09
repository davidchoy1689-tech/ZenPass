/**
 * ZenPass 禪流 - 訪客快速結賬（Guest Checkout）
 *
 * 目標：未登入用戶只需「姓名 + WhatsApp 電話」即可完成預約，
 * 唔需要設定密碼，減低結賬流失。
 *
 * 設計取捨（安全優先）：
 *  - 電話號碼已存在任何帳號 → 拒絕（409 PHONE_EXISTS），唔會自動登入任何人
 *    （否則知道電話號碼就可以接管他人帳號）
 *  - 訪客帳號 auth_provider='guest'，email 用 guest+xxx@guest.zenpass.local 佔位
 *  - 每位訪客獲發一次性 session token（guest_sessions），只可以存取自己嘅 booking
 *  - 訪客預設用轉數快 FPS／PayMe。信用卡只喺伺服器已設定 Stripe 時先開放
 *    （沿用 STRIPE_MODE + STRIPE_TEST_SK／STRIPE_LIVE_SK 同對應 webhook secret，
 *    Webhook：POST /api/payments/stripe/webhook，事件 checkout.session.completed。
 *    Checkout 用臨時 price_data，唔使喺 Stripe 後台先開 Product）。
 *  - 冇 credits 結餘
 */

const express = require("express");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const bcrypt = require("bcryptjs");
const { getDb } = require("../services/database");
const bookingService = require("../services/booking-service");
const { rescheduleBooking } = require("../services/booking-reschedule");
const { validatePromo, normalize } = require("../services/promo");
const { recordAttribution } = require("../services/attribution");
const bookingQr = require("../services/booking-qr");
const { claimPayment } = require("../services/payment-claim");
const settings = require("../services/settings-service");
const demoMode = require("../services/demo-mode");
const { publicFormLimiter } = require("../middleware/public-form-limit");
const guestGuard = require("../middleware/guest-booking-guard");
const { requireIdempotency } = require("../middleware/idempotency");
const { notifyAdmins } = require("../services/admin-alerts");
const { annotate, hashPhone } = require("../middleware/trace");
const evlog = require("../services/event-log");

const router = express.Router();

const SESSION_DAYS = 30;
const reschedHits = new Map(); // token -> { count, resetAt }（10 次/小時）
// 訪客一次最多 6 個「位」（時段 × 同行人數），防惡意鎖位
const MAX_GUEST_SEATS = 6;
const MAX_GUEST_QTY = 4;
const FPS_IDENTIFIER = "85290335538";
const lookupLimiter = publicFormLimiter({
  max: 20,
  windowMs: 60 * 60 * 1000,
  message: "查詢太頻繁，請稍後再試",
});
const bookLimiter = publicFormLimiter({
  max: 12,
  windowMs: 60 * 60 * 1000,
  message: "提交太頻繁，請稍後再試或聯絡我們",
});

// ============ helpers ============

function normPhone(raw) {
  let d = String(raw || "").replace(/[^\d]/g, "");
  if (d.startsWith("852") && d.length === 11) d = d.slice(3);
  if (d.startsWith("0") && d.length === 9) d = d.slice(1);
  return d;
}

function validPhone(p) {
  // 香港手機：8 位，4-7 / 8-9 開頭
  return /^[4-9]\d{7}$/.test(p);
}

function cleanName(n) {
  return String(n || "").trim().replace(/\s+/g, " ").slice(0, 40);
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_guest_sessions_user ON guest_sessions(user_id);
  `);
}

function findUserByPhone(db, phone) {
  const rows = db.prepare("SELECT id, name, phone, lead_source FROM users WHERE phone IS NOT NULL AND phone != ''").all();
  return rows.find((r) => normPhone(r.phone) === phone) || null;
}

function createGuestUser(db, name, phone) {
  const id = uuidv4();
  const email = `guest+${id.slice(0, 8)}@guest.zenpass.local`;
  // 隨機密碼（冇人知）→ 帳號唔可以被登入；訪客只透過 guest token 存取
  const randomHash = bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 10);
  const ref = "G" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString("hex").toUpperCase();
  db.prepare(
    `INSERT INTO users (id, user_reference, email, password_hash, name, phone, auth_provider, email_verified, agree_terms, penalty_consent, role, lead_source, tags)
     VALUES (?, ?, ?, ?, ?, ?, 'email', 1, 1, 1, 'user', 'guest_checkout', 'guest')`,
  ).run(id, ref, email, randomHash, name, phone);
  return id;
}

function issueToken(db, userId) {
  const token = crypto.randomBytes(24).toString("hex");
  const exp = new Date(Date.now() + SESSION_DAYS * 864e5).toISOString();
  db.prepare("INSERT INTO guest_sessions (token, user_id, expires_at) VALUES (?, ?, ?)").run(token, userId, exp);
  return { token, expires_at: exp };
}

function sessionUser(db, token) {
  if (!token) return null;
  const row = db
    .prepare(
      `SELECT s.token, s.expires_at, u.id, u.name, u.phone
       FROM guest_sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token = ?`,
    )
    .get(String(token));
  if (!row) return null;
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) return null;
  try {
    db.prepare("UPDATE guest_sessions SET last_seen_at = datetime('now') WHERE token = ?").run(row.token);
  } catch (e) {}
  return row;
}

function guestBookings(db, userId) {
  return db
    .prepare(
      `SELECT b.id, b.booking_reference, b.class_id, b.schedule_id, b.status, b.payment_status, b.payment_method,
              b.amount, b.fps_reference, b.payme_reference, b.created_at,
              b.cancel_reason, b.refund_state, COALESCE(b.group_size,1) AS group_size,
              s.start_time, s.end_time, c.title AS class_title,
              COALESCE(v.name, c.venue_name) AS venue_name,
              COALESCE(v.address, c.venue_address) AS venue_address
       FROM bookings b
       JOIN class_schedules s ON s.id = b.schedule_id
       JOIN classes c ON c.id = b.class_id
       LEFT JOIN partner_venues v ON v.id = c.partner_venue_id
       WHERE b.user_id = ?
       ORDER BY s.start_time ASC`,
    )
    .all(userId);
}

// ============ POST /api/guest/book ============
// ===== POST /api/guest/claim-payment — 我已付款（後補單號）=====
router.post("/claim-payment", (req, res) => {
  return require("../services/student-manual-pay").rejectPaused(res);
  try {
    const db = getDb();
    const { token, booking_id } = req.body || {};
    const sess = db.prepare("SELECT user_id FROM guest_sessions WHERE token=? AND expires_at > datetime('now')").get(String(token || ""));
    if (!sess) return res.status(401).json({ success: false, error: "訪客登入已過期" });
    const b = db.prepare("SELECT user_id FROM bookings WHERE id=?").get(String(booking_id || ""));
    if (!b || b.user_id !== sess.user_id) return res.status(404).json({ success: false, error: "找不到預約" });
    const r = claimPayment(db, { bookingId: booking_id, userId: sess.user_id });
    res.json({ success: true, ...r, hold_minutes: 60 });
  } catch (e) {
    res.status(e.status || 400).json({ success: false, code: e.code, error: e.message });
  }
});

// ===== GET /api/guest/booking-qr?token=&booking_id= — 入場簽到 QR =====
// ===== GET /api/guest/booking-card?token=&booking_id= — 長者隨身簽到卡 =====
router.get("/booking-card", async (req, res) => {
  try {
    const db = getDb();
    const token = String(req.query.token || "");
    const bookingId = String(req.query.booking_id || "");
    if (!token || !bookingId) return res.status(400).json({ success: false, error: "缺少參數" });
    const sess = db.prepare("SELECT user_id FROM guest_sessions WHERE token=? AND expires_at > datetime('now')").get(token);
    if (!sess) return res.status(401).json({ success: false, error: "訪客登入已過期" });
    const b = db.prepare("SELECT id,user_id FROM bookings WHERE id=?").get(bookingId);
    if (!b || b.user_id !== sess.user_id) return res.status(404).json({ success: false, error: "找不到預約" });
    const { buildCard } = require("../services/senior-card");
    const card = await buildCard(b.id);
    if (!card) return res.status(404).json({ success: false, error: "找不到預約" });
    res.json({ success: true, card });
  } catch (e) {
    console.error("[GUEST CARD]", e.message);
    res.status(500).json({ success: false, error: "產生隨身卡失敗" });
  }
});

router.get("/booking-qr", (req, res) => {
  try {
    const db = getDb();
    const token = String(req.query.token || "");
    const bookingId = String(req.query.booking_id || "");
    if (!token || !bookingId) return res.status(400).json({ success: false, error: "缺少參數" });
    const sess = db.prepare("SELECT user_id FROM guest_sessions WHERE token=? AND expires_at > datetime('now')").get(token);
    if (!sess) return res.status(401).json({ success: false, error: "訪客登入已過期" });
    const b = db.prepare("SELECT id,user_id FROM bookings WHERE id=?").get(bookingId);
    if (!b || b.user_id !== sess.user_id) return res.status(404).json({ success: false, error: "找不到預約" });
    res.json({ success: true, qr: bookingQr.make(b.id) });
  } catch (e) {
    res.status(500).json({ success: false, error: "產生 QR 失敗" });
  }
});

// ===== GET /api/guest/lookup?phone= — 訪客查詢（只回狀態，不露 PII）=====
// 安全取捨：知道電話號碼不足以看詳情 → 只回 found / count / next_date。
// 真正詳情要靠本機 guest token（同一裝置）或 WhatsApp 客服核對。
const lookupHits = new Map(); // phone -> {count, resetAt}
router.get("/lookup", lookupLimiter, (req, res) => {
  try {
    const phone = normPhone(String(req.query.phone || ""));
    if (!validPhone(phone)) {
      return res.status(400).json({ success: false, code: "INVALID_PHONE", error: "請輸入 8 位香港手機號碼" });
    }
    const now = Date.now();
    const rec = lookupHits.get(phone);
    if (rec && rec.resetAt > now && rec.count >= 5) {
      const wait = Math.ceil((rec.resetAt - now) / 1000);
      res.set("Retry-After", String(wait));
      return res.status(429).json({ success: false, error: "rate_limited", code: "GUEST_LOOKUP_RATE_LIMIT", retry_after_sec: wait });
    }
    if (!rec || rec.resetAt <= now) lookupHits.set(phone, { count: 1, resetAt: now + 3600e3 });
    else rec.count += 1;
    if (lookupHits.size > 2000) for (const [k, v] of lookupHits) if (v.resetAt <= now) lookupHits.delete(k);

    const db = getDb();
    const rows = db
      .prepare(
        `SELECT b.payment_status, s.start_time
           FROM bookings b
           JOIN users u ON u.id = b.user_id
           LEFT JOIN class_schedules s ON s.id = b.schedule_id
          WHERE u.phone = ? AND b.status NOT IN ('cancelled')
            AND (s.start_time IS NULL OR s.start_time >= datetime('now'))
          ORDER BY s.start_time ASC`,
      )
      .all(phone);

    if (!rows.length) {
      annotate(res, { kind: "guest_lookup", found: false, phone_hash: hashPhone(phone) });
      evlog.info("guest_lookup", { found: false, count: 0 });
      return res.status(404).json({ success: false, found: false, code: "NOT_FOUND", error: "找不到可顯示的預約" });
    }
    // 不披露課名、地點、金額、聯絡人；只回數量 + 最近一堂日期
    annotate(res, { kind: "guest_lookup", found: true, count: rows.length, phone_hash: hashPhone(phone) });
    evlog.info("guest_lookup", { found: true, count: rows.length });
    res.json({
      success: true,
      found: true,
      count: rows.length,
      next_date: rows[0].start_time ? String(rows[0].start_time).slice(0, 10) : null,
      pending_payment: rows.some((r) => r.payment_status === "pending"),
    });
  } catch (e) {
    res.status(500).json({ success: false, error: "查詢失敗，請稍後再試" });
  }
});

// 冪等先行（重播唔應該再消耗限流配額）→ 多維限流（IP + 電話 + 時段）→ 業務邏輯
router.post("/book", bookLimiter, requireIdempotency, guestGuard.guard, async (req, res) => {
  try {
    const body = req.body || {};
    const name = cleanName(body.name);
    const phone = normPhone(body.phone);
    const classId = String(body.classId || body.class_id || "").trim();
    const scheduleIds = (Array.isArray(body.scheduleIds) ? body.scheduleIds : [body.scheduleId])
      .filter(Boolean)
      .map((x) => String(x));
    const groupSize = Number(body.groupSize) === 3 ? 3 : 1;
    // 每個 booking 佔幾多個位（三人同行套票 = 1 個 booking × 3 位）
    const seatsPerBooking = groupSize;
    const promoCode = body.promoCode ? String(body.promoCode).trim() : undefined;
    // 同行人數（包括報名人）：SILVER2 等「2 人同行」優惠靠呢個數字校驗
    const quantity = Math.min(
      MAX_GUEST_QTY,
      Math.max(1, Math.floor(Number(body.quantity != null ? body.quantity : body.participants) || 1)),
    );

    if (name.length < 2) return res.status(400).json({ success: false, error: "請填寫姓名（最少 2 個字）" });
    if (!validPhone(phone)) return res.status(400).json({ success: false, error: "請填寫有效嘅香港手機號碼（8 位）" });
    if (!classId || !scheduleIds.length) return res.status(400).json({ success: false, error: "缺少課程或時段" });
    // 🔒 防「惡意批量鎖位」：免註冊訪客一次最多 6 個時段（單次付款每格都會扣住名額 30 分鐘）
    if (scheduleIds.length > 6) {
      return res.status(400).json({
        success: false,
        code: "GUEST_BOOK_BATCH_LIMIT",
        error: "一次最多預約 6 個時段；如要連報更多堂，請先完成今次付款再落單",
      });
    }
    if (scheduleIds.length * quantity * seatsPerBooking > MAX_GUEST_SEATS) {
      return res.status(400).json({
        success: false,
        code: "GUEST_BOOK_BATCH_LIMIT",
        error: `一次最多預約 ${MAX_GUEST_SEATS} 個位（時段 × 同行人數 × 每位票人數）；如要更多人，請先完成今次付款再落單`,
      });
    }

    const db = getDb();
    db.pragma("foreign_keys = ON");
    ensureSchema(db);

    const clsRow = db.prepare("SELECT price_hkd, title FROM classes WHERE id = ?").get(classId);
    if (!clsRow) return res.status(404).json({ success: false, error: "找不到課程" });
    const basePrice = Number(clsRow.price_hkd) || 0;

    // 🧪 示範班次報名開關：預設開放（要跑到付款頁）；設定 demo.bookable=0 才回復候補模式
    if (demoMode.demoBookingBlocked(db, classId)) {
      return res.status(409).json({
        success: false,
        code: "DEMO_CLASS",
        error: "呢班係示範班次，暫未開放報名。想第一時間知幾時正式開班，請 WhatsApp 我哋留位。",
      });
    }

    // 名額：先確認每個時段都夠位，避免拆單拆到一半失敗
    for (const sid of scheduleIds) {
      const s = db
        .prepare("SELECT max_participants, enrolled_count, status FROM class_schedules WHERE id = ? AND class_id = ?")
        .get(sid, classId);
      if (!s) return res.status(404).json({ success: false, error: "找不到時段" });
      if (s.status === "cancelled") return res.status(400).json({ success: false, error: "此時段已取消" });
      const needSeats = quantity * seatsPerBooking;
      if (Number(s.max_participants) - Number(s.enrolled_count) < needSeats) {
        return res.status(409).json({
          success: false,
          code: "CLASS_FULL",
          error: `此時段剩餘名額不足（需要 ${needSeats} 位）`,
        });
      }
    }

    // 優惠碼：整張單只校驗一次，只折抵一次
    let promo = null;
    if (promoCode) {
      const v = validatePromo(db, {
        code: promoCode,
        basePrice,
        classId,
        userId: null,
        quantity: quantity * seatsPerBooking,
        subtotal: basePrice * quantity * seatsPerBooking * scheduleIds.length,
      });
      if (!v.ok) return res.status(400).json({ success: false, error: v.error });
      promo = {
        id: v.promo.id,
        code: normalize(promoCode),
        final_price: v.final_price,
        discount: v.discount,
      };
    }

    // 🔒 全站未付款佔位上限（防止分散 IP／電話大量鎖位令真客人報唔到）
    const { countGlobalHolds } = require("../middleware/unpaid-hold-guard");
    if (countGlobalHolds(db) > 240) {
      return res.status(429).json({
        success: false,
        code: "HOLD_CAPACITY_GUARD",
        error: "系統繁忙（大量待付款佔位），請稍後再試或直接 WhatsApp 我們",
      });
    }

    // 📵 同一電話每小時最多 6 個 booking（防用同一個號碼狂鎖位）
    try {
      const recent = db
        .prepare(
          `SELECT COUNT(*) AS c FROM bookings b JOIN users u ON u.id = b.user_id
            WHERE u.phone = ? AND u.lead_source = 'guest_checkout'
              AND b.created_at > datetime('now','-60 minutes')`,
        )
        .get(phone)?.c || 0;
      if (recent + quantity * seatsPerBooking * scheduleIds.length > 6) {
        return res.status(429).json({
          success: false,
          code: "PHONE_RATE_LIMIT",
          error: "此電話短時間內預約太多次，請稍後再試或 WhatsApp 我們",
        });
      }
    } catch (e) {}

    // 已有帳號 → 唔可以代佢預約（防止帳號接管）
    const existing = findUserByPhone(db, phone);
    let returningUserId = null;
    if (existing) {
      // 回訪訪客：如果帶住同一電話嘅有效 guest token，就准許繼續用原本帳號預約。
      // （訪客帳號冇密碼，唔可以用「登入」；唔准就會永久鎖死第二次預約。）
      const tk = String(req.body.token || req.headers["x-guest-token"] || "");
      const su = tk ? sessionUser(db, tk) : null;
      const samePhone = su && String(su.phone || "") === String(existing.phone || "");
      if (su && samePhone && existing.lead_source === "guest_checkout") {
        returningUserId = existing.id;
      } else {
        const isGuestAcct = existing.lead_source === "guest_checkout";
        return res.status(409).json({
          success: false,
          code: isGuestAcct ? "PHONE_EXISTS_GUEST" : "PHONE_EXISTS",
          error: isGuestAcct
            ? "此電話之前用「免註冊」預約過，但呢部裝置未有登入紀錄。請用原本預約嘅手機／確認連結繼續，或 WhatsApp 9033 5538 幫你處理。"
            : "此電話已有 ZenPass 帳號，請登入後預約（可用「忘記密碼」重設）",
          login_url: isGuestAcct ? null : "login.html",
        });
      }
    }

    const isNewUser = !returningUserId;
    const userId = returningUserId || createGuestUser(db, name, phone);
    const results = [];
    let created = 0;
    let promoUsed = false;
    const stopBookingWrite = evlog.startTimer("booking_write");

    for (const sid of scheduleIds) {
      for (let seat = 0; seat < quantity; seat++) {
        const usePromo = !!promo && !promoUsed;
        const fakeReq = {
          body: {
            schedule_id: sid,
            class_id: classId,
            payment_type: "single",
            penalty_consent: true,
            group_size: groupSize,
            promo_code: usePromo ? promo.code : undefined,
            attendee: req.body.attendee || null,
          },
          user: { id: userId, name, phone },
          headers: req.headers,
          ip: req.ip,
        };
        let out;
        try {
          out = await bookingService.createBooking(fakeReq, {
            promoQuantity: quantity * seatsPerBooking,
            allowDuplicateSeat: quantity > 1,
          });
        } catch (err) {
          console.error("guest booking error:", err.message);
          out = { status: 500, body: { success: false, error: "預約失敗" } };
        }
        if (out && out.status === 201) {
          created++;
          if (usePromo) promoUsed = true;
        }
        const sb = (out && out.body && out.body.schedule) || {};
        results.push({
          status: out ? out.status : 500,
          schedule_id: sid,
          booking_id: out && out.body && out.body.booking_id,
          booking_reference: out && out.body && out.body.booking_reference,
          amount: out && out.body && out.body.amount,
          hold_until: out && out.body && out.body.hold_until,
          local_date: sb.local_date || null,
          local_time: sb.local_time || null,
          local_end_time: sb.local_end_time || null,
          timezone: sb.timezone || "Asia/Hong_Kong",
          error: out && out.body && out.body.error,
        });
      }
    }

    stopBookingWrite();

    // 續付：同一時段已有未完成付款嘅 booking（createBooking 回 200 requires_payment）
    // 都算成功，否則回訪訪客會見到「預約失敗」，但其實只需要繼續付款。
    const payableResults = results.filter((r) => r.booking_id && (r.status === 201 || r.status === 200));
    if (!payableResults.length && isNewUser) {
      // 全部失敗 → 唔好留低空帳號
      try {
        db.prepare("DELETE FROM users WHERE id = ? AND lead_source = 'guest_checkout'").run(userId);
      } catch (e) {}
      return res.status(400).json({
        success: false,
        error: (results.find((r) => r.error) || {}).error || "預約失敗，請重試",
        results,
      });
    }
    if (!payableResults.length) {
      return res.status(400).json({
        success: false,
        error: (results.find((r) => r.error) || {}).error || "預約失敗，請重試",
        results,
      });
    }

    try {
      recordAttribution(
        db,
        results.filter((r) => r.booking_id).map((r) => r.booking_id),
        body.utm_source,
        body.utm_campaign,
      );
    } catch (e) {}

    const { token, expires_at } = issueToken(db, userId);
    const rows = guestBookings(db, userId);
    const createdIds = payableResults.map((r) => r.booking_id);

    // 🔔 通知管理員／客服：新訪客預約要跟進（文案承諾客服會聯絡客人）
    try {
      const refs = rows.filter((b) => createdIds.includes(b.id)).map((b) => b.booking_reference).join("、");
      notifyAdmins("guest.new_booking", {
        message:
          `⚡ 新訪客預約（免註冊）\n姓名：${name}\n電話：${phone}\n預約編號：${refs}\n課程：${(rows[0] && rows[0].class_title) || "—"}\n狀態：待付款`,
      });
    } catch (e) {
      console.error("guest notify failed:", e.message);
    }
    const createdRows = rows.filter((b) => createdIds.includes(b.id));
    const total = createdRows.reduce((s, b) => s + (Number(b.amount) || 0), 0);
    // 原價要計埋三人同行套票嘅 3 個位，否則「已減」金額會被誇大
    const originalAmount = basePrice * createdRows.length * seatsPerBooking;
    const discountAmount = Math.max(0, Math.round((originalAmount - total) * 100) / 100);

    // 折扣核銷審計（與 booking 狀態變更分開記錄，方便對賬）
    if (promoUsed && promo) {
      try {
        db.prepare(
          `INSERT INTO audit_log
             (id, action_type, entity_type, entity_id, user_id, new_values, description, ip_address, user_agent, created_at)
           VALUES (?,?,?,?,?,?,?,?,?,datetime('now'))`,
        ).run(
          uuidv4(),
          "promo.redeemed",
          "promo_code",
          promo.id,
          userId,
          JSON.stringify({
            code: promo.code,
            quantity,
            discount: discountAmount,
            original_amount: originalAmount,
            payable_amount: total,
            booking_ids: createdIds,
          }),
          `優惠碼 ${promo.code} 折抵 HK$${discountAmount}（${quantity} 人同行，${createdIds.length} 位）`,
          req.ip || "",
          req.headers["user-agent"] || "",
        );
      } catch (e) {
        console.error("promo audit failed:", e.message);
      }
    }

    annotate(res, {
      kind: "guest_booking",
      booking_count: createdIds.length,
      seats: quantity * seatsPerBooking,
      phone_hash: hashPhone(phone),
    });
    evlog.info("booking_created", {
      booking_ids: createdIds.join(","),
      seat_count: quantity * seatsPerBooking,
      payable_amount: total,
      payment_method: "fps",
      phone_hash: hashPhone(phone),
    });
    return res.status(201).json({
      success: true,
      guest: true,
      token,
      token_expires_at: expires_at,
      user: { name, phone },
      quantity,
      created,
      total,
      booking_ids: createdIds,
      original_amount: originalAmount,
      discount_amount: discountAmount,
      payable_amount: total,
      hold_until: (payableResults.find((r) => r.hold_until) || {}).hold_until || null,
      fps_identifier: FPS_IDENTIFIER,
      timezone: "Asia/Hong_Kong",
      bookings: rows,
      results,
      first: results.find((r) => r.local_date) || null,
    });
  } catch (err) {
    console.error("guest book failed:", err);
    return res.status(500).json({ success: false, error: "預約失敗，請稍後再試" });
  }
});

// ============ GET /api/guest/session?token= ============
router.get("/session", (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const s = sessionUser(db, req.query.token);
    if (!s) return res.status(401).json({ success: false, error: "連結已失效，請重新預約或聯絡我們" });
    return res.json({
      success: true,
      user: { name: s.name, phone: s.phone },
      bookings: guestBookings(db, s.id),
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

// ============ POST /api/guest/payment ============
router.post("/payment", bookLimiter, (req, res) => {
  return require("../services/student-manual-pay").rejectPaused(res);
  try {
    const db = getDb();
    ensureSchema(db);
    const { token, booking_id, method, reference } = req.body || {};
    const s = sessionUser(db, token);
    if (!s) return res.status(401).json({ success: false, error: "連結已失效，請重新預約" });
    if (!booking_id) return res.status(400).json({ success: false, error: "缺少 booking_id" });
    const m = method === "payme" ? "payme" : "fps";
    const ref = String(reference || "").trim();
    if (!ref) return res.status(400).json({ success: false, error: "請提供付款參考編號" });

    const booking = db
      .prepare("SELECT * FROM bookings WHERE id = ? AND user_id = ?")
      .get(booking_id, s.id);
    if (!booking) return res.status(404).json({ success: false, error: "預約不存在" });
    // 已確認／已取消嘅單唔可以再提交付款（否則會降回 pending_payment）
    if (booking.status === "cancelled") {
      return res.status(409).json({ success: false, code: "BOOKING_CANCELLED", error: "預約已取消，唔可以再提交付款" });
    }
    if (booking.payment_status === "paid" || booking.payment_status === "refunded" || booking.status !== "pending_payment") {
      return res.status(409).json({ success: false, code: "ALREADY_CONFIRMED", error: "此預約已確認／已付款，毋須再提交付款資料" });
    }

    const clsTitle = (() => {
      try {
        return db.prepare("SELECT title FROM classes WHERE id = ?").get(booking.class_id)?.title || "";
      } catch (e) { return ""; }
    })();

    const amount = Number(booking.amount) || 0;
    const hasReported = !!db
      .prepare("PRAGMA table_info('bookings')")
      .all()
      .find((c) => c.name === "payment_reported_at");
    const reportedSql = hasReported ? ", payment_reported_at = datetime('now')" : "";
    if (m === "fps") {
      db.prepare(
        `UPDATE bookings SET fps_reference = ?, payment_method = 'fps',
           status = 'pending_payment', payment_status = 'pending'${reportedSql} WHERE id = ?`,
      ).run(ref, booking_id);
    } else {
      db.prepare(
        `UPDATE bookings SET payme_reference = ?, payment_method = 'payme',
           status = 'pending_payment', payment_status = 'pending'${reportedSql} WHERE id = ?`,
      ).run(ref, booking_id);
    }

    db.prepare(
      `INSERT INTO transactions (id, user_id, type, amount, payment_method, ${m === "fps" ? "fps_reference" : "payme_reference"}, status, description)
       VALUES (?, ?, 'single_booking', ?, ?, ?, 'pending', ?)`,
    ).run(
      uuidv4(),
      s.id,
      amount,
      m,
      ref,
      (m === "fps" ? "FPS" : "PayMe") + " 付款（訪客）— 待管理員確認",
    );

    // 🔔 通知管理員核實付款
    try {
      notifyAdmins("payment.new_fps_payme", {
        user_name: `${s.name || "訪客"}（訪客 ${s.phone || ""}）`,
        amount: amount.toFixed(2),
        method: m.toUpperCase(),
        reference: ref,
        class_title: clsTitle,
        submitted_at: new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }),
      });
    } catch (e) {
      console.error("guest payment notify failed:", e.message);
    }

    return res.json({
      success: true,
      payment_status: "pending",
      payment_reported: true,
      message: "付款資料已提交，管理員核實後會確認預約",
    });
  } catch (err) {
    console.error("guest payment failed:", err);
    return res.status(500).json({ success: false, error: "提交失敗，請重試" });
  }
});

// ============ POST /api/guest/relock — 重新鎖定名額（延長 hold） ============
router.post("/relock", bookLimiter, (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const s = sessionUser(db, (req.body || {}).token);
    if (!s) return res.status(401).json({ success: false, error: "連結已失效，請重新預約" });

    const pending = db
      .prepare("SELECT id FROM bookings WHERE user_id = ? AND status = 'pending_payment'")
      .all(s.id);
    if (!pending.length) {
      return res.status(409).json({ success: false, code: "NO_HOLD", error: "名額已釋放，請重新預約" });
    }
    // 真正延長鎖位：只改 created_at 唔夠（releaseExpiredHolds 會睇 hold_until），
    // 舊 hold_until 一過期，撳完「重新鎖定」都會即刻再被釋放。
    let mins = 10;
    try {
      const n = Number(settings.num(db, "booking_hold_minutes", 10));
      if (Number.isFinite(n) && n >= 3 && n <= 120) mins = Math.floor(n);
    } catch (e) {}
    try { require("../services/hold-control").ensureHoldCols(db); } catch (e) {}
    try { require("../services/stripe-hold").ensureCols(db); } catch (e) {}
    db.prepare(
      `UPDATE bookings SET created_at = datetime('now'),
         hold_until = CASE
           WHEN stripe_checkout_expires_at IS NOT NULL
            AND datetime(stripe_checkout_expires_at, '+3 minutes') > datetime('now', '+' || ? || ' minutes')
           THEN datetime(stripe_checkout_expires_at, '+3 minutes')
           ELSE datetime('now', '+' || ? || ' minutes')
         END
       WHERE user_id = ? AND status = 'pending_payment'`,
    ).run(mins, mins, s.id);
    return res.json({ success: true, bookings: guestBookings(db, s.id), hold_minutes: mins });
  } catch (err) {
    console.error("guest relock failed:", err);
    return res.status(500).json({ success: false, error: "重新鎖定失敗，請重試" });
  }
});

// ============ POST /api/guest/cancel — 訪客自助取消（同一套取消政策） ============
router.post("/cancel", bookLimiter, async (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const s = sessionUser(db, (req.body || {}).token);
    if (!s) return res.status(401).json({ success: false, error: "連結已失效，請用 WhatsApp 聯絡我們" });
    const bookingId = String((req.body || {}).booking_id || "").trim();
    if (!bookingId) return res.status(400).json({ success: false, error: "缺少 booking_id" });

    const owned = db.prepare("SELECT id FROM bookings WHERE id = ? AND user_id = ?").get(bookingId, s.id);
    if (!owned) return res.status(404).json({ success: false, error: "預約不存在" });

    // 重用同一套取消政策／退款／通知邏輯
    const out = await bookingService.cancelBooking({
      params: { id: bookingId },
      body: { reason: (req.body || {}).reason || "訪客自行取消" },
      user: { id: s.id },
      headers: req.headers,
      ip: req.ip,
    });
    if (out && out.status && out.status >= 400) {
      return res.status(out.status).json(out.body || { success: false });
    }
    return res.json({ success: true, bookings: guestBookings(db, s.id) });
  } catch (err) {
    console.error("guest cancel failed:", err);
    return res.status(500).json({ success: false, error: "取消失敗，請用 WhatsApp 聯絡我們" });
  }
});

// ============ POST /api/guest/reschedule — 訪客自助改期 ============
router.post("/reschedule", bookLimiter, (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const body = req.body || {};
    const token = String(req.headers["x-guest-token"] || body.token || "");
    const sess = sessionUser(db, token);
    if (!sess) return res.status(401).json({ success: false, code: "GUEST_SESSION_EXPIRED", error: "連結已失效，請用 WhatsApp 聯絡我們" });

    const now = Date.now();
    const hit = reschedHits.get(token);
    if (hit && hit.resetAt > now && hit.count >= 10) {
      const wait = Math.ceil((hit.resetAt - now) / 1000);
      res.set("Retry-After", String(wait));
      return res.status(429).json({ success: false, code: "RESCHEDULE_RATE_LIMIT", error: "改期次數太頻繁，請稍後再試", retry_after_sec: wait });
    }
    if (!hit || hit.resetAt <= now) reschedHits.set(token, { count: 1, resetAt: now + 3600e3 });
    else hit.count += 1;
    if (reschedHits.size > 2000) for (const [k, v] of reschedHits) if (v.resetAt <= now) reschedHits.delete(k);

    const bookingId = String(body.booking_id || "").trim();
    const newSessionId = String(body.new_schedule_id || body.new_session_id || "").trim();
    if (!bookingId) return res.status(400).json({ success: false, code: "BOOKING_REQUIRED", error: "缺少預約編號" });

    const result = rescheduleBooking({
      db,
      bookingId,
      newSessionId,
      userId: sess.id,
      isAdmin: false,
      actorType: "guest",
      ip: req.ip,
      userAgent: req.headers["user-agent"] || "",
    });
    return res.status(result.status).json(result.body);
  } catch (e) {
    console.error("[GUEST RESCHEDULE]", e.message);
    return res.status(500).json({ success: false, error: "改期失敗，請用 WhatsApp 聯絡我們" });
  }
});

function guestFrontOrigin() {
  const raw = process.env.CORS_ORIGIN || "http://localhost:3001";
  return String(raw).split(",")[0].trim().replace(/\/$/, "") || "http://localhost:3001";
}

// 訪客可見嘅付款方式。card=true 只代表 Stripe secret 已設定，唔會建立付款。
router.get("/payment-methods", (req, res) => {
  const stripeSvc = require("../services/stripe");
  res.json({
    success: true,
    methods: {
      fps: false,
      payme: false,
      card: stripeSvc.isConfigured(),
      credits_note: "Credits 係登入後扣儲值，唔係訪客付款入口",
    },
    fps_payme: "paused",
  });
});

// 訪客信用卡：用 guest token 證明呢啲 booking 屬於自己，再開 Stripe Checkout。
// 未設定 Stripe 就 503，前端唔會顯示信用卡。
router.post("/stripe/create-checkout", async (req, res) => {
  try {
    const stripeSvc = require("../services/stripe");
    if (!stripeSvc.isConfigured()) {
      return res.status(503).json({
        success: false,
        code: "CARD_NOT_CONFIGURED",
        error: "信用卡暫未開放。轉數快同 PayMe 已暫停。",
      });
    }
    const db = getDb();
    ensureSchema(db);
    const token = String((req.body && req.body.token) || "");
    const sess = sessionUser(db, token);
    if (!sess) return res.status(401).json({ success: false, error: "訪客登入已過期，請重新預約" });
    const rawIds = (req.body && (req.body.booking_ids || req.body.bookingIds)) || [];
    const ids = (Array.isArray(rawIds) ? rawIds : [rawIds]).map((x) => String(x || "").trim()).filter(Boolean).slice(0, 6);
    if (!ids.length) return res.status(400).json({ success: false, error: "缺少 booking_id" });
    const rows = ids.map((id) =>
      db.prepare("SELECT id, amount, status, user_id, fps_reference, payme_reference, payment_reported_at FROM bookings WHERE id = ? AND user_id = ?").get(id, sess.id),
    );
    if (rows.some((r) => !r)) return res.status(404).json({ success: false, error: "預約不存在" });
    if (rows.some((r) => r.status !== "pending_payment")) {
      return res.status(400).json({ success: false, error: "預約不是待付款狀態" });
    }
    if (rows.some((r) => r.fps_reference || r.payme_reference || r.payment_reported_at)) {
      return res.status(409).json({ success: false, code: "PAYMENT_REVIEW_PENDING", error: "你已提交付款資料，正等待核實，請勿重複付款。" });
    }
    let aligned;
    try {
      aligned = require("../services/stripe-hold").alignCheckoutExpiry(db, ids);
    } catch (alignErr) {
      if (alignErr.status) {
        return res.status(alignErr.status).json({ success: false, code: alignErr.code, error: alignErr.message });
      }
      throw alignErr;
    }
    const amount = Math.round(rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
    if (!amount || amount < 1) return res.status(400).json({ success: false, error: "無效金額" });
    const origin = guestFrontOrigin();
    const description = String((req.body && req.body.description) || "ZenPass 課程預約").slice(0, 80);
    const session = await stripeSvc.client().checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [{
        price_data: {
          currency: "hkd",
          product_data: { name: description, description: `HK$${amount}（課程預約；信用卡手續費由平台承擔）` },
          unit_amount: Math.round(amount * 100),
        },
        quantity: 1,
      }],
      expires_at: aligned.expiresAtUnix,
      metadata: {
        booking_id: ids[0],
        booking_ids: ids.join(","),
        user_id: sess.id,
        guest: "1",
        gross_amount: String(amount),
      },
      success_url: `${origin}/guest-booking.html?stripe=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${origin}/guest-booking.html?stripe=cancel`,
    });
    res.json({
      success: true,
      checkout_url: session.url,
      session_id: session.id,
      dev_mode: false,
      amount,
      expires_at: aligned.expiresAtUnix,
      hold_until: aligned.holdUntil,
    });
  } catch (e) {
    console.error("[GUEST STRIPE] create-checkout:", e.message);
    res.status(500).json({ success: false, error: "無法建立信用卡付款，請稍後再試" });
  }
});

router.post("/stripe/confirm", async (req, res) => {
  try {
    const stripeSvc = require("../services/stripe");
    if (!stripeSvc.isConfigured()) {
      return res.status(503).json({ success: false, code: "CARD_NOT_CONFIGURED", error: "信用卡暫未開放" });
    }
    const db = getDb();
    ensureSchema(db);
    const token = String((req.body && req.body.token) || "");
    const sessionId = String((req.body && req.body.session_id) || "").trim();
    const sess = sessionUser(db, token);
    if (!sess) return res.status(401).json({ success: false, error: "訪客登入已過期" });
    if (!sessionId) return res.status(400).json({ success: false, error: "缺少 session_id" });
    const session = await stripeSvc.client().checkout.sessions.retrieve(sessionId);
    if (!session || session.payment_status !== "paid") {
      return res.status(400).json({ success: false, error: "付款尚未完成" });
    }
    if (!session.metadata || session.metadata.user_id !== sess.id) {
      return res.status(403).json({ success: false, error: "付款資料不屬於此預約" });
    }
    const ids = String(session.metadata.booking_ids || session.metadata.booking_id || "")
      .split(",").map((x) => x.trim()).filter(Boolean);
    if (!ids.length) return res.status(400).json({ success: false, error: "付款未連結預約" });
    const owned = ids.every((id) => {
      const row = db.prepare("SELECT user_id FROM bookings WHERE id = ?").get(id);
      return row && row.user_id === sess.id;
    });
    if (!owned) return res.status(403).json({ success: false, error: "付款資料不屬於此預約" });
    const paidAmount = Math.round(Number(session.amount_total) || 0) / 100;
    const { completeStripePayment } = require("./payments");
    return completeStripePayment({ user: { id: sess.id } }, res, ids, session.payment_intent, paidAmount);
  } catch (e) {
    console.error("[GUEST STRIPE] confirm:", e.message);
    res.status(500).json({ success: false, error: "確認付款失敗" });
  }
});

module.exports = router;

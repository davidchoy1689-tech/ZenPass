/**
 * ZenPass 禪流 - 付款路由
 * Stripe Checkout / 轉數快 / PayMe
 */

const express = require("express");
const evlog = require("../services/event-log");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");
const { sanitizeReceiptImage } = require("../utils/image-sanitize");
const { validate, schemas } = require("../middleware/validate");

const fs = require("fs");
const path = require("path");
const { audit, trackPaymentChange } = require("../services/audit");
const { sendTelegramAlert } = require("../services/notification");

/** 站內通知所有 admin（Telegram 可能未設定） */
function notifyAdminsOfManualPayment(method, info) {
  try {
    const { sendNotification } = require("../services/notification");
    const db = getDb();
    const admins = db
      .prepare("SELECT id FROM users WHERE role IN ('admin','super_admin','platform_manager')")
      .all();
    for (const a of admins) {
      sendNotification("payment.new_fps_payme", {
        recipient: a.id,
        data: {
          ...info,
          method: method.toUpperCase(),
          submitted_at: new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" }),
        },
      });
    }
  } catch (e) {
    console.error("⚠️ admin payment notify failed:", e.message);
  }
}
const {
  recordPayment,
  recordRefund,
  recordCommission,
  recordPayout,
  postBookingLedger,
} = require("../services/accounting");

const router = express.Router();
const UPLOAD_DIR = path.join(__dirname, "../../uploads");

// ===== POST /api/payments/upload-receipt — 上傳收據圖片 (壓縮 + 永久儲存) =====
router.post("/upload-receipt", authenticateToken, (req, res) => {
  try {
    const { image } = req.body; // base64 data URL

    if (!image || !image.startsWith("data:image/")) {
      return res.status(400).json({ success: false, error: "請提供有效嘅圖片" });
    }

    // Decode base64
    const matches = image.match(/^data:image\/([a-zA-Z]+);base64,(.+)$/);
    if (!matches) {
      return res.status(400).json({ success: false, error: "圖片格式無效" });
    }

    const ext = matches[1] === "png" ? "png" : "jpg";
    const buffer = Buffer.from(matches[2], "base64");

    // Size limit: max 2MB after decode
    if (buffer.length > 2 * 1024 * 1024) {
      return res.status(400).json({ success: false, error: "圖片太大，請上載 2MB 以下嘅圖片" });
    }

    // Ensure upload directory exists
    if (!fs.existsSync(UPLOAD_DIR)) {
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
    }

    // Save with unique filename (YYYY/MM/uuid.ext)
    const now = new Date();
    const datePath =
      now.getFullYear() + "/" + String(now.getMonth() + 1).padStart(2, "0");
    const dirPath = path.join(UPLOAD_DIR, datePath);
    if (!fs.existsSync(dirPath)) {
      fs.mkdirSync(dirPath, { recursive: true });
    }

    const filename = uuidv4() + "." + ext;
    fs.writeFileSync(path.join(dirPath, filename), buffer);

    const url = "/uploads/" + datePath + "/" + filename;

    res.json({
      message: "圖片已上載",
      url: url,
      size_kb: Math.round(buffer.length / 1024),
    });
  } catch (err) {
    console.error("上載圖片錯誤:", err);
    res.status(500).json({ success: false, error: "上載圖片失敗" });
  }
});

// ===== Stripe 香港收費標準 (2026) =====
const STRIPE_HK_FEES = {
  domestic_cards: { percentage: 3.4, fixed_hkd: 2.35, label: "香港發行信用卡" },
  international_cards: {
    percentage: 3.9,
    fixed_hkd: 2.35,
    label: "國際信用卡",
  },
  alipay_wechat: {
    percentage: 2.2,
    fixed_hkd: 2.0,
    label: "Alipay/WeChat Pay",
  },
  dispute_fee: { fixed_hkd: 85.0, label: "爭議處理費" },
};

/**
 * 計算 Stripe 手續費
 * @param {number} amount - 交易金額 (HKD)
 * @param {string} cardType - 'domestic' | 'international'
 * @returns {{ fee: number, net: number, breakdown: object }}
 */
function calculateStripeFee(amount, cardType = "domestic") {
  const rate =
    cardType === "international"
      ? STRIPE_HK_FEES.international_cards
      : STRIPE_HK_FEES.domestic_cards;

  const percentageFee = amount * (rate.percentage / 100);
  const totalFee = percentageFee + rate.fixed_hkd;

  return {
    fee: Math.round(totalFee * 100) / 100,
    net: Math.round((amount - totalFee) * 100) / 100,
    percentage: rate.percentage,
    fixed: rate.fixed_hkd,
    breakdown: {
      percentage: Math.round(percentageFee * 100) / 100,
      fixed: rate.fixed_hkd,
    },
  };
}

// ===== Stripe SDK（Phase 2.1-PROD：由金鑰工廠按 STRIPE_MODE 提供）=====
const stripeSvc = require("../services/stripe");
const fulfillmentQueue = require("../services/fulfillment-queue");

function getStripe() {
  return stripeSvc.client();
}

// ===== 前端 URL（用於 Checkout redirect）=====
const FRONTEND_URL = process.env.CORS_ORIGIN || "http://localhost:3001";

// ===== GET /api/payments/stripe/fees — 查詢 Stripe HK 手續費 =====
router.get("/stripe/fees", (req, res) => {
  const amount = parseFloat(req.query.amount) || 0;

  const domesticFee =
    amount > 0 ? calculateStripeFee(amount, "domestic") : null;
  const intlFee =
    amount > 0 ? calculateStripeFee(amount, "international") : null;

  res.json({
    currency: "HKD",
    region: "Hong Kong",
    standard_rates: STRIPE_HK_FEES,
    calculation:
      amount > 0
        ? {
            amount,
            domestic: domesticFee,
            international: intlFee,
          }
        : null,
    notice: "Stripe 手續費已包含在付款金額中，商戶實收金額已扣除相關費用。",
  });
});

// ===== POST /api/payments/stripe/create-checkout — 建立 Stripe Checkout Session =====
router.post("/stripe/create-checkout", authenticateToken, async (req, res) => {
  try {
    const { booking_ids, booking_id, description, success_path, cancel_path } =
      req.body;

    // 🔒 金額一律由伺服器按 booking 計算，唔信 client amount
    const ids = Array.isArray(booking_ids) && booking_ids.length
      ? booking_ids
      : booking_id
        ? [booking_id]
        : [];
    if (!ids.length) {
      return res.status(400).json({ success: false, error: "缺少 booking_id" });
    }

    const dbPre = getDb();
    const rows = ids.map((id) =>
      dbPre
        .prepare("SELECT id, amount, status, user_id, fps_reference, payme_reference, payment_reported_at FROM bookings WHERE id = ? AND user_id = ?")
        .get(id, req.user.id),
    );
    if (rows.some((r) => !r)) {
      return res.status(404).json({ success: false, error: "預約不存在" });
    }
    if (rows.some((r) => r.status !== "pending_payment")) {
      return res.status(400).json({ success: false, error: "預約不是待付款狀態" });
    }
    // 已提交 FPS／PayMe 嘅單唔可以再開信用卡付款（否則客人會用兩種方式各付一次）
    if (rows.some((r) => r.fps_reference || r.payme_reference || r.payment_reported_at)) {
      return res.status(409).json({
        success: false,
        code: "PAYMENT_REVIEW_PENDING",
        error: "你已提交付款資料，正等待核實，請勿重複付款。",
      });
    }

    let aligned;
    try {
      aligned = require("../services/stripe-hold").alignCheckoutExpiry(dbPre, ids);
    } catch (alignErr) {
      if (alignErr.status) {
        return res.status(alignErr.status).json({ success: false, code: alignErr.code, error: alignErr.message });
      }
      throw alignErr;
    }

    const amount = Math.round(rows.reduce((sum, r) => sum + (Number(r.amount) || 0), 0) * 100) / 100;
    if (!amount || amount < 1) {
      return res.status(400).json({ success: false, error: "無效金額" });
    }

    // 預先計算手續費
    const feeInfo = calculateStripeFee(amount, "domestic");

    // 如果沒 Stripe key，fallback 去開發模式
    if (!getStripe()) {
      console.log("⚠️ Stripe not configured, using dev fallback");
      const fakeSession = {
        id: "cs_dev_" + uuidv4().slice(0, 8),
        url: null,
      };
      const intentId = "pi_dev_" + uuidv4().slice(0, 8);
      return res.json({
        checkout_url: null,
        session_id: fakeSession.id,
        dev_mode: true,
        dev_intent_id: intentId,
        amount,
        fee: feeInfo,
        expires_at: aligned.expiresAtUnix,
        hold_until: aligned.holdUntil,
        message: "Stripe 未設定，開發模式：直接 confirm 即可",
      });
    }

    // 建立 Stripe Checkout Session
    const session = await getStripe().checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: [
        {
          price_data: {
            currency: "hkd",
            product_data: {
              name: description || "ZenPass 課程預約",
              description: `HK$${amount}（課程預約費用；信用卡手續費由平台承擔）`,
            },
            unit_amount: Math.round(amount * 100), // HKD 轉 cent
          },
          quantity: 1,
        },
      ],
      expires_at: aligned.expiresAtUnix,
      metadata: {
        booking_id: ids[0] || "",
        booking_ids: ids.join(","),
        user_id: req.user.id,
        gross_amount: String(amount),
        stripe_fee: String(feeInfo.fee),
        net_amount: String(feeInfo.net),
      },
      success_url: `${FRONTEND_URL}/my-bookings.html?stripe=success&session_id={CHECKOUT_SESSION_ID}&booking_id=${ids[0] || ""}`,
      cancel_url: `${FRONTEND_URL}/booking.html?stripe=cancel&booking_id=${ids[0] || ""}`,
    });

    res.json({
      checkout_url: session.url,
      session_id: session.id,
      dev_mode: false,
      amount,
      fee: feeInfo,
      expires_at: aligned.expiresAtUnix,
      hold_until: aligned.holdUntil,
    });
  } catch (err) {
    console.error("Stripe Checkout 錯誤:", err);
    res.status(500).json({ success: false, error: "無法建立付款頁面" });
  }
});

// ===== POST /api/payments/stripe/confirm-payment — 確認 Stripe 付款 (Checkout 完成後 call) =====
router.post("/stripe/confirm-payment", authenticateToken, async (req, res) => {
  try {
    const { session_id } = req.body;
    const stripe = getStripe();
    if (!stripe) {
      return res.status(503).json({
        success: false,
        error: "信用卡付款暫未開放，請使用 FPS／PayMe。",
      });
    }
    if (!session_id) {
      return res.status(400).json({ success: false, error: "缺少 session_id" });
    }

    const session = await stripe.checkout.sessions.retrieve(session_id);
    if (session.payment_status !== "paid") {
      return res.status(400).json({ success: false, error: "付款尚未完成" });
    }
    if (!session.metadata || session.metadata.user_id !== req.user.id) {
      return res.status(403).json({ success: false, error: "付款資料不屬於此帳戶" });
    }

    const ids = String(session.metadata.booking_ids || session.metadata.booking_id || "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
    if (!ids.length) {
      return res.status(400).json({ success: false, error: "付款未連結預約" });
    }

    const paidAmount = Math.round((Number(session.amount_total) || 0)) / 100;
    return await completeStripePayment(req, res, ids, session.payment_intent, paidAmount);
  } catch (err) {
    console.error("確認付款錯誤:", err);
    res.status(500).json({ success: false, error: "確認付款失敗" });
  }
});

// ===== Helper: 完成 Stripe 付款（只接受伺服器已驗證嘅 session）=====
async function completeStripePayment(req, res, bookingIds, paymentIntentId, paidAmount) {
  try {
    const db = getDb();
    db.pragma("foreign_keys = ON");
    const done = [];

    // 💰 同 webhook 一樣：實收金額必須等於 booking 總額
    const preRows = bookingIds.map((id) =>
      db.prepare("SELECT id, amount, status, payment_status, user_id FROM bookings WHERE id = ? AND user_id = ?").get(id, req.user.id),
    );
    const expectedCents = preRows.reduce((s, r) => s + Math.round((Number(r && r.amount) || 0) * 100), 0);
    if (Math.abs(Math.round(Number(paidAmount || 0) * 100) - expectedCents) > 1) {
      console.error("[STRIPE CONFIRM] AMOUNT MISMATCH paid", paidAmount, "expected", expectedCents / 100, "bookings", bookingIds.join(","));
      // 錢已收但金額唔符：自動退返，唔好確認／入賬
      try {
        const stripe = getStripe();
        if (stripe && paymentIntentId) {
          await stripe.refunds.create(
            { payment_intent: paymentIntentId, amount: Math.round(Number(paidAmount || 0) * 100) },
            { idempotencyKey: "zp-mismatch-" + paymentIntentId },
          );
        }
      } catch (e) { console.error("[STRIPE CONFIRM] mismatch refund failed:", e.message); }
      return res.status(409).json({ success: false, code: "AMOUNT_MISMATCH", error: "付款金額與預約不符，已安排退款，請重新預約。" });
    }

    for (const id of bookingIds) {
      const booking = db
        .prepare("SELECT * FROM bookings WHERE id = ? AND user_id = ?")
        .get(id, req.user.id);
      if (!booking) continue;

      if (booking.status === "cancelled" && booking.payment_status !== "refunded") {
        try {
          db.prepare("UPDATE bookings SET payment_status='paid', payment_method='stripe', stripe_payment_intent_id=? WHERE id=?").run(paymentIntentId, id);
          require("../services/refund").processRefund({
            bookingId: id,
            amount: Number(booking.amount) || 0,
            reason: "課堂已取消（付款後）— 自動退回原卡",
            initiatedBy: "system",
            approvedBy: "system",
            method: "stripe",
          });
        } catch (e) { console.error("[STRIPE CONFIRM] cancelled refund failed:", e.message); }
        continue;
      }
      if (booking.status === "cancelled") continue;

      if (booking.status === "confirmed" && booking.stripe_payment_intent_id === paymentIntentId) {
        done.push(id);
        continue;
      }

      // 卡付款成功要寫低 payment_method，否則之後取消會把空白當成 FPS 人手退款。
      const upd = db.prepare(
        `UPDATE bookings SET status = 'confirmed', payment_status = 'paid', payment_method = 'stripe', stripe_payment_intent_id = ?
         WHERE id = ? AND user_id = ? AND status = 'pending_payment'`,
      ).run(paymentIntentId, id, req.user.id);
      if (upd.changes) {
        try { require("../services/term-booking-link").safeLinkBooking(db, id); } catch (e) {}
      }

      // 已經用另一個 payment intent 付過 → 呢筆係重複付款，退返，唔入賬
      if (!upd.changes) {
        try {
          const stripe = getStripe();
          if (stripe && paymentIntentId) {
            await stripe.refunds.create(
              { payment_intent: paymentIntentId, amount: Math.round((Number(booking.amount) || 0) * 100) },
              { idempotencyKey: "zp-dup-" + paymentIntentId + "-" + id },
            );
          }
        } catch (e) { console.error("[STRIPE CONFIRM] duplicate refund failed:", e.message); }
        continue;
      }

      if (booking.schedule_id) {
        try {
          const { syncCoachEarningsForSchedule } = require("./coach-earnings");
          syncCoachEarningsForSchedule(booking.schedule_id);
        } catch (e) {
          console.error("auto coach earnings:", e.message);
        }
      }

      try {
        postBookingLedger(
          id,
          booking.user_id,
          Number(booking.amount) || 0,
          "stripe",
          booking.platform_commission_rate,
        );
      } catch (ledgerErr) {
        console.error("⚠️ Ledger entry failed (stripe confirm):", ledgerErr.message);
      }

      db.prepare(
        `INSERT INTO transactions (id, user_id, type, amount, payment_method, stripe_payment_intent_id, status)
         VALUES (?, ?, 'single_booking', ?, 'stripe', ?, 'completed')`,
      ).run(uuidv4(), booking.user_id, Number(booking.amount) || 0, paymentIntentId);

      done.push(id);
    }

    if (!done.length) {
      return res.status(409).json({
        success: false,
        code: "NOTHING_TO_CONFIRM",
        error: "此預約已處理或已取消；如有重複付款，系統已安排退回原卡。",
      });
    }
    res.json({
      message: "💳 信用卡付款成功！",
      booking_ids: done,
      booking_id: done[0] || null,
      status: "confirmed",
      payment_status: "paid",
      amount_paid: paidAmount,
    });
  } catch (err) {
    console.error("Stripe 完成付款錯誤:", err);
    res.status(500).json({ success: false, error: "付款確認失敗" });
  }
}

// ===== POST /api/payments/stripe/webhook — Stripe Webhook =====
router.post("/stripe/webhook", async (req, res) => {
  try {
    const sig = req.headers["stripe-signature"];

    const webhookSecret = stripeSvc.webhookSecret();
    if (!getStripe() || !webhookSecret || webhookSecret === "whsec_xxxxxxxxxxxxxxxxxxxx") {
      return res
        .status(200)
        .json({ received: true, note: "Webhook not configured" });
    }

    let event;
    try {
      event = getStripe().webhooks.constructEvent(
        req.body,
        sig,
        webhookSecret,
      );
    } catch (err) {
      console.error("Webhook signature verification failed:", err.message);
      return res.status(400).send(`Webhook Error: ${err.message}`);
    }

    // 事件日誌：webhook 到達（自動繼承 request_id / trace_id）
    try {
      const obj = (event.data && event.data.object) || {};
      const md = obj.metadata || {};
      evlog.assign({ booking_id: md.booking_id || (md.booking_ids || "").split(",")[0] || undefined, kind: md.kind || "stripe_webhook" });
      evlog.info("pay_webhook_received", { stripe_event: event.type, stripe_object: obj.id, amount_total: obj.amount_total || obj.amount || undefined });
    } catch (e) {}

    // 處理 PaymentIntent 成功（4／8 堂 Pass 自動發卡）
    if (event.type === "payment_intent.succeeded") {
      const pi = event.data.object;
      const md = pi.metadata || {};
      if (md.product_type === "user_pass") {
        const passes = require("../services/passes");
        const db = getDb();
        passes.ensureSchema(db);
        const plan = passes.resolvePlan(md.plan_key);
        if (!plan) {
          console.error("[PASS WEBHOOK] invalid plan:", md.plan_key);
          return res.status(200).json({ received: true });
        }
        if (Number(pi.amount) !== plan.price_cents) {
          console.error("[PASS WEBHOOK] amount mismatch:", pi.amount, plan.price_cents);
          return res.status(200).json({ received: true });
        }
        let r;
        try {
          r = passes.fulfillPassPurchase(db, {
            userId: md.owner_user_id,
            planId: plan.id,
            familyGroupId: md.family_group_id || null,
            paymentIntentId: pi.id,
            sessionId: pi.id,
          });
        } catch (fulfillErr) {
          console.error("[PASS WEBHOOK] fulfill threw:", fulfillErr.message);
          r = { ok: false, error: fulfillErr.message };
        }
        if (!r.ok && r.code !== "PRODUCT_DISCONTINUED") {
          console.error("[PASS WEBHOOK] fulfill failed:", r.error);
          try {
            fulfillmentQueue.enqueue({
              payment_intent_id: pi.id,
              amount_cents: Number(pi.amount || 0),
              currency: pi.currency || "hkd",
              customer_email: pi.receipt_email || null,
              metadata: { product_type: "user_pass", ...md },
              error_message: r.error || "fulfill failed",
            });
          } catch (qerr) { console.error("[PASS WEBHOOK] enqueue failed:", qerr.message); }
        }
        return res.status(200).json({ received: true });
      }
    }

    // 處理 checkout.session.completed
    if (event.type === "checkout.session.completed") {
      const session = event.data.object;
      if (session.metadata && session.metadata.product_type === "marketplace_product" && session.metadata.order_id) {
        try {
          const db = getDb();
          require("../services/marketplace").ensureSchema(db);
          const order = db.prepare("SELECT * FROM marketplace_orders WHERE id=?").get(session.metadata.order_id);
          if (order && order.order_status === "pending_payment" && Number(session.amount_total) === Number(order.total_paid_cents)) {
            const r = require("./marketplace").markPaid(db, order.id, session.id);
            if (r && r.error) console.error("[MARKET WEBHOOK] markPaid:", r.error);
          }
        } catch (e) {
          console.error("[MARKET WEBHOOK]", e.message);
        }
        return res.status(200).json({ received: true });
      }
      if (session.metadata && session.metadata.kind === "credits_topup") {
        try {
          const r = require("../services/stripe-orders").grantCreditsTopup(session);
          if (!r.ok) console.error("[CREDITS TOPUP WEBHOOK]", r.error);
        } catch (e) {
          console.error("[CREDITS TOPUP WEBHOOK]", e.message);
        }
        return res.status(200).json({ received: true });
      }
      if (session.metadata && (session.metadata.kind === "credits_pack" || session.metadata.kind === "membership")) {
        try {
          const so = require("../services/stripe-orders");
          const r = session.metadata.kind === "credits_pack" ? so.grantCreditsPack(session) : so.grantMembership(session);
          if (!r.ok) console.error("[STRIPE ORDER WEBHOOK]", session.metadata.kind, r.error);
        } catch (e) {
          console.error("[STRIPE ORDER WEBHOOK]", e.message);
        }
        return res.status(200).json({ received: true });
      }
      if (session.metadata && session.metadata.kind === "pass_purchase") {
        const passes = require("../services/passes");
        const db = getDb();
        passes.ensureSchema(db);
        const plan = passes.resolvePlan(session.metadata.plan_id || session.metadata.plan_key);
        if (!plan) {
          console.error("[PASS WEBHOOK] invalid plan:", session.metadata.plan_id);
          return res.status(200).json({ received: true });
        }
        if (Number(session.amount_total) !== plan.price_cents) {
          console.error("[PASS WEBHOOK] amount mismatch:", session.amount_total, plan.price_cents);
          return res.status(200).json({ received: true });
        }
        let rs;
        try {
          rs = passes.fulfillPassPurchase(db, {
            userId: session.metadata.user_id,
            planId: plan.id,
            familyGroupId: session.metadata.family_group_id || null,
            paymentIntentId: session.payment_intent || session.id,
            sessionId: session.id,
          });
        } catch (fulfillErr) {
          console.error("[PASS WEBHOOK] fulfill threw:", fulfillErr.message);
          rs = { ok: false, error: fulfillErr.message };
        }
        if (!rs.ok && rs.code !== "PRODUCT_DISCONTINUED") {
          console.error("[PASS WEBHOOK] fulfill failed:", rs.error);
          try {
            fulfillmentQueue.enqueue({
              payment_intent_id: session.payment_intent || session.id,
              amount_cents: Number(session.amount_total || 0),
              currency: session.currency || "hkd",
              customer_email: session.customer_details?.email || session.customer_email || null,
              metadata: { product_type: "user_pass", ...(session.metadata || {}) },
              error_message: rs.error || "fulfill failed",
            });
          } catch (qerr) { console.error("[PASS WEBHOOK] enqueue failed:", qerr.message); }
        }
        return res.status(200).json({ received: true });
      }
      const primaryId = session.metadata?.booking_id;
      const ids = String(session.metadata?.booking_ids || primaryId || "")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      const paymentIntentId = session.payment_intent;

      if (ids.length) {
        const db = getDb();
        db.pragma("foreign_keys = ON");

        // 💰 金額核對：Stripe 實收必須等於 booking 總額（避免價格改動／被人改 session 金額）
        const expectedCents = ids.reduce((sum, bid) => {
          const row = db.prepare("SELECT amount FROM bookings WHERE id = ?").get(bid);
          return sum + Math.round((Number(row && row.amount) || 0) * 100);
        }, 0);
        const paidCents = Number(session.amount_total || 0);
        if (Math.abs(paidCents - expectedCents) > 1) {
          console.error("[STRIPE WEBHOOK] AMOUNT MISMATCH — paid", paidCents, "expected", expectedCents, "bookings", ids.join(","));
          return res.status(200).json({ received: true, mismatch: true });
        }

        for (const id of ids) {
          const booking = db
            .prepare("SELECT * FROM bookings WHERE id = ?")
            .get(id);
          if (!booking) continue;

          // 🚨 課堂已取消但 Stripe 付款仍然成功（例如客人喺 checkout 期間被 admin 取消）：
          // 錢已收但冇位 → 即刻自動退返原卡，唔可以照出確認／入賬。
          if (booking.status === "cancelled" && booking.payment_status !== "refunded") {
            try {
              db.prepare(
                "UPDATE bookings SET payment_status='paid', payment_method='stripe', stripe_payment_intent_id=? WHERE id=?",
              ).run(paymentIntentId, id);
              const out = require("../services/refund").processRefund({
                bookingId: id,
                amount: Number(booking.amount) || 0,
                reason: "課堂已取消（付款後）— 自動退回原卡",
                initiatedBy: "system",
                approvedBy: "system",
                method: "stripe",
              });
              console.log("[STRIPE WEBHOOK] cancelled booking refund:", id, out.refund_status || out.error);
            } catch (e) {
              console.error("[STRIPE WEBHOOK] cancelled refund failed:", e.message);
            }
            continue;
          }
          // 已取消（包括已退款）一律唔再確認／入賬，避免重複 webhook 產生幽靈收入
          if (booking.status === "cancelled") continue;

          // 已處理過同一 payment intent → 跳過（避免 confirm + webhook 重複）
          if (
            booking.status === "confirmed" &&
            booking.stripe_payment_intent_id === paymentIntentId
          ) {
            continue;
          }

          if (booking.status === "pending_payment") {
            db.prepare(
              `UPDATE bookings SET status = 'confirmed', payment_status = 'paid', payment_method = 'stripe', stripe_payment_intent_id = ?
               WHERE id = ? AND status = 'pending_payment'`,
            ).run(paymentIntentId, id);
            try { require("../services/term-booking-link").safeLinkBooking(db, id); } catch (e) {}

            if (booking.schedule_id) {
              try {
                const { syncCoachEarningsForSchedule } = require("./coach-earnings");
                syncCoachEarningsForSchedule(booking.schedule_id);
              } catch (e) {
                console.error("auto coach earnings:", e.message);
              }
            }
          } else {
            // 已經用另一個 payment intent 付過：呢筆係重複付款，唔可以再入賬
            console.error("[STRIPE WEBHOOK] duplicate payment ignored:", id, booking.status, booking.stripe_payment_intent_id, "vs", paymentIntentId);
            // 自動退返重複嗰筆（唔影響原本已確認嘅 booking）
            try {
              const stripe = require("../services/stripe").client();
              if (stripe && paymentIntentId) {
                stripe.refunds
                  .create(
                    { payment_intent: paymentIntentId, amount: Math.round((Number(booking.amount) || 0) * 100) },
                    { idempotencyKey: "zp-dup-" + paymentIntentId + "-" + id },
                  )
                  .then((rf) => console.log("[STRIPE WEBHOOK] duplicate refunded:", rf.id))
                  .catch((e) => console.error("[STRIPE WEBHOOK] duplicate refund failed:", e.message));
              }
            } catch (e) { console.error("[STRIPE WEBHOOK] duplicate refund error:", e.message); }
            continue;
          }

          // Ledger 用 booking 自己嘅金額（唔用 session 總額）
          try {
            postBookingLedger(
              id,
              booking.user_id,
              Number(booking.amount) || 0,
              "stripe",
              booking.platform_commission_rate,
            );
          } catch (ledgerErr) {
            console.error("⚠️ Ledger entry failed (stripe webhook):", ledgerErr.message);
          }

          db.prepare(
            `INSERT INTO transactions (id, user_id, type, amount, payment_method, stripe_payment_intent_id, status)
             VALUES (?, ?, 'single_booking', ?, 'stripe', ?, 'completed')`,
          ).run(uuidv4(), booking.user_id, Number(booking.amount) || 0, paymentIntentId);

          try {
            const { writeBlock } = require("../services/blockchain-audit");
            writeBlock({
              entityType: "transaction",
              entityId: `stripe_${paymentIntentId}_${id}`,
              data: {
                user_id: booking.user_id,
                amount: Number(booking.amount) || 0,
                type: "single_booking",
                payment_method: "stripe",
                status: "completed",
                booking_id: id,
                stripe_payment_intent: paymentIntentId,
              },
            });
          } catch (bcErr) {
            console.error("⚠️ Blockchain write failed (webhook):", bcErr.message);
          }

          try {
            sendNotification("payment.approved", {
              recipient: booking.user_id,
              data: {
                booking_id: id,
                class_name: session.metadata.class_name || "課程",
                amount: Number(booking.amount) || 0,
                coach_name: session.metadata.coach_name || "",
                schedule_time: session.metadata.schedule_time || "",
              },
            });
          } catch (e) {
            console.error("Webhook notification error:", e.message);
          }
        }

        console.log("✅ Webhook: Stripe payments confirmed:", ids.join(","));
      }
    }

    res.json({ received: true });
  } catch (err) {
    console.error("Webhook error:", err);
    res.status(500).json({ success: false, error: "Webhook error" });
  }
});

// ===== POST /api/payments/fps — 轉數快付款 (需 Admin 確認) =====
router.post("/fps", authenticateToken, (req, res) => {
  return require("../services/student-manual-pay").rejectPaused(res);
  try {
    const { booking_id, fps_reference } = req.body;
    // 🧼 收據圖片清洗（magic byte 驗證 + 移除 EXIF／GPS metadata + 5MB 上限）
    const shot = sanitizeReceiptImage(req.body.receipt_image);
    if (!shot.ok) return res.status(400).json({ success: false, code: shot.code, error: shot.error });
    const receipt_image = shot.dataUrl;

    if (!fps_reference) {
      return res.status(400).json({ success: false, error: "請提供轉數快參考編號" });
    }

    const db = getDb();
    db.pragma("foreign_keys = ON");

    // 檢查 booking 存在
    if (!booking_id) {
      return res.status(400).json({ success: false, error: "缺少 booking_id" });
    }
    const booking = db
      .prepare(
        `SELECT b.*, c.title AS class_title FROM bookings b
         JOIN classes c ON b.class_id = c.id
         WHERE b.id = ? AND b.user_id = ?`,
      )
      .get(booking_id, req.user.id);
    if (!booking) {
      return res.status(404).json({ success: false, error: "預約不存在" });
    }
    // 🚫 只准「待付款」單提交付款資料：已確認／已付款／已取消一律拒絕，
    //    否則重複提交會把 confirmed 降回 pending_payment（櫃檯以為未收錢）。
    if (booking.status === "cancelled") {
      return res.status(409).json({ success: false, code: "BOOKING_CANCELLED", error: "預約已取消，唔可以再提交付款" });
    }
    if (booking.payment_status === "paid" || booking.payment_status === "refunded" || booking.status !== "pending_payment") {
      return res.status(409).json({ success: false, code: "ALREADY_CONFIRMED", error: "此預約已確認／已付款，毋須再提交付款資料" });
    }
    const payAmount = Number(booking.amount) || 0;

    // 儲存 FPS 資料：status 保持 pending_payment（名額保留／後台待處理隊列依賴此狀態），
    // payment_status 受 CHECK 約束只可 pending/paid/...，所以用 payment_reported_at 表達「已提交待核實」。
    const HAS_REPORTED = !!db
      .prepare("PRAGMA table_info('bookings')")
      .all()
      .find((c) => c.name === "payment_reported_at");
    if (booking_id) {
      if (HAS_REPORTED) {
        db.prepare(
          `
          UPDATE bookings SET fps_reference = ?, payment_method = 'fps', receipt_image = ?,
            status = 'pending_payment', payment_status = 'pending',
            payment_reported_at = datetime('now')
          WHERE id = ?
        `,
        ).run(fps_reference, receipt_image || null, booking_id);
      } else {
        db.prepare(
          `
          UPDATE bookings SET fps_reference = ?, payment_method = 'fps', receipt_image = ?,
            status = 'pending_payment', payment_status = 'pending'
          WHERE id = ?
        `,
        ).run(fps_reference, receipt_image || null, booking_id);
      }
    }

    // 記錄交易 (pending 狀態)
    db.prepare(
      `
      INSERT INTO transactions (id, user_id, type, amount, payment_method, fps_reference, status, description)
      VALUES (?, ?, 'single_booking', ?, 'fps', ?, 'pending', 'FPS 付款 — 待管理員確認')
    `,
    ).run(
      uuidv4(),
      req.user.id,
      payAmount,
      fps_reference,
    );

    // 🔔 AUDIT：FPS 付款（待確認）
    try {
      trackPaymentChange(
        booking_id,
        req.user.id,
        "pending",
        "pending",
        payAmount,
        "fps",
        req,
      );
    } catch (auditErr) {
      console.error("⚠️ Audit record failed:", auditErr.message);
    }

    notifyAdminsOfManualPayment("fps", {
      user_name: req.user.name || req.user.email || req.user.id,
      amount: payAmount,
      reference: fps_reference,
      class_title: booking ? booking.title || "" : "",
      booking_id,
    });

    // 🔔 ADMIN TELEGRAM：通知管理員有新 FPS 付款待確認
    setTimeout(() => {
      const classTitle = booking ? booking.class_title || "" : "";
      sendTelegramAlert(
        `🆕 <b>新 FPS 付款待確認</b>\n` +
          `👤 用戶：${req.user.name || req.user.email || req.user.id}\n` +
          `💰 金額：HK$${payAmount}\n` +
          `📎 參考：${fps_reference}\n` +
          `📚 課程：${classTitle || "—"}\n` +
          `🆔 Booking：${booking_id || "—"}\n` +
          `⏰ ${new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" })}`,
      );
    }, 0);

    res.json({
      message: "✅ FPS 付款資料已提交，等待管理員確認",
      status: "pending_payment",
      payment_status: "pending",
      payment_reported: true,
      requires_admin_approval: true,
      fps_info: {
        bank: "HSBC 滙豐銀行",
        account: "741-293856-838",
        name: "香港康樂及體育有限公司",
        phone: "9033 5538",
        email: "info@zenpass.hk",
      },
    });
  } catch (err) {
    console.error("轉數快付款錯誤:", err);
    res.status(500).json({ success: false, error: "轉數快付款失敗" });
  }
});

// ===== POST /api/payments/payme — PayMe 付款 (需 Admin 確認) =====
router.post("/payme", authenticateToken, (req, res) => {
  return require("../services/student-manual-pay").rejectPaused(res);
  try {
    const { booking_id, payme_reference } = req.body;
    // 🧼 收據圖片清洗（同 FPS 一致）
    const shot = sanitizeReceiptImage(req.body.receipt_image);
    if (!shot.ok) return res.status(400).json({ success: false, code: shot.code, error: shot.error });
    const receipt_image = shot.dataUrl;

    if (!payme_reference) {
      return res.status(400).json({ success: false, error: "請提供 PayMe 參考編號" });
    }

    const db = getDb();
    db.pragma("foreign_keys = ON");

    if (!booking_id) {
      return res.status(400).json({ success: false, error: "缺少 booking_id" });
    }
    const booking = db
      .prepare(
        `SELECT b.*, c.title AS class_title FROM bookings b
         JOIN classes c ON b.class_id = c.id
         WHERE b.id = ? AND b.user_id = ?`,
      )
      .get(booking_id, req.user.id);
    if (!booking) {
      return res.status(404).json({ success: false, error: "預約不存在" });
    }
    if (booking.status === "cancelled") {
      return res.status(409).json({ success: false, code: "BOOKING_CANCELLED", error: "預約已取消，唔可以再提交付款" });
    }
    if (booking.payment_status === "paid" || booking.payment_status === "refunded" || booking.status !== "pending_payment") {
      return res.status(409).json({ success: false, code: "ALREADY_CONFIRMED", error: "此預約已確認／已付款，毋須再提交付款資料" });
    }
    const payAmount = Number(booking.amount) || 0;

    // 儲存 PayMe 資料：status 保持 pending_payment；payment_status 受 CHECK 約束，
    // 用 payment_reported_at 標記「已提交待核實」。
    const HAS_REPORTED_PM = !!db
      .prepare("PRAGMA table_info('bookings')")
      .all()
      .find((c) => c.name === "payment_reported_at");
    if (booking_id) {
      if (HAS_REPORTED_PM) {
        db.prepare(
          `
          UPDATE bookings SET payme_reference = ?, payment_method = 'payme', receipt_image = ?,
            status = 'pending_payment', payment_status = 'pending',
            payment_reported_at = datetime('now')
          WHERE id = ?
        `,
        ).run(payme_reference, receipt_image || null, booking_id);
      } else {
        db.prepare(
          `
          UPDATE bookings SET payme_reference = ?, payment_method = 'payme', receipt_image = ?,
            status = 'pending_payment', payment_status = 'pending'
          WHERE id = ?
        `,
        ).run(payme_reference, receipt_image || null, booking_id);
      }
    }

    db.prepare(
      `
      INSERT INTO transactions (id, user_id, type, amount, payment_method, payme_reference, status, description)
      VALUES (?, ?, 'single_booking', ?, 'payme', ?, 'pending', 'PayMe 付款 — 待管理員確認')
    `,
    ).run(
      uuidv4(),
      req.user.id,
      payAmount,
      payme_reference,
    );

    notifyAdminsOfManualPayment("payme", {
      user_name: req.user.name || req.user.email || req.user.id,
      amount: payAmount,
      reference: payme_reference,
      class_title: booking ? booking.title || "" : "",
      booking_id,
    });

    // 🔔 ADMIN TELEGRAM：通知管理員有新 PayMe 付款待確認
    setTimeout(() => {
      const classTitle = booking ? booking.class_title || "" : "";
      sendTelegramAlert(
        `🆕 <b>新 PayMe 付款待確認</b>\n` +
          `👤 用戶：${req.user.name || req.user.email || req.user.id}\n` +
          `💰 金額：HK$${payAmount}\n` +
          `📎 參考：${payme_reference}\n` +
          `📚 課程：${classTitle || "—"}\n` +
          `🆔 Booking：${booking_id || "—"}\n` +
          `⏰ ${new Date().toLocaleString("zh-HK", { timeZone: "Asia/Hong_Kong" })}`,
      );
    }, 0);

    res.json({
      message: "✅ PayMe 付款資料已提交，等待管理員確認",
      status: "pending_payment",
      payment_status: "pending",
      payment_reported: true,
      requires_admin_approval: true,
      payme_info: {
        phone: "9492 5828",
        note: "ZenPass 課程",
      },
    });
  } catch (err) {
    console.error("PayMe 付款錯誤:", err);
    res.status(500).json({ success: false, error: "PayMe 付款失敗" });
  }
});

// ===== GET /api/payments/gateways — 付款方式列表 (含手續費資訊) =====
router.get("/gateways", (req, res) => {
  const amount = parseFloat(req.query.amount) || 0;
  const stripeFee = amount > 0 ? calculateStripeFee(amount, "domestic") : null;

  res.json({
    currency: "HKD",
    gateways: [
      {
        id: "stripe",
        name: "信用卡 (Stripe)",
        icon: "💳",
        description: "Visa / Mastercard / AE",
        enabled: true,
        fee_info: {
          rate:
            STRIPE_HK_FEES.domestic_cards.percentage +
            "% + HK$" +
            STRIPE_HK_FEES.domestic_cards.fixed_hkd,
          label: "香港發行卡：3.4% + HK$2.35",
          international_rate:
            STRIPE_HK_FEES.international_cards.percentage +
            "% + HK$" +
            STRIPE_HK_FEES.international_cards.fixed_hkd,
          note: "國際信用卡或附加 0.5%",
        },
        estimated_fee: stripeFee
          ? {
              amount: stripeFee.fee,
              net: stripeFee.net,
              breakdown: stripeFee.breakdown,
            }
          : null,
      },
      {
        id: "fps",
        name: "轉數快 FPS",
        icon: "🏦",
        description: "轉數快已暫停，學員請用信用卡",
        fee_info: { fee: 0, label: "已暫停" },
        account: "741-293856-838 (HSBC)",
        enabled: false,
        paused: true,
      },
      {
        id: "payme",
        name: "PayMe",
        icon: "💚",
        description: "PayMe 已暫停，學員請用信用卡",
        fee_info: { fee: 0, label: "已暫停" },
        account: "9492 5828",
        enabled: false,
        paused: true,
      },
    ],
  });
});

// ===== 1.3 POST /api/payments/create-payment-intent — Stripe Payment Intent API =====
// 比前端用 Stripe Elements 直接 confirm payment，唔經 Checkout redirect
router.post("/create-payment-intent", authenticateToken, async (req, res) => {
  try {
    // 🚫 安全（2026-10-19）：金額一律由伺服器按 booking 計算，唔信客戶端 amount
    const { booking_id, booking_ids, description } = req.body || {};
    const ids = Array.isArray(booking_ids)
      ? [...new Set(booking_ids.filter(Boolean).map(String))]
      : booking_id
        ? [String(booking_id)]
        : [];
    if (!ids.length) {
      return res.status(400).json({ success: false, error: "缺少 booking_id" });
    }

    const db = getDb();
    const placeholders = ids.map(() => "?").join(",");
    const rows = db
      .prepare(
        `SELECT id, amount, status FROM bookings
         WHERE id IN (${placeholders}) AND user_id = ? AND status = 'pending_payment'`,
      )
      .all(...ids, req.user.id);
    if (rows.length !== ids.length) {
      return res
        .status(404)
        .json({ success: false, error: "未找到待付款的預約或預約不屬於你" });
    }

    const amount = rows.reduce((sum, b) => sum + Number(b.amount || 0), 0);
    if (!amount || amount < 1) {
      return res.status(400).json({ success: false, error: "無效金額" });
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

    // PaymentIntent 冇 expires_at，唔可以同 10 分鐘席位對齊。有 Stripe 時只開 Checkout。
    if (getStripe()) {
      return res.status(400).json({
        success: false,
        code: "USE_STRIPE_CHECKOUT",
        error: "請用信用卡付款頁完成。付款頁會同席位一齊到期，過時唔可以再付。",
        expires_at: aligned.expiresAtUnix,
        hold_until: aligned.holdUntil,
      });
    }

    // 如果沒 Stripe key，fallback 做本地 mock
    if (!getStripe()) {
      console.log("⚠️ Stripe not configured for PaymentIntent, returning mock");
      return res.json({
        client_secret: null,
        dev_mode: true,
        amount,
        booking_id: booking_id || null,
        booking_ids: ids,
        message: "Stripe 未設定，信用卡暫未開放。轉數快同 PayMe 已暫停。",
      });
    }

    // 建立 Payment Intent (HKD cent)
    const paymentIntent = await getStripe().paymentIntents.create({
      amount: Math.round(amount * 100),
      currency: "hkd",
      description: description || "ZenPass 課程預約",
      metadata: {
        booking_id: ids.join(","),
        user_id: req.user.id,
      },
      // Stripe.js 需要 client_secret 去 confirm payment
    });

    res.json({
      client_secret: paymentIntent.client_secret,
      payment_intent_id: paymentIntent.id,
      amount,
      booking_ids: ids,
      currency: "hkd",
      dev_mode: false,
    });
  } catch (err) {
    console.error("❌ Create PaymentIntent error:", err);
    res.status(500).json({ success: false, error: "無法建立付款" });
  }
});

// ===== 1.2 POST /api/payments/confirm — 確認付款（FPS / PayMe / Stripe）=====
// 通用確認 endpoint：將 pending_payment booking 轉爲 confirmed
router.post(
  "/confirm",
  authenticateToken,
  validate(schemas.payment_confirm),
  (req, res) => {
    try {
      const { booking_id, payment_method, payment_reference, amount } =
        req.body;

      if (!booking_id || !payment_method) {
        return res
          .status(400)
          .json({ error: "缺少必要資料（booking_id, payment_method）" });
      }
      if (payment_method === "fps" || payment_method === "payme") {
        return require("../services/student-manual-pay").rejectPaused(res);
      }

      const db = getDb();
      db.pragma("foreign_keys = ON");

      // 檢查 booking 係咪屬於呢個 user 且係 pending_payment
      const booking = db
        .prepare(
          `
      SELECT b.*, c.title as class_title, cs.start_time, cs.end_time
      FROM bookings b
      JOIN classes c ON b.class_id = c.id
      JOIN class_schedules cs ON b.schedule_id = cs.id
      WHERE b.id = ? AND b.user_id = ? AND b.status = 'pending_payment'
    `,
        )
        .get(booking_id, req.user.id);

      if (!booking) {

        return res
          .status(404)
          .json({ error: "未找到待付款的預約或預約已取消" });
      }

      // 🚫 安全（2026-10-19）：唔可以靠客戶自行提交 Stripe 參考就確認付款
      // Stripe 必須經 webhook 驗證；FPS/PayMe 只保存參考，等 admin 核實。
      if (payment_method !== "fps" && payment_method !== "payme") {
        return res.status(400).json({
          success: false,
          code: "USE_STRIPE_CHECKOUT",
          error: "信用卡付款必須經 Stripe 付款頁完成，請返回付款頁重新付款。",
        });
      }

      const updateFields = [
        "status = 'pending_payment'",
        "payment_status = 'pending'",
      ];
      const updateParams = [];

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

      // 金額以 booking 原價為準，唔信 client 傳入嘅 amount

      // 記錄付款方式
      updateFields.push("payment_method = ?");
      updateParams.push(payment_method);

      updateParams.push(booking_id);
      db.prepare(
        `UPDATE bookings SET ${updateFields.join(", ")} WHERE id = ?`,
      ).run(...updateParams);

      // Auto-calculate coach earnings
      if (booking.schedule_id) {
        try {
          const { syncCoachEarningsForSchedule } = require("./coach-earnings");
          syncCoachEarningsForSchedule(booking.schedule_id);
        } catch (e) {
          console.error("auto coach earnings:", e.message);
        }
      }

      // 更新 enrolled_count（pending_payment 時已經 +1，但爲咗 consistent）
      // 留意：create booking 時已經加咗 enrolled_count，所以唔使再加
      // 但爲咗確保數值正確，重新 sync
      const schedule = db
        .prepare("SELECT * FROM class_schedules WHERE id = ?")
        .get(booking.schedule_id);
      const confirmedCount = db
        .prepare(
          `
      SELECT COUNT(*) as cnt FROM bookings WHERE schedule_id = ? AND status = 'confirmed'
    `,
        )
        .get(booking.schedule_id);
      if (schedule && confirmedCount) {
        db.prepare(
          "UPDATE class_schedules SET enrolled_count = ? WHERE id = ?",
        ).run(confirmedCount.cnt, booking.schedule_id);
      }

      // 記錄交易
      const txId = require("../services/refgen").genRef("TX");
      db.prepare(
        `
      INSERT INTO transactions (id, user_id, type, amount, payment_method, ${payment_method === "stripe" ? "stripe_payment_intent_id" : payment_method === "fps" ? "fps_reference" : "payme_reference"}, status)
      VALUES (?, ?, 'single_booking', ?, ?, ?, 'completed')
    `,
      ).run(
        txId,
        req.user.id,
        amount || booking.amount || 0,
        payment_method,
        payment_reference || null,
      );

      // 🔔 通知：預約確認（付款完成）
      try {
        const notif = require("./notifications");
        // send in-app notification
      } catch (notifErr) {
        // ignore
      }

      // 用 setTimeout fire-and-forget 發通知唔阻住 response
      setTimeout(() => {
        try {
          const { sendNotification } = require("../services/notification");
          sendNotification("booking.confirmed", {
            recipient: req.user.id,
            data: {
              class_title: booking.class_title || "—",
              date: booking.start_time ? booking.start_time.split("T")[0] : "—",
              time: booking.start_time
                ? booking.start_time.split("T")[1]?.slice(0, 5)
                : "—",
              venue: "—",
              coach_name: "—",
            },
          });
        } catch (e) {}
      }, 0);

      if (isAdminApprovalRequired) {
        res.json({
          message: "✅ 付款資料已提交，等待管理員確認",
          booking_id: booking.id,
          booking_reference: booking.booking_reference,
          status: "pending_payment",
          payment_status: "pending",
          requires_admin_approval: true,
        });
      } else {
        res.json({
          message: "付款成功，預約已確認！",
          booking_id: booking.id,
          booking_reference: booking.booking_reference,
          status: "confirmed",
          payment_status: "paid",
        });
      }
    } catch (err) {
      console.error("❌ 確認付款錯誤:", err);
      res.status(500).json({ success: false, error: "確認付款失敗" });
    }
  },
);

// ===== POST /api/payments/setup-intent — 建立 SetupIntent（儲存信用卡）=====
router.post("/setup-intent", authenticateToken, async (req, res) => {
  try {
    const stripe = getStripe();
    if (!stripe) {
      return res.json({
        dev_mode: true,
        client_secret: null,
        message: "Stripe 未設定",
      });
    }

    // Find or create Stripe customer
    const db = getDb();
    db.pragma("foreign_keys = ON");
    const user = db
      .prepare(
        "SELECT id, email, name, stripe_customer_id FROM users WHERE id = ?",
      )
      .get(req.user.id);

    let customerId = user?.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user?.email,
        name: user?.name,
        metadata: { user_id: req.user.id },
      });
      customerId = customer.id;
      const db = getDb();
      db.pragma("foreign_keys = ON");
      db
        .prepare("UPDATE users SET stripe_customer_id = ? WHERE id = ?")
        .run(customerId, req.user.id);

    }

    const setupIntent = await stripe.setupIntents.create({
      customer: customerId,
      payment_method_types: ["card"],
    });

    res.json({ client_secret: setupIntent.client_secret, dev_mode: false });
  } catch (err) {
    console.error("SetupIntent error:", err);
    res.status(500).json({ success: false, error: "無法建立付款設定" });
  }
});

// ===== POST /api/payments/save-payment-method — 儲存付款方式 =====
router.post("/save-payment-method", authenticateToken, async (req, res) => {
  try {
    const { payment_method_id } = req.body;
    if (!payment_method_id)
      return res.status(400).json({ success: false, error: "缺少付款方式" });

    const stripe = getStripe();
    if (!stripe)
      return res.json({
        dev_mode: true,
        message: "Dev mode: payment method saved",
      });

    // Attach to customer
    const db = getDb();
    db.pragma("foreign_keys = ON");
    const user = db
      .prepare("SELECT stripe_customer_id FROM users WHERE id = ?")
      .get(req.user.id);

    if (!user?.stripe_customer_id) {
      return res.status(400).json({ success: false, error: "請先建立付款設定" });
    }

    const paymentMethod = await stripe.paymentMethods.attach(
      payment_method_id,
      {
        customer: user.stripe_customer_id,
      },
    );

    // Set as default
    await stripe.customers.update(user.stripe_customer_id, {
      invoice_settings: { default_payment_method: payment_method_id },
    });

    res.json({ message: "✅ 付款方式已儲存", card: paymentMethod.card?.last4 });
  } catch (err) {
    console.error("Save payment method error:", err);
    res.status(500).json({ success: false, error: "無法儲存付款方式" });
  }
});

// ===== POST /api/payments/create-subscription — 建立會籍自動扣款 =====
router.post("/create-subscription", authenticateToken, async (req, res) => {
  try {
    const { plan_id, price } = req.body;
    if (!plan_id || !price)
      return res.status(400).json({ success: false, error: "缺少會籍資料" });

    const stripe = getStripe();
    // 🚫 安全（2026-10-19）：唔可以喺未付款情況下開通會籍
    // Stripe 未設定或 plan_id 唔係 Stripe price → 一律引導去人手確認嘅會籍訂單
    if (!stripe || !String(plan_id).startsWith("price_")) {
      return res.status(403).json({
        success: false,
        code: "USE_MEMBERSHIP_ORDER",
        error: "請到會籍頁建立訂單（FPS／PayMe），管理員確認收款後才會開通會籍。",
        redirect: "membership.html",
      });
    }

    // Get or create customer
    const db = getDb();
    db.pragma("foreign_keys = ON");
    const user = db
      .prepare("SELECT stripe_customer_id FROM users WHERE id = ?")
      .get(req.user.id);

    if (!user?.stripe_customer_id) {
      return res.status(400).json({ success: false, error: "請先儲存付款方式" });
    }

    // Create subscription
    const subscription = await stripe.subscriptions.create({
      customer: user.stripe_customer_id,
      items: [{ price: plan_id }],
      payment_behavior: "default_incomplete",
      expand: ["latest_invoice.payment_intent"],
    });

    res.json({
      subscription_id: subscription.id,
      client_secret: subscription.latest_invoice?.payment_intent?.client_secret,
      status: subscription.status,
    });
  } catch (err) {
    console.error("Create subscription error:", err);
    res.status(500).json({ success: false, error: "無法建立會籍" });
  }
});

// ===== POST /api/payments/cancel-subscription — 取消自動扣款 =====
router.post("/cancel-subscription", authenticateToken, async (req, res) => {
  try {
    const { subscription_id } = req.body;

    const stripe = getStripe();
    if (!stripe) {
      const db = getDb();
      db.pragma("foreign_keys = ON");
      db.prepare(
        "UPDATE users SET membership_type = 'none', membership_expires_at = NULL WHERE id = ?",
      ).run(req.user.id);

      return res.json({ dev_mode: true, message: "會籍已取消" });
    }

    await stripe.subscriptions.cancel(subscription_id);

    res.json({ message: "✅ 會籍已取消" });
  } catch (err) {
    console.error("Cancel subscription error:", err);
    res.status(500).json({ success: false, error: "無法取消會籍" });
  }
});

// ===== Credits Purchase =====
router.post("/credits/purchase", authenticateToken, async (req, res) => {
  // 🚫 安全（2026-10-19）：唔可以信客戶自己填 credits 數量就加點
  return res.status(403).json({
    success: false,
    code: "USE_CREDITS_TOPUP_ORDER",
    error: "請到「增值」頁建立增值單（FPS／PayMe），管理員確認收款後才會加點。",
  });

  /* eslint-disable no-unreachable */
  try {
    const { credits, amount, payment_method, payment_reference } = req.body;
    if (!credits || !amount || !payment_method) {
      return res.status(400).json({ success: false, error: "缺少必要資料" });
    }

    const db = getDb();
    db.pragma("foreign_keys = ON");

    // 加點數
    db.prepare("UPDATE users SET credits = credits + ? WHERE id = ?").run(
      credits,
      req.user.id,
    );

    // 記錄交易
    const txnId = uuidv4();
    db.prepare(
      `INSERT INTO transactions (id, user_id, type, amount, payment_method, description, status, created_at)
       VALUES (?, ?, 'credits_topup', ?, ?, ?, 'completed', datetime('now'))`,
    ).run(
      txnId,
      req.user.id,
      amount,
      payment_method,
      `購買 ${credits} Credits`,
    );

    res.json({
      success: true,
      message: `✅ 成功加購 ${credits} Credits`,
      credits_added: credits,
      transaction_id: txnId,
    });
  } catch (err) {
    console.error("Credits purchase error:", err);
    res.status(500).json({ success: false, error: "加購點數失敗" });
  }
});

// ===== GET /api/payments/transactions — 用戶交易記錄 =====
router.get("/transactions", authenticateToken, (req, res) => {
  try {
    const { type, limit = 50, offset = 0 } = req.query;
    const db = getDb();
    let query = "SELECT * FROM transactions WHERE user_id = ?";
    const params = [req.user.id];
    if (type) { query += " AND type = ?"; params.push(type); }
    query += " ORDER BY created_at DESC LIMIT ? OFFSET ?";
    const txs = db.prepare(query).all(...params, parseInt(limit), parseInt(offset));
    const count = db.prepare("SELECT COUNT(*) as c FROM transactions WHERE user_id = ?" + (type ? " AND type = ?" : "")).get(...(type ? [req.user.id, type] : [req.user.id]));

    res.json({ transactions: txs, total: count.c });
  } catch (err) {
    console.error("[PAYMENTS] GET /transactions error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
module.exports.completeStripePayment = completeStripePayment;

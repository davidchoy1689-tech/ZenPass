/**
 * ZenPass — Credits 增值（FPS / PayMe 人手確認）
 *
 * 安全原則：**冇確認收款，唔會加點**
 *   用戶：建立增值單（pending）→ 轉數快/PayMe 入數 → 提交參考編號 + 收據
 *   管理員：核對銀行紀錄 → 確認 → 才加 credits（同時寫 transaction + 區塊鏈 audit）
 *
 * 取代舊有「一按即加點」嘅 /api/memberships/credits 同 /api/topup/execute。
 */

const express = require("express");
const { v4: uuidv4 } = require("uuid");
const { authenticateToken, requireAdmin, optionalAuth } = require("../middleware/auth");
const { getDb } = require("../services/database");
const { writeBlock } = require("../services/blockchain-audit");
const { applyTopUpDiscount } = require("../services/loyalty");
const { sanitizeReceiptImage } = require("../utils/image-sanitize");
const { hkdToCredits } = require("../utils/credits-cost");
const { refuseDiscontinued } = require("../utils/discontinued-products");

const router = express.Router();

const PAY_INFO = {
  fps: {
    label: "轉數快 FPS / 銀行轉賬",
    bank: "HSBC 滙豐銀行",
    account: "741-293856-838",
    name: "香港康樂及體育有限公司",
    name_en: "Hong Kong Leisure and Fitness Company Limited",
  },
  payme: {
    label: "PayMe",
    link: "https://qr.payme.hsbc.com.hk/2/8EKv4B8usVVSSdf2YzLSkm",
    name: "香港康樂及體育有限公司",
  },
};

function creditsFor(amount) {
  // 購買價值（會員折扣前）÷ 10，保留 2 位小數。HK$25 → 2.5。唔好用 Math.floor。
  // 舊套餐嘅額外贈送已停；會員等級只減實付，唔減 Credits。
  return { credits: hkdToCredits(amount), bonus: 0 };
}

// ===== GET /api/credits/packages — 增值方案（公開；登入後套用會員等級折扣）=====
router.get("/packages", optionalAuth, (req, res) => {
  const userId = req.user && req.user.id;
  const pct = userId ? require("../services/loyalty").getTopUpDiscount(userId) : 0;
  let quote = null;
  if (req.query.amount != null && req.query.amount !== "") {
    const q = applyTopUpDiscount(req.query.amount, userId);
    const { credits, bonus } = creditsFor(q.original_amount_hkd);
    quote = {
      amount_hkd: q.original_amount_hkd,
      original_amount_hkd: q.original_amount_hkd,
      discount_percent: q.discount_percent,
      payable_hkd: q.payable_hkd,
      credits,
      bonus_credits: bonus,
      total_credits: Math.round((credits + bonus) * 100) / 100,
    };
  }
  res.json({
    success: true,
    data: {
      packages: [],
      custom: { min_hkd: 20, max_hkd: 20000 },
      rate: "HK$10 = 1 credit（保留 2 位小數）",
      discount_percent: pct,
      quote,
      pay: null,
      payment: {
        card: true,
        fps: false,
        payme: false,
        paused: true,
        message: require("../services/student-manual-pay").MESSAGE,
      },
    },
  });
});

// ===== POST /api/credits/topup — 建立增值單（pending，唔加點）=====
router.post("/topup", authenticateToken, (req, res) => {
  return require("../services/student-manual-pay").rejectPaused(res);
  try {
    const { amount, method = "fps", reference } = req.body || {};
    // 🧼 收據圖片清洗（magic byte 驗證 + 移除 EXIF／GPS + 5MB 上限）
    const shot = sanitizeReceiptImage(req.body && req.body.receipt_image);
    if (!shot.ok) return res.status(400).json({ success: false, code: shot.code, error: shot.error });
    const receipt_image = shot.dataUrl;
    const amt = Number(amount);
    if (!amt || amt < 20) return res.status(400).json({ success: false, error: "最低增值金額 HK$20" });
    if (amt > 20000) return res.status(400).json({ success: false, error: "單次最多 HK$20,000" });
    if (!PAY_INFO[method]) return res.status(400).json({ success: false, error: "付款方式無效" });
    if (!reference || String(reference).trim().length < 3) {
      return res.status(400).json({ success: false, error: "請填寫轉數快／PayMe 參考編號（交易編號）" });
    }

    const db = getDb();
    // 會員等級增值折扣（銀 5% / 金、鉑金 10%）只減實付，唔減 Credits。
    // Credits 用購買價值（折扣前、四捨五入到分）÷ 10。
    const q = applyTopUpDiscount(amt, req.user.id);
    const { credits, bonus } = creditsFor(q.original_amount_hkd);
    const id = uuidv4();

    db.prepare(
      `INSERT INTO credit_topup_orders (id, user_id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, receipt_image, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(
      id,
      req.user.id,
      q.payable_hkd,
      q.original_amount_hkd,
      q.discount_percent,
      credits,
      bonus,
      method,
      String(reference).trim(),
      receipt_image || null,
    );

    // 通知管理員（Email / 站內）
    try {
      const { sendNotification } = require("../services/notification");
      sendNotification("credits.topup_request", {
        recipient: req.user.id,
        data: { amount: q.payable_hkd, original_amount: q.original_amount_hkd, discount_percent: q.discount_percent, credits, method, reference },
      });
    } catch (e) {}

    res.status(201).json({
      success: true,
      message: "✅ 已提交，管理員核對收款後會即刻加點",
      data: {
        order_id: id,
        amount_hkd: q.payable_hkd,
        original_amount_hkd: q.original_amount_hkd,
        discount_percent: q.discount_percent,
        credits_to_add: credits + bonus,
        status: "pending",
        pay: PAY_INFO[method],
      },
    });
  } catch (err) {
    console.error("credits/topup error:", err.message);
    res.status(500).json({ success: false, error: "提交失敗" });
  }
});


// ===== 套票 Pass（2026-10-20）=====
const PASS_PACKS = {
  starter: { id: "starter", name: "新手體驗 Pack", amount_hkd: 600, credits: 50, bonus: 0, classes: 5, note: "5 堂 / 50 點" },
  popular: { id: "popular", name: "熱門超值 Pack", amount_hkd: 1080, credits: 100, bonus: 10, classes: 10, note: "10 堂 / 100 點（送 1 堂好友體驗）" },
  pro: { id: "pro", name: "運動達人 Pack", amount_hkd: 1920, credits: 200, bonus: 0, classes: 20, note: "20 堂 / 200 點" },
};

router.get("/pass-packs", (req, res) => {
  res.json({
    success: true,
    data: { packs: [], pay: PAY_INFO, discontinued: true },
    ...refuseBody(),
  });
});

function refuseBody() {
  return require("../utils/discontinued-products").discontinuedBody("pack");
}

// ===== POST /api/credits/topup-checkout — 自訂金額信用卡增值 =====
router.post("/topup-checkout", authenticateToken, async (req, res) => {
  try {
    const amt = Number((req.body || {}).amount);
    if (!amt || amt < 20) return res.status(400).json({ success: false, error: "最低增值金額 HK$20" });
    if (amt > 20000) return res.status(400).json({ success: false, error: "單次最多 HK$20,000" });
    const q = applyTopUpDiscount(amt, req.user.id);
    const { credits, bonus } = creditsFor(q.original_amount_hkd);
    if (!(q.payable_hkd > 0) || !(credits > 0)) {
      return res.status(400).json({ success: false, error: "金額無效" });
    }
    const stripe = require("../services/stripe").client();
    if (!stripe) {
      return res.status(503).json({
        success: false,
        code: "CARD_NOT_CONFIGURED",
        error: "信用卡暫未開放。轉數快同 PayMe 已暫停。",
      });
    }
    const FRONTEND_URL = process.env.CORS_ORIGIN || "http://localhost:3001";
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      client_reference_id: req.user.id,
      line_items: [{
        price_data: {
          currency: "hkd",
          product_data: {
            name: "ZenPass Credits 增值",
            description: `HK$${q.original_amount_hkd} = ${credits} Credits（1 Credit = HK$10）`,
          },
          unit_amount: Math.round(q.payable_hkd * 100),
        },
        quantity: 1,
      }],
      metadata: {
        kind: "credits_topup",
        user_id: req.user.id,
        original_amount_hkd: String(q.original_amount_hkd),
        payable_hkd: String(q.payable_hkd),
        discount_percent: String(q.discount_percent || 0),
        credits: String(credits),
      },
      success_url: `${FRONTEND_URL}/buy-credits.html?topup=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${FRONTEND_URL}/buy-credits.html?topup=cancel`,
    });
    res.json({
      success: true,
      checkout_url: session.url,
      session_id: session.id,
      amount_hkd: q.payable_hkd,
      original_amount_hkd: q.original_amount_hkd,
      discount_percent: q.discount_percent,
      credits,
      bonus_credits: bonus,
    });
  } catch (e) {
    console.error("[CREDITS] topup-checkout:", e.message);
    res.status(500).json({ success: false, error: "無法建立信用卡付款" });
  }
});

router.post("/topup-complete", authenticateToken, async (req, res) => {
  try {
    const sessionId = String((req.body || {}).session_id || "");
    if (!sessionId) return res.status(400).json({ success: false, error: "缺少 session_id" });
    const stripe = require("../services/stripe").client();
    if (!stripe) return res.status(503).json({ success: false, code: "CARD_NOT_CONFIGURED", error: "付款服務未開通" });
    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!session || String((session.metadata || {}).user_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: "付款資料不屬於此帳戶" });
    }
    if ((session.metadata || {}).kind !== "credits_topup") {
      return res.status(400).json({ success: false, error: "這不是 Credits 增值付款" });
    }
    const r = require("../services/stripe-orders").grantCreditsTopup(session);
    if (!r.ok) return res.status(400).json({ success: false, error: r.error });
    res.json({ success: true, credits: r.credits || 0, already: !!r.already, order_id: r.order_id || null });
  } catch (e) {
    console.error("[CREDITS] topup-complete:", e.message);
    res.status(500).json({ success: false, error: "入賬失敗，請聯絡客服" });
  }
});

// ===== POST /api/credits/create-checkout — Stripe 付款頁（點數包）=====
router.post("/create-checkout", authenticateToken, async (req, res) => {
  return refuseDiscontinued(res, "pack");
  try {
    const so = require("../services/stripe-orders");
    const pack = so.resolvePack((req.body || {}).pack_id || (req.body || {}).pack);
    if (!pack) return res.status(400).json({ success: false, error: "點數包無效" });

    const stripe = require("../services/stripe").client();
    if (!stripe) return res.status(503).json({ success: false, error: "線上信用卡付款暫未開通，請使用轉數快" });

    const FRONTEND_URL = process.env.CORS_ORIGIN || "http://localhost:3001";
    const stopStripe = require("../services/event-log").startTimer("stripe");
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      customer_email: req.user.email || undefined,
      client_reference_id: req.user.id,
      line_items: [{
        price_data: {
          currency: "hkd",
          product_data: { name: pack.name, description: `${pack.classes} 堂 / ${pack.credits + pack.bonus} 點 · 60 天內有效` },
          unit_amount: pack.amount_hkd * 100,
        },
        quantity: 1,
      }],
      metadata: { kind: "credits_pack", pack_id: pack.id, user_id: req.user.id },
      success_url: `${FRONTEND_URL}/pass.html?credits_success=1&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${FRONTEND_URL}/pass.html?credits_cancel=1`,
    });

    stopStripe();
    res.json({ success: true, checkout_url: session.url, session_id: session.id, pack });
  } catch (e) {
    console.error("[CREDITS] create-checkout:", e.message);
    res.status(500).json({ success: false, error: "無法建立付款頁面" });
  }
});

// ===== POST /api/credits/complete-checkout — 回跳即時入賬（webhook 亦會走同一 service）=====
router.post("/complete-checkout", authenticateToken, async (req, res) => {
  return refuseDiscontinued(res, "pack");
  try {
    const sessionId = String((req.body || {}).session_id || "");
    if (!sessionId) return res.status(400).json({ success: false, error: "缺少 session_id" });
    const stripe = require("../services/stripe").client();
    if (!stripe) return res.status(503).json({ success: false, error: "付款服務未開通" });

    const session = await stripe.checkout.sessions.retrieve(sessionId);
    if (!session || String((session.metadata || {}).user_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: "付款資料不屬於此帳戶" });
    }
    const r = require("../services/stripe-orders").grantCreditsPack(session);
    if (!r.ok) return res.status(400).json({ success: false, error: r.error });
    res.json({ success: true, credits: r.credits || 0, already: !!r.already });
  } catch (e) {
    console.error("[CREDITS] complete-checkout:", e.message);
    res.status(500).json({ success: false, error: "入賬失敗，請聯絡客服" });
  }
});

router.post("/pass-order", authenticateToken, (req, res) => {
  return refuseDiscontinued(res, "pack");
  try {
    const { pack, method = "fps", reference } = req.body || {};
    const p = PASS_PACKS[String(pack || "")];
    if (!p) return res.status(400).json({ success: false, error: "套票方案無效" });
    if (!PAY_INFO[method]) return res.status(400).json({ success: false, error: "付款方式無效" });
    if (!reference || String(reference).trim().length < 3) {
      return res.status(400).json({ success: false, error: "請填寫轉數快／PayMe 參考編號" });
    }
    const db = getDb();
    const id = uuidv4();
    db.prepare(
      `INSERT INTO credit_topup_orders (id, user_id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, status, note)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, 'pending', ?)`,
    ).run(id, req.user.id, p.amount_hkd, p.amount_hkd, p.credits, p.bonus, method, String(reference).trim(), `pass:${p.id} ${p.note}`);

    try {
      const { sendNotification } = require("../services/notification");
      sendNotification("credits.topup_request", {
        recipient: req.user.id,
        data: { amount: p.amount_hkd, credits: p.credits + p.bonus, method, reference, pack: p.name },
      });
    } catch (e) {}

    res.status(201).json({
      success: true,
      message: "✅ 已提交套票訂單，管理員確認收款後點數會自動入賬",
      data: {
        order_id: id,
        pack: p,
        credits_to_add: p.credits + p.bonus,
        status: "pending",
        pay: PAY_INFO[method],
      },
    });
  } catch (err) {
    console.error("credits/pass-order error:", err.message);
    res.status(500).json({ success: false, error: "提交失敗" });
  }
});

// ===== GET /api/credits/orders — 我嘅增值紀錄 =====
router.get("/orders", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, status, note, created_at, confirmed_at
         FROM credit_topup_orders WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
      .all(req.user.id);
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: "無法讀取紀錄" });
  }
});

// ===== 管理員：待確認清單 =====
router.get("/admin/pending", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const rows = db
      .prepare(
        `SELECT o.*, u.name AS user_name, u.email AS user_email
         FROM credit_topup_orders o JOIN users u ON o.user_id = u.id
         WHERE o.status = 'pending' ORDER BY o.created_at ASC`,
      )
      .all();
    res.json({ success: true, data: rows });
  } catch (err) {
    res.status(500).json({ success: false, error: "無法讀取" });
  }
});

// ===== 管理員：確認收款 → 加點 =====
router.post("/admin/:id/confirm", authenticateToken, requireAdmin, (req, res) => {
  const db = getDb();
  const order = db.prepare("SELECT * FROM credit_topup_orders WHERE id = ?").get(req.params.id);
  if (!order) return res.status(404).json({ success: false, error: "增值單不存在" });
  if (order.status !== "pending") return res.status(409).json({ success: false, error: "此單已處理" });

  if (String(order.note || "").startsWith("pass:")) {
    return refuseDiscontinued(res, "pack");
  }

  const actual = req.body && req.body.actual_amount ? Number(req.body.actual_amount) : Number(order.amount_hkd);
  if (!actual || actual <= 0) return res.status(400).json({ success: false, error: "金額無效" });

  // 實收少於應付（會員價）→ 唔可以確認，避免折扣後收唔足錢但照加點
  const payable = Number(order.amount_hkd) || 0;
  if (actual + 0.01 < payable) {
    return res.status(400).json({
      success: false,
      error: `實收 ${actual} 少於應付 ${payable}，請核對後再確認`,
      expected_amount: payable,
    });
  }

  // Credits 以落單時嘅購買價值為準（折扣只影響實付金額，唔會減少 credits）。
  // 確認時再按購買價值 ÷ 10（2 位小數）計一次，避免舊單用 Math.floor 存少咗。
  const purchase = Number(order.original_amount_hkd);
  const credits = purchase > 0 ? hkdToCredits(purchase) : (Number(order.credits) || 0);
  const bonus = 0;
  const total = credits;

  try {
    const tx = db.transaction(() => {
      db.prepare(
        `UPDATE credit_topup_orders SET status='confirmed', amount_hkd=?, credits=?, bonus_credits=?,
           admin_id=?, confirmed_at=datetime('now'), note=?
         WHERE id=? AND status='pending'`,
      ).run(actual, credits, bonus, req.user.id, (req.body && req.body.note) || null, order.id);

      require("../services/credit-ledger").applyCredits(db, {
        userId: order.user_id,
        credits: total,
        type: "earn",
        source: "topup",
        referenceId: order.id,
        description: `增值 ${credits} Credits${bonus ? ` + 贈送 ${bonus}` : ""}（${order.method.toUpperCase()} ${order.reference}）`,
        actorId: req.user.id,
      });
      db.prepare(
        `INSERT INTO transactions (id, user_id, type, amount, description)
         VALUES (?, ?, 'credits_topup', ?, ?)`,
      ).run(uuidv4(), order.user_id, actual, `增值 ${credits} Credits${bonus ? ` + 贈送 ${bonus}` : ""}（${order.method.toUpperCase()} ${order.reference}）`);
    });
    tx();

    try {
      writeBlock({
        entityType: "credit_topup",
        entityId: order.id,
        data: { user_id: order.user_id, amount: actual, original_amount: order.original_amount_hkd, discount_percent: order.discount_percent || 0, credits: total, method: order.method, admin: req.user.id },
      });
    } catch (e) {}

    try {
      const { sendNotification } = require("../services/notification");
      sendNotification("credits.topup_confirmed", {
        recipient: order.user_id,
        data: { amount: actual, credits: total },
      });
    } catch (e) {}

    res.json({ success: true, message: `✅ 已確認，加 ${total} credits`, credits_added: total });
  } catch (err) {
    console.error("credits confirm error:", err.message);
    res.status(500).json({ success: false, error: "確認失敗" });
  }
});

// ===== 管理員：拒絕 =====
router.post("/admin/:id/reject", authenticateToken, requireAdmin, (req, res) => {
  try {
    const db = getDb();
    const r = db
      .prepare(
        "UPDATE credit_topup_orders SET status='rejected', admin_id=?, note=?, confirmed_at=datetime('now') WHERE id=? AND status='pending'",
      )
      .run(req.user.id, (req.body && req.body.reason) || "未收到款項", req.params.id);
    if (!r.changes) return res.status(409).json({ success: false, error: "此單已處理或不存在" });
    res.json({ success: true, message: "已拒絕" });
  } catch (err) {
    res.status(500).json({ success: false, error: "操作失敗" });
  }
});

module.exports = router;
module.exports.creditsFor = creditsFor;

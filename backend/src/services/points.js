/**
 * ZenPass 禪流 - 積分核心服務
 * 統一處理：等級計算、積分交易寫入、一次性獎勵（防重複發放）
 *
 * 積分（Points）同 Credits 完全分開：
 * - Points = 免費獎勵分，用嚟換禮品／折扣碼
 * - Credits = 課金點數，用嚟預約課堂
 */

const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./database");
const { audit } = require("./audit");
const { writeBlock } = require("./blockchain-audit");

// ===== 等級門檻定義 =====
const TIERS = [
  { id: "bronze", label: "🥉 銅牌", minPoints: 0, color: "#CD7F32" },
  { id: "silver", label: "🥈 銀牌", minPoints: 500, color: "#C0C0C0" },
  { id: "gold", label: "🥇 金牌", minPoints: 2000, color: "#FFD700" },
  { id: "diamond", label: "💎 鑽石", minPoints: 5000, color: "#B9F2FF" },
];

// ===== 賺分規則（單一來源；後台 ⚙️ 系統參數可改）=====
// 數值由 platform_settings（points.complete_class / points.review / points.referral）讀取，
// 冇設定時回落以下預設。
const EARN_FALLBACK = { booking: 50, review: 20, referral: 100, checkin: 5 };

function earnSetting(key, fallback) {
  try {
    const settingsSvc = require("./settings-service");
    const n = settingsSvc.num(getDb(), key, fallback);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  } catch (e) {
    return fallback;
  }
}

const EARN_RULES = {
  get booking() {
    return earnSetting("points.complete_class", EARN_FALLBACK.booking); // 完成一堂（QR 簽到）
  },
  get review() {
    return earnSetting("points.review", EARN_FALLBACK.review); // 課後評價
  },
  get referral() {
    return earnSetting("points.referral", EARN_FALLBACK.referral); // 推薦朋友（推薦人）
  },
  // 每日簽到（另有連續獎勵，於 routes/points.js 處理）
  checkin: EARN_FALLBACK.checkin,
};

/** 計算等級 */
function calcTier(points) {
  let current = TIERS[0];
  let next = TIERS[1];
  for (let i = TIERS.length - 1; i >= 0; i--) {
    if (points >= TIERS[i].minPoints) {
      current = TIERS[i];
      next = TIERS[i + 1] || null;
      break;
    }
  }
  return { current, next };
}

/**
 * 寫入積分交易紀錄 + 更新用戶積分（唔做防重複，內部用）
 */
function addPointsTx(userId, type, points, source, description, referenceId) {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  // 🔒 必須原子加減：兩個並發兌換同時讀到同一餘額，以前會各自用絕對值寫入
  // → 用戶只扣一次分但換到兩份禮物（積分雙花）。
  return db.transaction(() => {
    let upd;
    if (type === "earn") {
      upd = db
        .prepare("UPDATE users SET points = COALESCE(points,0) + ?, updated_at = datetime('now') WHERE id = ?")
        .run(points, userId);
    } else {
      upd = db
        .prepare(
          "UPDATE users SET points = points - ?, updated_at = datetime('now') WHERE id = ? AND COALESCE(points,0) >= ?",
        )
        .run(points, userId, points);
    }
    if (!upd.changes) return null; // 用戶不存在或積分不足

    const after = db.prepare("SELECT points FROM users WHERE id = ?").get(userId);
    const newBalance = Number(after && after.points) || 0;
    const tier = calcTier(newBalance);

    const txId = uuidv4();
    db.prepare(
      `
      INSERT INTO points_transactions (id, user_id, type, points, balance_after, source, reference_id, description)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    ).run(
      txId,
      userId,
      type,
      points,
      newBalance,
      source,
      referenceId || null,
      description || null,
    );

    db.prepare(
      `
      UPDATE users SET points_tier = ?, points_tier_label = ?, updated_at = datetime('now')
      WHERE id = ?
    `,
    ).run(tier.current.id, tier.current.label, userId);

    return { txId, points: newBalance, tier: tier.current, awarded: type === "earn" ? points : -points };
  })();
}

/**
 * 一次性獎勵（同一個 source + reference_id 只會發一次）
 * 用於：完成課堂、課後評價、推薦朋友 —— 避免重複點擊／重送 request 重複加分。
 *
 * @returns {{awarded:number,balance:number,tier:object}|{skipped:true,reason:string}}
 */
function awardPointsOnce(userId, { points, source, referenceId, description }) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  if (!userId || !points || points <= 0) {
    return { skipped: true, reason: "invalid_args" };
  }
  if (!referenceId) {
    return { skipped: true, reason: "missing_reference" };
  }

  return db.transaction(() => {
    const dup = db
      .prepare(
        `SELECT id FROM points_transactions
         WHERE user_id = ? AND type = 'earn' AND source = ? AND reference_id = ?
         LIMIT 1`,
      )
      .get(userId, source, referenceId);
    if (dup) return { skipped: true, reason: "already_awarded" };

    const res = addPointsTx(userId, "earn", points, source, description, referenceId);
    if (!res) return { skipped: true, reason: "user_not_found" };
    return { awarded: points, balance: res.points, tier: res.tier };
  })();
}

/**
 * 管理員調整積分（補償／扣減）
 * - 必須填原因；寫 audit_log + 區塊鏈
 * - 扣分唔可以扣到負數
 */
function adjustPoints(userId, delta, { adminId = null, reason = "" } = {}) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const n = Math.trunc(Number(delta));
  if (!Number.isFinite(n) || n === 0) {
    const err = new Error("調整分數必須係非零整數");
    err.status = 400;
    throw err;
  }
  if (Math.abs(n) > 100000) {
    const err = new Error("單次調整上限 100,000 分");
    err.status = 400;
    throw err;
  }
  const why = String(reason || "").trim();
  if (why.length < 2) {
    const err = new Error("請填寫調整原因");
    err.status = 400;
    throw err;
  }

  const user = db.prepare("SELECT id, name, points FROM users WHERE id = ?").get(userId);
  if (!user) {
    const err = new Error("用戶不存在");
    err.status = 404;
    throw err;
  }

  const before = Number(user.points) || 0;
  if (n < 0 && before + n < 0) {
    const err = new Error(`積分不足（現有 ${before} 分）`);
    err.status = 400;
    throw err;
  }

  const res = addPointsTx(
    userId,
    n > 0 ? "earn" : "spend",
    Math.abs(n),
    "admin",
    `管理員調整：${why}`,
    null,
  );

  try {
    audit({
      actionType: "points.admin_adjust",
      entityType: "user",
      entityId: userId,
      userId: adminId,
      oldValues: { points: before },
      newValues: { points: res ? res.points : before, delta: n },
      description: `管理員調整積分 ${n > 0 ? "+" : ""}${n}（${why}）`,
    });
  } catch (e) {
    console.error("⚠️ Audit failed (points adjust):", e.message);
  }

  try {
    writeBlock({
      entityType: "points_adjustment",
      entityId: userId,
      data: { admin_id: adminId, delta: n, before, after: res ? res.points : before, reason: why },
    });
  } catch (e) {
    console.error("⚠️ Blockchain write failed (points adjust):", e.message);
  }

  try {
    const { sendNotification } = require("./notification");
    sendNotification("points.adjusted", {
      recipient: userId,
      data: { delta: n, reason: why, balance: res ? res.points : before },
    });
  } catch (e) {
    console.error("⚠️ Notify failed (points adjust):", e.message);
  }

  return { user_id: userId, before, delta: n, balance: res ? res.points : before, reason: why };
}

module.exports = {
  TIERS,
  EARN_RULES,
  calcTier,
  addPointsTx,
  awardPointsOnce,
  adjustPoints,
};

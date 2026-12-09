/**
 * referral-service.js — 推薦碼綁定
 *
 * 綁定（包括註冊 pending code、驗證電郵後自動綁定）只記錄為待出席。
 * 唔會即時入 Credits，亦唔會發 Pass。
 * 被推薦人第一次出席後，由 referral-rewards.onAttendance 入推薦人 10 Credits。
 * 忠誠積分（awardPointsOnce）仍然喺綁定時發給推薦人，呢個唔係 Credits。
 */
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./database");
const { writeBlock } = require("./blockchain-audit");
const { awardPointsOnce, EARN_RULES } = require("./points");

const REFERRAL_CREDITS = 10;
const PENDING_MESSAGE = "推薦碼已記錄。朋友第一次出席後，推薦人會得到 10 Credits。你唔會獲得 Credits 或堂數。";

function redeemCode(userId, code, { requireVerified = true } = {}) {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const c = String(code || "").trim();
  if (!c) return { status: 400, body: { success: false, error: "請輸入推薦碼" } };

  const ref = db.prepare("SELECT * FROM referral_codes WHERE code = ?").get(c);
  if (!ref) return { status: 404, body: { success: false, error: "推薦碼無效" } };
  if (ref.user_id === userId) {
    return { status: 400, body: { success: false, error: "唔可以用自己嘅推薦碼" } };
  }

  const existing = db
    .prepare("SELECT id FROM referral_redemptions WHERE referred_user_id = ?")
    .get(userId);
  if (existing) {
    return { status: 400, body: { success: false, error: "你已經用過推薦碼" } };
  }

  // 出席後先入帳嘅推薦，同已經完成嘅舊兌換，唔可以重複參加
  try {
    const joined = db
      .prepare("SELECT id FROM referral_rewards WHERE referee_user_id = ? LIMIT 1")
      .get(userId);
    if (joined) {
      return { status: 400, body: { success: false, error: "你已參加推薦計劃，唔可以重複使用推薦碼" } };
    }
  } catch (e) {
    // referral_rewards 未建立（舊 DB）→ 照舊流程
  }

  const acct = db.prepare("SELECT email_verified FROM users WHERE id = ?").get(userId);
  if (!acct) return { status: 404, body: { success: false, error: "用戶不存在" } };
  if (requireVerified && !acct.email_verified) {
    return {
      status: 403,
      body: {
        success: false,
        code: "EMAIL_NOT_VERIFIED",
        error: "請先驗證電郵地址。驗證後會記錄推薦碼，朋友第一次出席後，推薦人先會得到 10 Credits。",
      },
    };
  }

  const id = uuidv4();
  const rewardId = uuidv4();
  let pointsAwarded = 0;
  const me = db.prepare("SELECT phone FROM users WHERE id = ?").get(userId);
  const phone = String((me && me.phone) || "").replace(/\D/g, "");
  const referrer = db.prepare("SELECT phone FROM users WHERE id = ?").get(ref.user_id);
  const referrerPhone = String((referrer && referrer.phone) || "").replace(/\D/g, "");
  const norm = (p) => {
    let x = p;
    if (x.startsWith("852") && x.length === 11) x = x.slice(3);
    if (x.startsWith("0") && x.length === 9) x = x.slice(1);
    return x;
  };
  if (norm(phone) && norm(phone) === norm(referrerPhone)) {
    return { status: 400, body: { success: false, code: "SELF_REFERRAL", error: "自己推薦自己（同一電話）唔可以獲得獎賞" } };
  }

  require("./referral-rewards").ensureSchema(db);
  const tx = db.transaction(() => {
    db.prepare(
      "INSERT INTO referral_redemptions (id, referrer_id, referred_user_id, code_used, status) VALUES (?, ?, ?, ?, 'pending')",
    ).run(id, ref.user_id, userId, c);
    db.prepare(
      "INSERT INTO referral_rewards (id, referrer_user_id, referee_user_id, referee_phone, status) VALUES (?,?,?,?, 'pending_attendance')",
    ).run(rewardId, ref.user_id, userId, norm(phone) || "pending", );
    db.prepare("UPDATE users SET pending_referral_code = NULL WHERE id = ?").run(userId);
  });
  tx();

  try {
    writeBlock({
      entityType: "referral_redemption",
      entityId: id,
      data: {
        referrer_id: ref.user_id,
        referred_user_id: userId,
        code: c,
        credits_granted_referrer: 0,
        credits_granted_referred: 0,
        pending_attendance: true,
      },
    });
  } catch (e) {}

  try {
    const award = awardPointsOnce(ref.user_id, {
      points: EARN_RULES.referral,
      source: "referral",
      referenceId: id,
      description: "🤝 推薦朋友加入 ZenPass",
    });
    if (award && award.awarded) pointsAwarded = award.awarded;
  } catch (e) {}

  return {
    status: 200,
    body: {
      message: PENDING_MESSAGE,
      bonus: 0,
      credits: 0,
      status: "pending_attendance",
      referrer_points_awarded: pointsAwarded,
    },
  };
}

/** 驗證電郵後：自動兌換註冊時帶入嘅推薦碼 */
function autoRedeemPending(userId) {
  try {
    const db = getDb();
    const row = db.prepare("SELECT pending_referral_code FROM users WHERE id = ?").get(userId);
    const code = row && row.pending_referral_code;
    if (!code) return { redeemed: false };
    const out = redeemCode(userId, code, { requireVerified: false });
    if (out.status === 200) return { redeemed: true, pending: true, credits: 0 };
    // 無效／自己碼／已用過 → 清走，避免無限重試
    if ([400, 404].includes(out.status)) {
      db.prepare("UPDATE users SET pending_referral_code = NULL WHERE id = ?").run(userId);
    }
    return { redeemed: false, reason: out.body && out.body.error };
  } catch (e) {
    console.error("[REFERRAL] auto redeem failed:", e.message);
    return { redeemed: false, reason: e.message };
  }
}

module.exports = { redeemCode, autoRedeemPending, REFERRAL_CREDITS };

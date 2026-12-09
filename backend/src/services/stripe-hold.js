/**
 * 未付款席位 vs Stripe Checkout 有效期
 * ------------------------------------
 * Stripe Checkout expires_at 只可以係建立後 30 分鐘至 24 小時
 * （https://docs.stripe.com/api/checkout/sessions/create ，expires_at）。
 * 平台預設鎖位係 platform_settings.booking_hold_minutes，後備 10 分鐘，
 * 短過 Stripe 下限。唔可以叫 Checkout 30 分鐘前失效。
 *
 * 選擇：學生撳信用卡先至對齊，唔改未開 Checkout 嘅 10 分鐘預設。
 *   - 席位已過 hold → 拒絕開 Checkout（SEAT_HOLD_EXPIRED），唔會收款。
 *   - 否則 expires_at = 現在 + 31 分鐘（30 分鐘下限 + 60 秒時鐘誤差，避免 Stripe 拒單）。
 *   - 同一張單嘅 hold_until 延長到 expires_at 之後 3 分鐘，等 webhook 仲確認到。
 *   - 同一張單唔會再延長。未夠再開一張 30 分鐘 Checkout 就拒絕，避免付款頁比席位長命。
 *   - 釋放席位時，stripe_checkout_expires_at + 3 分鐘未到就唔取消。
 * 所以 Checkout 失效之後先至釋放席位，唔會出現「錢收咗但席位已經冇」。
 */

const settingsSvc = require("./settings-service");

const STRIPE_MIN_SECONDS = 30 * 60;
const SKEW_SECONDS = 60;
const GRACE_MINUTES = 3;

class HoldAlignError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

function sqliteUtc(ms) {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, "");
}

function parseUtc(value) {
  if (!value) return null;
  const raw = String(value).trim();
  const iso = /Z|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(" ", "T") + "Z";
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

function holdMinutes(db) {
  try {
    const n = settingsSvc.num(db, "booking_hold_minutes", 10);
    if (Number.isFinite(n) && n >= 3 && n <= 120) return Math.floor(n);
  } catch (e) {}
  return 10;
}

function ensureCols(db) {
  try {
    require("./hold-control").ensureHoldCols(db);
  } catch (e) {}
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    if (!cols.includes("stripe_checkout_expires_at")) {
      db.exec("ALTER TABLE bookings ADD COLUMN stripe_checkout_expires_at TEXT");
    }
  } catch (e) {
    console.error("[STRIPE HOLD] cols:", e.message);
  }
}

function hasExpiryColumn(db) {
  try {
    return db.prepare("PRAGMA table_info(bookings)").all().some((c) => c.name === "stripe_checkout_expires_at");
  } catch (e) {
    return false;
  }
}

/** 釋放過期 hold 時用：Checkout 仲可以付、或寬限未完，就唔好取消。 */
function payableGuardSql(alias) {
  const col = alias ? `${alias}.stripe_checkout_expires_at` : "stripe_checkout_expires_at";
  return `(${col} IS NULL OR datetime(${col}, '+${GRACE_MINUTES} minutes') < datetime('now'))`;
}

function holdEndMs(row, minutes, now) {
  const hold = parseUtc(row.hold_until);
  if (hold) return hold;
  const created = parseUtc(row.created_at);
  if (created) return created + minutes * 60000;
  return now + minutes * 60000;
}

/**
 * 為未付款 booking 對齊 Checkout 到期同席位。
 * @returns {{expiresAtUnix:number, holdUntil:string, checkoutExpiresAt:string, extended:boolean}}
 */
function alignCheckoutExpiry(db, bookingIds, nowMs = Date.now()) {
  ensureCols(db);
  const ids = [...new Set((bookingIds || []).map((id) => String(id || "").trim()).filter(Boolean))];
  if (!ids.length) throw new HoldAlignError("BOOKING_REQUIRED", "缺少預約", 400);

  const minutes = holdMinutes(db);
  const rows = ids.map((id) =>
    db.prepare("SELECT id, status, hold_until, created_at, stripe_checkout_expires_at FROM bookings WHERE id = ?").get(id),
  );
  if (rows.some((row) => !row)) throw new HoldAlignError("BOOKING_NOT_FOUND", "預約不存在", 404);

  const now = nowMs;
  for (const row of rows) {
    if (row.status !== "pending_payment") {
      throw new HoldAlignError("NOT_PENDING", "預約不是待付款狀態", 400);
    }
    if (holdEndMs(row, minutes, now) <= now) {
      throw new HoldAlignError("SEAT_HOLD_EXPIRED", "未付款席位已釋放，請重新預約。過時嘅信用卡付款不會確認。", 409);
    }
  }

  const stamped = rows.map((row) => parseUtc(row.stripe_checkout_expires_at)).filter((ms) => ms != null);
  let expiresMs;
  let extended = false;
  if (stamped.length) {
    expiresMs = Math.min(...stamped);
    if (expiresMs < now + STRIPE_MIN_SECONDS * 1000) {
      const code = expiresMs + GRACE_MINUTES * 60000 <= now ? "SEAT_HOLD_EXPIRED" : "CHECKOUT_WINDOW_CLOSING";
      const message = expiresMs <= now
        ? "信用卡付款時限已過，席位即將或已經釋放。請重新預約。"
        : "信用卡付款時限即將結束。請用已開啟的付款頁完成；過時後席位會釋放，唔可以再付款。";
      throw new HoldAlignError(code, message, 409);
    }
  } else {
    expiresMs = now + (STRIPE_MIN_SECONDS + SKEW_SECONDS) * 1000;
    extended = true;
  }

  const holdMs = expiresMs + GRACE_MINUTES * 60000;
  const checkoutExpiresAt = sqliteUtc(expiresMs);
  const holdUntil = sqliteUtc(holdMs);
  const update = db.prepare(
    `UPDATE bookings
        SET hold_until = ?,
            stripe_checkout_expires_at = COALESCE(stripe_checkout_expires_at, ?)
      WHERE id = ? AND status = 'pending_payment'`,
  );
  const tx = db.transaction(() => {
    for (const row of rows) {
      const currentHold = parseUtc(row.hold_until) || 0;
      update.run(sqliteUtc(Math.max(currentHold, holdMs)), checkoutExpiresAt, row.id);
    }
  });
  tx();

  return {
    expiresAtUnix: Math.floor(expiresMs / 1000),
    holdUntil,
    checkoutExpiresAt,
    extended,
    grace_minutes: GRACE_MINUTES,
    stripe_min_seconds: STRIPE_MIN_SECONDS,
  };
}

module.exports = {
  STRIPE_MIN_SECONDS,
  SKEW_SECONDS,
  GRACE_MINUTES,
  HoldAlignError,
  ensureCols,
  hasExpiryColumn,
  payableGuardSql,
  alignCheckoutExpiry,
  sqliteUtc,
  parseUtc,
};

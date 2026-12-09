/**
 * 私人時段定價帶（David 2026-11-12 拍板，其後改為 Credits 兩位小數）
 *
 *   • 私人（1 對 1／1 對 2）每節 = 50–60 credits（1 credit = HK$10 → HK$500–600）
 *   • 詳細定價由開班教練自己決定，只需落在平台帶內
 *   • 帶可由 platform_settings 調整，唔使改 code：
 *       pricing.private_credits_min / pricing.private_credits_max
 *   • Credits = 教練輸入嘅港幣 ÷ 10，保留 2 位小數。唔好四捨五入成整數 Credit，
 *     亦唔好把 price_cents 改寫成 credits × 1000。帶比較用同一套 2 位小數，
 *     避免 HK$499.50（49.95）被進位進帶、或 HK$604.40（60.44）被捨入留喺帶內。
 */

const { hkdToCredits } = require("./credits-cost");

const DEFAULT_MIN_CREDITS = 50;
const DEFAULT_MAX_CREDITS = 60;

function readCredits(db, key, fallback) {
  try {
    const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
    const n = Number(row && row.value);
    if (!Number.isFinite(n) || !(n > 0)) return fallback;
    return Math.round(n * 100) / 100;
  } catch (e) {
    return fallback;
  }
}

/** 目前生效嘅定價帶（credits，可有 2 位小數） */
function priceBand(db) {
  const min = readCredits(db, "pricing.private_credits_min", DEFAULT_MIN_CREDITS);
  const max = readCredits(db, "pricing.private_credits_max", DEFAULT_MAX_CREDITS);
  return { minCredits: Math.min(min, max), maxCredits: Math.max(min, max) };
}

/** 價錢（cents）→ credits（1 credit = HK$10，2 位小數）。唔會抬到最少 1。 */
function creditsFromPriceCents(priceCents) {
  const n = Number(priceCents);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return hkdToCredits(n / 100);
}

/**
 * 驗證教練輸入嘅定價。price_cents 保持教練輸入（整數分），唔會改寫成整數 Credit 對應嘅價錢。
 * @returns {{ok:boolean, credits?:number, price_cents?:number, band:object, error?:string}}
 */
function validatePrivatePrice(db, priceCents) {
  const band = priceBand(db);
  const entered = Number(priceCents);
  if (!Number.isFinite(entered) || entered <= 0) {
    return { ok: false, band, credits: 0, error: "請輸入私人時段價錢" };
  }
  const price_cents = Math.round(entered);
  const credits = creditsFromPriceCents(price_cents);
  if (!(credits > 0) || credits < band.minCredits || credits > band.maxCredits) {
    return {
      ok: false,
      band,
      credits,
      price_cents,
      error: `私人時段定價必須 HK$${band.minCredits * 10}–${band.maxCredits * 10}（${band.minCredits}–${band.maxCredits} credits）`,
    };
  }
  return { ok: true, band, credits, price_cents };
}

module.exports = {
  priceBand,
  validatePrivatePrice,
  creditsFromPriceCents,
  DEFAULT_MIN_CREDITS,
  DEFAULT_MAX_CREDITS,
};

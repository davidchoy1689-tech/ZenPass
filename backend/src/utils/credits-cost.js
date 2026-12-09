/**
 * 課程 Credits 成本正規化
 * ----------------------
 * 規則：1 Credit = HK$10，Credits 保留 2 位小數（0.01 Credit = HK$0.10）。
 * HK$145 = 14.5 Credits；50% 退款 = 7.25 Credits。唔好把 $145 四捨五入成 15。
 *
 * 任何「有價錢但 credits_cost 冇設／設成 0」嘅課程，都會令 Credits 付款變成
 * 免費預約（2026-11-08 booking 9fc05033 就係咁發生）。
 * 舊資料若把 price/10 用 Math.round 存成整數（$145 → 15），付款時唔可以覆蓋
 * 精確嘅 price/10。人手設定、而且唔等於舊四捨五入結果嘅 credits_cost 仍然保留。
 */

/** Credits 數量四捨五入到 2 位小數。 */
function roundCredits(n) {
  const x = Number(n);
  if (!Number.isFinite(x)) return 0;
  return Math.round(x * 100) / 100;
}

/** 應付港幣 → Credits（2 位小數）。HK$145 → 14.5；HK$0 或以下 → 0。 */
function hkdToCredits(priceHkd) {
  const price = Number(priceHkd) || 0;
  if (!(price > 0)) return 0;
  return roundCredits(price / 10);
}

/**
 * 舊算法 Math.round(price/10) 存落去嘅整數，而且同精確 price/10 唔同。
 * 例如 $145 存成 15。$150 存成 15 唔算（15 已經等於 150/10）。
 */
function isLegacyRoundedCredits(creditsCost, priceHkd) {
  const credits = Number(creditsCost);
  const price = Number(priceHkd) || 0;
  if (!Number.isFinite(credits) || !(credits > 0) || !(price > 0)) return false;
  const precise = hkdToCredits(price);
  const legacy = Math.round(price / 10);
  const whole = Math.abs(credits - Math.round(credits)) < 1e-9;
  return whole && Math.round(credits) === legacy && Math.abs(credits - precise) >= 0.005;
}

function normalizeCreditsCost(creditsCost, priceHkd) {
  const price = Number(priceHkd) || 0;
  const credits = Number(creditsCost);
  if (Number.isFinite(credits) && credits > 0) {
    if (isLegacyRoundedCredits(credits, price)) return hkdToCredits(price);
    return roundCredits(credits);
  }
  if (price > 0) {
    const byPrice = hkdToCredits(price);
    // 有價錢就唔可以變成 0 Credits（低過 HK$0.05 先會四捨五入到 0）。
    return byPrice > 0 ? byPrice : 0.01;
  }
  return 0;
}

/** 1 Credit = HK$10：由價錢計應扣 credits（2 位小數；有價錢就唔會係 0）。 */
function creditsForPrice(priceHkd) {
  const price = Number(priceHkd) || 0;
  if (!(price > 0)) return 0;
  const credits = hkdToCredits(price);
  return credits > 0 ? credits : 0.01;
}

/**
 * 保證 credits 成本唔會低過價錢（2026-11-12：私人班曾設 credits_cost = 扣堂數，
 * 令 HK$280 私人班用 3 credits（HK$30）就買到）。只會向上調，唔會減。
 * 下限用同一套 2 位小數換算（$145 下限係 14.5，唔係 15）。
 */
function atLeastPriceCredits(creditsCost, priceHkd) {
  const byPrice = creditsForPrice(priceHkd);
  const credits = Number(creditsCost) || 0;
  return roundCredits(Math.max(credits, byPrice));
}

/**
 * 學生預約實際會扣嘅 Credits。同 booking-service 嘅 credits 路徑：
 * 人手調價優先，然後 normalizeCreditsCost（舊四捨五入整數改回 price/10），
 * 私人班再用 atLeastPriceCredits 抬到唔低過價錢。
 * 顯示用呢個數，先至同扣數一致。
 */
function chargeCredits(row) {
  const src = row || {};
  const manual = Number(src.manual_credits_cost);
  const isManual = Number.isFinite(manual) && manual > 0;
  const storedRaw = isManual ? manual : Number(src.credits_cost) || 0;
  let priceHkd = 0;
  if (isManual) {
    priceHkd = src.manual_price_hkd != null && src.manual_price_hkd !== ""
      ? Number(src.manual_price_hkd)
      : manual * 10;
  } else if (src.price_hkd != null && src.price_hkd !== "") {
    priceHkd = Number(src.price_hkd) || 0;
  } else if (src.price_cents != null && src.price_cents !== "") {
    priceHkd = Number(src.price_cents) / 100;
  } else if (src.original_price_cents != null && src.original_price_cents !== "") {
    priceHkd = Number(src.original_price_cents) / 100;
  }
  const normalizedStored = storedRaw > 0 ? normalizeCreditsCost(storedRaw, priceHkd) : 0;
  let base = normalizedStored > 0 ? normalizedStored : normalizeCreditsCost(0, priceHkd);
  const priv = src.is_private === 1 || src.is_private === true || src.is_private === "1";
  if (priv) base = atLeastPriceCredits(base, priceHkd);
  return base;
}

/** 公開列表要計 chargeCredits 時，舊庫可能未有人手調價欄。缺欄回 NULL。 */
function creditSourceSql(db, alias) {
  const a = alias || "c";
  let names = [];
  try {
    names = db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name);
  } catch (e) {}
  const has = (n) => names.includes(n);
  const col = (n, out) => (has(n) ? `${a}.${n} AS ${out}` : `NULL AS ${out}`);
  return [
    col("price_hkd", "price_hkd_raw"),
    col("credits_cost", "credits_cost_raw"),
    col("manual_credits_cost", "manual_credits_cost"),
    col("manual_price_hkd", "manual_price_hkd"),
    col("is_private", "is_private"),
  ].join(", ");
}

module.exports = {
  roundCredits,
  hkdToCredits,
  isLegacyRoundedCredits,
  normalizeCreditsCost,
  creditsForPrice,
  atLeastPriceCredits,
  chargeCredits,
  creditSourceSql,
};

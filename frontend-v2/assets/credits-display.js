/* 學生看到的課堂 Credits。
 * 換算同 backend/src/utils/credits-cost.js 的 roundCredits / hkdToCredits /
 * normalizeCreditsCost / chargeCredits 同一套。backend/tests/test-credits-display-parity.js
 * 會對照兩邊輸出，避免再寫第二套四捨五入。
 * 顯示最多 2 位小數，唔強制尾零（14.5、18、7.25）。
 */
(function (global) {
  function roundCredits(n) {
    var x = Number(n);
    if (!isFinite(x)) return 0;
    return Math.round(x * 100) / 100;
  }

  function hkdToCredits(priceHkd) {
    var price = Number(priceHkd) || 0;
    if (!(price > 0)) return 0;
    return roundCredits(price / 10);
  }

  function isLegacyRoundedCredits(creditsCost, priceHkd) {
    var credits = Number(creditsCost);
    var price = Number(priceHkd) || 0;
    if (!isFinite(credits) || !(credits > 0) || !(price > 0)) return false;
    var precise = hkdToCredits(price);
    var legacy = Math.round(price / 10);
    var whole = Math.abs(credits - Math.round(credits)) < 1e-9;
    return whole && Math.round(credits) === legacy && Math.abs(credits - precise) >= 0.005;
  }

  function normalizeCreditsCost(creditsCost, priceHkd) {
    var price = Number(priceHkd) || 0;
    var credits = Number(creditsCost);
    if (isFinite(credits) && credits > 0) {
      if (isLegacyRoundedCredits(credits, price)) return hkdToCredits(price);
      return roundCredits(credits);
    }
    if (price > 0) {
      var byPrice = hkdToCredits(price);
      return byPrice > 0 ? byPrice : 0.01;
    }
    return 0;
  }

  function creditsForPrice(priceHkd) {
    var price = Number(priceHkd) || 0;
    if (!(price > 0)) return 0;
    var credits = hkdToCredits(price);
    return credits > 0 ? credits : 0.01;
  }

  function atLeastPriceCredits(creditsCost, priceHkd) {
    var byPrice = creditsForPrice(priceHkd);
    var credits = Number(creditsCost) || 0;
    return roundCredits(Math.max(credits, byPrice));
  }

  function chargeCredits(row) {
    var src = row || {};
    var manual = Number(src.manual_credits_cost);
    var isManual = isFinite(manual) && manual > 0;
    var storedRaw = isManual ? manual : Number(src.credits_cost) || 0;
    var priceHkd = 0;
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
    var normalizedStored = storedRaw > 0 ? normalizeCreditsCost(storedRaw, priceHkd) : 0;
    var base = normalizedStored > 0 ? normalizedStored : normalizeCreditsCost(0, priceHkd);
    var priv = src.is_private === 1 || src.is_private === true || src.is_private === "1";
    if (priv) base = atLeastPriceCredits(base, priceHkd);
    return base;
  }

  /** 有價錢欄就喺瀏覽器重算；只有伺服器算好的 credits_cost（地圖／探索）就直接用。 */
  function classFeeCredits(item) {
    if (!item) return 0;
    var hasPrice = item.price_hkd != null && item.price_hkd !== "";
    var hasManual = item.manual_credits_cost != null && item.manual_credits_cost !== "";
    if (hasPrice || hasManual) return chargeCredits(item);
    if (item.credits_cost != null && item.credits_cost !== "") return roundCredits(item.credits_cost);
    if (item.price_cents != null && item.price_cents !== "") return hkdToCredits(Number(item.price_cents) / 100);
    if (item.original_price_cents != null && item.original_price_cents !== "") {
      return hkdToCredits(Number(item.original_price_cents) / 100);
    }
    return 0;
  }

  function formatCredits(n) {
    var v = roundCredits(n);
    if (!isFinite(v)) return "";
    return String(parseFloat(v.toFixed(2)));
  }

  function creditsLabel(n) {
    var s = formatCredits(n);
    return s === "" ? "" : s + " Credits";
  }

  /** 優惠／臨期價：扣數係折後港幣 ÷ 10，原價用實際會扣的 Credits。 */
  function promoFeeCredits(discountedHkd) {
    return hkdToCredits(discountedHkd);
  }

  global.ZenPassCredits = {
    roundCredits: roundCredits,
    hkdToCredits: hkdToCredits,
    isLegacyRoundedCredits: isLegacyRoundedCredits,
    normalizeCreditsCost: normalizeCreditsCost,
    creditsForPrice: creditsForPrice,
    atLeastPriceCredits: atLeastPriceCredits,
    chargeCredits: chargeCredits,
    classFeeCredits: classFeeCredits,
    formatCredits: formatCredits,
    creditsLabel: creditsLabel,
    promoFeeCredits: promoFeeCredits,
  };
})(typeof window !== "undefined" ? window : globalThis);

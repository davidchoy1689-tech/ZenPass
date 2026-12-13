/**
 * ZenPass — 平台公開資訊（無需登入）
 * GET /api/platform/weather-policy          極端天氣安排（以康文署 LCSD 為藍本）
 * GET /api/platform/weather-warnings        香港天文台即時警告（5 分鐘快取）
 * 2026-10-28
 */
const express = require("express");
const router = express.Router();
const { WEATHER_POLICY, evaluateWeather, buildPolicy, formatLead } = require("../config/weather-policy");
const settings = require("../services/settings-service");
const { getDb } = require("../services/database");
const demoMode = require("../services/demo-mode");

const { fetchWarnings } = require("../services/hko-warnings");

function weatherLeadMinutes() {
  try {
    return settings.num(getDb(), "weather.lead_minutes", WEATHER_POLICY.cutoffs.leadMinutes);
  } catch (e) {
    return WEATHER_POLICY.cutoffs.leadMinutes;
  }
}

// GET /api/platform/config — 前端顯示用嘅公開參數（不含敏感資料）
router.get("/config", (req, res) => {
  try {
    const db = getDb();
    const lead = weatherLeadMinutes();
    res.json({
      success: true,
      config: {
        refund_sla_minutes: settings.num(db, "refund.sla_minutes", 15),
        weather_lead_minutes: lead,
        weather_lead_text: formatLead(lead),
        silver2_discount: settings.num(db, "promo.silver2_value", 40),
        credit_hkd: 10,
        // 未付款鎖位分鐘數：前端倒數一定要跟伺服器一致，
        // 否則畫面顯示 30 分鐘、實際 10 分鐘就釋放 → 客人以為有位但已賣走。
        booking_hold_minutes: settings.num(db, "booking_hold_minutes", 10),
        // 🧪 示範班次可否報名（2026-11-30 David：要跑去付款頁）
        demo_bookable: demoMode.demoBookable(db),
        // 📈 GA4（留空 = 只用內部統計）；前端 assets/analytics.js 會驗格式後才載入
        ga4_id: String(settings.str(db, "analytics.ga4_id", "") || ""),
      },
    });
  } catch (e) {
    res.status(500).json({ success: false, error: "讀取設定失敗" });
  }
});

router.get("/weather-policy", (req, res) => {
  try {
    const db = getDb();
    const lead = weatherLeadMinutes();
    let comp = "";
    try {
      comp = settings.str(db, "weather.compensation_text", "");
    } catch (e) {}
    res.json({ success: true, policy: buildPolicy(lead, comp) });
  } catch (e) {
    res.json({ success: true, policy: WEATHER_POLICY });
  }
});

router.get("/weather-warnings", async (req, res) => {
  const w = await fetchWarnings();
  // 可選：管理員輸入落波時間 + 課堂開始時間 → 即時判斷應否取消
  let advice = null;
  const liftedAt = String(req.query.lifted_at || "").trim();
  const classStart = String(req.query.class_start || "").trim();
  if (liftedAt && classStart) {
    advice = evaluateWeather({
      warningActive: !!w.activity_suspended,
      liftedAt,
      classStart,
      leadMinutes: weatherLeadMinutes(),
    });
  }
  res.json({ success: true, ...w, advice });
});

module.exports = router;

/**
 * dynamic-pricing.js — Credits 動態定價（2026-11-30）
 *
 * ⚠️ 預設「唔會」影響現有價格：只供後台預覽／試算。
 *   要啟用必須喺 platform_settings 設 pricing.dynamic_enabled = 1（需 David 批准）。
 *
 * 概念：
 *   最終 Credits = round(基礎 × 時段 × 入座率 × 歷史出席 × 熱門度 × 提前預約 × 場地評分)
 *   再套全域上下限（0.70–1.85）＋場地最低價
 *
 * 修正原稿兩個問題：
 *   1) 「即時空置率」其實用「入座率 fillRate」（enrolled/max）先合理：
 *      入座低 → 便宜；入座高 → 貴。原稿參數命名同註解矛盾。
 *   2) 入座率未夠數據（0 位／未開班）唔應該當「超熱門」，改用班次數據缺失時中性 1.0。
 */

const TIME_COEFFICIENTS = {
  weekday: { morning: 0.90, daytime: 0.80, evening: 1.15, night: 1.25, other: 0.75 },
  friday: { morning: 0.95, daytime: 0.85, evening: 1.25, night: 1.35, other: 0.80 },
  weekend: { morning: 1.15, daytime: 1.10, evening: 1.30, night: 1.20, other: 0.90 },
};

const FILL_COEFFICIENTS = [
  { max: 0.30, coeff: 0.82 },
  { max: 0.50, coeff: 0.92 },
  { max: 0.70, coeff: 1.05 },
  { max: 0.85, coeff: 1.18 },
  { max: 1.00, coeff: 1.32 },
];

const ATTENDANCE_COEFFICIENTS = [
  { max: 0.50, coeff: 0.88 },
  { max: 0.70, coeff: 1.00 },
  { max: 0.85, coeff: 1.12 },
  { max: 1.00, coeff: 1.22 },
];

const POPULARITY_COEFFICIENTS = [
  { max: 0.30, coeff: 0.90 },
  { max: 0.60, coeff: 1.00 },
  { max: 0.80, coeff: 1.12 },
  { max: 1.00, coeff: 1.25 },
];

const ADVANCE_COEFFICIENTS = [
  { minDays: 7, coeff: 0.87 },
  { minDays: 3, coeff: 1.00 },
  { minDays: 1, coeff: 1.10 },
  { minDays: 0, coeff: 1.16 },
];

const GLOBAL_MIN_MULTIPLIER = 0.70;
const GLOBAL_MAX_MULTIPLIER = 1.85;

function venueRatingCoefficient(rating) {
  const r = Number(rating);
  if (!Number.isFinite(r) || r <= 0) return 1.0; // 未有評分 → 中性
  if (r >= 4.8) return 1.12;
  if (r >= 4.5) return 1.05;
  if (r >= 4.0) return 1.0;
  if (r >= 3.5) return 0.95;
  return 0.90;
}

function dayType(hkDate) {
  const d = hkDate.getUTCDay();
  if (d === 0 || d === 6) return "weekend";
  if (d === 5) return "friday";
  return "weekday";
}
function timeSlot(hour) {
  if (hour >= 7 && hour < 10) return "morning";
  if (hour >= 10 && hour < 16) return "daytime";
  if (hour >= 16 && hour < 19) return "evening";
  if (hour >= 19 && hour < 22) return "night";
  return "other";
}
function pick(table, value) {
  for (const rule of table) if (value <= rule.max) return rule.coeff;
  return table[table.length - 1].coeff;
}
function advanceCoeff(days) {
  for (const rule of ADVANCE_COEFFICIENTS) if (days >= rule.minDays) return rule.coeff;
  return 1.16;
}

/** 由 ISO/DB 時間字串取 HK 的 Date（用 UTC 欄位讀 HK 本地時間） */
function hkDate(iso) {
  const d = new Date(String(iso).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(iso)) ? "" : "Z"));
  if (isNaN(d)) return null;
  return new Date(d.getTime() + 8 * 3600e3);
}

function calculate({
  baseCredits,
  classDateTime,
  fillRate = 0.5,
  historicalAttendanceRate = 0.7,
  popularityScore = 0.5,
  daysInAdvance = 3,
  venueRating = 0,
  venueMinCredits = null,
}) {
  const base = Math.max(1, Math.round(Number(baseCredits) || 0));
  const hk = hkDate(classDateTime) || new Date();
  const timeCoeff = (TIME_COEFFICIENTS[dayType(hk)] || {})[timeSlot(hk.getUTCHours())] || 1.0;
  const fillCoeff = pick(FILL_COEFFICIENTS, Math.min(1, Math.max(0, Number(fillRate) || 0)));
  const attCoeff = pick(ATTENDANCE_COEFFICIENTS, Math.min(1, Math.max(0, Number(historicalAttendanceRate) || 0)));
  const popCoeff = pick(POPULARITY_COEFFICIENTS, Math.min(1, Math.max(0, Number(popularityScore) || 0)));
  const advCoeff = advanceCoeff(Math.max(0, Number(daysInAdvance) || 0));
  const rateCoeff = venueRatingCoefficient(venueRating);

  const raw = base * timeCoeff * fillCoeff * attCoeff * popCoeff * advCoeff * rateCoeff;
  const minAllowed = Math.ceil(base * GLOBAL_MIN_MULTIPLIER);
  const maxAllowed = Math.floor(base * GLOBAL_MAX_MULTIPLIER);

  let finalCredits = Math.round(raw);
  finalCredits = Math.max(minAllowed, Math.min(maxAllowed, finalCredits));
  const venueFloorApplied = venueMinCredits != null && Number(venueMinCredits) > finalCredits;
  if (venueFloorApplied) finalCredits = Math.round(Number(venueMinCredits));

  return {
    finalCredits,
    price_hkd: finalCredits * 10, // 1 credit = HK$10（與現行規則一致）
    breakdown: {
      baseCredits: base,
      timeCoeff: +timeCoeff.toFixed(3),
      fillCoeff: +fillCoeff.toFixed(3),
      attendanceCoeff: +attCoeff.toFixed(3),
      popularityCoeff: +popCoeff.toFixed(3),
      advanceCoeff: +advCoeff.toFixed(3),
      ratingCoeff: +rateCoeff.toFixed(3),
      raw: +raw.toFixed(2),
      minAllowed,
      maxAllowed,
      venueFloorApplied,
    },
  };
}

/** 由 DB 組出真實輸入（缺數據時用中性值，不會亂加價） */
function inputsFromDb(db, scheduleId) {
  const cols = new Set(db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name));
  const ratingCol = cols.has("venue_rating") ? "c.venue_rating" : "NULL AS venue_rating";
  const minCol = cols.has("min_credits") ? "c.min_credits" : "NULL AS min_credits";
  const s = db
    .prepare(
      `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.max_participants,
              c.id AS class_id, c.title, c.credits_cost, c.price_hkd,
              ${ratingCol}, ${minCol}
         FROM class_schedules s JOIN classes c ON c.id = s.class_id WHERE s.id = ?`,
    )
    .get(scheduleId);
  if (!s) return null;

  // 入座率（有上限就先計，冇數據唔亂估）
  const cap = Number(s.max_participants) || 0;
  const enrolled = Number(s.enrolled_count) || 0;
  const fillRate = cap > 0 ? Math.min(1, enrolled / cap) : 0.5;

  // 歷史出席率（同一 class 過去 30 日 attendances）
  let attendance = 0.7;
  try {
    const r = db
      .prepare(
        `SELECT AVG(CASE WHEN a.status IN ('present','late') THEN 1.0 ELSE 0.0 END) AS v
           FROM attendances a
           JOIN bookings b ON b.id = a.booking_id
           JOIN class_schedules cs ON cs.id = b.schedule_id
          WHERE cs.class_id = ? AND datetime(cs.start_time) >= datetime('now','-30 days')
            AND datetime(cs.start_time) < datetime('now')`,
      )
      .get(s.class_id);
    if (r && r.v != null) attendance = Number(r.v);
  } catch (e) {}

  // 熱門度：過去 30 日該課程預約數 ÷ 同類最高（0~1）
  let popularity = 0.5;
  try {
    const row = db
      .prepare(
        `SELECT COUNT(*) AS c FROM bookings b JOIN class_schedules cs ON cs.id=b.schedule_id
          WHERE cs.class_id = ? AND b.status IN ('confirmed','attended','no_show')
            AND datetime(b.created_at) >= datetime('now','-30 days')`,
      )
      .get(s.class_id);
    const maxRow = db
      .prepare(
        `SELECT MAX(c) AS m FROM (
           SELECT COUNT(*) AS c FROM bookings b JOIN class_schedules cs ON cs.id=b.schedule_id
            WHERE b.status IN ('confirmed','attended','no_show')
              AND datetime(b.created_at) >= datetime('now','-30 days')
            GROUP BY cs.class_id)`,
      )
      .get();
    const n = Number(row && row.c) || 0;
    const m = Number(maxRow && maxRow.m) || 0;
    if (m > 0) popularity = Math.min(1, n / m);
  } catch (e) {}

  const startMs = new Date(String(s.start_time).replace(" ", "T") + (/[zZ]/.test(String(s.start_time)) ? "" : "Z")).getTime();
  const daysInAdvance = Number.isFinite(startMs) ? Math.max(0, Math.round((startMs - Date.now()) / 864e5)) : 3;

  return {
    schedule: s,
    params: {
      baseCredits: Number(s.credits_cost) || Math.round((Number(s.price_hkd) || 0) / 10),
      classDateTime: s.start_time,
      fillRate,
      historicalAttendanceRate: attendance,
      popularityScore: popularity,
      daysInAdvance,
      venueRating: Number(s.venue_rating) || 0,
      venueMinCredits: s.min_credits != null ? Number(s.min_credits) : null,
    },
  };
}

module.exports = {
  calculate,
  inputsFromDb,
  TIME_COEFFICIENTS,
  FILL_COEFFICIENTS,
  ATTENDANCE_COEFFICIENTS,
  POPULARITY_COEFFICIENTS,
  ADVANCE_COEFFICIENTS,
  GLOBAL_MIN_MULTIPLIER,
  GLOBAL_MAX_MULTIPLIER,
};

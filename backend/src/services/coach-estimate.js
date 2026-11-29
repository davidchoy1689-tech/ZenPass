/**
 * coach-estimate.js — 教練收入「預估」計算（與實際結算同一套規則）
 *
 * 背景（2026-11-29）：
 *   日曆「收入模式」原本用 前端口徑 booked × 列表價 × 0.8，
 *   但實際出糧（routes/coach-earnings.js syncCoachEarningsForSchedule）係：
 *     1) 逐席計：seat = 該 booking 實付金額（amount），無記錄才用課程價
 *     2) 比例：教練 commission_rate（預設 0.8）
 *     3) no-show：私域（有 affiliation 屬本人）100%、公域 20%、其他 80%
 *     4) 現場現金 walk-in（is_walkin=1 + payment_method='walkin_cash'）不計
 *     5) 一律整數分計算、逐席 Math.floor
 *   前端自己乘價錢會高估（優惠碼／同行折扣／Credits／no-show 差異），
 *   所以由 server 用同一條公式計 est_net 俾前端顯示。
 *
 * 只讀，不寫任何帳目。
 */

const DEFAULT_RATE = 0.8;

function toCents(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/**
 * @param {object} db better-sqlite3
 * @param {string[]} scheduleIds
 * @param {string} coachId 實際授課教練（cs.coach_override_id || c.coach_id）
 * @returns {Object<string,{seats:number,est_gross:number,est_net:number,est_gross_cents:number,est_net_cents:number}>}
 */
function estimateForSchedules(db, scheduleIds, coachId) {
  const out = {};
  const ids = (scheduleIds || []).filter(Boolean).map(String);
  if (!ids.length) return out;

  const hasAff = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='student_coach_affiliations'")
    .get();
  const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
  const hasWalkin = cols.includes("is_walkin") && cols.includes("payment_method");

  // 佣金率單一來源：platform_settings.coach_commission_rate（同實際結算一致）
  let baseRate = DEFAULT_RATE;
  try {
    const r = db.prepare("SELECT value FROM platform_settings WHERE key='coach_commission_rate'").get();
    const pr = r ? Number(r.value) : NaN;
    if (Number.isFinite(pr) && pr > 0 && pr <= 1) baseRate = pr;
    else {
      const u = db.prepare("SELECT commission_rate FROM users WHERE id = ?").get(coachId);
      const ur = Number(u && u.commission_rate);
      if (ur > 0 && ur <= 1) baseRate = ur;
    }
  } catch (e) {
    const u = db.prepare("SELECT commission_rate FROM users WHERE id = ?").get(coachId);
    const ur = Number(u && u.commission_rate);
    if (ur > 0 && ur <= 1) baseRate = ur;
  }

  const placeholders = ids.map(() => "?").join(",");
  const rows = db
    .prepare(
      `SELECT b.schedule_id, b.status, b.amount,
              ${hasWalkin ? "COALESCE(b.is_walkin,0) AS is_walkin, COALESCE(b.payment_method,'') AS payment_method," : "0 AS is_walkin, '' AS payment_method,"}
              ${hasAff ? "f.origin_coach_id" : "NULL"} AS origin_coach_id,
              c.price_hkd
         FROM bookings b
         JOIN class_schedules s ON s.id = b.schedule_id
         JOIN classes c ON c.id = s.class_id
         ${hasAff ? "LEFT JOIN student_coach_affiliations f ON f.student_user_id = b.user_id AND f.status='active'" : ""}
        WHERE b.schedule_id IN (${placeholders})
          AND b.status IN ('confirmed','attended','no_show')`,
    )
    .all(...ids);

  for (const r of rows) {
    // 現場現金 walk-in：平台不出糧
    if (Number(r.is_walkin) === 1 && String(r.payment_method) === "walkin_cash") continue;

    const sid = String(r.schedule_id);
    const seatCents = Number(r.amount) > 0 ? toCents(r.amount) : toCents(r.price_hkd);
    const isNoShow = String(r.status) === "no_show";
    const isOwnNoShow = isNoShow && r.origin_coach_id && String(r.origin_coach_id) === String(coachId);
    const isPublicNoShow = isNoShow && !r.origin_coach_id;
    const rate = isOwnNoShow ? 1 : isPublicNoShow ? 0.2 : baseRate;

    const cur = out[sid] || { seats: 0, est_gross_cents: 0, est_net_cents: 0 };
    cur.seats += 1;
    cur.est_gross_cents += seatCents;
    cur.est_net_cents += Math.floor(seatCents * rate);
    out[sid] = cur;
  }

  const result = {};
  Object.keys(out).forEach((k) => {
    const v = out[k];
    result[k] = {
      seats: v.seats,
      est_gross_cents: v.est_gross_cents,
      est_net_cents: v.est_net_cents,
      est_gross: Math.round(v.est_gross_cents) / 100,
      est_net: Math.round(v.est_net_cents) / 100,
    };
  });
  return result;
}

/** 單一 schedule 嘅方便版；冇 booking 回 0 */
function estimateForSchedule(db, scheduleId, coachId) {
  return estimateForSchedules(db, [scheduleId], coachId)[String(scheduleId)] || {
    seats: 0,
    est_gross_cents: 0,
    est_net_cents: 0,
    est_gross: 0,
    est_net: 0,
  };
}

module.exports = { estimateForSchedules, estimateForSchedule, DEFAULT_RATE };

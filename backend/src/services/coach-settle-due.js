/**
 * coach-settle-due.js — 完堂自動入帳（2026-11-29）
 *
 * 政策改為「上完堂才入帳」後：
 *   - 付款／點名時只建立 pending 收入（不入錢包）
 *   - 本 job 每 10 分鐘掃已完堂（過去 7 日）仍未入錢包嘅班次，逐班結算
 *
 * 只呼叫 syncCoachEarningsForSchedule（本身有冪等 + 分計算），唔會重複出糧。
 */
const { getDb } = require("./database");

function settleDue(limit = 80) {
  const db = getDb();
  let ids = [];
  try {
    ids = db
      .prepare(
        `SELECT DISTINCT s.id
           FROM class_schedules s
          WHERE s.status <> 'cancelled'
            AND datetime(s.end_time) < datetime('now')
            AND datetime(s.end_time) > datetime('now', '-7 days')
            AND EXISTS (SELECT 1 FROM bookings b WHERE b.schedule_id = s.id AND b.status IN ('confirmed','attended','no_show'))
            AND NOT EXISTS (
              SELECT 1 FROM wallet_transactions w
                JOIN coach_earnings ce ON ce.id = w.coach_earning_id
               WHERE ce.schedule_id = s.id AND w.type = 'class_income'
            )
          LIMIT ?`,
      )
      .all(limit)
      .map((r) => r.id);
  } catch (e) {
    console.error("[SETTLE-DUE] query error:", e.message);
    return { settled: 0, error: e.message };
  }

  let settled = 0;
  const { syncCoachEarningsForSchedule } = require("../routes/coach-earnings");
  for (const id of ids) {
    try {
      const r = syncCoachEarningsForSchedule(id);
      if (r && !r.error && !r.skipped) settled += 1;
    } catch (e) {
      console.error("[SETTLE-DUE] sync failed", id, e.message);
    }
  }
  if (ids.length) console.log(`[SETTLE-DUE] 已處理 ${settled}/${ids.length} 個完堂班次`);
  return { settled, scanned: ids.length };
}

module.exports = { settleDue };

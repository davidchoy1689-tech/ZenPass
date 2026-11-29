/**
 * pricing-events.js — 定價事件收集（2026-11-30）
 *
 * 目的：ML 定價需要「相同情境下嘅實際結果」，但現時只有 20 筆預約、4 筆出席紀錄，
 *      完全唔夠訓練。呢個模組負責每日快照，日後可以直接導出 CSV 訓練 LightGBM/XGBoost。
 *
 * 流程：
 *   1) snapshotUpcoming()：每日為未來 14 日班次記錄一次特徵＋當日顯示價（人手價優先）
 *   2) finalizeEnded()：完堂後補回實際結果（最終入座率、收入、出席率）
 *   3) exportRows()：輸出訓練用扁平資料
 */

function ensureTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pricing_events (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      class_id TEXT,
      snap_date TEXT NOT NULL,
      start_time TEXT,
      base_credits INTEGER,
      shown_credits INTEGER,
      source TEXT,
      fill_rate REAL,
      seats_left INTEGER,
      capacity INTEGER,
      days_to_class REAL,
      attendance_30d REAL,
      popularity REAL,
      venue_rating REAL,
      day_type TEXT,
      hour_hk INTEGER,
      outcome_fill_rate REAL,
      outcome_revenue REAL,
      finalized_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_pricing_events_snap ON pricing_events(schedule_id, snap_date);
    CREATE INDEX IF NOT EXISTS idx_pricing_events_final ON pricing_events(outcome_fill_rate);
  `);
}

function hkParts(iso) {
  const d = new Date(String(iso).replace(" ", "T") + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(iso)) ? "" : "Z"));
  if (isNaN(d)) return null;
  const hk = new Date(d.getTime() + 8 * 3600e3);
  return { hour: hk.getUTCHours(), dow: hk.getUTCDay(), date: hk.toISOString().slice(0, 10) };
}

function snapshotUpcoming(db, days = 14) {
  ensureTable(db);
  const today = db.prepare("SELECT date('now','+8 hours') d").get().d;
  const rows = db.prepare(
    `SELECT s.id, s.class_id, s.start_time, s.enrolled_count, s.max_participants,
            c.credits_cost, c.price_hkd, c.manual_credits_cost
       FROM class_schedules s JOIN classes c ON c.id = s.class_id
      WHERE s.status <> 'cancelled'
        AND datetime(s.start_time) >= datetime('now')
        AND datetime(s.start_time) <= datetime('now', '+${Number(days)} days')
      LIMIT 500`).all();

  const ins = db.prepare(
    `INSERT OR IGNORE INTO pricing_events
      (id, schedule_id, class_id, snap_date, start_time, base_credits, shown_credits, source,
       fill_rate, seats_left, capacity, days_to_class, attendance_30d, popularity, venue_rating, day_type, hour_hk)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);

  let n = 0;
  const tx = db.transaction(() => {
    for (const r of rows) {
      const hp = hkParts(r.start_time);
      const cap = Number(r.max_participants) || 0;
      const enrolled = Number(r.enrolled_count) || 0;
      const fill = cap ? Math.min(1, enrolled / cap) : 0;
      const left = Math.max(0, cap - enrolled);
      const startMs = new Date(String(r.start_time).replace(" ", "T") + (/[zZ]/.test(String(r.start_time)) ? "" : "Z")).getTime();
      const daysTo = Number.isFinite(startMs) ? Math.max(0, (startMs - Date.now()) / 864e5) : null;
      const base = Number(r.credits_cost) || 0;
      const manual = Number(r.manual_credits_cost);
      const shown = Number.isFinite(manual) && manual > 0 ? manual : base;
      const source = Number.isFinite(manual) && manual > 0 ? "manual" : "base";

      // 歷史出席（同課程過去 30 日）
      let att = null;
      try {
        const a = db.prepare(
          `SELECT AVG(CASE WHEN a2.status IN ('present','late') THEN 1.0 ELSE 0.0 END) v
             FROM attendances a2 JOIN bookings b ON b.id = a2.booking_id
             JOIN class_schedules cs ON cs.id = b.schedule_id
            WHERE cs.class_id = ? AND datetime(cs.start_time) >= datetime('now','-30 days')
              AND datetime(cs.start_time) < datetime('now')`).get(r.class_id);
        if (a && a.v != null) att = Number(a.v);
      } catch (e) {}

      // 熱門度（該課程近 30 日預約佔全站最高比例）
      let pop = null;
      try {
        const c1 = db.prepare(
          `SELECT COUNT(*) c FROM bookings b JOIN class_schedules cs ON cs.id=b.schedule_id
            WHERE cs.class_id=? AND b.status IN ('confirmed','attended','no_show')
              AND datetime(b.created_at) >= datetime('now','-30 days')`).get(r.class_id).c;
        const mx = db.prepare(
          `SELECT MAX(c) m FROM (SELECT COUNT(*) c FROM bookings b JOIN class_schedules cs ON cs.id=b.schedule_id
            WHERE b.status IN ('confirmed','attended','no_show')
              AND datetime(b.created_at) >= datetime('now','-30 days') GROUP BY cs.class_id)`).get().m;
        pop = mx ? Math.min(1, Number(c1) / Number(mx)) : 0;
      } catch (e) {}

      const res = ins.run(
        require("crypto").randomUUID(), r.id, r.class_id, today, r.start_time,
        base, shown, source, fill, left, cap, daysTo, att, pop, null,
        hp ? (hp.dow === 0 || hp.dow === 6 ? "weekend" : hp.dow === 5 ? "friday" : "weekday") : null,
        hp ? hp.hour : null,
      );
      n += res.changes ? 1 : 0;
    }
  });
  tx();
  return { snapshots: n, candidates: rows.length, date: today };
}

function finalizeEnded(db) {
  ensureTable(db);
  const rows = db.prepare(
    `SELECT pe.id, pe.schedule_id, pe.capacity
       FROM pricing_events pe
      WHERE pe.outcome_fill_rate IS NULL
        AND datetime(pe.start_time) < datetime('now')
      LIMIT 500`).all();
  let n = 0;
  const up = db.prepare("UPDATE pricing_events SET outcome_fill_rate=?, outcome_revenue=?, finalized_at=datetime('now') WHERE id=?");
  const tx = db.transaction(() => {
    for (const r of rows) {
      const s = db.prepare("SELECT enrolled_count, max_participants FROM class_schedules WHERE id=?").get(r.schedule_id);
      const b = db.prepare(
        `SELECT COALESCE(SUM(COALESCE(group_size,1)),0) seats, COALESCE(SUM(COALESCE(amount,0)),0) rev
           FROM bookings WHERE schedule_id=? AND status IN ('confirmed','attended','no_show')`).get(r.schedule_id);
      const cap = Number((s && s.max_participants) || r.capacity) || 0;
      const seats = Number(b && b.seats) || 0;
      const fill = cap ? Math.min(1, seats / cap) : 0;
      up.run(fill, Number(b && b.rev) || 0, r.id);
      n += 1;
    }
  });
  tx();
  return { finalized: n };
}

function exportRows(db) {
  ensureTable(db);
  return db.prepare(
    `SELECT schedule_id, class_id, snap_date, start_time, base_credits, shown_credits, source,
            fill_rate, seats_left, capacity, days_to_class, attendance_30d, popularity,
            venue_rating, day_type, hour_hk, outcome_fill_rate, outcome_revenue
       FROM pricing_events WHERE outcome_fill_rate IS NOT NULL
      ORDER BY start_time ASC`).all();
}

function stats(db) {
  ensureTable(db);
  const t = db.prepare("SELECT COUNT(*) c FROM pricing_events").get().c;
  const f = db.prepare("SELECT COUNT(*) c FROM pricing_events WHERE outcome_fill_rate IS NOT NULL").get().c;
  return { snapshots: t, finalized: f, ready_for_ml: f >= 300 };
}

module.exports = { ensureTable, snapshotUpcoming, finalizeEnded, exportRows, stats };

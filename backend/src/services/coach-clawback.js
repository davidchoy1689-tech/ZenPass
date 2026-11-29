/**
 * coach-clawback.js — 取消／退款回沖（2026-11-29）
 *
 * 情境：教練收入已入錢包（完堂結算）之後， booking 先取消／退款
 *   → 平台已退錢畀學員，必須向教練收回，否則平台雙重損失。
 *
 * 規則：
 *  1) 逐席回沖：seat = booking.amount（無則課程價）× 佣金率（預設 0.8）
 *  2) no-show：私域 100%／公域 20%（同結算一致）
 *  3) 回沖上限 = 該 coach_earning 尚未回沖的淨額
 *  4) 錢包不足 → 扣到 0，餘額記入 coach_clawbacks（status='owed'），下次收入自動抵銷
 *  5) 全部寫 wallet_transactions(type='adjustment') + audit_log + blockchain
 *  6) 冪等：同一 booking 只回沖一次（source_id = booking id + type adjustment）
 */
const { v4: uuidv4 } = require("uuid");

function ensureTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_clawbacks (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      coach_earning_id TEXT,
      booking_id TEXT,
      amount_cents INTEGER NOT NULL,
      recovered_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'owed' CHECK(status IN ('owed','recovered','voided')),
      reason TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_clawback_booking ON coach_clawbacks(booking_id) WHERE booking_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_clawback_coach ON coach_clawbacks(coach_id, status);
  `);
}

function centsOf(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

/** 對某張 booking 回沖（已入帳才有效）；回 { reversed, shortfall } */
function clawbackForBooking(db, bookingId, reason, actorId) {
  ensureTables(db);
  const out = { reversed: 0, shortfall: 0, skipped: null };

  const b = db.prepare("SELECT * FROM bookings WHERE id = ?").get(bookingId);
  if (!b) return { ...out, skipped: "BOOKING_NOT_FOUND" };
  if (db.prepare("SELECT 1 FROM coach_clawbacks WHERE booking_id = ? AND status <> 'voided'").get(bookingId)) {
    return { ...out, skipped: "ALREADY_CLAWED_BACK" };
  }

  const sched = db
    .prepare(
      `SELECT s.id, s.class_id, COALESCE(s.coach_override_id, c.coach_id) AS coach_id, c.price_hkd
         FROM class_schedules s JOIN classes c ON c.id = s.class_id WHERE s.id = ?`,
    )
    .get(b.schedule_id);
  if (!sched) return { ...out, skipped: "SCHEDULE_NOT_FOUND" };

  const earning = db
    .prepare(
      `SELECT * FROM coach_earnings
        WHERE schedule_id = ? AND coach_id = ? AND COALESCE(earning_type,'primary') IN ('primary','class_teaching')
        ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 1`,
    )
    .get(sched.id, sched.coach_id);
  if (!earning) return { ...out, skipped: "NO_EARNING" };

  const hasTx = db
    .prepare("SELECT 1 FROM wallet_transactions WHERE coach_earning_id = ? AND type = 'class_income'")
    .get(earning.id);
  if (!hasTx) return { ...out, skipped: "NOT_YET_CREDITED" };

  // 逐席計算
  const seatCents = Number(b.amount) > 0 ? centsOf(b.amount) : centsOf(sched.price_hkd);
  const rateRow = db.prepare("SELECT value FROM platform_settings WHERE key='coach_commission_rate'").get();
  const pr = Number(rateRow && rateRow.value);
  const baseRate = Number.isFinite(pr) && pr > 0 && pr <= 1 ? pr : 0.8;
  const isNoShow = String(b.status) === "no_show";
  let aff = null;
  try {
    aff = db
      .prepare("SELECT origin_coach_id FROM student_coach_affiliations WHERE student_user_id = ? AND status='active'")
      .get(b.user_id);
  } catch (e) {}
  const isOwnNoShow = isNoShow && aff && String(aff.origin_coach_id) === String(sched.coach_id);
  const isPublicNoShow = isNoShow && !aff;
  const rate = isOwnNoShow ? 1 : isPublicNoShow ? 0.2 : baseRate;

  const remaining = Number(earning.net_amount_cents != null ? earning.net_amount_cents : centsOf(earning.net_amount)) || 0;
  let reverseCents = Math.min(Math.floor(seatCents * rate), remaining);
  if (reverseCents <= 0) return { ...out, skipped: "NOTHING_TO_REVERSE" };

  const result = db.transaction(() => {
    const balance = Number((db.prepare("SELECT wallet_balance FROM users WHERE id = ?").get(sched.coach_id) || {}).wallet_balance) || 0;
    const balanceCents = centsOf(balance);
    const recoveredCents = Math.min(balanceCents, reverseCents);
    const shortfallCents = reverseCents - recoveredCents;

    db.prepare("UPDATE users SET wallet_balance = ROUND(wallet_balance - ?, 2), pending_payout = MAX(0, ROUND(wallet_balance - ?, 2)), updated_at = datetime('now') WHERE id = ?")
      .run(recoveredCents / 100, recoveredCents / 100, sched.coach_id);

    db.prepare(
      `INSERT INTO wallet_transactions
        (id, user_id, type, amount, balance_before, balance_after, source_type, source_id, coach_earning_id, description, status)
       VALUES (?, ?, 'adjustment', ?, ?, ?, 'booking', ?, ?, ?, 'completed')`,
    ).run(
      uuidv4(),
      sched.coach_id,
      -(reverseCents / 100),
      balance,
      (balanceCents - recoveredCents) / 100,
      b.id,
      earning.id,
      `回沖：${b.id} 取消／退款（${reason || "refund"}）`,
    );

    // 更新收入紀錄
    const newNet = (remaining - reverseCents) / 100;
    db.prepare("UPDATE coach_earnings SET net_amount = ?, net_amount_cents = ?, status = CASE WHEN ? <= 0 THEN 'cancelled' ELSE status END, updated_at = datetime('now') WHERE id = ?")
      .run(newNet, remaining - reverseCents, remaining - reverseCents, earning.id);

    if (shortfallCents > 0) {
      db.prepare(
        `INSERT INTO coach_clawbacks (id, coach_id, coach_earning_id, booking_id, amount_cents, recovered_cents, status, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'owed', ?, datetime('now'))`,
      ).run(uuidv4(), sched.coach_id, earning.id, b.id, shortfallCents, recoveredCents, reason || "refund");
    } else {
      db.prepare(
        `INSERT INTO coach_clawbacks (id, coach_id, coach_earning_id, booking_id, amount_cents, recovered_cents, status, reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, 'recovered', ?, datetime('now'))`,
      ).run(uuidv4(), sched.coach_id, earning.id, b.id, reverseCents, recoveredCents, reason || "refund");
    }

    return {
      reversed: reverseCents / 100,
      shortfall: shortfallCents / 100,
      _ctx: { earningId: earning.id, coachId: sched.coach_id, rate },
    };
  });

  const r = result();

  // transaction 完成後才寫審計／區塊鏈（避免同一個寫鎖再開連線）
  try {
    require("./audit").audit({
      actionType: "coach.earning_clawback",
      entityType: "coach_earning",
      entityId: (r._ctx && r._ctx.earningId) || earning.id,
      userId: actorId || "system",
      newValues: { booking_id: b.id, reversed: r.reversed, shortfall: r.shortfall, rate },
      description: `取消／退款回沖 HK$${r.reversed}`,
    });
  } catch (e) {}
  try {
    require("./blockchain-audit").writeBlock({
      entityType: "coach_clawback",
      entityId: b.id,
      data: { coach_id: sched.coach_id, earning_id: earning.id, reversed: r.reversed, shortfall: r.shortfall },
    });
  } catch (e) {}

  return { reversed: r.reversed, shortfall: r.shortfall, skipped: null };
}

/** 下次入帳時先抵銷欠款（如有）；回傳實際入帳淨額（HKD） */
function applyOutstandingDebt(db, coachId, netAmountHkd, coachEarningId) {
  ensureTables(db);
  const owed = db
    .prepare("SELECT COALESCE(SUM(amount_cents - recovered_cents),0) v FROM coach_clawbacks WHERE coach_id = ? AND status='owed'")
    .get(coachId).v || 0;
  if (!owed) return { amount: netAmountHkd, offset: 0 };
  const netCents = centsOf(netAmountHkd);
  const offset = Math.min(owed, netCents);
  // 只記錄抵銷，實際扣款由呼叫方處理
  return { amount: (netCents - offset) / 100, offset: offset / 100 };
}

module.exports = { clawbackForBooking, applyOutstandingDebt, ensureTables };

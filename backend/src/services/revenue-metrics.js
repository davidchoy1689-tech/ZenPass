/**
 * revenue-metrics.js — 收入數字單一來源（2026-11-29）
 *
 * 背景問題：同一個「今日收入／本月收入」出現兩個數：
 *   - transactions 只記 Stripe／FPS／Credits 等平台收款（單次預約會另開 single_booking 交易）
 *   - 現場現金（walkin_cash）**唔會**產生 transactions，但 bookings.amount 有錢
 *   → 用 transactions 計會漏現金；用 bookings 計又會同 topup／membership 重複。
 *
 * 統一公式：
 *   班堂收入 = Σ bookings.amount（status confirmed/attended/no_show 且 payment_status='paid'）
 *   其他收入 = Σ transactions.amount（type IN credits_topup, membership, corporate，status completed）
 *   退款     = Σ transactions.amount（type='refund'，status completed）
 *   總收入   = 班堂 + 其他 − 退款
 *
 * 註：transactions.single_booking 係班堂收入嘅鏡像，**唔可以再加**，否則重複計算。
 */

const HK = "'+8 hours'";

function scalar(db, sql, args) {
  try {
    const row = db.prepare(sql).get(...(args || []));
    return row ? Number(row.v) || 0 : 0;
  } catch (e) {
    return 0;
  }
}

/** 指定日期條件（例：date('now','+8 hours') 或 '2026-11-29'） */
function revenueFor(db, dateCond) {
  const classRevenue = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM bookings
      WHERE status IN ('confirmed','attended','no_show')
        AND COALESCE(payment_status,'paid') IN ('paid')
        AND ${dateCond}`,
  );
  const otherRevenue = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM transactions
      WHERE status='completed' AND type IN ('credits_topup','membership','corporate')
        AND ${dateCond}`,
  );
  const refunds = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM transactions
      WHERE status='completed' AND type='refund'
        AND ${dateCond}`,
  );
  return {
    class_revenue: Math.round(classRevenue * 100) / 100,
    other_revenue: Math.round(otherRevenue * 100) / 100,
    refunds: Math.round(refunds * 100) / 100,
    total: Math.round((classRevenue + otherRevenue - refunds) * 100) / 100,
  };
}

function today(db) {
  return revenueFor(db, `date(created_at, ${HK}) = date('now', ${HK})`);
}

function month(db) {
  return revenueFor(
    db,
    `strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`,
  );
}

function forDate(db, isoDate) {
  return revenueFor(db, `date(created_at, ${HK}) = '${String(isoDate).replace(/'/g, "")}'`);
}

/** 數據同步檢查（唯讀） */
function dataSyncChecks(db) {
  const checks = [];
  const add = (id, label, bad, detail) => checks.push({ id, label, ok: !bad, count: bad, detail });

  // 1) 班堂實付 vs transactions.single_booking（本月）
  const bk = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM bookings
      WHERE status IN ('confirmed','attended','no_show')
        AND COALESCE(payment_status,'paid')='paid'
        AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`,
  );
  const tx = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM transactions
      WHERE status='completed' AND type='single_booking'
        AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`,
  );
  // 現金班堂唔會有 transaction → 只計非現金
  const cash = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM bookings
      WHERE status IN ('confirmed','attended','no_show')
        AND COALESCE(payment_method,'') IN ('walkin_cash')
        AND strftime('%Y-%m', created_at, ${HK}) = strftime('%Y-%m','now',${HK})`,
  );
  add("booking_tx", "班堂收入 vs 交易紀錄", Math.abs(bk - cash - tx) > 0.01,
    { bookings: bk, cash, transactions: tx, diff: Math.round((bk - cash - tx) * 100) / 100 });

  // 2) 錢包 class_income vs 已核准教練收入
  const wallet = scalar(
    db,
    `SELECT COALESCE(SUM(amount),0) v FROM wallet_transactions WHERE type='class_income'`,
  );
  const earnings = scalar(
    db,
    `SELECT COALESCE(SUM(net_amount),0) v FROM coach_earnings WHERE status IN ('approved','paid')`,
  );
  add("wallet_earnings", "教練錢包 vs 已核准收入", Math.abs(wallet - earnings) > 0.01,
    { wallet: Math.round(wallet * 100) / 100, approved_earnings: Math.round(earnings * 100) / 100, diff: Math.round((wallet - earnings) * 100) / 100 });

  // 3) 已入錢包但收入紀錄被取消（退款／取消未回沖）
  const credited_cancelled = scalar(
    db,
    `SELECT COUNT(*) v FROM coach_earnings ce
      WHERE ce.status='cancelled'
        AND EXISTS (SELECT 1 FROM wallet_transactions w WHERE w.coach_earning_id = ce.id AND w.type='class_income')`,
  );
  add("refund_clawback", "已入帳但收入已取消（需回沖）", credited_cancelled > 0, { count: credited_cancelled });

  // 4) 座位數：enrolled_count vs SUM(group_size)
  const seatMismatch = scalar(
    db,
    `SELECT COUNT(*) v FROM class_schedules s
      WHERE s.status <> 'cancelled'
        AND COALESCE(s.enrolled_count,0) <> COALESCE((SELECT SUM(COALESCE(b.group_size,1)) FROM bookings b
              WHERE b.schedule_id=s.id AND b.status IN ('confirmed','attended','no_show')),0)`,
  );
  add("seats", "班次座位數 vs 預約座位", seatMismatch > 0, { schedules: seatMismatch });

  // 5) 已付款預約但冇班次（孤兒）
  const orphans = scalar(
    db,
    `SELECT COUNT(*) v FROM bookings b
      WHERE b.status IN ('confirmed','attended','no_show')
        AND NOT EXISTS (SELECT 1 FROM class_schedules s WHERE s.id = b.schedule_id)`,
  );
  add("orphan", "已付款預約但班次不存在", orphans > 0, { count: orphans });

  return checks;
}

module.exports = { revenueFor, today, month, forDate, dataSyncChecks, HK };

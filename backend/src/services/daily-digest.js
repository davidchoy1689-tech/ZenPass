/**
 * 📊 每日營運摘要（Daily Ops Digest）
 * 2026-12-03 — 每日收工後一頁睇清：生意、風險、待辦
 * 唯讀：只 SELECT，唔會改任何資料
 */

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function runDailyDigest(db, opts = {}) {
  const day = String(opts.date || "").trim(); // YYYY-MM-DD（香港時間）
  const hasTable = (t) => {
    try {
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    } catch (e) {
      return false;
    }
  };
  const one = (sql, ...a) => {
    try {
      return db.prepare(sql).get(...a) || {};
    } catch (e) {
      return {};
    }
  };
  const all = (sql, ...a) => {
    try {
      return db.prepare(sql).all(...a) || [];
    } catch (e) {
      return [];
    }
  };

  const today = day || one("SELECT date('now','+8 hours') d").d;
  const tomorrow = one("SELECT date(?, '+1 day') d", today).d;

  // 生意
  const bookings = one(
    `SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt FROM bookings
      WHERE date(created_at,'+8 hours')=? AND payment_status='paid'`,
    today,
  );
  const byType = all(
    `SELECT payment_type, COUNT(*) n, COALESCE(SUM(amount),0) amt FROM bookings
      WHERE date(created_at,'+8 hours')=? AND payment_status='paid' GROUP BY payment_type`,
    today,
  ).map((x) => ({ ...x, amt: r2(x.amt) }));

  const revenue = all(
    `SELECT COALESCE(NULLIF(payment_method,''), payment_type, 'unknown') AS payment_method, COUNT(*) n, COALESCE(SUM(amount),0) amt FROM bookings
      WHERE date(created_at,'+8 hours')=? AND payment_status='paid' GROUP BY payment_method`,
    today,
  ).map((x) => ({ ...x, amt: r2(x.amt) }));

  // 今日班次
  const sessions = one(
    `SELECT COUNT(*) n,
            COALESCE(SUM(enrolled_count),0) enrolled,
            COALESCE(SUM(max_participants),0) capacity
       FROM class_schedules
      WHERE date(start_time,'+8 hours')=? AND COALESCE(status,'')!='cancelled'`,
    today,
  );
  const fill = Number(sessions.capacity) > 0 ? Math.round((Number(sessions.enrolled) / Number(sessions.capacity)) * 100) : 0;

  // 出席 / 缺席
  const attended = one(
    `SELECT COUNT(*) n FROM bookings WHERE status='attended' AND date(COALESCE(checked_in_at,created_at),'+8 hours')=?`,
    today,
  );
  const noShow = one(
    `SELECT COUNT(*) n FROM bookings WHERE status='no_show' AND date(created_at,'+8 hours')=?`,
    today,
  );

  // 風險 / 待辦
  const pendingPay = one(
    `SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt FROM bookings WHERE payment_status IN ('pending_payment','pending')`,
  );
  const toReview = one(
    `SELECT COUNT(*) n FROM bookings
      WHERE payment_status IN ('pending_payment','pending')
        AND (COALESCE(fps_reference,'')!='' OR COALESCE(payme_reference,'')!='' OR COALESCE(receipt_image,'')!='')`,
  );
  const refunds = one(
    `SELECT COUNT(*) n, COALESCE(SUM(amount),0) amt FROM bookings WHERE refund_status IN ('requested','processing')`,
  );
  const cancelled = one(
    `SELECT COUNT(*) n FROM bookings WHERE status='cancelled' AND date(created_at,'+8 hours')=?`,
    today,
  );
  const payout = one(
    `SELECT COUNT(*) n, COALESCE(SUM(net_amount),0) amt FROM coach_earnings
      WHERE payout_id IS NULL AND COALESCE(status,'') NOT IN ('void','cancelled')`,
  );

  // 低成團（未來 3 日）
  const lowEnroll = hasTable("classes")
    ? all(
        `SELECT s.id, s.start_time, c.title, COALESCE(s.enrolled_count,0) enrolled,
                COALESCE(c.min_participants,1) min_p
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
          WHERE s.start_time>=datetime(?, '-8 hours') AND s.start_time<datetime(?, '+3 day', '-8 hours')
            AND COALESCE(s.status,'')!='cancelled'
            AND COALESCE(s.enrolled_count,0) < COALESCE(c.min_participants,1)
          ORDER BY s.start_time LIMIT 8`,
        today,
        today,
      )
    : [];

  // 對數例外
  let ex = { block: 0, advisory: 0 };
  try {
    const { runAuditReconcile } = require("./audit-reconcile");
    const rec = runAuditReconcile(db);
    ex = { block: (rec.summary || {}).block || 0, advisory: (rec.summary || {}).advisory || 0 };
  } catch (e) {
    /* 忽略 */
  }

  const alerts = [];
  if (Number(toReview.n) > 0) alerts.push({ level: "warn", text: `${toReview.n} 筆付款待核實（FPS／PayMe）` });
  if (Number(refunds.n) > 0) alerts.push({ level: "warn", text: `${refunds.n} 筆退款待處理（HK$${r2(refunds.amt)}）` });
  if (Number(pendingPay.n) > 0) alerts.push({ level: "info", text: `${pendingPay.n} 筆未付款預約（HK$${r2(pendingPay.amt)}）` });
  if (lowEnroll.length) alerts.push({ level: "warn", text: `${lowEnroll.length} 班未來 3 日未夠人成團` });
  if (Number(ex.block) > 0) alerts.push({ level: "bad", text: `對數有 ${ex.block} 項阻斷` });
  if (Number(payout.n) > 0) alerts.push({ level: "info", text: `待出糧：${payout.n} 筆 HK$${r2(payout.amt)}` });
  if (!alerts.length) alerts.push({ level: "ok", text: "冇特別事項，一切正常" });

  return {
    date: today,
    generated_at: new Date().toISOString(),
    business: {
      bookings: Number(bookings.n || 0),
      booked_amount: r2(bookings.amt),
      by_payment_type: byType,
      revenue_by_method: revenue,
    },
    attendance: { attended: Number(attended.n || 0), no_show: Number(noShow.n || 0), cancelled_today: Number(cancelled.n || 0) },
    sessions: {
      count: Number(sessions.n || 0),
      enrolled: Number(sessions.enrolled || 0),
      capacity: Number(sessions.capacity || 0),
      fill_rate: fill,
    },
    todo: {
      pending_payment: { count: Number(pendingPay.n || 0), amount: r2(pendingPay.amt) },
      payment_review: Number(toReview.n || 0),
      refunds: { count: Number(refunds.n || 0), amount: r2(refunds.amt) },
      coach_payout: { count: Number(payout.n || 0), amount: r2(payout.amt) },
    },
    low_enrollment: lowEnroll,
    exceptions: ex,
    alerts,
  };
}

module.exports = { runDailyDigest };

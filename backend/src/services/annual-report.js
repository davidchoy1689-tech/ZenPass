/**
 * 📑 年度審計報告（Annual Audit Report）
 * 2026-12-03 — 一鍵產生「管理層帳目」給會計師做年度審計
 *
 * 設計原則：
 * 1. 唯讀：只 SELECT，唔會寫任何表
 * 2. 每個區塊獨立 try/catch：舊 DB／缺表唔會令整份報告失敗
 * 3. 金額一律 HKD、四捨五入到仙（2 位）
 * 4. 明確標示「未經審計」同編製基礎，避免被誤當法定財務報表
 */

const COMPANY = {
  name_zh: "香港康樂及體育有限公司",
  name_en: "Hong Kong Leisure and Fitness Company Limited",
  platform: "ZenPass 禪流",
};

const ACCOUNT_NAMES = {
  "1000": "現金（平台銀行）",
  "1100": "Stripe 待結算",
  "1200": "點數收入（Credits 已消耗）",
  "1300": "應收帳款（商戶）",
  "2000": "應付帳款（商戶）",
  "2001": "教練應付",
  "2002": "場地應付",
  "3000": "平台收入",
  "3100": "佣金收入",
  "4000": "商戶／教練出糧",
  "5000": "退款",
  "6000": "營運開支",
};

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function hkRange(year) {
  const y = Number(year);
  const start = new Date(`${y}-01-01T00:00:00+08:00`);
  const end = new Date(`${y + 1}-01-01T00:00:00+08:00`);
  const fmt = (d) => d.toISOString().slice(0, 19).replace("T", " ");
  return { start: fmt(start), end: fmt(end), label: `${y}-01-01 至 ${y}-12-31（香港時間）` };
}

function runAnnualReport(db, opts = {}) {
  const year = Number(opts.year) || new Date().getFullYear();
  const range = hkRange(year);
  const hasTable = (t) => {
    try {
      return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t);
    } catch (e) {
      return false;
    }
  };
  const one = (sql, ...args) => {
    try {
      return db.prepare(sql).get(...args) || {};
    } catch (e) {
      return {};
    }
  };
  const all = (sql, ...args) => {
    try {
      return db.prepare(sql).all(...args) || [];
    } catch (e) {
      return [];
    }
  };

  // ── 1. 科目餘額（本期 + 累計）────────────────────────
  const trial = all(
    `SELECT account_code,
            COALESCE(SUM(CASE WHEN created_at>=? AND created_at<? THEN debit ELSE 0 END),0) AS p_debit,
            COALESCE(SUM(CASE WHEN created_at>=? AND created_at<? THEN credit ELSE 0 END),0) AS p_credit,
            COALESCE(SUM(debit),0) AS c_debit,
            COALESCE(SUM(credit),0) AS c_credit
       FROM ledger
      GROUP BY account_code
      ORDER BY account_code`,
    range.start,
    range.end,
    range.start,
    range.end,
  ).map((r) => ({
    code: r.account_code,
    name: ACCOUNT_NAMES[r.account_code] || (one(`SELECT account_name n FROM ledger WHERE account_code=? LIMIT 1`, r.account_code).n || ""),
    period_debit: r2(r.p_debit),
    period_credit: r2(r.p_credit),
    period_balance: r2(r.p_debit - r.p_credit),
    closing_debit: r2(r.c_debit),
    closing_credit: r2(r.c_credit),
    closing_balance: r2(r.c_debit - r.c_credit),
  }));

  const sumBy = (fn) => r2(trial.reduce((s, a) => s + (Number(fn(a)) || 0), 0));
  const tb = {
    rows: trial,
    period_debit_total: sumBy((a) => a.period_debit),
    period_credit_total: sumBy((a) => a.period_credit),
    closing_debit_total: sumBy((a) => a.closing_debit),
    closing_credit_total: sumBy((a) => a.closing_credit),
  };
  tb.balanced_period = Math.abs(tb.period_debit_total - tb.period_credit_total) < 0.01;
  tb.balanced_closing = Math.abs(tb.closing_debit_total - tb.closing_credit_total) < 0.01;

  const acc = (code) => trial.find((a) => a.code === code) || { period_debit: 0, period_credit: 0, period_balance: 0, closing_balance: 0 };

  // ── 2. 損益表（本期）────────────────────────────────
  // 收入總額 = 已消耗點數 + 直接收款（現金／Stripe）
  const revenue_points = acc("1200").period_debit;
  const revenue_cash = r2(acc("1100").period_debit + acc("1000").period_debit);
  const platform_revenue = r2(acc("3000").period_credit - acc("3000").period_debit + acc("3100").period_credit - acc("3100").period_debit);
  const coach_cost = r2(acc("2001").period_credit - acc("2001").period_debit);
  const venue_cost = r2(acc("2002").period_credit - acc("2002").period_debit);
  const refunds = r2(acc("5000").period_debit - acc("5000").period_credit);
  const opex = r2(acc("6000").period_debit - acc("6000").period_credit);

  // 平台屬「代理人（agent）」：只確認佣金收入；GMV 及教練／場地分成屬代收代付，不作收入／費用
  const pnl = {
    gmv: r2(revenue_points + revenue_cash),
    revenue_points,
    revenue_cash,
    commission_revenue: platform_revenue,
    platform_revenue,
    pass_through: { coach: coach_cost, venue: venue_cost, total: r2(coach_cost + venue_cost) },
    refunds,
    opex,
    net_result: r2(platform_revenue - opex - refunds),
    note:
      "平台以代理人身分營運：收入只確認平台佣金（ledger 3000/3100）。交易總額（GMV）、教練及場地分成屬代收代付，於附註披露，不計入收入或成本。",
  };

  // ── 2b. 上年度比較 ──────────────────────────────────
  const priorRange = hkRange(year - 1);
  const priorAgg = all(
    `SELECT account_code, COALESCE(SUM(debit),0) d, COALESCE(SUM(credit),0) c
       FROM ledger WHERE created_at>=? AND created_at<? GROUP BY account_code`,
    priorRange.start,
    priorRange.end,
  );
  const pa = (code) => priorAgg.find((x) => x.account_code === code) || { d: 0, c: 0 };
  const prior_pnl = {
    year: year - 1,
    gmv: r2(pa("1200").d + pa("1100").d + pa("1000").d),
    commission_revenue: r2(pa("3000").c - pa("3000").d + pa("3100").c - pa("3100").d),
    pass_through: {
      coach: r2(pa("2001").c - pa("2001").d),
      venue: r2(pa("2002").c - pa("2002").d),
    },
  };
  prior_pnl.pass_through.total = r2(prior_pnl.pass_through.coach + prior_pnl.pass_through.venue);

  // ── 3. 資產負債（期末累計）──────────────────────────
  const cash_accounts = trial.filter((a) => ["1000", "1100", "1200", "1300"].includes(a.code));
  const liab_accounts = trial.filter((a) => ["2000", "2001", "2002"].includes(a.code));

  const creditsRow = hasTable("users") ? one(`SELECT COALESCE(SUM(credits),0) c FROM users`) : {};
  const realCreditsRow = hasTable("users")
    ? one(
        `SELECT COALESCE(SUM(credits),0) c FROM users
          WHERE email NOT LIKE '%@zenpass.hk' AND email NOT LIKE '%prodtest%'
            AND email NOT LIKE '%zenpass.test%' AND email NOT LIKE '%@guest.%' AND email NOT LIKE '%sandbox.%'`,
      )
    : {};
  const credits_total = Number(creditsRow.c || 0);
  const credits_real = Number(realCreditsRow.c || 0);

  const passRow = hasTable("user_passes")
    ? one(`SELECT COUNT(*) n, COALESCE(SUM(remaining_credits),0) r, COALESCE(SUM(price_paid),0) p FROM user_passes WHERE status='active'`)
    : {};

  const cashOnly = trial.filter((a) => ["1000", "1100", "1300"].includes(a.code));
  const assetsTotal = r2(cashOnly.reduce((s2, a) => s2 + a.closing_balance, 0));
  const liabTotalBook = r2(liab_accounts.reduce((s2, a) => s2 + -a.closing_balance, 0));
  const equityRecorded = r2(
    -acc("3000").closing_balance - acc("3100").closing_balance - acc("6000").closing_balance - acc("5000").closing_balance,
  );
  const deferredAll = r2(credits_total * 10);
  const deferredReal = r2(credits_real * 10);

  const balance = {
    assets: {
      rows: cashOnly.map((a) => ({ code: a.code, name: a.name, amount: a.closing_balance })),
      total: assetsTotal,
      clearing_1200: r2(acc("1200").closing_balance),
    },
    liabilities: {
      rows: liab_accounts.map((a) => ({ code: a.code, name: a.name, amount: r2(-a.closing_balance) })),
      total: r2(liab_accounts.reduce((s, a) => s + -a.closing_balance, 0)),
      credits_unused: credits_total,
      credits_unused_value: r2(credits_total * 10),
      credits_real: credits_real,
      credits_real_value: r2(credits_real * 10),
      passes_active: Number(passRow.n || 0),
      passes_remaining: Number(passRow.r || 0),
      passes_paid: r2(passRow.p || 0),
    },
    equity: equityRecorded,
    equity_recorded: equityRecorded,
    equity_proforma: r2(assetsTotal - liabTotalBook - deferredReal),
    proforma: {
      assets: assetsTotal,
      liabilities_book: liabTotalBook,
      deferred_credits: deferredReal,
      deferred_credits_all: deferredAll,
      equity: r2(assetsTotal - liabTotalBook - deferredReal),
    },
    note:
      "帳面權益 = 累計佣金收入 − 開支。調整後權益把未用 Credits（非測試帳戶）視為預收負債一併扣除。1200 為點數結算科目，借方餘額代表已消耗點數，不作資產。",
  };

  // ── 4. 現金流摘要 ───────────────────────────────────
  const opening_cash = r2(
    (one(
      `SELECT COALESCE(SUM(debit-credit),0) b FROM ledger
        WHERE created_at < ? AND account_code IN ('1000','1100')`,
      range.start,
    ).b || 0),
  );
  const inflow = r2(
    one(
      `SELECT COALESCE(SUM(debit),0) v FROM ledger
        WHERE created_at>=? AND created_at<? AND account_code IN ('1000','1100')`,
      range.start,
      range.end,
    ).v || 0,
  );
  const outflow = r2(
    one(
      `SELECT COALESCE(SUM(debit),0) v FROM ledger
        WHERE created_at>=? AND created_at<? AND account_code IN ('4000','5000')`,
      range.start,
      range.end,
    ).v || 0,
  );
  const cashflow = { opening: opening_cash, inflow, outflow, closing: r2(opening_cash + inflow - outflow) };

  // ── 5. 月別收入 ─────────────────────────────────────
  const monthly = all(
    `SELECT strftime('%Y-%m', datetime(created_at,'+8 hours')) ym,
            COALESCE(SUM(CASE WHEN account_code='1200' THEN debit ELSE 0 END),0) points,
            COALESCE(SUM(CASE WHEN account_code IN ('1000','1100') THEN debit ELSE 0 END),0) cash
       FROM ledger WHERE created_at>=? AND created_at<? GROUP BY ym ORDER BY ym`,
    range.start,
    range.end,
  ).map((r) => ({ month: r.ym, points: r2(r.points), cash: r2(r.cash), total: r2(r.points + r.cash) }));

  // ── 6. 營運明細（審計憑證索引）──────────────────────
  const schedules = {
    bookings: hasTable("bookings")
      ? all(
          `SELECT payment_status, status, COUNT(*) n, COALESCE(SUM(amount),0) amt
             FROM bookings WHERE created_at>=? AND created_at<?
            GROUP BY payment_status, status ORDER BY payment_status, status`,
          range.start,
          range.end,
        ).map((r) => ({ ...r, amt: r2(r.amt) }))
      : [],
    topups: hasTable("credit_topup_orders")
      ? all(
          `SELECT status, COUNT(*) n, COALESCE(SUM(amount_hkd),0) amt, COALESCE(SUM(credits),0) credits
             FROM credit_topup_orders WHERE created_at>=? AND created_at<?
            GROUP BY status`,
          range.start,
          range.end,
        ).map((r) => ({ ...r, amt: r2(r.amt) }))
      : [],
    coach_earnings: hasTable("coach_earnings")
      ? all(
          `SELECT status, COUNT(*) n, COALESCE(SUM(gross_amount),0) gross, COALESCE(SUM(net_amount),0) net
             FROM coach_earnings WHERE created_at>=? AND created_at<?
            GROUP BY status`,
          range.start,
          range.end,
        ).map((r) => ({ ...r, gross: r2(r.gross), net: r2(r.net) }))
      : [],
    payouts: hasTable("coach_payouts")
      ? all(
          `SELECT status, COUNT(*) n, COALESCE(SUM(amount),0) amt
             FROM coach_payouts WHERE created_at>=? AND created_at<?
            GROUP BY status`,
          range.start,
          range.end,
        ).map((r) => ({ ...r, amt: r2(r.amt) }))
      : [],
    refunds: hasTable("bookings")
      ? all(
          `SELECT refund_status, COUNT(*) n, COALESCE(SUM(amount),0) amt
             FROM bookings
            WHERE refund_status IS NOT NULL AND refund_status!='' AND created_at>=? AND created_at<?
            GROUP BY refund_status`,
          range.start,
          range.end,
        ).map((r) => ({ ...r, amt: r2(r.amt) }))
      : [],
  };

  // ── 7. 完整性檢查 ───────────────────────────────────
  const counts = {};
  for (const t of ["bookings", "ledger", "coach_earnings", "coach_payouts", "users", "credit_transactions", "audit_log"]) {
    counts[t] = hasTable(t) ? Number((one(`SELECT COUNT(*) c FROM ${t}`).c || 0)) : null;
  }
  const integrity = {
    ledger_balanced: tb.balanced_closing && tb.balanced_period,
    debit_total: tb.closing_debit_total,
    credit_total: tb.closing_credit_total,
    diff: r2(tb.closing_debit_total - tb.closing_credit_total),
    counts,
  };

  // ── 8. 對數例外（重用 audit-reconcile）──────────────
  let exceptions = { block: 0, advisory: 0, info: 0, items: [] };
  try {
    const { runAuditReconcile } = require("./audit-reconcile");
    const rec = runAuditReconcile(db);
    const s = rec.summary || {};
    exceptions = {
      block: s.block || 0,
      advisory: s.advisory || 0,
      info: s.info || 0,
      items: (rec.findings || []).filter((f) => f.severity !== "info").slice(0, 30),
    };
  } catch (e) {
    exceptions.error = e.message;
  }

  return {
    company: COMPANY,
    period: { year, label: range.label, start_utc: range.start, end_utc: range.end },
    basis:
      "編製基礎：權責發生制（Accrual basis），以平台 double-entry ledger 為單一來源；Credits 未用結餘按備忘方式披露。本報告為管理層帳目（management accounts），未經審計。",
    currency: "HKD",
    prepared_at: new Date().toISOString(),
    trial_balance: tb,
    pnl,
    prior_pnl,
    balance,
    cashflow,
    monthly,
    schedules,
    integrity,
    exceptions,
  };
}

module.exports = { runAnnualReport, COMPANY, ACCOUNT_NAMES, hkRange };

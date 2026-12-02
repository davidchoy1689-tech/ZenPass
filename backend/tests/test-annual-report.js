/**
 * 📑 年度審計報告 tests — 2026-12-03
 * 覆蓋：期間過濾、借貸平衡、損益、負債備忘、現金流、月別、CSV、權限、前端接線
 */
process.env.JWT_SECRET = "annual-report-secret-key-0123456789abcdef";
const path = require("path");
const os = require("os");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-annualrep-" + Date.now() + ".db");

require("../src/config/init-db")();
require("../src/config/update-db")();
const { getDb } = require("../src/services/database");
const db = getDb();
const { runAnnualReport } = require("../src/services/annual-report");

let pass = 0;
let bad = 0;
const ok = (c, m, x) => {
  if (c) {
    pass++;
    console.log("  ✅ " + m);
  } else {
    bad++;
    console.log("  ❌ " + m, x == null ? "" : String(x).slice(0, 160));
  }
};

// ── 播種：2025（上年度）＋2026（本年度）ledger ──
const insL = db.prepare(
  `INSERT INTO ledger (id, booking_id, user_id, reference, debit, credit, account_code, account_name,
     transaction_type, payment_method, description, created_at, debit_cents, credit_cents)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
);
const L = (id, code, name, dr, cr, at) =>
  insL.run(id, "bk-" + id, "u1", "GL-" + id, dr, cr, code, name, "payment", "credits", "test", at, Math.round(dr * 100), Math.round(cr * 100));

// 2025 舊數（應只出現在累計，不影響本期）
L("l25a", "1200", "點數收入", 100, 0, "2025-06-01 04:00:00");
L("l25b", "2001", "教練應付", 0, 80, "2025-06-01 04:00:00");
L("l25c", "3000", "平台收入", 0, 20, "2025-06-01 04:00:00");

// 2026 本期：兩筆點數消耗 + 一筆 Stripe 收款
L("l26a", "1200", "點數收入", 150, 0, "2026-01-10 04:00:00");
L("l26b", "2001", "教練應付", 0, 120, "2026-01-10 04:00:00");
L("l26d", "3000", "平台收入", 0, 30, "2026-01-10 04:00:00");
L("l26c", "1100", "Stripe 待結算", 140, 0, "2026-03-05 04:00:00");
L("l26e", "2002", "場地應付", 0, 105, "2026-03-05 04:00:00");
L("l26f", "3000", "平台收入", 0, 35, "2026-03-05 04:00:00");

// 用戶 credits（真客 vs 員工）
db.prepare("INSERT INTO users (id,name,email,role,credits) VALUES ('u-real','真客','real@example.com','user',25)").run();
db.prepare("INSERT INTO users (id,name,email,role,credits) VALUES ('u-staff','員工','staff@zenpass.hk','admin',100)").run();

// 明細表
try {
  db.prepare(
    "INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at) VALUES ('ab1','u-real','s1','c1','credits','paid',150,'attended','2026-01-10 04:00:00')",
  ).run();
} catch (e) {
  /* 精簡 schema 可能缺欄，跳過 */
}

(async () => {
  console.log("🧪 1. 期間過濾");
  const r = runAnnualReport(db, { year: 2026 });
  ok(r.period.year === 2026, "年份正確");
  ok(/2026-01-01/.test(r.period.label), "期間標籤含 2026");
  ok(r.trial_balance.period_debit_total === 290, "本期借方 = 290（150+140）", r.trial_balance.period_debit_total);
  ok(r.trial_balance.closing_debit_total === 390, "累計借方 = 390（含 2025 的 100）", r.trial_balance.closing_debit_total);

  console.log("\n🧪 2. 借貸平衡");
  ok(r.trial_balance.balanced_period === true, "本期借貸平衡");
  ok(r.trial_balance.balanced_closing === true, "累計借貸平衡");
  ok(r.integrity.ledger_balanced === true, "完整性：ledger balanced");
  ok(r.integrity.diff === 0, "差額 = 0");

  console.log("\n🧪 3. 損益");
  ok(r.pnl.revenue_points === 150, "點數收入 150", r.pnl.revenue_points);
  ok(r.pnl.revenue_cash === 140, "現金收入 140", r.pnl.revenue_cash);
  ok(r.pnl.gmv === 290, "GMV 290（備註用）", r.pnl.gmv);
  ok(r.pnl.platform_revenue === 65, "平台收入 65（30+35）", r.pnl.platform_revenue);
  ok(r.pnl.pass_through.coach === 120, "教練代收代付 120");
  ok(r.pnl.pass_through.venue === 105, "場地代收代付 105");
  ok(r.pnl.pass_through.total === 225, "代收代付合計 225");
  ok(r.pnl.net_result === 65, "本期結果 = 佣金 65", r.pnl.net_result);
  ok(r.pnl.commission_revenue === 65, "佣金收入 65");

  console.log("\n🧪 4. 負債備忘（Credits）");
  ok(r.balance.liabilities.credits_unused === 125, "未用 Credits 總數 125", r.balance.liabilities.credits_unused);
  ok(r.balance.liabilities.credits_real === 25, "非測試帳戶 25 cr", r.balance.liabilities.credits_real);
  ok(r.balance.liabilities.credits_real_value === 250, "真客負債 HK$250");
  ok(r.balance.assets.clearing_1200 === 250, "1200 結算科目另列（不作資產）", r.balance.assets.clearing_1200);
  ok(r.balance.equity_recorded === 85, "帳面權益 85（含上年 20）", r.balance.equity_recorded);
  ok(r.balance.proforma && r.balance.proforma.deferred_credits === 250, "調整後：預收 Credits 250");
  ok(r.balance.equity_proforma === 140 - 305 - 250, "調整後權益 = 資產−負債−預收", r.balance.equity_proforma);
  ok(r.prior_pnl && r.prior_pnl.year === 2025, "有上年度比較");
  ok(r.prior_pnl && r.prior_pnl.commission_revenue === 20, "上年佣金 20", r.prior_pnl && r.prior_pnl.commission_revenue);

  console.log("\n🧪 5. 現金流 + 月別");
  ok(r.cashflow.inflow === 140, "本期流入 140", r.cashflow.inflow);
  ok(r.cashflow.closing === 140, "期末現金 140", r.cashflow.closing);
  ok(r.monthly.length === 2, "兩個月有數", r.monthly.length);
  ok(r.monthly[0].month === "2026-01" && r.monthly[0].total === 150, "2026-01 = 150");
  ok(r.monthly[1].month === "2026-03" && r.monthly[1].total === 140, "2026-03 = 140");

  console.log("\n🧪 6. 附註／聲明");
  ok(/權責發生制/.test(r.basis), "有編製基礎");
  ok(/未經審計/.test(r.basis), "標明未經審計");
  ok(r.company.name_zh.includes("香港康樂"), "公司名正確");

  console.log("\n🧪 7. HTTP 路由 + CSV");
  const authPath = require.resolve("../src/middleware/auth");
  const real = Object.assign({}, require(authPath));
  require.cache[authPath] = {
    id: authPath,
    filename: authPath,
    loaded: true,
    exports: Object.assign({}, real, {
      authenticateToken: (req, _r, next) => {
        req.user = { id: "adm", role: "super_admin" };
        next();
      },
      requirePermission: () => (_q, _r, next) => next(),
      requireAdmin: (_q, _r, next) => next(),
    }),
  };
  const express = require(path.join(__dirname, "..", "node_modules", "express"));
  const app = express();
  app.use(express.json());
  app.use("/api/admin", require("../src/routes/admin"));
  const server = app.listen(0);
  const port = server.address().port;
  const get = (u) => fetch(`http://127.0.0.1:${port}${u}`).then(async (x) => ({ status: x.status, body: await x.json().catch(() => ({})) }));

  let h = await get("/api/admin/annual-report?year=2026");
  ok(h.status === 200 && h.body.success, "GET annual-report 200");
  ok(h.body.report && h.body.report.period.year === 2026, "回傳 2026 報告");
  h = await get("/api/admin/annual-report?year=1999");
  ok(h.status === 400, "年份過舊 → 400");

  const raw = await fetch(`http://127.0.0.1:${port}/api/admin/annual-report.csv?year=2026`);
  const buf = Buffer.from(await raw.arrayBuffer());
  const text = buf.toString("utf8");
  ok(/text\/csv/.test(raw.headers.get("content-type") || ""), "CSV Content-Type");
  ok(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, "CSV 有 BOM");
  ok(text.includes("科目編號") && text.includes("3000"), "CSV 有科目");
  ok(text.includes("合計"), "CSV 有合計行");

  console.log("\n🧪 8. 前端接線");
  const fe = path.join(__dirname, "../../frontend-v2");
  const page = fs.readFileSync(path.join(fe, "admin-audit-report.html"), "utf8");
  ok(page.includes("@page{size:A4"), "A4 列印版面");
  ok(page.includes("window.print()"), "列印／存 PDF");
  ok(page.includes("未經審計"), "封面標明未經審計");
  ok(page.includes("/annual-report?year="), "接 API");
  ok(page.includes("annual-report.csv"), "CSV 匯出");
  ok(page.includes("編製人") && page.includes("覆核人") && page.includes("董事簽署"), "簽署欄");
  ok(page.includes("代理人") && page.includes("代收代付"), "佣金收入／代收代付披露");
  ok(page.includes("調整後") && page.includes("proforma"), "帳面 vs 調整後");
  ok(page.includes("目錄") && page.includes("pfoot"), "目錄＋頁碼");
  ok(page.includes("trial_balance") && page.includes("pnl"), "有科目餘額同損益");
  const adm = fs.readFileSync(path.join(fe, "admin.html"), "utf8");
  ok(adm.includes("admin-audit-report.html"), "後台有入口");

  console.log("\n🧪 9. 權限");
  const adminSrc = fs.readFileSync(path.join(__dirname, "../src/routes/admin.js"), "utf8");
  ok(/router\.get\(\s*"\/annual-report",\s*authenticateToken,\s*requirePermission\("finance\.view"\)/.test(adminSrc), "年報需 finance.view");
  ok(/router\.get\(\s*"\/annual-report\.csv",\s*authenticateToken,\s*requirePermission\("finance\.view"\)/.test(adminSrc), "CSV 需 finance.view");

  console.log("\n──────────────────────────────");
  console.log((bad ? "❌" : "🎉") + ` 年度審計報告：${pass} 通過，${bad} 失敗`);
  server.close();
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error("測試崩潰:", e);
  process.exit(1);
});

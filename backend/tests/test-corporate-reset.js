#!/usr/bin/env node
/**
 * test-corporate-reset.js — 企業 Credits 每月重置（2026-12-01）
 *
 * 覆蓋：
 *  1) calcNextReset：monthly 用香港時間 1 號 00:00（UTC 前一日 16:00）
 *  2) 到期前 1 秒唔 reset
 *  3) 到期一刻（HK 00:00）即 reset，不再延遲 8 小時
 *  4) 重設 credit_used、員工 monthly_credit_used、寫 audit（unused 正確）
 *  5) 重複呼叫只 reset 一次（idempotent）
 *  6) inactive 公司唔會被 reset
 *  7) unused 唔會出現負數
 *  8) weekly 週期計算
 */
const os = require("os");
const path = require("path");

process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-corp-reset-" + Date.now() + ".db");
process.env.JWT_SECRET = "test-secret-" + "x".repeat(40);

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x)));

const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");
initDatabase();
try {
  updateDatabase();
} catch (e) {
  console.warn("[test] update-db:", e.message);
}

const { getDb } = require("../src/services/database");
const { processCorporateResets, calcNextReset } = require("../src/services/corporate-reset");
const db = getDb();

db.prepare(
  "INSERT INTO users (id,email,name,role) VALUES ('u-emp','emp@test.hk','員工甲','user')",
).run();

const insertCompany = (id, opts = {}) =>
  db
    .prepare(
      `INSERT INTO corporate_companies
         (id,name,contact_name,contact_email,contact_phone,credit_pool,credit_used,
          billing_cycle,status,monthly_allocation,next_reset_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      opts.name || "測試企業",
      "陳經理",
      "hr@test.hk",
      "90000000",
      opts.pool == null ? 1000 : opts.pool,
      opts.used == null ? 400 : opts.used,
      opts.cycle || "monthly",
      opts.status || "active",
      opts.allocation == null ? 1000 : opts.allocation,
      opts.next == null ? "2026-11-30T16:00:00.000Z" : opts.next,
    );

console.log("\n🧪 1. calcNextReset 時區");
{
  const next = calcNextReset("monthly", new Date("2026-11-15T04:00:00Z"));
  ok(next === "2026-11-30T16:00:00.000Z", "11 月 → 12/1 00:00 HKT（11/30 16:00Z）", next);

  const weekly = calcNextReset("weekly", new Date("2026-11-15T04:00:00Z"));
  ok(weekly === "2026-11-22T04:00:00.000Z", "weekly = +7 日", weekly);

  const q = calcNextReset("quarterly", new Date("2026-11-15T04:00:00Z"));
  ok(q === "2026-12-31T16:00:00.000Z", "quarterly → 下一季首日 00:00 HKT", q);

  const y = calcNextReset("yearly", new Date("2026-11-15T04:00:00Z"));
  ok(y === "2026-12-31T16:00:00.000Z", "yearly → 2027/1/1 00:00 HKT", y);
}

insertCompany("co-1");
insertCompany("co-2", { name: "未到期公司", next: "2026-12-31T16:00:00.000Z" });
insertCompany("co-3", { name: "停用公司", status: "inactive" });
insertCompany("co-4", { name: "負數測試", pool: 100, used: 250 });
db.prepare(
  "INSERT INTO corporate_members (id,company_id,user_id,status,monthly_credit_limit,monthly_credit_used,monthly_reset_at) VALUES ('m-1','co-1','u-emp','active',100,40,'2026-11')",
).run();

console.log("\n🧪 2. 到期前 1 秒：唔應該 reset");
{
  const before = new Date("2026-11-30T15:59:59Z");
  const n = processCorporateResets({ now: before });
  ok(n === 0, "before 00:00 HKT → 0 間 reset", n);
  const co = db.prepare("SELECT credit_used FROM corporate_companies WHERE id='co-1'").get();
  ok(Number(co.credit_used) === 400, "credit_used 保持 400", co.credit_used);
}

console.log("\n🧪 3. 到期一刻（HK 00:00）：即時 reset");
{
  const at = new Date("2026-11-30T16:00:00Z");
  const n = processCorporateResets({ now: at });
  ok(n === 2, "co-1、co-4 到期 reset；co-2 未到期、co-3 inactive", n);

  const co = db.prepare("SELECT credit_used,next_reset_at,last_reset_at FROM corporate_companies WHERE id='co-1'").get();
  ok(Number(co.credit_used) === 0, "credit_used = 0", co.credit_used);
  ok(co.next_reset_at === "2026-12-31T16:00:00.000Z", "next_reset_at = 12/31 16:00Z", co.next_reset_at);
  ok(!!co.last_reset_at, "last_reset_at 已寫入");

  const mem = db.prepare("SELECT monthly_credit_used,monthly_reset_at FROM corporate_members WHERE id='m-1'").get();
  ok(Number(mem.monthly_credit_used) === 0, "員工 monthly_credit_used = 0", mem.monthly_credit_used);
  ok(mem.monthly_reset_at === "2026-12", "員工 monthly_reset_at = 2026-12", mem.monthly_reset_at);

  const audit = db.prepare("SELECT * FROM audit_log WHERE action_type='corporate.reset' AND entity_id='co-1'").all();
  ok(audit.length === 1, "寫入 1 條 audit", audit.length);
  if (audit[0]) {
    const nv = JSON.parse(audit[0].new_values || "{}");
    ok(nv.unused_credits_expired === 600, "audit unused = 600", nv.unused_credits_expired);
    ok(nv.next_reset_at === "2026-12-31T16:00:00.000Z", "audit 記錄 next_reset_at", nv.next_reset_at);
  }

  // co-4 亦到期：unused 唔可以負數
  const co4 = db.prepare("SELECT credit_used FROM corporate_companies WHERE id='co-4'").get();
  ok(Number(co4.credit_used) === 0, "used > pool 公司一樣 reset 到 0", co4.credit_used);
  const a4 = db.prepare("SELECT new_values FROM audit_log WHERE action_type='corporate.reset' AND entity_id='co-4'").get();
  ok(a4 && JSON.parse(a4.new_values).unused_credits_expired === 0, "unused clamp 到 0（唔會負數）");
}

console.log("\n🧪 4. 重複呼叫：idempotent");
{
  const at = new Date("2026-11-30T16:00:00Z");
  const n = processCorporateResets({ now: at });
  ok(n === 0, "同一時間再跑 → 0 間 reset", n);
  const audits = db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action_type='corporate.reset' AND entity_id='co-1'").get();
  ok(Number(audits.n) === 1, "co-1 仍然只有 1 條 audit", audits.n);
}

console.log("\n🧪 5. inactive 公司唔會被 reset");
{
  const co3 = db.prepare("SELECT credit_used,next_reset_at FROM corporate_companies WHERE id='co-3'").get();
  ok(Number(co3.credit_used) === 400, "inactive 公司 credit_used 未變", co3.credit_used);
  ok(co3.next_reset_at === "2026-11-30T16:00:00.000Z", "inactive next_reset_at 未變");
}

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

#!/usr/bin/env node
/**
 * data-sync-alert.js — 每小時數據對數檢查（2026-11-30）
 *
 * 用 services/revenue-metrics.dataSyncChecks 檢查 5 項一致性；
 * 有異常 → 電郵通知（同一組異常 6 小時內只發一次），並寫 log。
 *
 * cron: 0 * * * * cd /var/www/zenpass/backend && node scripts/data-sync-alert.js >> /var/log/zenpass/data-sync.log 2>&1
 */
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "../.env") });
const fs = require("fs");
const { getDb } = require("../src/services/database");
const { dataSyncChecks } = require("../src/services/revenue-metrics");

const STATE = "/var/log/zenpass/data-sync-state.json";

(async () => {
  const db = getDb();
  const checks = dataSyncChecks(db);
  const bad = checks.filter((c) => !c.ok);
  const stamp = new Date().toISOString();
  const summary = { at: stamp, ok: bad.length === 0, failed: bad.map((b) => ({ id: b.id, label: b.label, detail: b.detail })) };
  console.log(JSON.stringify(summary));

  if (!bad.length) return;

  // 6 小時內同一組異常唔重複發
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(STATE, "utf8")); } catch (e) {}
  const sig = bad.map((b) => b.id).sort().join(",");
  const sixHours = 6 * 3600 * 1000;
  if (prev && prev.sig === sig && Date.now() - new Date(prev.at).getTime() < sixHours) {
    console.log("[data-sync] same failures within 6h — skip email");
    return;
  }

  const to = process.env.ADMIN_ALERT_EMAIL || process.env.LEAD_ADMIN_EMAIL || "info.zenpass@gmail.com";
  const rows = bad.map((b) => `<li><b>${b.label}</b> — ${JSON.stringify(b.detail)}</li>`).join("");
  const html = `<h3>ZenPass 數據對數異常</h3><p>${stamp}</p><ul>${rows}</ul><p>請到後台 → 系統 → 🧾 對數報告 查看。</p>`;
  try {
    const { sendEmail } = require("../src/services/email");
    await sendEmail(to, "⚠️ ZenPass 數據對數異常（" + bad.length + " 項）", html);
    console.log("[data-sync] email sent to", to);
  } catch (e) {
    console.error("[data-sync] email failed:", e.message);
  }
  try {
    fs.mkdirSync(path.dirname(STATE), { recursive: true });
    fs.writeFileSync(STATE, JSON.stringify({ at: stamp, sig }));
  } catch (e) {}
})().catch((e) => { console.error("[data-sync] fatal:", e.message); process.exitCode = 1; });

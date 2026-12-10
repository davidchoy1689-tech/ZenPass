#!/usr/bin/env node
/**
 * 前端 credits-display.js 必須同 backend chargeCredits / hkdToCredits 輸出一致。
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const backend = require("../src/utils/credits-cost");

const src = fs.readFileSync(path.join(__dirname, "../../frontend-v2/assets/credits-display.js"), "utf8");
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const fe = sandbox.window.ZenPassCredits;

let bad = 0;
const ok = (c, m, x) => {
  if (c) console.log("  ✅ " + m);
  else { bad++; console.log("  ❌ " + m, x == null ? "" : x); }
};

const rows = [
  { price_hkd: 145, credits_cost: 15 },
  { price_hkd: 180, credits_cost: 18 },
  { price_hkd: 150, credits_cost: 12 },
  { price_hkd: 160, credits_cost: 0 },
  { price_hkd: 280, credits_cost: 3, is_private: 1 },
  { price_hkd: 150, credits_cost: 12, manual_credits_cost: 20, manual_price_hkd: 180 },
  { price_cents: 14500 },
  { original_price_cents: 12800 },
];

console.log("🧪 前後端 Credits 換算對照");
rows.forEach((row) => {
  const a = backend.chargeCredits(row);
  const b = fe.chargeCredits(row);
  ok(a === b, "chargeCredits " + JSON.stringify(row) + " → " + a, b);
});
ok(fe.hkdToCredits(145) === backend.hkdToCredits(145), "$145 → 14.5");
ok(fe.hkdToCredits(72.5) === 7.25, "$72.5 → 7.25");
ok(fe.formatCredits(18) === "18", "18 唔加尾零", fe.formatCredits(18));
ok(fe.formatCredits(14.5) === "14.5", "14.5 保留一位", fe.formatCredits(14.5));
ok(fe.formatCredits(7.25) === "7.25", "7.25 保留兩位", fe.formatCredits(7.25));
ok(fe.classFeeCredits({ credits_cost: 14.5, original_price_cents: 18000 }) === 14.5, "地圖用伺服器算好的 credits_cost，唔再用另一個價錢重算");
ok(fe.classFeeCredits({ price_hkd: 145, credits_cost: 15 }) === 14.5, "有價錢就重算舊四捨五入");
ok(fe.hkdToCredits(128) === 12.8, "臨期 $128 → 12.8 Credits");

console.log(bad ? "❌ " + bad + " 失敗" : "✅ 對照通過");
process.exit(bad ? 1 : 0);

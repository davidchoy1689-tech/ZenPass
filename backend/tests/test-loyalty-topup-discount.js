/**
 * ZenPass — 增值不再按會員等級打折。
 * 銅／銀／金／鉑金都係實付 = 輸入金額。舊單欄位仍然保留。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "test_secret_1234567890_abcdefghijklmnop";
const tmp = path.join(os.tmpdir(), "zenpass-loytopup-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, district TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', credits INTEGER DEFAULT 0, loyalty_tier TEXT DEFAULT 'bronze',
    is_coach INTEGER DEFAULT 0, coach_verified INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')));
  `);
  pre.prepare("INSERT INTO users (id,name,loyalty_tier) VALUES (?,?,?)").run("bronze_u", "銅", "bronze");
  pre.prepare("INSERT INTO users (id,name,loyalty_tier) VALUES (?,?,?)").run("silver_u", "銀", "silver");
  pre.prepare("INSERT INTO users (id,name,loyalty_tier) VALUES (?,?,?)").run("gold_u", "金", "gold");
  pre.prepare("INSERT INTO users (id,name,loyalty_tier) VALUES (?,?,?)").run("vip_u", "VIP", "vip");
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();

  const { getDb } = require("../src/services/database");
  const db = getDb();
  const { getTopUpDiscount, applyTopUpDiscount } = require("../src/services/loyalty");

  const { TIERS } = require("../src/services/loyalty");
  console.log("🧪 增值唔再有會員折扣");

  console.log("── 折扣百分比 ──");
  ok(getTopUpDiscount("bronze_u") === 0, "銅牌 0%");
  ok(getTopUpDiscount("silver_u") === 0, "銀牌 0%");
  ok(getTopUpDiscount("gold_u") === 0, "金牌 0%");
  ok(getTopUpDiscount("vip_u") === 0, "鉑金 0%");
  ok(getTopUpDiscount("nobody") === 0, "用戶不存在 → 0%");
  ok(!JSON.stringify(TIERS).includes("Top-up"), "等級權益唔再寫增值折扣");
  ok(TIERS.vip.benefits.some((b) => b.text.includes("專屬客服")) && TIERS.vip.benefits.some((b) => b.text.includes("邀請朋友")), "鉑金其餘權益仍在");

  console.log("── 實付金額 ──");
  const s = applyTopUpDiscount(250, "silver_u");
  ok(s.original_amount_hkd === 250 && s.payable_hkd === 250 && s.discount_percent === 0, "銀牌 $250 全額");
  const g = applyTopUpDiscount(550, "gold_u");
  ok(g.payable_hkd === 550 && g.discount_percent === 0, "金牌 $550 全額");
  const v = applyTopUpDiscount(1000, "vip_u");
  ok(v.payable_hkd === 1000 && v.discount_percent === 0, "鉑金 $1000 全額");
  const b = applyTopUpDiscount(250, "bronze_u");
  ok(b.payable_hkd === 250, "銅牌 $250 全額");
  const r = applyTopUpDiscount(333, "silver_u");
  ok(r.payable_hkd === 333 && r.discount_percent === 0, "$333 唔再打 95 折");
  ok(applyTopUpDiscount(250, null).payable_hkd === 250, "未登入 → 全額");

  console.log("── DB 欄位 ──");
  const cols = db.prepare("PRAGMA table_info('credit_topup_orders')").all().map(c => c.name);
  ok(cols.includes("original_amount_hkd"), "credit_topup_orders.original_amount_hkd");
  ok(cols.includes("discount_percent"), "credit_topup_orders.discount_percent");

  console.log("── 後端接線 ──");
  const root = path.join(__dirname, "..");
  const creditsSrc = fs.readFileSync(path.join(root, "src/routes/credits.js"), "utf8");
  const topupSrc = fs.readFileSync(path.join(root, "src/routes/topup.js"), "utf8");
  const initSrc = fs.readFileSync(path.join(root, "src/config/init-db.js"), "utf8");
  ok(/applyTopUpDiscount/.test(creditsSrc), "增值報價仍用同一個函數");
  ok(/payable_hkd:\s*q\.payable_hkd/.test(creditsSrc), "方案回傳實付價");
  ok(/discount_percent:\s*0/.test(fs.readFileSync(path.join(root, "src/services/loyalty.js"), "utf8")), "報價折扣固定 0");
  ok(/getTopUpDiscount\(\) \{\s*return 0;/.test(fs.readFileSync(path.join(root, "src/services/loyalty.js"), "utf8")), "折扣函數固定回 0");
  ok(/ALTER TABLE credit_topup_orders ADD COLUMN original_amount_hkd/.test(initSrc), "init-db 保留舊單欄位");
  ok(/applyTopUpDiscount\(/.test(topupSrc), "自動增值都用同一個報價");

  console.log("── 前端顯示 ──");
  const web = path.join(root, "..", "frontend-v2");
  const buy = fs.readFileSync(path.join(web, "buy-credits.html"), "utf8");
  const auto = fs.readFileSync(path.join(web, "topup-auto.html"), "utf8");
  const admin = fs.readFileSync(path.join(web, "admin.html"), "utf8");
  ok(!/會員價|會員折扣/.test(buy), "增值頁唔再寫會員價或會員折扣");
  ok(/payable_hkd/.test(buy), "增值頁顯示實付金額");
  ok(!/會員價|會員折扣|增值折扣/.test(auto), "自動增值頁唔再寫折扣");
  ok(/原價 \$\{money\(o\.original_amount_hkd\)\}/.test(admin), "Admin 舊單仍可顯示當時折扣");

  console.log("── 舊單欄位冇被改寫 ──");
  db.prepare(
    `INSERT INTO credit_topup_orders (id, user_id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, status)
     VALUES ('old-disc','silver_u',237.5,250,5,25,0,'fps','OLD-DISC','pending')`,
  ).run();
  const old = db.prepare("SELECT amount_hkd, original_amount_hkd, discount_percent FROM credit_topup_orders WHERE id='old-disc'").get();
  ok(Number(old.amount_hkd) === 237.5 && Number(old.original_amount_hkd) === 250 && Number(old.discount_percent) === 5, "舊折扣單原樣保留");

  console.log(fail === 0 ? "\n🎉 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})();

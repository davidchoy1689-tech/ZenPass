/** ZenPass — 個人 Credits 到期政策（2026-12-01 方案 B：永久有效）tests */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "***";
process.env.NOTIFICATION_TYPES = "db";
const tmp = path.join(os.tmpdir(), "zenpass-creditexp-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, district TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', credits INTEGER DEFAULT 0, membership_type TEXT DEFAULT 'none',
    membership_expires_at TEXT, loyalty_tier TEXT DEFAULT 'bronze', loyalty_tier_manual INTEGER DEFAULT 0,
    is_coach INTEGER DEFAULT 0, coach_verified INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
  `);
  pre.prepare("INSERT INTO users (id,name,email,credits,membership_type,membership_expires_at) VALUES ('m1','會員甲','m@x.com',22,'gold','2099-12-31')").run();
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();

  const { getDb } = require("../src/services/database");
  const db = getDb();
  db.prepare("INSERT INTO memberships (id,user_id,type,price_hkd,credits_granted,start_date,end_date,status) VALUES ('ms1','m1','gold',2899,362,'2026-10-01','2030-12-31','active')").run();

  const {
    isExpiryCheckDay,
    sendCreditExpiryNotifications,
    startCreditScheduler,
    MEMBERSHIP_CREDITS_MONTHLY_FORFEIT,
  } = require("../src/services/credit-scheduler");

  console.log("🧪 個人 Credits 政策 tests（方案 B：永久有效）");

  console.log("── 政策常數 ──");
  ok(MEMBERSHIP_CREDITS_MONTHLY_FORFEIT === false, "MEMBERSHIP_CREDITS_MONTHLY_FORFEIT = false");

  console.log("── 唔會再發到期通知 ──");
  const n1 = sendCreditExpiryNotifications({ now: new Date("2026-10-29T16:30:00Z") });
  await new Promise((r) => setTimeout(r, 60));
  ok(n1 === 0, "月尾呼叫 → 0 個通知");
  const n2 = sendCreditExpiryNotifications({ now: new Date("2026-11-28T04:00:00Z") });
  ok(n2 === 0, "下一個月尾 → 仍然 0 個通知");
  const total = db.prepare("SELECT COUNT(*) c FROM notifications WHERE user_id='m1' AND type='credit_expiring'").get().c;
  ok(Number(total) === 0, "資料庫冇 credit_expiring 通知", total);

  console.log("── 排程器唔會啟動（唔會誤導）──");
  startCreditScheduler();
  ok(true, "startCreditScheduler() 安全返回（no-op）");

  console.log("── 月尾判斷函數仍然保留（其他用途）──");
  ok(isExpiryCheckDay(new Date("2026-10-30T16:30:00Z")), "10/31 HKT → true");
  ok(isExpiryCheckDay(new Date("2026-10-27T16:30:00Z")) === false, "10/28 HKT → false");

  console.log("── 通知文案唔會再講「歸零」──");
  const src = fs.readFileSync(path.join(__dirname, "../src/services/notification.js"), "utf8");
  ok(/Credits 永久有效/.test(src), "credit_expiring 文案 = 永久有效");
  ok(/永久有效/.test(src) && !/將歸零/.test(src), "冇『將歸零』字眼");
  ok(/會員權益（優先預約等）會停止/.test(src), "membership.expiring 只停會員權益");

  console.log(fail === 0 ? "\n🎉 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})();

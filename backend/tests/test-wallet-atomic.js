/** ZenPass — 錢包原子性（第十六輪） */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

const tmp = path.join(os.tmpdir(), "zenpass-wallet-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

const pre = new Database(tmp);
pre.exec(`
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, wallet_balance REAL DEFAULT 0, pending_payout REAL DEFAULT 0, updated_at TEXT);
CREATE TABLE wallet_transactions (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('class_income','rental_payment','withdrawal','refund','partner_income','adjustment')),
  amount REAL NOT NULL, balance_before REAL NOT NULL, balance_after REAL NOT NULL,
  source_type TEXT DEFAULT '', source_id TEXT DEFAULT '', coach_earning_id TEXT DEFAULT '',
  description TEXT DEFAULT '', reference TEXT DEFAULT '', fee REAL DEFAULT 0,
  status TEXT DEFAULT 'completed' CHECK(status IN ('pending','completed','failed')),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX ux_wallet_earning_once ON wallet_transactions(coach_earning_id)
  WHERE coach_earning_id IS NOT NULL AND coach_earning_id <> '' AND type='class_income';
`);
pre.prepare("INSERT INTO users (id,name,wallet_balance,pending_payout) VALUES ('u1','教練',100,100)").run();
pre.close();

const w = require("../src/services/wallet-service");
const { getDb } = require("../src/services/database");
const db = getDb();

console.log("🧪 錢包原子性 tests");

const d1 = w.debitWallet({ userId: "u1", amount: 80, type: "withdrawal", description: "提款 A", reference: "w1" });
const d2 = w.debitWallet({ userId: "u1", amount: 80, type: "withdrawal", description: "提款 B", reference: "w2" });
ok(d1.success && d1.balance_after === 20, "第一次扣 $80 → 餘 20");
ok(!d2.success, "第二次扣 $80 → 餘額不足被拒");
ok(Number(db.prepare("SELECT wallet_balance FROM users WHERE id='u1'").get().wallet_balance) === 20, "餘額保持 20（唔會負數／覆蓋）");
ok(db.prepare("SELECT COUNT(*) c FROM wallet_transactions WHERE type='withdrawal'").get().c === 1, "只有一筆提款流水");

const c1 = w.creditWallet({ userId: "u1", amount: 50, type: "refund", description: "退款 A" });
const c2 = w.creditWallet({ userId: "u1", amount: 50, type: "refund", description: "退款 B" });
ok(c1.success && c2.success && Number(db.prepare("SELECT wallet_balance FROM users WHERE id='u1'").get().wallet_balance) === 120, "兩筆 $50 入賬都保留（20 + 50 + 50 = 120）");

const e1 = w.creditCoachEarning({ coachId: "u1", scheduleId: "s1", coachEarningId: "ce1", netAmount: 100, description: "堂費" });
const e2 = w.creditCoachEarning({ coachId: "u1", scheduleId: "s1", coachEarningId: "ce1", netAmount: 100, description: "堂費" });
ok(e1.success && !e1.duplicate, "第一次出糧成功");
ok(e2.success && e2.duplicate, "同一筆 coach_earning 重複出糧 → 回傳原紀錄");
ok(Number(db.prepare("SELECT wallet_balance FROM users WHERE id='u1'").get().wallet_balance) === 220, "只加一次 $100（120 → 220）");

const aff = fs.readFileSync(path.join(__dirname, "../src/services/coach-affiliate.js"), "utf8");
ok(!/substr\((p\.)?created_at,1,7\)/.test(aff), "被動收入月份改用香港時區");

db.close();
try { fs.unlinkSync(tmp); } catch (e) {}
console.log(fail ? `\n❌ ${fail} 項失敗` : "\n✅ 全部通過");
process.exit(fail ? 1 : 0);

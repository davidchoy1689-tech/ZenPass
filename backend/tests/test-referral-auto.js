/** ZenPass — 推薦碼自動入賬 tests（2026-10-20） */
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "***";
const tmp = path.join(os.tmpdir(), "zenpass-refauto-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', email_verified INTEGER DEFAULT 0, credits INTEGER DEFAULT 0, points INTEGER DEFAULT 0,
    wallet_balance REAL DEFAULT 0, membership_type TEXT DEFAULT 'none', referral_credits_earned INTEGER DEFAULT 0,
    pending_referral_code TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE referral_codes (id TEXT PRIMARY KEY, user_id TEXT, code TEXT UNIQUE, created_at TEXT DEFAULT (datetime('now')));
  CREATE TABLE referral_redemptions (id TEXT PRIMARY KEY, referrer_id TEXT, referred_user_id TEXT, code_used TEXT,
    status TEXT DEFAULT 'completed', created_at TEXT DEFAULT (datetime('now')));
  `);
  pre.prepare("INSERT INTO users (id,name,email,email_verified) VALUES ('ref1','推薦人','r@x.com',1)").run();
  pre.prepare("INSERT INTO users (id,name,email,email_verified) VALUES ('new1','新人','n@x.com',0)").run();
  pre.prepare("INSERT INTO referral_codes (id,user_id,code) VALUES ('rc1','ref1','ZPABCD1234')").run();
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();
  const { getDb } = require("../src/services/database");
  const db = getDb();

  const { redeemCode, autoRedeemPending } = require("../src/services/referral-service");

  console.log("🧪 推薦碼自動入賬 tests");

  // 未驗證 → 403
  const blocked = redeemCode("new1", "ZPABCD1234");
  ok(blocked.status === 403 && blocked.body.code === "EMAIL_NOT_VERIFIED", "未驗證 → 403");
  ok(db.prepare("SELECT credits FROM users WHERE id='new1'").get().credits === 0, "未驗證冇加 credits");

  // 模擬註冊帶入推薦碼 → 驗證後自動兌換
  db.prepare("UPDATE users SET pending_referral_code='ZPABCD1234' WHERE id='new1'").run();
  db.prepare("UPDATE users SET email_verified=1 WHERE id='new1'").run();
  const auto = autoRedeemPending("new1");
  ok(auto.redeemed === true && auto.credits === 0, "驗證後只記錄待出席，唔入 Credits");

  const u1 = db.prepare("SELECT credits, referral_credits_earned, pending_referral_code FROM users WHERE id='new1'").get();
  const u2 = db.prepare("SELECT credits, referral_credits_earned FROM users WHERE id='ref1'").get();
  ok(Number(u1.credits) === 0 && Number(u1.referral_credits_earned || 0) === 0, `綁定時新人 0 credits（got ${u1.credits}）`);
  ok(Number(u2.credits) === 0 && Number(u2.referral_credits_earned || 0) === 0, `綁定時推薦人 0 credits（got ${u2.credits}）`);
  ok(u1.pending_referral_code === null, "pending code 已清除");

  const red = db.prepare("SELECT * FROM referral_redemptions WHERE referred_user_id='new1'").get();
  ok(red && red.status === "pending", "redemption 係 pending，未完成派獎");
  const pending = db.prepare("SELECT status FROM referral_rewards WHERE referee_user_id='new1'").get();
  ok(pending && pending.status === "pending_attendance", "rewards 待出席");
  ok(db.prepare("SELECT COUNT(*) c FROM credit_transactions WHERE source='referral'").get().c === 0, "綁定時冇 Credits 流水");

  db.exec("CREATE TABLE IF NOT EXISTS partner_venues (id TEXT PRIMARY KEY, name TEXT, status TEXT)");
  db.prepare("INSERT INTO classes (id, coach_id, title, category, duration, price_hkd, status) VALUES ('c','ref1','t','fitness',60,100,'active')").run();
  db.prepare("INSERT INTO class_schedules (id, class_id, start_time, end_time, max_participants) VALUES ('s','c',datetime('now','+1 day'),datetime('now','+1 day','+1 hour'),10)").run();
  db.prepare("INSERT INTO bookings (id, booking_reference, user_id, schedule_id, class_id, status, payment_status) VALUES ('bk-new1','R1','new1','s','c','confirmed','paid')").run();
  const paid = require("../src/services/referral-rewards").onAttendance(db, { userId: "new1", bookingId: "bk-new1" });
  ok(paid && paid.referrer_credits === 10 && paid.referee_credits === 0, "首次出席只入推薦人 10", paid);
  ok(Number(db.prepare("SELECT credits FROM users WHERE id='ref1'").get().credits) === 10, "推薦人 +10");
  ok(Number(db.prepare("SELECT credits FROM users WHERE id='new1'").get().credits) === 0, "新人仍然 0");

  // 再 autoRedeem（已冇 pending）→ 不重複
  const auto2 = autoRedeemPending("new1");
  ok(auto2.redeemed === false, "唔會重複綁定");
  ok(Number(db.prepare("SELECT credits FROM users WHERE id='ref1'").get().credits) === 10, "推薦人仍然 10");

  // 自己推薦碼
  const self = redeemCode("ref1", "ZPABCD1234", { requireVerified: false });
  ok(self.status === 400, "自己推薦碼 → 400");

  console.log(fail === 0 ? "\n✅ 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

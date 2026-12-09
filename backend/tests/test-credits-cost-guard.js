#!/usr/bin/env node
/**
 * test-credits-cost-guard.js — Credits 免費預約防線
 * 背景：2026-11-08 booking 9fc05033（$160 課程 credits_cost=0）用 Credits 0 元預約，
 *       導致已付款 booking 冇 ledger。呢個測試鎖死：
 *       1) normalizeCreditsCost() 規則（1 credit = HK$10）
 *       2) credits_cost=0 嘅舊課程仍然按 price_hkd/10 扣 credits，唔會變免費
 *       3) 成功扣 credits 後一定有 4 邊拆賬 ledger
 */
const path = require("path");
const os = require("os");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-credits-guard-" + Date.now() + ".db");
process.env.JWT_SECRET = process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32
  ? process.env.JWT_SECRET
  : "test-secret-credits-guard-0123456789abcdef";

const Database = require("better-sqlite3");
const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");

let passed = 0, failed = 0;
const ok = (c, m, x) => { c ? (passed++, console.log("  ✅", m)) : (failed++, console.log("  ❌", m, x == null ? "" : x)); };

console.log("🧪 Credits 免費預約防線");
initDatabase();
updateDatabase();

const { normalizeCreditsCost, creditsForPrice, atLeastPriceCredits, hkdToCredits, roundCredits } = require("../src/utils/credits-cost");

console.log("\n📋 1. normalizeCreditsCost 規則（2 位小數，1 Credit = HK$10）");
ok(normalizeCreditsCost(16, 160) === 16, "正常值不變");
ok(normalizeCreditsCost(0, 160) === 16, "0 + $160 → 16 credits");
ok(normalizeCreditsCost(null, 140) === 14, "null + $140 → 14 credits");
ok(normalizeCreditsCost(undefined, 180) === 18, "undefined + $180 → 18 credits");
ok(normalizeCreditsCost(0, 0) === 0, "免費課程維持 0");
ok(normalizeCreditsCost(-5, 95) === 9.5, "負數 → 按價錢補（$95 → 9.5）", normalizeCreditsCost(-5, 95));
ok(normalizeCreditsCost(15, 145) === 14.5, "舊整數 15 + $145 → 14.5，唔好用四捨五入", normalizeCreditsCost(15, 145));
ok(normalizeCreditsCost(12, 150) === 12, "人手設定 12（唔係舊四捨五入）保持 12");
ok(hkdToCredits(145) === 14.5, "$145 → 14.5 Credits");
ok(hkdToCredits(72.5) === 7.25, "$72.5 → 7.25 Credits");
ok(roundCredits(7.25) === 7.25, "7.25 唔會變成 7.3");
ok(creditsForPrice(145) === 14.5, "creditsForPrice $145 → 14.5");
ok(creditsForPrice(95) === 9.5, "creditsForPrice $95 → 9.5");
ok(atLeastPriceCredits(10, 145) === 14.5, "私人班下限用 2 位小數（$145 → 14.5）");
ok(atLeastPriceCredits(3, 280) === 28, "低過價錢會抬上 28");
ok(atLeastPriceCredits(30, 280) === 30, "高過價錢嘅設定保留");
ok(Math.max(3, hkdToCredits(25)) === 3, "教練／場地開班最少 3 Credits 仍然在");
ok(Math.max(3, hkdToCredits(145)) === 14.5, "最少 3 唔會把 $145 抬成整數");

const affinity = new Database(":memory:");
affinity.exec("CREATE TABLE t (credits INTEGER)");
affinity.prepare("INSERT INTO t (credits) VALUES (14.5)").run();
affinity.prepare("INSERT INTO t (credits) VALUES (7.25)").run();
const aff = affinity.prepare("SELECT credits, typeof(credits) AS t FROM t").all();
ok(aff[0].credits === 14.5 && aff[0].t === "real", "SQLite INTEGER affinity 儲存 14.5 為 REAL，冇截成整數", JSON.stringify(aff[0]));
ok(aff[1].credits === 7.25 && aff[1].t === "real", "SQLite INTEGER affinity 儲存 7.25 為 REAL", JSON.stringify(aff[1]));
affinity.close();

const TMP = process.env.DB_PATH;
const db = new Database(TMP);
db.pragma("foreign_keys = ON");
const future = new Date(Date.now() + 7 * 86400000);
const iso = future.toISOString().slice(0, 19).replace("T", " ");
const later = new Date(Date.now() + 7 * 86400000 + 5400000).toISOString().slice(0, 19).replace("T", " ");

db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('u1','a@t.hk','陳小明','98765432',20,'user',1)").run();
db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('u2','b@t.hk','李小華','98765433',20,'user',1)").run();
db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('u3','d@t.hk','現金客','98765434',0,'user',1)").run();
db.prepare("INSERT INTO users (id,email,name,phone,credits,role,email_verified) VALUES ('coach','c@t.hk','教練','90001111',0,'coach',1)").run();
// 模擬 2026-11-08 出事課程：$160 但 credits_cost = 0
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status) VALUES ('c1','coach','芬蘭木柱體驗班','新興運動',90,10,160,0,'active')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s1','c1',?,?,10,0,'available')").run(iso, later);
// $145 但舊資料 credits_cost = 15（Math.round(145/10)）。48 小時後開課 → 取消扣 50%。
const in48 = new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 19).replace("T", " ");
const in49 = new Date(Date.now() + 49 * 3600000).toISOString().slice(0, 19).replace("T", " ");
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status) VALUES ('c145','coach','$145 班','伸展',60,10,145,15,'active')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s145','c145',?,?,10,0,'available')").run(in48, in49);
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s145cash','c145',?,?,10,1,'available')").run(in48, in49);
db.close();

const { createBooking } = require("../src/services/booking-service");

function fresh(fn) { const d = new Database(TMP); try { return fn(d); } finally { d.close(); } }
const credits = () => fresh(d => d.prepare("SELECT credits FROM users WHERE id='u1'").get().credits);
const amount = () => fresh(d => d.prepare("SELECT amount,payment_status FROM bookings ORDER BY created_at DESC LIMIT 1").get());
const ledger = () => fresh(d => d.prepare("SELECT debit,credit,account_code FROM ledger").all());

console.log("\n📋 2. credits_cost=0 舊課程不可免費預約");
const r = createBooking({
  body: { schedule_id: "s1", class_id: "c1", payment_type: "credits", penalty_consent: true },
  user: { id: "u1" }, headers: {}, ip: "127.0.0.1",
});
ok(r.status === 201, "預約成功 201", r.status + " " + JSON.stringify(r.body).slice(0, 160));
ok(credits() === 4, "扣足 16 credits（20 → 4），唔係 0", credits());
const b = amount();
ok(Number(b.amount) === 160, "booking amount = HK$160", b.amount);
ok(b.payment_status === "paid", "付款狀態 paid");

console.log("\n📋 3. 拆賬 ledger 必須存在");
const rows = ledger();
ok(rows.length >= 2, "有 ledger 分錄（最少資產＋收入）", rows.length);
ok(rows.some((x) => x.account_code === "1200"), "有 1200 點數收入（借方）");
ok(rows.some((x) => ["3000", "2001", "2002"].includes(x.account_code)), "有收入／應付貸方分錄");
const debit = rows.reduce((s, x) => s + (x.debit || 0), 0);
const credit = rows.reduce((s, x) => s + (x.credit || 0), 0);
ok(Math.abs(debit - 160) < 0.01, "借方合計 HK$160", debit);
ok(Math.abs(credit - 160) < 0.01, "貸方合計 HK$160", credit);

console.log("\n📋 4. $145 用 Credits 扣 14.5；24–72 小時取消退 7.25");
const r145 = createBooking({
  body: { schedule_id: "s145", class_id: "c145", payment_type: "credits", penalty_consent: true },
  user: { id: "u2" }, headers: {}, ip: "127.0.0.1",
});
ok(r145.status === 201, "預約成功 201", r145.status + " " + JSON.stringify(r145.body).slice(0, 180));
const balAfterCharge = fresh((d) => d.prepare("SELECT credits, typeof(credits) AS t FROM users WHERE id='u2'").get());
ok(balAfterCharge.credits === 5.5, "扣 14.5 Credits（20 → 5.5），唔係 15", balAfterCharge.credits);
ok(balAfterCharge.t === "real", "users.credits 以 REAL 儲存 5.5，冇截成整數", balAfterCharge.t);
const bk145 = fresh((d) => d.prepare("SELECT id, amount, payment_type FROM bookings WHERE user_id='u2' AND class_id='c145'").get());
ok(Number(bk145.amount) === 145, "booking amount = HK$145（14.5 × 10）", bk145.amount);
const spend145 = fresh((d) => d.prepare("SELECT credits, balance_after FROM credit_transactions WHERE user_id='u2' AND type='spend' AND reference_id=?").get(bk145.id));
ok(spend145 && Number(spend145.credits) === 14.5 && Number(spend145.balance_after) === 5.5, "流水扣 14.5，結餘 5.5", spend145);

const { cancelBooking } = require("../src/services/booking-service");
const cancel145 = cancelBooking({
  params: { id: bk145.id },
  body: { reason: "50% window" },
  user: { id: "u2" },
  headers: {},
  ip: "127.0.0.1",
});
ok(cancel145.status === 200, "48 小時前取消成功", cancel145.status + " " + JSON.stringify(cancel145.body).slice(0, 180));
const balAfterRefund = fresh((d) => d.prepare("SELECT credits, typeof(credits) AS t FROM users WHERE id='u2'").get());
ok(balAfterRefund.credits === 12.75, "退 7.25 後結餘 12.75（5.5 + 7.25）", balAfterRefund.credits);
ok(balAfterRefund.t === "real", "退款後 users.credits 仍係 REAL", balAfterRefund.t);
const refund145 = fresh((d) => d.prepare("SELECT credits, balance_after, type FROM credit_transactions WHERE user_id='u2' AND type='refund' AND reference_id=?").get(bk145.id));
ok(refund145 && Number(refund145.credits) === 7.25, "流水儲存 7.25，唔係 7.3", refund145 && refund145.credits);
ok(refund145 && Number(refund145.balance_after) === 12.75, "流水結餘 12.75", refund145 && refund145.balance_after);
const forfeited = fresh((d) => d.prepare("SELECT credits_forfeited, refund_channel, payment_status FROM bookings WHERE id=?").get(bk145.id));
ok(forfeited && Number(forfeited.credits_forfeited) === 7.25, "沒收 7.25 Credits", forfeited && forfeited.credits_forfeited);
ok(forfeited && forfeited.refund_channel === "credit" && forfeited.payment_status === "partial_refund", "Credits 退款標記 credit / partial_refund", forfeited);
ok(fresh((d) => d.prepare("SELECT COUNT(*) n FROM refund_logs WHERE booking_id=?").get(bk145.id).n) === 0, "Credits 取消冇開現金退款");

console.log("\n📋 5. 現金單堂取消退回原付款方式，唔會轉成 Credits");
fresh((d) => {
  d.prepare(`INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,payment_type,payment_method,amount)
             VALUES ('bcash','ZP-CASH','u3','s145cash','c145','confirmed','paid','single','fps',145)`).run();
});
const creditsBeforeCash = fresh((d) => d.prepare("SELECT credits FROM users WHERE id='u3'").get().credits);
const cancelCash = cancelBooking({
  params: { id: "bcash" },
  body: { reason: "cash 50%" },
  user: { id: "u3" },
  headers: {},
  ip: "127.0.0.1",
});
ok(cancelCash.status === 200, "現金預約取消成功", cancelCash.status + " " + JSON.stringify(cancelCash.body).slice(0, 180));
ok(fresh((d) => d.prepare("SELECT credits FROM users WHERE id='u3'").get().credits) === creditsBeforeCash, "現金取消冇加 Credits", fresh((d) => d.prepare("SELECT credits FROM users WHERE id='u3'").get().credits));
ok(fresh((d) => d.prepare("SELECT COUNT(*) n FROM credit_transactions WHERE user_id='u3'").get().n) === 0, "現金取消冇 Credits 流水");
const cashRefund = fresh((d) => d.prepare("SELECT amount, payment_method, status FROM refund_logs WHERE booking_id='bcash'").get());
ok(cashRefund && Number(cashRefund.amount) === 72.5 && cashRefund.payment_method === "fps", "50% 退 HK$72.5 走返 FPS", cashRefund);
ok(fresh((d) => d.prepare("SELECT refund_channel FROM bookings WHERE id='bcash'").get().refund_channel) !== "credit", "現金退款唔會標成 Credits");

console.log(`\n${failed === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

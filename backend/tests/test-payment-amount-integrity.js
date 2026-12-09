/** ZenPass — Stripe/FPS 金額完整性 tests */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const tmp = path.join(os.tmpdir(), "zenpass-payint-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, district TEXT);
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', email_verified INTEGER DEFAULT 1, credits INTEGER DEFAULT 0,
    loyalty_tier TEXT DEFAULT 'bronze', loyalty_tier_manual INTEGER DEFAULT 0,
    is_coach INTEGER DEFAULT 0, coach_verified INTEGER DEFAULT 0,
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
  `);
  pre.prepare("INSERT INTO users (id,name,email) VALUES ('u1','甲','u1@x.com')").run();
  pre.prepare("INSERT INTO users (id,name,email) VALUES ('u2','乙','u2@x.com')").run();
  pre.close();
  const initDatabase = require("../src/config/init-db");
  await initDatabase();

  const { getDb } = require("../src/services/database");
  const db = getDb();
  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,status) VALUES ('c1','u1','班','瑜伽',60,150,15,'active')").run();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s1','c1',datetime('now','+1 day'),datetime('now','+1 day','+1 hour'),10,1,'available')").run();
  db.prepare("INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount) VALUES ('b1','ZP-B1','u1','s1','c1','pending_payment','pending',150)").run();
  db.prepare("INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount) VALUES ('b2','ZP-B2','u2','s1','c1','pending_payment','pending',150)").run();

  const router = require("../src/routes/payments");
  const get = (p, method = "post") => {
    const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const call = async (handler, user, body) => {
    const res = { statusCode: 200 };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (x) => { res.body = x; return res; };
    await handler({ user, body, headers: {}, params: {} }, res);
    return res;
  };

  console.log("🧪 Stripe/FPS 金額完整性 tests");

  // 1. create-checkout 唔信 client amount
  const checkout = get("/stripe/create-checkout");
  const r1 = await call(checkout, { id: "u1", role: "user" }, { amount: 1, booking_id: "b1" });
  ok(r1.statusCode === 200 && r1.body.amount === 150, `checkout 金額 = 150（got ${r1.body && r1.body.amount}）`);

  // 2. 未設定 Stripe → confirm 503，唔會免費確認
  const confirm = get("/stripe/confirm-payment");
  const r2 = await call(confirm, { id: "u1", role: "user" }, { session_id: "cs_fake", booking_id: "b1" });
  ok(r2.statusCode === 503 && db.prepare("SELECT status FROM bookings WHERE id='b1'").get().status === "pending_payment", "無 Stripe key → 503 且 booking 保持待付款");

  // 3. 新 FPS／PayMe 提交被暫停，唔寫參考、唔改金額、唔降級舊單
  const fps = get("/fps");
  db.prepare("UPDATE bookings SET fps_reference='OLD-FPS' WHERE id='b2'").run();
  const r3 = await call(fps, { id: "u1", role: "user" }, { booking_id: "b1", fps_reference: "REF123", amount: 1 });
  ok(r3.statusCode === 403 && r3.body.code === "FPS_PAYME_PAUSED", "新 FPS 提交被暫停");
  const b1 = db.prepare("SELECT amount, fps_reference, status FROM bookings WHERE id='b1'").get();
  ok(b1.amount === 150 && !b1.fps_reference && b1.status === "pending_payment", "FPS 冇改金額、冇寫參考、狀態不變");
  ok(!db.prepare("SELECT amount FROM transactions WHERE fps_reference='REF123'").get(), "冇新增 FPS 交易");

  const r4 = await call(fps, { id: "u2", role: "user" }, { booking_id: "b1", fps_reference: "HACK", amount: 150 });
  ok(r4.statusCode === 403 && r4.body.code === "FPS_PAYME_PAUSED", "其他人的 FPS 提交同樣暫停，唔會改到單");
  ok(db.prepare("SELECT fps_reference FROM bookings WHERE id='b2'").get().fps_reference === "OLD-FPS", "舊 FPS 參考保留");

  // 4. PayMe 同樣暫停
  const payme = get("/payme");
  const r5 = await call(payme, { id: "u1", role: "user" }, { booking_id: "b1", payme_reference: "PM123", amount: 1 });
  ok(r5.statusCode === 403 && r5.body.code === "FPS_PAYME_PAUSED", "新 PayMe 提交被暫停");
  ok(db.prepare("SELECT amount, payme_reference FROM bookings WHERE id='b1'").get().payme_reference == null, "PayMe 冇寫參考，金額仍在");
  ok(db.prepare("SELECT amount FROM bookings WHERE id='b1'").get().amount === 150, "PayMe 後 amount 仍 150");

  // 5. 已確認／已取消嘅單唔會被新提交改狀態
  db.prepare("UPDATE bookings SET status='confirmed', payment_status='paid' WHERE id='b1'").run();
  const r6 = await call(fps, { id: "u1", role: "user" }, { booking_id: "b1", fps_reference: "REF999" });
  ok(r6.statusCode === 403 && r6.body.code === "FPS_PAYME_PAUSED", "已確認單再提交 FPS 被暫停");
  ok(db.prepare("SELECT status FROM bookings WHERE id='b1'").get().status === "confirmed", "已確認單狀態冇被降回 pending_payment");

  db.prepare("UPDATE bookings SET status='cancelled', payment_status='refunded' WHERE id='b2'").run();
  const r7 = await call(payme, { id: "u2", role: "user" }, { booking_id: "b2", payme_reference: "PM999" });
  ok(r7.statusCode === 403 && r7.body.code === "FPS_PAYME_PAUSED", "已取消單再提交 PayMe 被暫停");
  ok(db.prepare("SELECT status, fps_reference FROM bookings WHERE id='b2'").get().status === "cancelled", "已取消單狀態不變");
  ok(db.prepare("SELECT fps_reference FROM bookings WHERE id='b2'").get().fps_reference === "OLD-FPS", "已取消舊 FPS 參考仍在");

  const src = fs.readFileSync(path.join(__dirname, "../src/routes/payments.js"), "utf8");
  ok(/金額一律由伺服器按 booking 計算/.test(src), "checkout 有伺服器計價");
  ok(/booking_ids/.test(src), "支援多 booking 付款");
  const mb = fs.readFileSync(path.join(__dirname, "..", "..", "frontend-v2", "my-bookings.html"), "utf8");
  ok(/confirm-payment/.test(mb) && /stripe.*success/.test(mb), "Stripe 返回後會主動確認付款");

  console.log(fail === 0 ? "\n🎉 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})();

#!/usr/bin/env node
/**
 * 學員付款入口：信用卡 + Credits 扣儲值；FPS／PayMe 暫停；
 * 教練現金只限私域學生；Stripe Checkout 到期對齊未付款席位。
 */
const path = require("path");
const os = require("os");
const fs = require("fs");

process.env.JWT_SECRET = "test-student-card-credits-0123456789abcdef";
process.env.STRIPE_MODE = "test";
process.env.STRIPE_TEST_SK = "";
process.env.STRIPE_SECRET_KEY = "";
process.env.STRIPE_LIVE_SK = "";
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-card-credits-" + Date.now() + ".db");

const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

function call(handler, { user, body, params } = {}) {
  const res = { statusCode: 200 };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (x) => { res.body = x; return res; };
  const out = handler({ user: user || { id: "u1", role: "user" }, body: body || {}, params: params || {}, headers: {} }, res);
  return Promise.resolve(out).then(() => res);
}

(async () => {
  await initDatabase();
  try { updateDatabase(); } catch (e) {}
  const { getDb } = require("../src/services/database");
  const db = getDb();
  const stripeHold = require("../src/services/stripe-hold");
  const { releaseExpiredHolds } = require("../src/services/booking-service");
  const { grantCreditsTopup } = require("../src/services/stripe-orders");
  const bookingQr = require("../src/services/booking-qr");

  db.prepare("INSERT INTO users (id,email,name,phone,role,credits,is_coach) VALUES ('coach','c@t.hk','教練','90000001','coach',0,1)").run();
  db.prepare("INSERT INTO users (id,email,name,phone,role,credits) VALUES ('own','o@t.hk','自己學生','91110001','user',0)").run();
  db.prepare("INSERT INTO users (id,email,name,phone,role,credits) VALUES ('pub','p@t.hk','公域學生','91110002','user',25)").run();
  db.prepare("INSERT INTO users (id,email,name,phone,role,credits) VALUES ('stu','s@t.hk','增值學生','91110003','user',0)").run();
  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,status,max_participants) VALUES ('cl1','coach','伸展','樂齡',60,100,10,'active',8)").run();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('s1','cl1',datetime('now','+2 day'),datetime('now','+2 day','+1 hour'),8,0,'available')").run();
  try { require("../src/services/coach-affiliate").bindStudent(db, "own", "coach"); } catch (e) { console.log(e.message); }

  const payments = require("../src/routes/payments");
  const credits = require("../src/routes/credits");
  const guest = require("../src/routes/guest");
  const pick = (router, p) => {
    const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods.post);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };

  console.log("\n🧪 1. 新 FPS／PayMe 拒絕，舊參考保留");
  db.prepare("INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,fps_reference,payment_method) VALUES ('old','OLD1','pub','s1','cl1','pending_payment','pending',100,'FPS-OLD','fps')").run();
  const fps = await call(pick(payments, "/fps"), { user: { id: "pub" }, body: { booking_id: "old", fps_reference: "NEW" } });
  ok(fps.statusCode === 403 && fps.body.code === "FPS_PAYME_PAUSED", "FPS 403 暫停", fps.body);
  ok(db.prepare("SELECT fps_reference, status FROM bookings WHERE id='old'").get().fps_reference === "FPS-OLD", "舊 FPS 參考未改");
  const top = await call(pick(credits, "/topup"), { user: { id: "stu" }, body: { amount: 100, method: "payme", reference: "PM999" } });
  ok(top.statusCode === 403 && top.body.code === "FPS_PAYME_PAUSED", "Credits FPS／PayMe 增值被拒", top.body);
  ok(db.prepare("SELECT COUNT(*) n FROM credit_topup_orders WHERE user_id='stu'").get().n === 0, "冇新增待確認增值單");
  const guestPay = await call(pick(guest, "/payment"), { body: { method: "fps", reference: "G1", booking_id: "old" } });
  ok(guestPay.statusCode === 403 && guestPay.body.code === "FPS_PAYME_PAUSED", "訪客 FPS 提交被拒", guestPay.body);

  console.log("\n🧪 2. Stripe Checkout 到期對齊席位");
  db.prepare("INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,created_at) VALUES ('bpay','ZP-PAY','stu','s1','cl1','pending_payment','pending',100,datetime('now'))").run();
  const before = Date.now();
  const aligned = stripeHold.alignCheckoutExpiry(db, ["bpay"], before);
  const row = db.prepare("SELECT hold_until, stripe_checkout_expires_at FROM bookings WHERE id='bpay'").get();
  const expMs = stripeHold.parseUtc(row.stripe_checkout_expires_at);
  const holdMs = stripeHold.parseUtc(row.hold_until);
  ok(aligned.extended && aligned.expiresAtUnix === Math.floor(expMs / 1000), "寫低 Checkout 到期");
  ok(expMs - before >= 30 * 60 * 1000 && expMs - before <= 32 * 60 * 1000, "到期係 Stripe 下限 30 分鐘再加 1 分鐘誤差", expMs - before);
  ok(holdMs - expMs === stripeHold.GRACE_MINUTES * 60 * 1000, "席位比 Checkout 長一個 webhook 寬限", holdMs - expMs);
  const again = stripeHold.alignCheckoutExpiry(db, ["bpay"], before);
  const row2 = db.prepare("SELECT stripe_checkout_expires_at FROM bookings WHERE id='bpay'").get();
  ok(!again.extended && row2.stripe_checkout_expires_at === row.stripe_checkout_expires_at, "未夠 30 分鐘前唔再延長");
  let closeErr = null;
  try { stripeHold.alignCheckoutExpiry(db, ["bpay"], before + 10 * 60 * 1000); } catch (e) { closeErr = e; }
  ok(closeErr && closeErr.code === "CHECKOUT_WINDOW_CLOSING", "剩唔夠 30 分鐘就唔開新 Checkout", closeErr && closeErr.code);
  ok(db.prepare("SELECT stripe_checkout_expires_at e FROM bookings WHERE id='bpay'").get().e === row.stripe_checkout_expires_at, "拒絕之後到期時間冇被推後");
  db.prepare("UPDATE bookings SET hold_until=datetime('now','-1 minute') WHERE id='bpay'").run();
  releaseExpiredHolds(db, "s1");
  ok(db.prepare("SELECT status FROM bookings WHERE id='bpay'").get().status === "pending_payment", "Checkout 未過期時，hold_until 過咗都唔釋放席位");
  db.prepare("UPDATE bookings SET stripe_checkout_expires_at=datetime('now','-10 minutes'), hold_until=datetime('now','-1 minute') WHERE id='bpay'").run();
  releaseExpiredHolds(db, "s1");
  ok(db.prepare("SELECT status FROM bookings WHERE id='bpay'").get().status === "cancelled", "Checkout 同寬限都過咗先釋放");
  db.prepare("INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,hold_until,created_at) VALUES ('late','ZP-LATE','stu','s1','cl1','pending_payment','pending',100,datetime('now','-2 minutes'),datetime('now','-20 minutes'))").run();
  let lateErr = null;
  try { stripeHold.alignCheckoutExpiry(db, ["late"]); } catch (e) { lateErr = e; }
  ok(lateErr && lateErr.code === "SEAT_HOLD_EXPIRED", "席位已釋放就唔開新 Checkout", lateErr && lateErr.code);
  const checkout = await call(pick(payments, "/stripe/create-checkout"), { user: { id: "stu" }, body: { booking_id: "late", amount: 1 } });
  ok(checkout.statusCode === 409 && checkout.body.code === "SEAT_HOLD_EXPIRED", "create-checkout 拒絕過期席位", checkout.body);

  console.log("\n🧪 3. 信用卡增值自動入賬，而且只入一次");
  const session = {
    id: "cs_test_topup_1",
    payment_status: "paid",
    amount_total: 2500,
    metadata: {
      kind: "credits_topup",
      user_id: "stu",
      original_amount_hkd: "25",
      payable_hkd: "25",
      discount_percent: "0",
      credits: "2.5",
    },
  };
  const g1 = grantCreditsTopup(session);
  const g2 = grantCreditsTopup(session);
  ok(g1.ok && g1.credits === 2.5 && !g1.already, "HK$25 入 2.5 Credits", g1);
  ok(g2.ok && g2.already, "同一 session 第二次唔再加", g2);
  ok(Number(db.prepare("SELECT credits FROM users WHERE id='stu'").get().credits) === 2.5, "餘額 2.5");
  ok(db.prepare("SELECT COUNT(*) n FROM credit_transactions WHERE user_id='stu' AND source='topup'").get().n === 1, "流水只有一筆");
  const mismatch = grantCreditsTopup(Object.assign({}, session, { id: "cs_bad", amount_total: 100 }));
  ok(!mismatch.ok && mismatch.error === "AMOUNT_MISMATCH", "實付唔符唔入賬", mismatch);
  ok(Number(db.prepare("SELECT credits FROM users WHERE id='stu'").get().credits) === 2.5, "錯額唔加點");

  console.log("\n🧪 4. 教練現金只限私域學生，並確認席位");
  try { db.exec("CREATE TABLE IF NOT EXISTS attendances (id TEXT PRIMARY KEY, session_id TEXT, booking_id TEXT, student_name TEXT, status TEXT, checkin_time TEXT, notes TEXT, updated_by TEXT, created_at TEXT, updated_at TEXT)"); } catch (e) {}
  const walkin = require("../src/routes/coach-walkin").handleWalkIn;
  const stranger = await call(walkin, { user: { id: "coach", role: "coach" }, body: { session_id: "s1", student_name: "外人", contact_phone: "91110002", payment_method: "cash", amount: 100 } });
  ok(stranger.statusCode === 403 && stranger.body.code === "NOT_OWN_STUDENT", "公域學生唔可以記現金", stranger.body);
  const fpsWalk = await call(walkin, { user: { id: "coach", role: "coach" }, body: { session_id: "s1", student_name: "自己學生", contact_phone: "91110001", payment_method: "fps", amount: 100 } });
  ok(fpsWalk.statusCode === 403 && fpsWalk.body.code === "FPS_PAYME_PAUSED", "現場 FPS 暫停", fpsWalk.body);
  const beforeEnrolled = db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s1'").get().n;
  const cash = await call(walkin, { user: { id: "coach", role: "coach" }, body: { session_id: "s1", student_name: "自己學生", contact_phone: "91110001", payment_method: "cash", amount: 100 } });
  ok(cash.statusCode === 201 && cash.body.status === "confirmed" && cash.body.payment_status === "paid", "私域現金確認", cash.body);
  const bk = db.prepare("SELECT status, payment_status, payment_method FROM bookings WHERE id=?").get(cash.body.booking_id);
  ok(bk && bk.status === "confirmed" && bk.payment_status === "paid" && bk.payment_method === "walkin_cash", "預約已確認已付款", bk);
  ok(db.prepare("SELECT enrolled_count n FROM class_schedules WHERE id='s1'").get().n === beforeEnrolled + 1, "席位有留低");
  ok(db.prepare("SELECT COUNT(*) n FROM coach_student_ledger WHERE booking_id=? AND source='walkin_cash'").get(cash.body.booking_id).n === 1, "記入教練私人帳");
  const verified = bookingQr.verify(cash.body.qr_secure);
  ok(verified.ok && verified.bookingId === cash.body.booking_id, "沿用現有課堂 QR，冇新產品", verified);
  ok(String(cash.body.qr_path || "").includes("/api/bookings/") && String(cash.body.qr_path).endsWith("/qr"), "指向現有 QR API", cash.body.qr_path);

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/booking.html"), "utf8");
  const buy = fs.readFileSync(path.join(__dirname, "../../frontend-v2/buy-credits.html"), "utf8");
  ok(/<b>信用卡<\/b>/.test(page) && !/信用卡 \/ FPS \/ PayMe/.test(page), "預約頁付款方式係信用卡");
  ok(/payMethod = "card"/.test(page) && !/\[\["fps","轉數快 FPS"\]/.test(page), "付款頁唔再列出 FPS／PayMe");
  ok(/topup-checkout/.test(buy) && !/api\.post\("\/credits\/topup"/.test(buy), "增值頁走信用卡");

  console.log(bad ? `\n❌ ${bad} 失敗，${pass} 通過` : `\n✅ ${pass} 通過`);
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

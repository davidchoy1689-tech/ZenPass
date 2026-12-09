#!/usr/bin/env node
/**
 * Stripe 付款要寫入 bookings.payment_method = 'stripe'。
 * 舊單如果方式空白但有 stripe_payment_intent_id，取消要走卡退款，唔好落入 FPS 人手隊列。
 * FPS／PayMe 取消仍然係 pending 人手退款。唔改已有退款列，亦唔會打去真實 Stripe。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

process.env.JWT_SECRET = "test-secret-stripe-refund-0123456789abcdef";
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-stripe-method-" + Date.now() + ".db");
delete process.env.STRIPE_SECRET_KEY;
delete process.env.STRIPE_TEST_SK;
delete process.env.STRIPE_LIVE_SK;

const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");
initDatabase();
updateDatabase();

const { getDb } = require("../src/services/database");
const db = getDb();
const svc = require("../src/services/booking-service");
const stripeSvc = require("../src/services/stripe");
const payments = require("../src/routes/payments");
const adminRouter = require("../src/routes/admin");

let pass = 0;
let bad = 0;
const ok = (c, m, x) => {
  if (c) { pass++; console.log("  ✅ " + m); }
  else { bad++; console.log("  ❌ " + m, x == null ? "" : x); }
};

const iso = (h) => new Date(Date.now() + h * 3600e3).toISOString().replace("T", " ").slice(0, 19);
const stripeCalls = [];
let webhookEvent = null;
const origClient = stripeSvc.client;
const origWebhookSecret = stripeSvc.webhookSecret;
stripeSvc.client = () => ({
  refunds: {
    create: async (body, opts) => {
      stripeCalls.push({ body, opts });
      return { id: "re_mock_" + stripeCalls.length };
    },
  },
  webhooks: {
    constructEvent: () => webhookEvent,
  },
});
stripeSvc.webhookSecret = () => "whsec_unit_test_not_placeholder";

function handler(router, routePath, method) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error("冇呢條 route: " + method + " " + routePath);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

function mockRes() {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (x) => { res.body = x; return res; };
  res.send = (x) => { res.body = x; return res; };
  return res;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cancel(id, uid) {
  const out = svc.cancelBooking({
    params: { id },
    body: { reason: "測試取消" },
    user: { id: uid, role: "user" },
    headers: {},
    ip: "127.0.0.1",
  });
  return Promise.resolve(out);
}

db.prepare("INSERT INTO users (id,email,name,phone,role,credits) VALUES ('u1','u1@t.hk','學生一','91110001','user',0)").run();
db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,commission_rate) VALUES ('coach','c@t.hk','教練','90000001','coach',1,0.8)").run();
db.prepare("INSERT INTO users (id,email,name,phone,role) VALUES ('admin','admin@t.hk','管理員','90000002','admin')").run();
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,status,max_participants) VALUES ('cl','coach','伸展班','樂齡',60,150,15,'active',8)").run();

function schedule(id, hours) {
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES (?, 'cl', ?, ?, 8, 1, 'available')")
    .run(id, iso(hours), iso(hours + 1));
}
function booking(row) {
  db.prepare(`INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,payment_type,amount,created_at)
    VALUES (?, ?, 'u1', ?, 'cl', ?, ?, 'single', ?, datetime('now'))`)
    .run(row.id, row.ref, row.schedule, row.status, row.payStatus, row.amount);
  if (row.method) db.prepare("UPDATE bookings SET payment_method=? WHERE id=?").run(row.method, row.id);
  if (row.pi) db.prepare("UPDATE bookings SET stripe_payment_intent_id=? WHERE id=?").run(row.pi, row.id);
}

(async () => {
  console.log("\n🧪 Stripe 確認寫入 payment_method\n");
  schedule("s-pay", 96);
  booking({ id: "b-pay", ref: "ZP-PAY", schedule: "s-pay", status: "pending_payment", payStatus: "pending", amount: 150 });
  const confirmRes = mockRes();
  await payments.completeStripePayment({ user: { id: "u1" } }, confirmRes, ["b-pay"], "pi_confirm_1", 150);
  const paid = db.prepare("SELECT status, payment_status, payment_method, stripe_payment_intent_id FROM bookings WHERE id='b-pay'").get();
  ok(confirmRes.statusCode === 200 && confirmRes.body && confirmRes.body.status === "confirmed" && confirmRes.body.payment_status === "paid", "確認回應維持 confirmed／paid", confirmRes.body);
  ok(confirmRes.body && !Object.prototype.hasOwnProperty.call(confirmRes.body, "payment_method"), "確認回應冇加新欄位");
  ok(paid && paid.status === "confirmed" && paid.payment_status === "paid" && paid.payment_method === "stripe" && paid.stripe_payment_intent_id === "pi_confirm_1", "completeStripePayment 寫入 payment_method=stripe", paid);
  const tx = db.prepare("SELECT payment_method FROM transactions WHERE stripe_payment_intent_id='pi_confirm_1'").get();
  ok(tx && tx.payment_method === "stripe", "交易紀錄仍然係 stripe");

  const guestSrc = fs.readFileSync(path.join(__dirname, "../src/routes/guest.js"), "utf8");
  ok(/completeStripePayment\(/.test(guestSrc), "訪客 Stripe 確認行同一條 completeStripePayment");

  console.log("\n🧪 Webhook checkout.session.completed 都寫入 stripe\n");
  schedule("s-wh", 96);
  booking({ id: "b-wh", ref: "ZP-WH", schedule: "s-wh", status: "pending_payment", payStatus: "pending", amount: 150 });
  webhookEvent = {
    type: "checkout.session.completed",
    data: {
      object: {
        id: "cs_test_1",
        amount_total: 15000,
        payment_intent: "pi_wh_1",
        metadata: { booking_id: "b-wh", booking_ids: "b-wh", user_id: "u1", class_name: "伸展班" },
      },
    },
  };
  const wh = handler(payments, "/stripe/webhook", "post");
  const whRes = mockRes();
  await wh({ headers: { "stripe-signature": "t=test" }, body: Buffer.from("{}") }, whRes);
  const whRow = db.prepare("SELECT status, payment_status, payment_method, stripe_payment_intent_id FROM bookings WHERE id='b-wh'").get();
  ok(whRes.statusCode === 200 && whRes.body && whRes.body.received === true, "webhook 回 received", whRes.body);
  ok(whRow && whRow.status === "confirmed" && whRow.payment_status === "paid" && whRow.payment_method === "stripe" && whRow.stripe_payment_intent_id === "pi_wh_1", "webhook 寫入 payment_method=stripe", whRow);

  console.log("\n🧪 取消：空白方式 + Stripe intent 走卡退款；FPS／PayMe 仍然人手\n");
  schedule("s-old", 96);
  booking({ id: "b-old", ref: "ZP-OLD", schedule: "s-old", status: "cancelled", payStatus: "paid", amount: 90, method: "fps" });
  db.prepare(`INSERT INTO refund_logs (id, booking_id, user_id, amount, currency, payment_method, reason, initiated_by, approved_by, status, created_at)
    VALUES ('rf-old','b-old','u1',90,'HKD','fps','舊退款紀錄','system','system','pending',datetime('now'))`).run();
  const oldBefore = db.prepare("SELECT * FROM refund_logs WHERE id='rf-old'").get();

  schedule("s-card", 96);
  booking({ id: "b-card", ref: "ZP-CARD", schedule: "s-card", status: "confirmed", payStatus: "paid", amount: 180, pi: "pi_old_card" });
  ok(!db.prepare("SELECT payment_method p FROM bookings WHERE id='b-card'").get().p, "舊卡單 payment_method 係空白");

  schedule("s-fps", 48);
  booking({ id: "b-fps", ref: "ZP-FPS", schedule: "s-fps", status: "confirmed", payStatus: "paid", amount: 140, method: "fps" });
  schedule("s-payme", 96);
  booking({ id: "b-payme", ref: "ZP-PAYME", schedule: "s-payme", status: "confirmed", payStatus: "paid", amount: 160, method: "payme" });
  schedule("s-blank", 96);
  booking({ id: "b-blank", ref: "ZP-BLANK", schedule: "s-blank", status: "confirmed", payStatus: "paid", amount: 100 });
  schedule("s-late", 10);
  booking({ id: "b-late", ref: "ZP-LATE", schedule: "s-late", status: "confirmed", payStatus: "paid", amount: 140, method: "fps" });

  const cardOut = await cancel("b-card", "u1");
  ok(cardOut.status === 200 && cardOut.body && cardOut.body.fee_rate === 0, "開課前 72 小時以上仍然全退", cardOut.body);
  await sleep(80);
  const cardLog = db.prepare("SELECT payment_method, status, amount, transfer_reference FROM refund_logs WHERE booking_id='b-card'").get();
  const cardStripe = stripeCalls.filter((c) => c.body && c.body.payment_intent === "pi_old_card");
  ok(cardLog && cardLog.payment_method === "stripe" && Number(cardLog.amount) === 180, "空白方式 + intent 的退款方法係 stripe", cardLog);
  ok(cardStripe.length === 1 && cardStripe[0].body.amount === 18000, "有叫 Stripe refunds.create，金額係全額 cents", cardStripe[0] && cardStripe[0].body);
  ok(cardLog && cardLog.status === "completed" && cardLog.transfer_reference === "re_mock_1", "卡退款成功後完成，唔留喺人手隊列", cardLog);
  ok(db.prepare("SELECT payment_status p FROM bookings WHERE id='b-card'").get().p === "refunded", "卡退款成功後 booking 先變 refunded");
  ok(db.prepare("SELECT COUNT(*) n FROM refund_logs WHERE booking_id='b-card' AND status='pending' AND payment_method='fps'").get().n === 0, "呢張卡單冇落入 FPS 待轉賬");

  const callsAfterCard = stripeCalls.length;
  const fpsOut = await cancel("b-fps", "u1");
  await sleep(40);
  const fpsLog = db.prepare("SELECT payment_method, status, amount FROM refund_logs WHERE booking_id='b-fps'").get();
  ok(fpsOut.status === 200 && fpsOut.body && fpsOut.body.fee_rate === 0.5, "24–72 小時仍然退 50%", fpsOut.body);
  ok(fpsLog && fpsLog.payment_method === "fps" && fpsLog.status === "pending" && Number(fpsLog.amount) === 70, "FPS 取消係 pending 人手退款，金額一半", fpsLog);
  ok(db.prepare("SELECT payment_status p, cancellation_fee f FROM bookings WHERE id='b-fps'").get().p === "paid", "FPS 未轉賬前 payment_status 仍係 paid");
  ok(stripeCalls.length === callsAfterCard, "FPS 取消冇叫 Stripe");

  const callsAfterFps = stripeCalls.length;
  const paymeOut = await cancel("b-payme", "u1");
  await sleep(40);
  const paymeLog = db.prepare("SELECT payment_method, status, amount FROM refund_logs WHERE booking_id='b-payme'").get();
  ok(paymeOut.status === 200 && paymeOut.body && paymeOut.body.fee_rate === 0, "PayMe 全退政策不變", paymeOut.body);
  ok(paymeLog && paymeLog.payment_method === "payme" && paymeLog.status === "pending" && Number(paymeLog.amount) === 160, "PayMe 取消係 pending 人手退款", paymeLog);
  ok(stripeCalls.length === callsAfterFps, "PayMe 取消冇叫 Stripe");

  const blankOut = await cancel("b-blank", "u1");
  await sleep(40);
  const blankLog = db.prepare("SELECT payment_method, status FROM refund_logs WHERE booking_id='b-blank'").get();
  ok(blankOut.status === 200, "空白方式、冇卡號都可以取消");
  ok(blankLog && blankLog.payment_method === "fps" && blankLog.status === "pending", "空白又冇 Stripe intent 仍然當 FPS 人手退款", blankLog);

  const lateOut = await cancel("b-late", "u1");
  ok(lateOut.status === 200 && lateOut.body && lateOut.body.fee_rate === 1, "24 小時內仍然不設退款", lateOut.body);
  ok(db.prepare("SELECT COUNT(*) n FROM refund_logs WHERE booking_id='b-late'").get().n === 0, "24 小時內冇開退款");

  const oldAfter = db.prepare("SELECT * FROM refund_logs WHERE id='rf-old'").get();
  ok(JSON.stringify(oldAfter) === JSON.stringify(oldBefore), "已有退款列冇被改寫", oldAfter);

  console.log("\n🧪 管理員取消時段：空白方式 + Stripe intent 都走卡退款\n");
  schedule("s-adm", 96);
  booking({ id: "b-adm", ref: "ZP-ADM", schedule: "s-adm", status: "confirmed", payStatus: "paid", amount: 150, pi: "pi_admin_card" });
  const callsBeforeAdmin = stripeCalls.length;
  const adminCancel = handler(adminRouter, "/schedules/:sid/cancel", "post");
  const adminRes = mockRes();
  await adminCancel({
    params: { sid: "s-adm" },
    body: { reason: "天氣" },
    user: { id: "admin", role: "admin" },
    headers: {},
    ip: "127.0.0.1",
  }, adminRes);
  await sleep(80);
  const admLog = db.prepare("SELECT payment_method, status, amount FROM refund_logs WHERE booking_id='b-adm'").get();
  const admStripe = stripeCalls.filter((c) => c.body && c.body.payment_intent === "pi_admin_card");
  ok(adminRes.body && adminRes.body.success === true, "管理員取消時段成功", adminRes.body);
  ok(admLog && admLog.payment_method === "stripe" && Number(admLog.amount) === 150, "管理員取消空白卡單都記 stripe", admLog);
  ok(admStripe.length === 1, "管理員取消有叫 Stripe，唔係 FPS 人手隊列");
  ok(stripeCalls.length === callsBeforeAdmin + 1, "管理員取消只多一次 Stripe 呼叫");
  ok(JSON.stringify(db.prepare("SELECT * FROM refund_logs WHERE id='rf-old'").get()) === JSON.stringify(oldBefore), "管理員取消都冇改舊退款列");

  ok(stripeCalls.length >= 1 && stripeCalls.every((c) => String(c.body.payment_intent).startsWith("pi_")), "測試只用 mock Stripe，冇打去真實帳戶", stripeCalls.length);

  stripeSvc.client = origClient;
  stripeSvc.webhookSecret = origWebhookSecret;
  console.log(`\n${bad === 0 ? "✅" : "❌"} ${pass} passed, ${bad} failed`);
  try { fs.unlinkSync(process.env.DB_PATH); } catch (e) {}
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error(e);
  stripeSvc.client = origClient;
  stripeSvc.webhookSecret = origWebhookSecret;
  process.exit(1);
});

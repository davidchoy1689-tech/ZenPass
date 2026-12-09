#!/usr/bin/env node
/**
 * 學生只有 Credits：
 *   HK$25 增值 = 2.5 Credits（任何等級都全額收費）
 *   HK$555 私人時段保持 HK$555／55.5 Credits，預約扣 Credits 唔扣 Pass
 *   通行證、點數包、月費會籍唔可以新買
 */
process.env.JWT_SECRET = "test-single-credits-product-secret-32chars";
const os = require("os");
const path = require("path");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-credits-only-" + Date.now() + ".db");
delete process.env.NODE_ENV;

require("../src/config/init-db")();
require("../src/config/update-db")();

const express = require("express");
const jwt = require("jsonwebtoken");
const { getDb } = require("../src/services/database");
const passes = require("../src/services/passes");
const bookingService = require("../src/services/booking-service");
const { grantEntitlements } = require("../src/services/membership-catalog");
const fs = require("fs");
const pp = require("../src/utils/private-pricing");

const db = getDb();
passes.ensureSchema(db);

function user(id, extra) {
  db.prepare(
    `INSERT INTO users (id,email,name,phone,role,token_version,credits,is_coach,coach_verified,loyalty_tier)
     VALUES (?,?,?,?,?,0,?,?,?,?)`,
  ).run(
    id,
    id + "@t.hk",
    id,
    extra.phone,
    extra.role || "user",
    extra.credits || 0,
    extra.is_coach || 0,
    extra.coach_verified == null ? 1 : extra.coach_verified,
    extra.tier || "bronze",
  );
}
user("stu", { phone: "60007101", credits: 0, tier: "bronze" });
user("silver", { phone: "60007102", credits: 0, tier: "silver" });
user("admin", { phone: "60007103", role: "admin", credits: 0 });
user("coach", { phone: "60007104", role: "coach", is_coach: 1, coach_verified: 1, credits: 0 });
user("buyer", { phone: "60007105", credits: 100, tier: "bronze" });

const issued = passes.issuePass(db, {
  userId: "buyer",
  studentName: "陳大文",
  phone: "60007105",
  totalCredits: 8,
  pricePaid: 960,
  validDays: 90,
});
const passId = issued.pass.id;

const app = express();
app.use(express.json());
app.use("/api", require("../src/routes/private-slots"));
app.use("/api", require("../src/routes/buddy"));
app.use("/api/credits", require("../src/routes/credits"));
app.use("/api/passes", require("../src/routes/passes"));
app.use("/api/membership-orders", require("../src/routes/membership-orders"));
app.use("/api/bookings", require("../src/routes/bookings"));

let passN = 0;
let failN = 0;
const ok = (c, m, x) => {
  if (c) {
    passN++;
    console.log("  ✅ " + m);
  } else {
    failN++;
    console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x));
  }
};
const tok = (id, role) => jwt.sign({ id, role: role || "user", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
async function call(method, p, body, id, role) {
  const r = await fetch(base + p, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: id ? "Bearer " + tok(id, role) : "",
    },
    body: body == null ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await r.json(); } catch (e) { data = null; }
  return { status: r.status, data };
}

let base;
const server = app.listen(0, async () => {
  base = "http://127.0.0.1:" + server.address().port;
  try {
    console.log("🧪 增值 HK$25 = 2.5 Credits");
    const { creditsFor } = require("../src/routes/credits");
    ok(creditsFor(25).credits === 2.5 && creditsFor(25).bonus === 0, "HK$25 = 2.5，冇贈送");
    ok(creditsFor(1000).credits === 100 && creditsFor(1000).bonus === 0, "HK$1000 = 100，套餐紅利已停");
    const quote = await call("GET", "/api/credits/packages?amount=25");
    ok(quote.status === 200 && quote.data.data.quote.credits === 2.5, "報價 2.5", quote.data && quote.data.data && quote.data.data.quote);
    ok(!quote.data.data.packages.length, "不再提供預設套餐金額");
    const quoteSilver = await call("GET", "/api/credits/packages?amount=100", null, "silver");
    const sq = quoteSilver.data && quoteSilver.data.data && quoteSilver.data.data.quote;
    ok(quoteSilver.status === 200 && sq && sq.payable_hkd === 100 && sq.discount_percent === 0 && sq.credits === 10, "銀牌都係全額 HK$100 = 10 Credits", sq);
    ok(quoteSilver.data.data.discount_percent === 0, "方案折扣 0%");

    const top = await call("POST", "/api/credits/topup", { amount: 25, method: "fps", reference: "FPS25TEST" }, "stu");
    ok(top.status === 403 && top.data.code === "FPS_PAYME_PAUSED", "新 FPS 增值被暫停", top.data);
    ok(db.prepare("SELECT COUNT(*) n FROM credit_topup_orders WHERE reference='FPS25TEST'").get().n === 0, "冇新 FPS 增值單");
    db.prepare(
      `INSERT INTO credit_topup_orders (id, user_id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, status)
       VALUES ('ord25','stu',25,25,0,2.5,0,'fps','FPS25TEST','pending')`,
    ).run();
    const row = db.prepare("SELECT credits, original_amount_hkd, amount_hkd FROM credit_topup_orders WHERE id='ord25'").get();
    ok(Number(row.credits) === 2.5 && Number(row.original_amount_hkd) === 25, "舊單上記 2.5／購買價值 25", row);

    const conf = await call("POST", "/api/credits/admin/ord25/confirm", {}, "admin", "admin");
    ok(conf.status === 200 && conf.data.credits_added === 2.5, "確認舊單入賬 2.5", conf.data);
    ok(Number(db.prepare("SELECT credits FROM users WHERE id='stu'").get().credits) === 2.5, "餘額 2.5");

    console.log("🧪 舊折扣單仍按落單時的 Credits 入賬");
    db.prepare(
      `INSERT INTO credit_topup_orders (id, user_id, amount_hkd, original_amount_hkd, discount_percent, credits, bonus_credits, method, reference, status)
       VALUES ('ord100','silver',95,100,5,10,0,'fps','FPS100SILVER','pending')`,
    ).run();
    const confS = await call("POST", "/api/credits/admin/ord100/confirm", {}, "admin", "admin");
    ok(confS.status === 200 && Number(db.prepare("SELECT credits FROM users WHERE id='silver'").get().credits) === 10, "確認舊銀牌單仍然 10 Credits", confS.data);

    console.log("🧪 已停售產品拒絕新購買");
    const pack = await call("POST", "/api/credits/pass-order", { pack: "popular", method: "fps", reference: "PACK1" }, "stu");
    ok(pack.status === 410 && pack.data.code === "PRODUCT_DISCONTINUED", "點數包拒絕", pack.data);
    const checkout = await call("POST", "/api/credits/create-checkout", { pack_id: "starter" }, "stu");
    ok(checkout.status === 410 && checkout.data.code === "PRODUCT_DISCONTINUED", "點數包 Stripe 拒絕", checkout.data);
    const fps = await call("POST", "/api/passes/fps-order", { pass_plan_id: "pack_4", reference: "PASS520" }, "stu");
    ok(fps.status === 410 && fps.data.code === "PRODUCT_DISCONTINUED", "4 堂 Pass 拒絕", fps.data);
    const buddy = await call("POST", "/api/buddy/create-group", {}, "stu");
    ok(buddy.status === 410 && buddy.data && buddy.data.code === "PRODUCT_DISCONTINUED", "Buddy Pass 拒絕", buddy.data);
    const mem = await call("POST", "/api/membership-orders", { plan_key: "lite", method: "fps", reference: "MEM299" }, "stu");
    ok(mem.status === 410 && mem.data.code === "PRODUCT_DISCONTINUED", "月費會籍拒絕", mem.data);
    const redeem = await call("POST", "/api/bookings/redeem-pass", { pass_id: passId, schedule_id: "x", class_id: "y" }, "buyer");
    ok(redeem.status === 410 && redeem.data.code === "PRODUCT_DISCONTINUED", "扣堂預約拒絕", redeem.data);
    ok(Number(db.prepare("SELECT COUNT(*) c FROM memberships").get().c) === 0, "冇新會籍列");

    console.log("🧪 HK$555 私人時段");
    const priced = pp.validatePrivatePrice(db, 55500);
    ok(priced.ok && priced.credits === 55.5 && priced.price_cents === 55500, "定價帶保持 55500／55.5", priced);
    ok(!pp.validatePrivatePrice(db, 49950).ok, "49.95 credits 唔會被進位進帶");
    ok(!pp.validatePrivatePrice(db, 60440).ok, "60.44 credits 唔會被捨入留喺帶內");
    const schedSrc = fs.readFileSync(path.join(__dirname, "../src/routes/coach-scheduling.js"), "utf8");
    const merchSrc = fs.readFileSync(path.join(__dirname, "../src/routes/merchant.js"), "utf8");
    ok(/hkdToCredits\(priceCents \/ 100\)/.test(schedSrc) && !/Math\.round\(priceCents \/ 1000\)/.test(schedSrc), "教練開班 credits_cost 用 2 位小數");
    ok(/hkdToCredits\(price \/ 100\)/.test(merchSrc) && !/Math\.round\(price \/ 1000\)/.test(merchSrc), "商戶拋售 credits_cost 用 2 位小數");

    const day = new Date(Date.now() + 6 * 86400000 + 8 * 3600000).toISOString().slice(0, 10);
    const made = await call("POST", "/api/coach/slots/batch-create", {
      venue_name: "測試館",
      district: "灣仔",
      date: day,
      time_ranges: [{ start: "15:00", end: "16:00" }],
      price_cents: 55500,
      pass_units_required: 3,
      max_attendees: 1,
      course_title: "一對一 HK555",
    }, "coach", "coach");
    ok(made.status === 201 && made.data.count === 1, "教練開到 HK$555 時段", made.data);
    const cls = db.prepare("SELECT price_hkd, price_hkd_cents, credits_cost FROM classes WHERE coach_id='coach' ORDER BY created_at DESC LIMIT 1").get();
    ok(Number(cls.price_hkd) === 555 && Number(cls.price_hkd_cents) === 55500 && Number(cls.credits_cost) === 55.5, "價錢冇被改寫，Credits 55.5", cls);

    const beforePass = Number(db.prepare("SELECT remaining_credits FROM user_passes WHERE id=?").get(passId).remaining_credits);
    const beforeCr = Number(db.prepare("SELECT credits FROM users WHERE id='buyer'").get().credits);
    const booked = await call("POST", "/api/bookings/book-private-slot", {
      slot_id: made.data.created[0].slot_id,
      attendee_user_id: "buyer",
    }, "buyer");
    ok(booked.status === 201 && booked.data.payment_type === "credits" && booked.data.credits_charged === 55.5, "私人預約扣 55.5 Credits", booked.data);
    const afterCr = Number(db.prepare("SELECT credits FROM users WHERE id='buyer'").get().credits);
    ok(Math.round((beforeCr - afterCr) * 100) / 100 === 55.5, `餘額 ${beforeCr} → ${afterCr}`);
    const afterPass = Number(db.prepare("SELECT remaining_credits FROM user_passes WHERE id=?").get(passId).remaining_credits);
    ok(afterPass === beforePass, "Pass 堂數冇扣");
    const bk = db.prepare("SELECT payment_type, amount, amount_cents FROM bookings WHERE id=?").get(booked.data.booking_id);
    ok(bk.payment_type === "credits" && Number(bk.amount) === 555 && Number(bk.amount_cents) === 55500, "訂單保留 HK$555", bk);
    const cancelled = await call("POST", "/api/bookings/" + booked.data.booking_id + "/cancel", { reason: "user_self_cancel" }, "buyer");
    ok(cancelled.status === 200, "72 小時外取消成功", cancelled.data);
    ok(Number(db.prepare("SELECT credits FROM users WHERE id='buyer'").get().credits) === beforeCr, "全數退回 Credits");
    ok(db.prepare("SELECT status FROM coach_availability_slots WHERE id=?").get(made.data.created[0].slot_id).status === "available", "私人時段重新開放");

    const refused = bookingService.createBooking({
      user: { id: "buyer" },
      body: { schedule_id: "none", class_id: "none", payment_type: "pass", pass_id: passId },
      ip: "127.0.0.1",
      headers: {},
    });
    ok(refused.status === 410 && refused.body.code === "PRODUCT_DISCONTINUED", "createBooking 拒絕 pass");

    console.log("🧪 取消政策唔再睇會籍");
    grantEntitlements("buyer", "gold", "2099-01-01T00:00:00.000Z");
    ok(bookingService.resolveCancellationFeeRate("buyer", 10, bookingService.cancellationFeeRate(10, db)) === 1, "不足 24 小時仍然 100%");
    ok(bookingService.resolveCancellationFeeRate("buyer", 36, bookingService.cancellationFeeRate(36, db)) === 0.5, "24–72 小時仍然 50%");
    ok(bookingService.resolveCancellationFeeRate("buyer", 80, bookingService.cancellationFeeRate(80, db)) === 0, "72 小時或以上仍然 0%");
  } catch (e) {
    failN++;
    console.error("  ❌ 測試中斷", e && e.stack || e);
  } finally {
    server.close();
    console.log(`\n📊 ${passN} passed / ${failN} failed`);
    process.exit(failN ? 1 : 0);
  }
});

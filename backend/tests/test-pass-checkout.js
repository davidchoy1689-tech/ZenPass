#!/usr/bin/env node
/** Phase 2.1 — 4 堂 Pass 線上購買／自動發卡 */
process.env.JWT_SECRET = "***".repeat(48);
const os = require("os");
const path = require("path");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-passcheckout-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0;
let bad = 0;
const ok = (c, m, x) => {
  c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x)));
};

const { getDb } = require("../src/services/database");
const passes = require("../src/services/passes");
const fw = require("../src/services/family-wallet");
const db = getDb();
passes.ensureSchema(db);
fw.ensureSchema(db);

db.prepare("INSERT INTO users (id,email,name,phone,role) VALUES ('daughter','d@t.hk','陳小姐','60002001','user')").run();
db.prepare("INSERT INTO users (id,email,name,phone,role) VALUES ('father','f@t.hk','陳大文','60002002','user')").run();
db.prepare("INSERT INTO family_groups (id,owner_user_id,group_name) VALUES ('fg1','daughter','陳氏家庭')").run();
db.prepare("INSERT INTO family_members (id,family_group_id,member_user_id,relation_title,can_consume_pass) VALUES ('fm1','fg1','father','father',1)").run();

console.log("🧪 1. 方案與金額");
ok(passes.PASS_PLANS.pack_4.price_cents === 52000 && passes.PASS_PLANS.pack_4.units === 4, "4 堂 = HK$520 / 52000 cents");
ok(passes.PASS_PLANS.pack_4.valid_days === 60, "4 堂有效期 60 天");
ok(passes.PASS_PLANS.pack_8.price_cents === 96000 && passes.PASS_PLANS.pack_8.units === 8, "8 堂 = HK$960 / 8 堂");
ok(passes.resolvePlan("pack_4_pain_relief").id === "pack_4", "規格 key pack_4_pain_relief 可解析");
ok(passes.resolvePlan("pack_8_pain_relief").price_cents === 96000, "規格 key pack_8_pain_relief 可解析");

console.log("🧪 2. 新購買拒絕；凍結前的卡仍在");
const r1 = passes.fulfillPassPurchase(db, {
  userId: "daughter",
  planId: "pack_4",
  familyGroupId: "fg1",
  paymentIntentId: "pi_test_phase21_001",
});
ok(!r1.ok && r1.code === "PRODUCT_DISCONTINUED", "新購買拒絕發卡", r1);
ok(db.prepare("SELECT COUNT(*) c FROM user_passes WHERE payment_intent_id=?").get("pi_test_phase21_001").c === 0, "拒絕時不寫新卡");
db.prepare(
  `INSERT INTO user_passes (id, user_id, user_phone, student_name, total_credits, remaining_credits,
                            price_paid, status, expires_at, notes, created_by, owner_user_id, family_group_id,
                            payment_intent_id, pass_type)
   VALUES ('pass_hist_1','daughter','60002001','陳小姐',4,4,520,'active', datetime('now','+60 days'),
           'online:pack_4','daughter','daughter','fg1','pi_test_phase21_001','pack_4')`,
).run();
const row = db.prepare("SELECT * FROM user_passes WHERE payment_intent_id=?").get("pi_test_phase21_001");
ok(row && Number(row.total_credits) === 4 && Number(row.remaining_credits) === 4, "歷史 Pass 4 堂仍在帳上");
ok(Number(row.price_paid) === 520, "實付 HK$520 記錄正確");
ok(row.family_group_id === "fg1" && row.owner_user_id === "daughter", "自動綁定家庭群組與付款人");
ok(row.pass_type === "pack_4" && row.notes === "online:pack_4", "Pass 類型與來源正確");

console.log("🧪 3. Webhook / 回跳重複處理");
const r2 = passes.fulfillPassPurchase(db, {
  userId: "daughter",
  planId: "pack_4",
  familyGroupId: "fg1",
  paymentIntentId: "pi_test_phase21_001",
});
ok(r2.ok && r2.duplicated, "同一 payment intent 重複呼叫 → 回傳原卡");
ok(db.prepare("SELECT COUNT(*) c FROM user_passes WHERE payment_intent_id=?").get("pi_test_phase21_001").c === 1, "只會有一張 Pass");

console.log("🧪 4. 家庭扣堂連動");
const applicable = fw.findApplicablePass(db, "father");
ok(applicable && applicable.source === "family" && applicable.pass.id === row.id, "父親可扣女兒家庭 Pass", applicable && applicable.source);
const badge = fw.describePass(db, "father", row.id);
ok(badge.pass_type === "family" && badge.display_badge.includes("陳小姐") && badge.remaining_units === 4, "Roster badge 正確");

console.log("🧪 5. 安全與錯誤處理");
const badPlan = passes.fulfillPassPurchase(db, { userId: "daughter", planId: "hack", paymentIntentId: "pi_x" });
ok(!badPlan.ok && badPlan.error === "PASS_PLAN_INVALID", "無效方案拒絕");
const badOwner = passes.fulfillPassPurchase(db, { userId: "father", planId: "pack_4", familyGroupId: "fg1", paymentIntentId: "pi_y" });
ok(!badOwner.ok && badOwner.code === "PRODUCT_DISCONTINUED", "非付款人亦不可再開新家庭 Pass");
const noFriend = passes.fulfillPassPurchase(db, { userId: "father", planId: "pack_4", paymentIntentId: "pi_z" });
ok(!noFriend.ok && noFriend.code === "PRODUCT_DISCONTINUED", "個人 Pass 亦不可新買");
ok(db.prepare("SELECT COUNT(*) c FROM user_passes WHERE payment_intent_id IN ('pi_y','pi_z')").get().c === 0, "拒絕的新單不落庫");

console.log("🧪 5b. FPS 新單亦拒絕");
const fps = passes.fulfillPassPurchase(db, { userId: "daughter", planId: "pack_4", familyGroupId: "fg1", paymentIntentId: "fps_order_1" });
ok(!fps.ok && fps.code === "PRODUCT_DISCONTINUED", "FPS 確認不再發新家庭 Pass");
const fps2 = passes.fulfillPassPurchase(db, { userId: "daughter", planId: "pack_4", familyGroupId: "fg1", paymentIntentId: "fps_order_1" });
ok(!fps2.ok && fps2.code === "PRODUCT_DISCONTINUED", "重複 FPS 確認仍然拒絕，不會發卡");
const beforePrice = db.prepare("SELECT COUNT(*) c FROM user_passes").get().c;
const fpsPrice = passes.fulfillPassPurchase(db, { userId: "daughter", planId: "pack_4", paymentIntentId: "fps_order_price", pricePaid: 500 });
ok(!fpsPrice.ok && fpsPrice.code === "PRODUCT_DISCONTINUED" && db.prepare("SELECT COUNT(*) c FROM user_passes").get().c === beforePrice, "FPS 新單不入賬");

console.log("🧪 6. API / Webhook / 前端接線");
const fs = require("fs");
const route = fs.readFileSync(path.join(__dirname, "../src/routes/passes.js"), "utf8");
ok(/create-checkout/.test(route) && /complete-checkout/.test(route), "Pass 購買 API 已存在");
ok(/session\.payment_status !== "paid"/.test(route), "回跳會驗證 Stripe 已付款");
ok(/session\.amount_total\) !== plan\.price_cents/.test(route), "會驗證實付金額");
ok(/fps-order/.test(route) && /admin\/orders\/:id\/confirm/.test(route), "FPS 落單／後台確認 API 已存在");
ok(/DUPLICATE_ORDER/.test(route) && /ALREADY_PROCESSED/.test(route), "FPS 單防重複提交＋原子確認");
ok(/checkout\/create-intent/.test(route) && /checkout\/complete/.test(route), "規格 PaymentIntent 端點已存在");
ok(/automatic_payment_methods/.test(route), "PaymentIntent 啟用 Apple Pay／自動支付方式");
const pay = fs.readFileSync(path.join(__dirname, "../src/routes/payments.js"), "utf8");
ok(/pass_purchase/.test(pay) && /fulfillPassPurchase/.test(pay), "Stripe webhook 會自動發卡");
ok(/payment_intent\.succeeded/.test(pay) && /product_type === "user_pass"/.test(pay), "PaymentIntent webhook 會自動發卡");
const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/pass.html"), "utf8");
ok(!/4 堂全家健康通行 Pass/.test(page) && !/HK\$520/.test(page), "pass.html 已移除 4 堂 $520 購卡卡");
ok(!/8 堂家庭共享大包/.test(page) && !/Buddy Pass/.test(page) && !/data-buy=/.test(page), "pass.html 已移除 8 堂、Buddy 同點數包");
ok(!/passes\/checkout\/create-intent/.test(page) && !/id="payModal"/.test(page) && !/id="buyFamilyPass"/.test(page), "pass.html 已無結賬或購卡控制");
ok(/已停售/.test(page) && /href="buy-credits\.html"/.test(page), "pass.html 停售通告連去 Credits 增值");
ok(!/api\.post\("\/passes\/fps-order"/.test(page), "前端唔再提交新 FPS 購卡");
const admin = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin-ops.html"), "utf8");
ok(/loadPassOrders/.test(admin) && /passes\/admin\/orders/.test(admin), "後台有 FPS 購卡待確認面板");
const fam = fs.readFileSync(path.join(__dirname, "../../frontend-v2/family.html"), "utf8");
ok(!/購買 4 堂 Pass/.test(fam) && !/pass\.html\?group=/.test(fam), "家庭頁不再有快速購卡 CTA");
ok(/新課堂請用 Credits/.test(fam), "家庭頁新課堂改用 Credits");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

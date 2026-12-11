#!/usr/bin/env node
/** Phase 2.1-UI — Apple Pay/Google Pay Elements、錯誤本地化、購卡後家庭導航 */
process.env.JWT_SECRET = "***".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-ui-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };
const { getDb } = require("../src/services/database");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
require("../src/services/passes").ensureSchema(db);
require("../src/services/family-wallet").ensureSchema(db);
require("../src/services/phone-gate").ensureSchema(db);

db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,commission_rate,token_version) VALUES ('nophone','n@t.hk','無電話','','user',0,0,0,0)").run();
db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,commission_rate,token_version) VALUES ('u1','u1@t.hk','陳小姐','91234567','user',0,0,0,0)").run();
db.prepare("INSERT INTO family_groups (id,owner_user_id,group_name) VALUES ('fg1','u1','陳氏家庭')").run();
const token = (id) => jwt.sign({ id, role: "user", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

// 模擬 Stripe（唔會真收錢）
const stripeSvc = require("../src/services/stripe");
const origClient = stripeSvc.client;
stripeSvc.client = () => ({
  paymentIntents: {
    create: async (opts) => ({ id: "pi_ui_1", client_secret: "pi_ui_1_secret_test", amount: opts.amount, metadata: opts.metadata, status: "requires_payment_method" }),
    retrieve: async () => ({ id: "pi_ui_1", status: "succeeded", currency: "hkd", amount: 52000, amount_received: 52000, metadata: { product_type: "user_pass", plan_key: "pack_4", owner_user_id: "u1", family_group_id: "fg1" } }),
  },
});

const app = express();
app.use(express.json());
app.use("/api/passes", require("../src/routes/passes"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = (tk) => ({ authorization: ["Bea", "rer "].join("") + tk, "content-type": "application/json" });
  const post = (u, b, tk) =>
    fetch(base + u, {
      method: "POST",
      headers: { ...auth(tk), "Idempotency-Key": require("crypto").randomUUID() },
      body: JSON.stringify(b),
    }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 購卡頁不再提供 Express Checkout");
  const html = fs.readFileSync(path.join(__dirname, "../../frontend-v2/pass.html"), "utf8");
  ok(!html.includes("expressCheckout") && !html.includes("js.stripe.com/v3"), "已無 Express Checkout／Stripe.js");
  ok(!html.includes('elements.create("payment"') && !html.includes("applePay"), "已無 Payment Element／Apple Pay");
  ok(!html.includes("/api/public/config") && !/pk_(test|live)_[A-Za-z0-9]{8,}/.test(html), "不再讀 PK，亦無硬編碼 key");
  ok(/已停售/.test(html) && /href="buy-credits\.html"/.test(html), "停售通告連去 Credits 增值");
  ok(!/4 堂全家健康通行 Pass|id="payModal"|id="buyFamilyPass"|data-buy=/.test(html), "已無 4 堂卡、點數包同結賬");

  console.log("🧪 2. 新 Pass 購買被拒絕，頁面不再導去購卡");
  let r = await post("/api/passes/checkout/create-intent", { plan_key: "pack_4" }, token("nophone"));
  ok(r.status === 410 && r.body.code === "PRODUCT_DISCONTINUED", "無電話亦不可開新單", r.body);
  ok(!/code === "PHONE_REQUIRED"/.test(html) && !/verify-phone\.html\?next=pass\.html/.test(html), "頁面不再把驗證導去購卡");
  r = await post("/api/passes/checkout/create-intent", { plan_key: "pack_4", family_group_id: "fg1" }, token("u1"));
  ok(r.status === 410 && r.body.code === "PRODUCT_DISCONTINUED", "有電話同樣拒絕新 Pass", r.body);
  ok(!r.body.client_secret, "不會發出 PaymentIntent");

  console.log("🧪 3. 頁面已無拒付結賬 UI");
  ok(!html.includes("card_declined") && !html.includes("立即付款 HK$ 520"), "已無拒付文案同 HK$520 付款按鈕");
  ok(!html.includes('redirect: "if_required"') && !html.includes('paymentIntent.status === "succeeded"'), "已無 Stripe confirm 流程");

  console.log("🧪 4. 家庭頁仍顯示舊卡；新 complete 被拒絕");
  ok(!html.includes("/family.html?just_purchased=1") && !html.includes("setup=1&just_purchased=1"), "購卡頁不再跳去剛購買");
  const fam = fs.readFileSync(path.join(__dirname, "../../frontend-v2/family.html"), "utf8");
  ok(fam.includes("just_purchased") && fam.includes("payment_success"), "family 讀 just_purchased / payment_success");
  ok(fam.includes("付款成功") && fam.includes("剩餘"), "顯示成功 Toast＋剩餘堂數");
  ok(fam.includes("setup") && fam.includes("addMember("), "setup=1 自動引導加家人");
  ok(fam.includes("scrollIntoView") && fam.includes("gname"), "無群組時聚焦建立表單");

  r = await post("/api/passes/checkout/complete", { payment_intent_id: "pi_ui_1" }, token("u1"));
  ok(r.status === 410 && r.body.code === "PRODUCT_DISCONTINUED", "complete 不再發卡", { status: r.status, body: r.body });
  const again = await post("/api/passes/checkout/complete", { payment_intent_id: "pi_ui_1" }, token("u1"));
  ok(again.status === 410 && again.body.code === "PRODUCT_DISCONTINUED", "重複 complete 仍然拒絕");
  ok(db.prepare("SELECT COUNT(*) n FROM user_passes WHERE payment_intent_id='pi_ui_1'").get().n === 0, "不會因 complete 新增 Pass");

  stripeSvc.client = origClient;
  console.log("\n📊 結果: " + pass + " passed / " + bad + " failed");
  server.close();
  process.exit(bad ? 1 : 0);
});

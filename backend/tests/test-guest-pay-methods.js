#!/usr/bin/env node
/* 訪客付款：唔好向未登入客人承諾未開通嘅信用卡，亦唔好打一條必定 401 嘅 pending-op。 */
const fs = require("fs");
const path = require("path");
const express = require("express");

process.env.STRIPE_MODE = "test";
process.env.STRIPE_TEST_SK = "";
process.env.STRIPE_SECRET_KEY = "";
process.env.STRIPE_LIVE_SK = "";

const root = path.join(__dirname, "../..");
const booking = fs.readFileSync(path.join(root, "frontend-v2/booking.html"), "utf8");
const footer = fs.readFileSync(path.join(root, "frontend-v2/assets/footer.js"), "utf8");
const guest = fs.readFileSync(path.join(__dirname, "../src/routes/guest.js"), "utf8");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("  ✅ " + m); } else { fail++; console.log("  ❌ " + m); } };

ok(/idempotencyKeyFor\(\{ localOnly: true \}\)/.test(booking), "訪客結賬唔打 pending-op");
ok(/timeoutMs: 20000/.test(booking) && /正在保留名額/.test(booking), "訪客按鈕有進度同逾時");
ok(/仍然處理緊/.test(booking), "慢回應會改文案，唔係一直處理中");
ok(/撳下面先會鎖定名額/.test(booking), "未落單前唔話名額已保留");
ok(/\/guest\/payment-methods/.test(booking), "跟伺服器決定訪客可唔可以用卡");
ok(!/aria-label="八達通/.test(footer) && !/aria-label="AlipayHK/.test(footer), "頁尾唔再宣傳八達通／AlipayHK");
ok(!/aria-label="轉數快 FPS"/.test(footer) && !/aria-label="PayMe"/.test(footer), "頁尾唔再提供 FPS 同 PayMe");
ok(/轉數快 FPS 同 PayMe 已暫停/.test(footer), "頁尾講明 FPS／PayMe 已暫停");
ok(/zp-pay-card/.test(footer) && /data-pay-card/.test(footer) && /methods\.card !== true/.test(footer), "信用卡標誌預設收起，Stripe 開通先顯示");
ok(!/八達通銀包/.test(booking), "轉數快說明唔再叫人開八達通銀包");
ok(fs.existsSync(path.join(root, "frontend-v2/contact.html")) && fs.existsSync(path.join(root, "frontend-v2/refund.html")), "有公開聯絡同退款頁");
const refund = fs.readFileSync(path.join(root, "frontend-v2/refund.html"), "utf8");
ok(/72 小時/.test(refund) && /24–72 小時/.test(refund) && /不足 24 小時/.test(refund) && /會籍附加權益/.test(refund), "退款頁同 72／24 規則一致");
const nginx = fs.readFileSync(path.join(root, "deploy/nginx.conf"), "utf8");
ok(/server_name www\.zenpass\.hk;/.test(nginx) && /return 301 https:\/\/zenpass\.hk\$request_uri;/.test(nginx), "nginx 將 www 轉去 apex");
const sitemap = fs.readFileSync(path.join(root, "frontend-v2/sitemap.xml"), "utf8");
ok(sitemap.includes("https://zenpass.hk/contact.html") && sitemap.includes("https://zenpass.hk/refund.html") && !sitemap.includes("coming-soon.html"), "sitemap 有聯絡／退款，冇猜到嘅死連結");
ok(/CARD_NOT_CONFIGURED/.test(guest) && /payment-methods/.test(guest), "未設定 Stripe 時有明確拒絕碼");

const app = express();
app.use(express.json());
app.use("/api/guest", require("../src/routes/guest"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const methods = await fetch(base + "/api/guest/payment-methods").then((r) => r.json());
  ok(methods.success && methods.methods.fps === false && methods.methods.payme === false && methods.methods.card === false && methods.fps_payme === "paused", "未設定 Stripe：FPS／PayMe 暫停，信用卡未開", JSON.stringify(methods));
  const checkout = await fetch(base + "/api/guest/stripe/create-checkout", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "nope", booking_ids: ["b1"] }),
  }).then(async (r) => ({ status: r.status, data: await r.json() }));
  ok(checkout.status === 503 && checkout.data.code === "CARD_NOT_CONFIGURED", "未設定 Stripe 唔會開 Checkout", checkout);
  server.close();
  console.log(fail ? `\n❌ ${fail} 失敗` : `\n✅ ${pass} 通過`);
  process.exit(fail ? 1 : 0);
});

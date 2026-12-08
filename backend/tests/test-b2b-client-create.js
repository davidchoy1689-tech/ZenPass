#!/usr/bin/env node
/** B2B 建立企業客戶：平台管理員、驗證、審計、後台表單 */
process.env.JWT_SECRET = "b2b-client-create-test-secret-0123456789";
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-b2b-client-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };
const { getDb } = require("../src/services/database");
const b2b = require("../src/services/b2b-corporate");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
b2b.ensureSchema(db);

let phoneSeq = 62002001;
function addUser(id, name, role) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,commission_rate,token_version,is_active) VALUES (?,?,?,?,?,0,0,0,0,1)")
    .run(id, id + "@t.hk", name, String(phoneSeq++), role || "user");
}
addUser("plat", "平台管理員", "admin");
addUser("boss", "超級管理員", "super_admin");
addUser("pm", "平台經理", "platform_manager");
addUser("staff", "平台職員", "platform_staff");
addUser("audit", "核數", "auditor");
addUser("mem", "一般會員", "member");
addUser("spoof", "假管理員", "platform_staff");
const token = (id, role = "user") => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

function clientCount() {
  return Number(db.prepare("SELECT COUNT(*) c FROM corporate_clients").get().c || 0);
}
function auditsFor(id) {
  return db.prepare("SELECT * FROM audit_log WHERE action_type='corporate.client_created' AND entity_id=?").all(id);
}
function createdAudits() {
  return db.prepare("SELECT id FROM audit_log WHERE action_type='corporate.client_created'").all();
}

const app = express();
app.use(express.json());
app.use("/api", require("../src/routes/b2b"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = (tk) => (tk ? { authorization: "Bearer " + tk } : {});
  const post = (body, tk) => fetch(base + "/api/admin/corporate/clients", {
    method: "POST",
    headers: { "content-type": "application/json", ...auth(tk) },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const get = (tk) => fetch(base + "/api/admin/corporate/clients", { headers: auth(tk) })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  const payload = (over) => Object.assign({
    company_name: "禪流科技有限公司",
    allowed_email_domains: ["ZenPass.HK", "@zenpass.hk", "acme.hk"],
    business_reg_no: "12345678",
    billing_contact_name: "陳大文",
    billing_email: "billing@zenpass.hk",
  }, over || {});

  console.log("🧪 1. 只限平台管理員／super_admin");
  let before = clientCount();
  let auditsBefore = createdAudits().length;
  let r = await post(payload(), null);
  ok(r.status === 401, "未登入 → 401", r.status);
  r = await post(payload(), token("pm", "platform_manager"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED" && !r.body.required_permission, "平台經理（有 finance.pricing.write）→ 403 ADMIN_REQUIRED", r.body);
  r = await post(payload(), token("staff", "platform_staff"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "platform_staff → 403", r.body);
  r = await post(payload(), token("audit", "auditor"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "auditor → 403", r.body);
  r = await post(payload(), token("mem", "member"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "member → 403", r.body);
  r = await post(payload(), token("spoof", "admin"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "JWT 寫 admin 但資料庫係 platform_staff → 403", r.body);
  ok(clientCount() === before && createdAudits().length === auditsBefore, "被拒唔會寫企業或審計");

  console.log("🧪 2. 驗證失敗");
  before = clientCount();
  auditsBefore = createdAudits().length;
  r = await post(payload({ company_name: " " }), token("plat", "admin"));
  ok(r.status === 400 && r.body.code === "COMPANY_NAME_REQUIRED" && r.body.error === "請填公司名稱", "空公司名 → COMPANY_NAME_REQUIRED", r.body);
  r = await post(payload({ company_name: "禪" }), token("plat", "admin"));
  ok(r.status === 400 && r.body.code === "COMPANY_NAME_REQUIRED", "公司名少於兩個字 → COMPANY_NAME_REQUIRED", r.body);
  r = await post({ company_name: "禪流科技", allowed_email_domains: [] }, token("boss", "super_admin"));
  ok(r.status === 400 && r.body.code === "DOMAINS_REQUIRED" && r.body.error === "請填至少一個工作電郵域名", "空域名陣列 → DOMAINS_REQUIRED", r.body);
  r = await post({ company_name: "禪流科技", allowed_email_domains: " , @ , " }, token("plat", "admin"));
  ok(r.status === 400 && r.body.code === "DOMAINS_REQUIRED", "空白域名字串 → DOMAINS_REQUIRED", r.body);
  ok(clientCount() === before && createdAudits().length === auditsBefore, "驗證失敗唔會寫企業或審計");

  console.log("🧪 3. admin 建立成功，用後端預設，並寫審計");
  r = await post(payload(), token("plat", "admin"));
  ok(r.status === 201 && r.body.success === true && r.body.company_name === "禪流科技有限公司", "admin → 201", r.body);
  ok(Array.isArray(r.body.allowed_email_domains) && r.body.allowed_email_domains.join(",") === "zenpass.hk,acme.hk", "域名去重、轉小寫、去掉 @", r.body.allowed_email_domains);
  const row = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(r.body.id);
  ok(!!row && row.business_reg_no === "12345678" && row.billing_contact_name === "陳大文" && row.billing_email === "billing@zenpass.hk", "商業登記同帳單資料有寫入", row && { br: row.business_reg_no, name: row.billing_contact_name, email: row.billing_email });
  ok(row && row.contract_tier === "gold_discount_10" && Number(row.discount_percent) === 10 && Number(row.monthly_quota_units) === 4, "合約級別、折扣、每月堂數用預設", row && { tier: row.contract_tier, discount: row.discount_percent, quota: row.monthly_quota_units });
  ok(row && Number(row.credit_pool_cents) === 0 && row.status === "active", "預付款池係 0，狀態生效", row && { pool: row.credit_pool_cents, status: row.status });
  const audits = auditsFor(r.body.id);
  ok(audits.length === 1 && audits[0].user_id === "plat" && audits[0].entity_type === "corporate_client" && audits[0].description === "建立企業客戶", "audit_log 記錄建立企業", audits[0] && { user: audits[0].user_id, desc: audits[0].description });
  const nv = JSON.parse(audits[0].new_values || "{}");
  ok(nv.name === "禪流科技有限公司" && Array.isArray(nv.domains) && nv.domains.join(",") === "zenpass.hk,acme.hk", "審計含公司名同域名", nv);

  console.log("🧪 4. super_admin 可以用逗號字串建立，列表睇到");
  r = await post({
    company_name: "另一間公司",
    allowed_email_domains: "Other.TEST, @other.test",
    business_reg_no: "",
    billing_contact_name: "",
    billing_email: "",
  }, token("boss", "super_admin"));
  ok(r.status === 201 && r.body.allowed_email_domains.join(",") === "other.test", "super_admin 接受逗號字串域名", r.body);
  const second = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(r.body.id);
  ok(second && Number(second.credit_pool_cents) === 0 && second.contract_tier === "gold_discount_10" && Number(second.discount_percent) === 10 && Number(second.monthly_quota_units) === 4, "留空欄位仍用預設，池餘額 0", second && { pool: second.credit_pool_cents, tier: second.contract_tier });
  ok(auditsFor(r.body.id).length === 1 && auditsFor(r.body.id)[0].user_id === "boss", "super_admin 的建立有審計");
  const list = await get(token("plat", "admin"));
  const names = ((list.body && list.body.clients) || []).map((c) => c.company_name);
  ok(list.status === 200 && names.includes("禪流科技有限公司") && names.includes("另一間公司"), "列表包含兩間新企業", names);

  console.log("🧪 5. 後台表單只俾平台管理員，舊企業分頁未改");
  const adminHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin.html"), "utf8");
  const dash = fs.readFileSync(path.join(__dirname, "../../frontend-v2/corporate-dashboard.html"), "utf8");
  const routeSrc = fs.readFileSync(path.join(__dirname, "../src/routes/b2b.js"), "utf8");
  const tabStart = adminHtml.indexOf("async function b2bRolesTab");
  const tabEnd = adminHtml.indexOf("function paintB2bClients");
  const tab = adminHtml.slice(tabStart, tabEnd);
  const submitStart = adminHtml.indexOf("async function submitB2bClient");
  const submit = adminHtml.slice(submitStart, tabStart);
  const createStart = routeSrc.indexOf('router.post("/admin/corporate/clients",');
  const createEnd = routeSrc.indexOf('router.post("/admin/corporate/clients/:id/topup"');
  const createSrc = routeSrc.slice(createStart, createEnd);
  ok(tab.includes("if (!isB2bRoleAdmin())") && tab.indexOf('id="b2bCreateForm"') > tab.indexOf("if (!isB2bRoleAdmin())"), "建立表單只喺平台管理員檢查通過後先渲染");
  ok(tab.includes("建立 B2B 企業") && tab.includes("公司名稱") && tab.includes("工作電郵域名") && tab.includes("商業登記號碼") && tab.includes("帳單聯絡人") && tab.includes("帳單電郵"), "表單欄位齊");
  ok(submit.includes('api.post("/admin/corporate/clients"') && submit.includes("formatB2bCreateError") && submit.includes("b2bRolesTab()"), "成功後重新載入列表，失敗顯示後端錯誤");
  ok(adminHtml.includes("function formatB2bCreateError") && adminHtml.includes("d.code"), "錯誤訊息帶後端 code（例如 COMPANY_NAME_REQUIRED）");
  ok(!/credit_pool|contract_tier|discount_percent|monthly_quota_units|topup/.test(submit), "表單唔傳合約、配額或充值");
  ok(submit.includes("company_name:") && submit.includes("allowed_email_domains:") && submit.includes("business_reg_no:") && submit.includes("billing_contact_name:") && submit.includes("billing_email:"), "表單只傳五個欄位");
  ok(adminHtml.includes('if (cur === "corp") return listGeneric("/corporate/companies", "companies", corpRow, "企業")'), "舊企業分頁未改");
  ok(!dash.includes("b2bCreateForm") && !dash.includes("建立 B2B 企業"), "HR 看板沒有建立企業表單");
  ok(createSrc.includes("isAdminUser(db, req.user.id)") && createSrc.includes("ADMIN_REQUIRED") && !createSrc.includes("finance.pricing.write") && createSrc.includes("corporate.client_created"), "建立端點改為 isAdminUser，審計仍在");
  ok(/router\.post\("\/admin\/corporate\/clients\/:id\/topup", authenticateToken, requirePermission\("finance\.payout\.process"\)/.test(routeSrc), "充值端點未改");
  ok(routeSrc.includes("LAST_HR") || routeSrc.includes("countVerifiedHrs"), "最後一位 HR 保護仍在路由");

  console.log("\n📊 結果: " + pass + " passed / " + bad + " failed");
  server.close();
  process.exit(bad ? 1 : 0);
});

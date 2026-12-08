#!/usr/bin/env node
/** B2B 企業員工角色：平台管理員、審計、最後一位已驗證 HR */
process.env.JWT_SECRET = "b2b-employee-role-test-secret-0123456789";
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-b2b-role-" + Date.now() + ".db");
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

let phoneSeq = 62001001;
function addUser(id, name, role) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,commission_rate,token_version,is_active) VALUES (?,?,?,?,?,0,0,0,0,1)")
    .run(id, id + "@t.hk", name, String(phoneSeq++), role || "user");
}
addUser("plat", "平台管理員", "admin");
addUser("boss", "超級管理員", "super_admin");
addUser("pm", "平台經理", "platform_manager");
addUser("hrMain", "張 HR");
addUser("hrExtra", "李擁有者");
addUser("mem", "陳小明");
addUser("dis", "已停用 HR");
const token = (id, role = "user") => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

function addClient(id, name, domain) {
  db.prepare(`INSERT INTO corporate_clients (id,company_name,business_reg_no,allowed_email_domains,billing_contact_name,billing_email,contract_tier,discount_percent,monthly_quota_units,credit_pool_cents,status)
              VALUES (?,?,?,?,?,?,?,?,?,?,'active')`)
    .run(id, name, "BR-" + id, JSON.stringify([domain]), "HR", "hr@" + domain, "gold_discount_10", 10, 4, 0);
}
addClient("corpR", "角色公司", "role.test");
addClient("corpOther", "另一公司", "other.test");

const month = b2b.hktMonthKey();
function addEmployee(id, corporateId, userId, email, role, status) {
  db.prepare(`INSERT INTO corporate_employees (id,corporate_id,user_id,work_email,monthly_quota_units,consumed_units_this_month,quota_month,status,role)
              VALUES (?,?,?,?,4,0,?,?,?)`).run(id, corporateId, userId, email, month, status || "verified", role);
}
addEmployee("e-hrMain", "corpR", "hrMain", "hr.main@role.test", "hr");
addEmployee("e-hrExtra", "corpR", "hrExtra", "owner.lee@role.test", "owner");
addEmployee("e-mem", "corpR", "mem", "ming.chan@role.test", "member");
addEmployee("e-dis", "corpR", "dis", "old.hr@role.test", "hr", "disabled");
addEmployee("e-other", "corpOther", "mem", "ming.other@other.test", "member");

function roleOf(id) {
  return db.prepare("SELECT role, status FROM corporate_employees WHERE id=?").get(id);
}
function roleAudits(id) {
  return db.prepare("SELECT * FROM audit_log WHERE action_type='corporate.employee_role_changed' AND entity_id=? ORDER BY created_at ASC").all(id);
}

const app = express();
app.use(express.json());
app.use("/api", require("../src/routes/b2b"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = (tk) => (tk ? { authorization: "Bearer " + tk } : {});
  const post = (url, body, tk) => fetch(base + url, {
    method: "POST",
    headers: { "content-type": "application/json", ...auth(tk) },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const roleUrl = (corp, emp) => `/api/admin/corporate/clients/${corp}/employees/${emp}/role`;

  console.log("🧪 1. 非平台管理員不能設定角色");
  let r = await post(roleUrl("corpR", "e-mem"), { role: "hr" });
  ok(r.status === 401, "未登入 → 401", r.status);
  r = await post(roleUrl("corpR", "e-mem"), { role: "hr", force: true }, token("pm", "platform_manager"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "平台經理（即使 force）→ 403", r.body);
  r = await post(roleUrl("corpR", "e-mem"), { role: "hr" }, token("hrMain"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "企業 HR → 403", r.body);
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "member" }, token("mem"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "一般員工 → 403", r.body);
  ok(roleOf("e-mem").role === "member" && roleOf("e-hrMain").role === "hr", "被拒後角色未變");

  console.log("🧪 2. 角色變更寫入審計；非法／找不到");
  r = await post(roleUrl("corpR", "e-mem"), { role: "boss" }, token("plat", "admin"));
  ok(r.status === 400 && r.body.code === "INVALID_ROLE", "非法角色 → 400", r.body.code);
  r = await post(roleUrl("corpR", "missing"), { role: "hr" }, token("plat", "admin"));
  ok(r.status === 404 && r.body.code === "EMPLOYEE_NOT_FOUND", "找不到員工 → 404", r.body.code);
  r = await post(roleUrl("corpOther", "e-mem"), { role: "hr" }, token("plat", "admin"));
  ok(r.status === 404 && r.body.code === "EMPLOYEE_NOT_FOUND", "員工不屬於該企業 → 404", r.body.code);
  r = await post(roleUrl("corpR", "e-mem"), { role: "hr" }, token("plat", "admin"));
  ok(r.status === 200 && r.body.success && r.body.already === false && r.body.role === "hr" && !r.body.forced, "平台 admin 可把員工設為 HR", r.body);
  ok(roleOf("e-mem").role === "hr", "DB 角色已是 hr");
  let audits = roleAudits("e-mem");
  ok(audits.length === 1 && audits[0].user_id === "plat", "audit_log 記錄操作者", audits.map((a) => a.user_id));
  const oldV = JSON.parse(audits[0].old_values || "{}");
  const newV = JSON.parse(audits[0].new_values || "{}");
  ok(oldV.role === "member" && newV.role === "hr" && newV.corporate_id === "corpR" && newV.force !== true, "審計含舊角色與新角色，一般變更不記 force", { oldV, newV });
  r = await post(roleUrl("corpR", "e-mem"), { role: "hr" }, token("boss", "super_admin"));
  ok(r.status === 200 && r.body.already === true, "重複設定同一角色 → already", r.body);
  ok(roleAudits("e-mem").length === 1, "重複設定不重寫 audit");

  console.log("🧪 3. 多於一位已驗證 HR 時可以降級其中一位");
  ok(b2b.countVerifiedHrs(db, "corpR") === 3, "已驗證 HR 有 3 位（hr／owner／剛升的 HR），停用 HR 不計", b2b.countVerifiedHrs(db, "corpR"));
  r = await post(roleUrl("corpR", "e-hrExtra"), { role: "member" }, token("plat", "admin"));
  ok(r.status === 200 && r.body.role === "member" && !r.body.forced, "多位 HR 時可把擁有者降為員工", r.body);
  ok(roleOf("e-hrExtra").role === "member", "擁有者已降為 member");
  ok(b2b.countVerifiedHrs(db, "corpR") === 2, "降一位後仍有已驗證 HR");
  const extraAudit = roleAudits("e-hrExtra");
  ok(extraAudit.length === 1 && JSON.parse(extraAudit[0].old_values).role === "owner" && JSON.parse(extraAudit[0].new_values).force !== true, "降級其中一位有審計且無 force", extraAudit.length);

  r = await post(roleUrl("corpR", "e-mem"), { role: "member" }, token("plat", "admin"));
  ok(r.status === 200 && roleOf("e-mem").role === "member", "再降一位後仍成功（還有最後一位 HR）", r.body);
  ok(b2b.countVerifiedHrs(db, "corpR") === 1, "只剩一位已驗證 HR");

  console.log("🧪 4. 唯一已驗證 HR 不能降為員工，除非 force");
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "admin" }, token("plat", "admin"));
  ok(r.status === 200 && roleOf("e-hrMain").role === "admin", "唯一 HR 改為管理員（仍屬 HR 角色）允許", r.body);
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "owner" }, token("plat", "admin"));
  ok(r.status === 200 && roleOf("e-hrMain").role === "owner", "唯一 HR 改為擁有者允許", r.body);
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "hr" }, token("plat", "admin"));
  ok(r.status === 200 && roleOf("e-hrMain").role === "hr", "唯一 HR 改回 hr 允許", r.body);
  const auditsBeforeBlock = roleAudits("e-hrMain").length;
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "member" }, token("plat", "admin"));
  ok(r.status === 409 && r.body.code === "LAST_HR_CANNOT_BE_DEMOTED", "唯一已驗證 HR 降為員工 → 409", r.body);
  ok(roleOf("e-hrMain").role === "hr" && roleOf("e-hrMain").status === "verified", "409 後角色與狀態未變");
  ok(roleAudits("e-hrMain").length === auditsBeforeBlock, "被拒的降級不寫 audit");
  ok(b2b.countVerifiedHrs(db, "corpR") === 1, "停用中的 HR 仍然不計入");
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "member", force: "true" }, token("plat", "admin"));
  ok(r.status === 409 && r.body.code === "LAST_HR_CANNOT_BE_DEMOTED", "force 必須是布林 true", r.body);
  r = await post(roleUrl("corpR", "e-hrMain"), { role: "member", force: true }, token("plat", "admin"));
  ok(r.status === 200 && r.body.forced === true && r.body.role === "member", "force: true 可降級最後一位 HR", r.body);
  ok(roleOf("e-hrMain").role === "member", "DB 已降為 member");
  ok(b2b.countVerifiedHrs(db, "corpR") === 0, "強制降級後沒有已驗證 HR");
  const forced = roleAudits("e-hrMain").filter((a) => {
    try { return JSON.parse(a.new_values || "{}").force === true; } catch (e) { return false; }
  });
  ok(forced.length === 1 && forced[0].user_id === "plat" && JSON.parse(forced[0].old_values).role === "hr" && JSON.parse(forced[0].new_values).role === "member", "force 寫入審計", forced[0] && forced[0].new_values);

  console.log("🧪 5. 後台有入口；HR 看板沒有設定角色");
  const admin = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin.html"), "utf8");
  const dash = fs.readFileSync(path.join(__dirname, "../../frontend-v2/corporate-dashboard.html"), "utf8");
  ok(admin.includes('["b2broles", "企業角色（B2B）", "content", "finance.view"]'), "管理後台有企業角色分頁");
  ok(admin.includes("function isB2bRoleAdmin") && admin.includes('role === "admin"') && admin.includes('role === "super_admin"'), "分頁只限 admin／super_admin");
  ok(admin.includes("LAST_HR_CANNOT_BE_DEMOTED") && admin.includes("force: true") && admin.includes("將 ${name} 設為 ${label}？"), "確認、409 提示與 force 都在後台");
  ok(!dash.includes("LAST_HR_CANNOT_BE_DEMOTED") && !dash.includes("/admin/corporate/clients/") && !dash.includes("force: true"), "HR 看板沒有設定角色");

  console.log("\n📊 結果: " + pass + " passed / " + bad + " failed");
  server.close();
  process.exit(bad ? 1 : 0);
});

#!/usr/bin/env node
/** B2B 企業員工停用／重新啟用 */
process.env.JWT_SECRET = "b2b-employee-status-test-secret-0123456789";
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-b2b-emp-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };
const { getDb } = require("../src/services/database");
const b2b = require("../src/services/b2b-corporate");
const fifo = require("../src/services/pass-deduction");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
b2b.ensureSchema(db);
require("../src/services/passes").ensureSchema(db);
require("../src/routes/public-explore").ensureExploreSchema(db);

let phoneSeq = 61001001;
function addUser(id, name, role = "user") {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified,commission_rate,token_version,is_active) VALUES (?,?,?,?,?,0,0,0,0,1)")
    .run(id, id + "@t.hk", name, String(phoneSeq++), role);
}
addUser("admin", "平台管理員", "super_admin");
addUser("hrA", "張 HR");
addUser("memberA", "陳小明");
addUser("memberA2", "林二");
addUser("hrB", "李 HR");
addUser("memberB", "王小美");
addUser("outsider", "路人甲");
const token = (id, role = "user") => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

function addClient(id, name, domain) {
  db.prepare(`INSERT INTO corporate_clients (id,company_name,business_reg_no,allowed_email_domains,billing_contact_name,billing_email,contract_tier,discount_percent,monthly_quota_units,credit_pool_cents,status)
              VALUES (?,?,?,?,?,?,?,?,?,?,'active')`)
    .run(id, name, "BR-" + id, JSON.stringify([domain]), "HR", "hr@" + domain, "gold_discount_10", 10, 4, 5000000);
}
addClient("corpA", "甲公司", "corpa.test");
addClient("corpB", "乙公司", "corpb.test");

const month = b2b.hktMonthKey();
function addEmployee(id, corporateId, userId, email, role) {
  db.prepare(`INSERT INTO corporate_employees (id,corporate_id,user_id,work_email,monthly_quota_units,consumed_units_this_month,quota_month,status,role)
              VALUES (?,?,?,?,4,0,?,'verified',?)`).run(id, corporateId, userId, email, month, role);
  const emp = db.prepare("SELECT * FROM corporate_employees WHERE id=?").get(id);
  const client = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(corporateId);
  b2b.syncPass(db, emp, client);
  return emp;
}
addEmployee("e-hrA", "corpA", "hrA", "hr.a@corpa.test", "hr");
addEmployee("e-memberA", "corpA", "memberA", "ming.chan@corpa.test", "member");
addEmployee("e-memberA2", "corpA", "memberA2", "lin.two@corpa.test", "member");
addEmployee("e-hrB", "corpB", "hrB", "hr.b@corpb.test", "hr");
addEmployee("e-memberB", "corpB", "memberB", "mei.wong@corpb.test", "member");

const start = new Date(Date.now() + 48 * 3600000).toISOString().slice(0, 19).replace("T", " ");
const end = new Date(Date.now() + 50 * 3600000).toISOString().slice(0, 19).replace("T", " ");
function addSchedule(cid) {
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,price_hkd_cents,max_participants,status,booking_open,class_reference)
              VALUES (?,?,?,'wellness',60,140,14000,8,'active',1,?)`).run(cid, "admin", "企業班 " + cid, cid);
  db.prepare(`INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,booking_open)
              VALUES (?,?,?,?,8,0,'available',1)`).run("sch-" + cid, cid, start, end);
  return "sch-" + cid;
}
const sch1 = addSchedule("c-emp-1");
const sch2 = addSchedule("c-emp-2");

function passRow(corporateId, userId) {
  return db.prepare("SELECT * FROM user_passes WHERE corporate_id=? AND user_id=? ORDER BY created_at DESC LIMIT 1").get(corporateId, userId);
}

const app = express();
app.use(express.json());
app.use("/api", require("../src/routes/b2b"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const auth = (tk) => (tk ? { authorization: "Bearer " + tk } : {});
  const post = (url, body, tk, extra) => fetch(base + url, { method: "POST", headers: { "content-type": "application/json", ...auth(tk), ...(extra || {}) }, body: JSON.stringify(body || {}) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
  const get = (url, tk) => fetch(base + url, { headers: auth(tk) }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));

  console.log("🧪 1. 權限：未登入、非 HR、他企 HR、自我停用、唯一 HR");
  let r = await post("/api/b2b/employees/e-memberA/disable", { reason: "left_company" });
  ok(r.status === 401, "未登入停用 → 401", r.status);
  r = await get("/api/b2b/employees");
  ok(r.status === 401, "未登入列表 → 401", r.status);
  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA/role", { role: "hr" });
  ok(r.status === 401, "未登入設定角色 → 401", r.status);

  r = await post("/api/b2b/employees/e-memberA2/disable", { reason: "policy" }, token("memberA"));
  ok(r.status === 403 && r.body.code === "HR_REQUIRED", "非 HR 成員停用 → 403 HR_REQUIRED", r.body);
  r = await post("/api/b2b/employees/e-memberA/disable", { reason: "policy" }, token("hrB"));
  ok(r.status === 403 && r.body.code === "HR_REQUIRED", "他企 HR 停用 → 403 HR_REQUIRED", r.body);
  r = await get("/api/b2b/employees?corporate_id=corpA", token("hrB"));
  ok(r.status === 403 && r.body.code === "HR_REQUIRED", "他企 HR 睇列表 → 403", r.body.code);
  r = await post("/api/b2b/employees/e-hrA/disable", { reason: "other" }, token("hrA"));
  ok(r.status === 403 && r.body.code === "CANNOT_DISABLE_SELF", "HR 停用自己 → 403 CANNOT_DISABLE_SELF", r.body);
  ok(db.prepare("SELECT status FROM corporate_employees WHERE id='e-hrA'").get().status === "verified", "自我停用後仍是 verified");
  r = await post("/api/b2b/employees/e-hrA/disable", { reason: "left_company" }, token("admin", "super_admin"));
  ok(r.status === 409 && r.body.code === "LAST_HR_CANNOT_BE_DISABLED", "唯一 HR 不能停用 → 409", r.body);
  ok(db.prepare("SELECT status FROM corporate_employees WHERE id='e-hrA'").get().status === "verified", "唯一 HR 狀態未變");

  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA2/role", { role: "hr" }, token("hrA"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "HR 不能設定角色", r.body);
  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA2/role", { role: "owner" }, token("memberA"));
  ok(r.status === 403 && r.body.code === "ADMIN_REQUIRED", "成員不能設定角色", r.body);
  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA2/role", { role: "boss" }, token("admin", "super_admin"));
  ok(r.status === 400 && r.body.code === "INVALID_ROLE", "非法角色 → 400", r.body.code);
  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA2/role", { role: "hr" }, token("admin", "super_admin"));
  ok(r.status === 200 && r.body.role === "hr" && r.body.already === false, "平台管理員可把成員設為 HR", r.body);
  ok(db.prepare("SELECT role FROM corporate_employees WHERE id='e-memberA2'").get().role === "hr", "DB 角色已是 hr");
  const roleAudits = db.prepare("SELECT * FROM audit_log WHERE action_type='corporate.employee_role_changed' AND entity_id='e-memberA2'").all();
  ok(roleAudits.length === 1 && roleAudits[0].user_id === "admin", "角色變更寫入 audit_log", roleAudits.length);
  r = await post("/api/admin/corporate/clients/corpA/employees/e-memberA2/role", { role: "hr" }, token("admin", "super_admin"));
  ok(r.status === 200 && r.body.already === true, "重複設定同一角色 → already", r.body);
  ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action_type='corporate.employee_role_changed' AND entity_id='e-memberA2'").get().c === 1, "重複設定不重寫 audit");
  r = await post("/api/admin/corporate/clients/corpA/employees/missing/role", { role: "hr" }, token("admin", "super_admin"));
  ok(r.status === 404 && r.body.code === "EMPLOYEE_NOT_FOUND", "角色端點找不到員工 → 404", r.body.code);

  console.log("🧪 2. HR 停用：企業預約被拒、未來預約保留、審計");
  const activeBefore = db.prepare("SELECT is_active FROM users WHERE id='memberA'").get().is_active;
  const poolBefore = Number(db.prepare("SELECT credit_pool_cents p FROM corporate_clients WHERE id='corpA'").get().p);
  const enrolledBefore = Number(db.prepare("SELECT enrolled_count e FROM class_schedules WHERE id=?").get(sch1).e);
  r = await post("/api/bookings/book-with-corporate-pass", { schedule_id: sch1 }, token("memberA"), { "idempotency-key": "emp-book-1" });
  ok(r.status === 201 && r.body.payment_type === "corporate", "停用前企業預約成功", r.body);
  const consumedAfterBook = Number(db.prepare("SELECT consumed_units_this_month c FROM corporate_employees WHERE id='e-memberA'").get().c);
  ok(consumedAfterBook === 1, "本月已用 1 堂", consumedAfterBook);

  r = await post("/api/b2b/employees/e-memberA/disable", { reason: "left_company", note: "12 月離職", future_bookings_policy: "keep" }, token("hrA"));
  ok(r.status === 200 && r.body.success && r.body.already === false && r.body.employee.status === "disabled", "HR 停用成功", r.body);
  ok(r.body.pool_refunded_cents === 0, "不退企業池", r.body.pool_refunded_cents);
  ok(Array.isArray(r.body.future_corporate_bookings) && r.body.future_corporate_bookings.length === 1 && r.body.future_corporate_bookings[0].action === "kept", "未來企業預約保留", r.body.future_corporate_bookings);
  const disabledRow = db.prepare("SELECT * FROM corporate_employees WHERE id='e-memberA'").get();
  ok(disabledRow.status === "disabled" && disabledRow.disabled_by === "hrA" && String(disabledRow.disabled_reason).includes("left_company"), "寫入 disabled_*", disabledRow.disabled_reason);
  ok(Number(disabledRow.consumed_units_this_month) === 1, "停用不改本月已用堂數", disabledRow.consumed_units_this_month);
  ok(db.prepare("SELECT is_active FROM users WHERE id='memberA'").get().is_active === activeBefore, "不改 users.is_active");
  ok(Number(db.prepare("SELECT credit_pool_cents p FROM corporate_clients WHERE id='corpA'").get().p) === poolBefore - 14000, "企業池只扣預約、停用不再變");
  ok(Number(db.prepare("SELECT enrolled_count e FROM class_schedules WHERE id=?").get(sch1).e) === enrolledBefore + 1, "名額不因停用釋放");
  ok(db.prepare("SELECT status FROM bookings WHERE corporate_employee_id='e-memberA' AND schedule_id=?").get(sch1).status === "confirmed", "已確認預約仍在");
  const corpPassA = passRow("corpA", "memberA");
  ok(corpPassA && corpPassA.status === "suspended" && corpPassA.pass_type === "corporate_pass", "企業 Pass 改為 suspended", corpPassA && corpPassA.status);
  const events = db.prepare("SELECT * FROM corporate_employee_status_events WHERE employee_id='e-memberA' AND to_status='disabled'").all();
  ok(events.length === 1 && events[0].actor_kind === "hr" && events[0].actor_user_id === "hrA" && events[0].future_bookings_policy === "keep", "狀態事件寫入", events[0] && { kind: events[0].actor_kind, policy: events[0].future_bookings_policy });
  const ids = JSON.parse(events[0].affected_booking_ids || "[]");
  ok(ids.length === 1, "事件記錄受影響預約", ids);
  const disableAudits = db.prepare("SELECT * FROM audit_log WHERE action_type='corporate.employee_disabled' AND entity_id='e-memberA'").all();
  ok(disableAudits.length === 1 && disableAudits[0].user_id === "hrA", "停用寫入 audit_log");

  r = await post("/api/b2b/employees/e-memberA/disable", { reason: "left_company" }, token("hrA"));
  ok(r.status === 200 && r.body.already === true && r.body.employee.status === "disabled", "重複停用 → 200 already", r.body);
  ok(db.prepare("SELECT COUNT(*) c FROM corporate_employee_status_events WHERE employee_id='e-memberA' AND to_status='disabled'").get().c === 1, "重複停用不加事件");
  ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action_type='corporate.employee_disabled' AND entity_id='e-memberA'").get().c === 1, "重複停用不加 audit");

  r = await post("/api/b2b/employees/no-such/disable", { reason: "other" }, token("admin", "super_admin"));
  ok(r.status === 404 && r.body.code === "EMPLOYEE_NOT_FOUND", "找不到員工 → 404", r.body.code);
  r = await post("/api/b2b/employees/e-memberA2/disable", { future_bookings_policy: "cancel_refund_pool" }, token("hrA"));
  ok(r.status === 400 && r.body.code === "INVALID_POLICY", "不支援 cancel_refund_pool", r.body.code);
  ok(db.prepare("SELECT status FROM corporate_employees WHERE id='e-memberA2'").get().status === "verified", "非法政策不會停用");

  r = await post("/api/bookings/book-with-corporate-pass", { schedule_id: sch2 }, token("memberA"), { "idempotency-key": "emp-book-disabled" });
  ok(r.status === 403 && r.body.code === "EMPLOYEE_DISABLED", "停用後企業預約被拒", r.body);
  r = await get("/api/b2b/employee/me", token("memberA"));
  ok(r.status === 200 && r.body.corporate === null && r.body.disabled === true && r.body.company_name === "甲公司", "employee/me 標明已停用及公司名", r.body);

  console.log("🧪 3. OTP／linkEmployee 不能把 disabled 改回 verified");
  const otpBefore = db.prepare("SELECT COUNT(*) c FROM corporate_email_otps WHERE work_email='ming.chan@corpa.test'").get().c;
  r = await post("/api/b2b/employee/verify", { work_email: "ming.chan@corpa.test" }, token("memberA"));
  ok(r.status === 403 && r.body.code === "EMPLOYEE_DISABLED", "停用員工重發 OTP → 403", r.body);
  ok(db.prepare("SELECT COUNT(*) c FROM corporate_email_otps WHERE work_email='ming.chan@corpa.test'").get().c === otpBefore, "拒絕時不發新 OTP");
  r = await post("/api/b2b/employee/verify", { work_email: "other.ming@corpa.test" }, token("memberA"));
  ok(r.status === 403 && r.body.code === "EMPLOYEE_DISABLED", "換一條公司電郵也不能重驗", r.body.code);
  const code = "246810";
  db.prepare("INSERT INTO corporate_email_otps (id,work_email,corporate_id,code_hash,attempts,consumed,expires_at) VALUES (?,?,?,?,0,0,?)")
    .run("otp-dis-1", "ming.chan@corpa.test", "corpA", b2b.hashOtp(code), new Date(Date.now() + 600000).toISOString());
  r = await post("/api/b2b/employee/verify/confirm", { work_email: "ming.chan@corpa.test", code }, token("memberA"));
  ok(r.status === 403 && r.body.code === "EMPLOYEE_DISABLED", "OTP confirm 不能恢復", r.body);
  ok(db.prepare("SELECT status FROM corporate_employees WHERE id='e-memberA'").get().status === "disabled", "confirm 後仍是 disabled");
  ok(passRow("corpA", "memberA").status === "suspended", "confirm 沒有重新啟用企業 Pass");
  const linked = b2b.linkEmployee(db, { client: db.prepare("SELECT * FROM corporate_clients WHERE id='corpA'").get(), userId: "memberA", workEmail: "ming.chan@corpa.test" });
  ok(linked.error === "EMPLOYEE_DISABLED", "linkEmployee 拒絕 disabled", linked);
  const linkedOther = b2b.linkEmployee(db, { client: db.prepare("SELECT * FROM corporate_clients WHERE id='corpA'").get(), userId: "memberA", workEmail: "brand.new@corpa.test" });
  ok(linkedOther.error === "EMPLOYEE_DISABLED", "linkEmployee 拒絕用新電郵繞過", linkedOther);
  ok(db.prepare("SELECT COUNT(*) c FROM corporate_employees WHERE user_id='memberA' AND corporate_id='corpA'").get().c === 1, "沒有新增第二筆員工");

  console.log("🧪 4. 平台管理員停用；個人扣堂不花企業 Pass（含月重置）");
  const corpPassB = passRow("corpB", "memberB");
  const spendableExpiry = "2099-01-01 00:00:00";
  db.prepare("UPDATE user_passes SET expires_at=? WHERE id=?").run(spendableExpiry, corpPassB.id);
  let plan = fifo.planPassDeduction(db, { userId: "memberB", units: 1 });
  ok(plan.plan.some((p) => p.passId === corpPassB.id), "停用前企業 Pass 可被個人扣堂選中", plan.plan.map((p) => p.passId));
  const personalId = "pass-personal-b";
  db.prepare(`INSERT INTO user_passes (id,user_id,user_phone,student_name,total_credits,remaining_credits,price_paid,status,expires_at,pass_type)
              VALUES (?,?,?,?,2,2,480,'active',?,'personal')`).run(personalId, "memberB", "61112222", "王小美", "2099-06-01 00:00:00");
  r = await post("/api/b2b/employees/e-memberB/disable", { reason: "policy", note: "外借結束" }, token("admin", "super_admin"));
  ok(r.status === 200 && r.body.already === false && r.body.employee.disabled_by === "admin", "平台管理員可停用", r.body.employee);
  const adminEvent = db.prepare("SELECT actor_kind FROM corporate_employee_status_events WHERE employee_id='e-memberB' AND to_status='disabled'").get();
  ok(adminEvent && adminEvent.actor_kind === "platform_admin", "事件標記 platform_admin", adminEvent);
  ok(passRow("corpB", "memberB").status === "suspended", "乙公司企業 Pass 已暫停");
  db.prepare("UPDATE user_passes SET expires_at=? WHERE id=?").run(spendableExpiry, corpPassB.id);
  const corpRemaining = Number(passRow("corpB", "memberB").remaining_credits);
  plan = fifo.planPassDeduction(db, { userId: "memberB", units: 1 });
  ok(plan.plan.every((p) => p.passId !== corpPassB.id) && plan.plan[0].passId === personalId, "停用後扣堂只選個人 Pass", plan.plan);
  fifo.deductFIFO(db, { userId: "memberB", bookingId: "bk-personal-1", units: 1 });
  ok(Number(db.prepare("SELECT remaining_credits r FROM user_passes WHERE id=?").get(personalId).r) === 1, "個人 Pass 2→1");
  ok(Number(passRow("corpB", "memberB").remaining_credits) === corpRemaining && passRow("corpB", "memberB").status === "suspended", "企業 Pass 餘額與狀態沒被扣", passRow("corpB", "memberB").status);

  db.prepare("UPDATE corporate_employees SET quota_month='1999-01', consumed_units_this_month=3 WHERE id='e-memberB'").run();
  const empB = db.prepare("SELECT * FROM corporate_employees WHERE id='e-memberB'").get();
  const clientB = db.prepare("SELECT * FROM corporate_clients WHERE id='corpB'").get();
  b2b.quotaState(db, empB, clientB);
  const afterReset = passRow("corpB", "memberB");
  ok(db.prepare("SELECT consumed_units_this_month c, status FROM corporate_employees WHERE id='e-memberB'").get().status === "disabled", "月重置後員工仍是 disabled");
  ok(afterReset.status === "suspended" && Number(afterReset.remaining_credits) > 0, "月重置／syncPass 不會把企業 Pass 重新啟用", { status: afterReset.status, remaining: afterReset.remaining_credits });
  db.prepare("UPDATE user_passes SET expires_at=? WHERE id=?").run(spendableExpiry, afterReset.id);
  plan = fifo.planPassDeduction(db, { userId: "memberB", units: 1 });
  ok(!plan.plan.some((p) => p.passId === afterReset.id), "月重置後個人扣堂仍不選企業 Pass", plan.plan);
  const beforeCorp = Number(db.prepare("SELECT remaining_credits r FROM user_passes WHERE id=?").get(afterReset.id).r);
  fifo.deductFIFO(db, { userId: "memberB", bookingId: "bk-personal-2", units: 1 });
  ok(Number(db.prepare("SELECT remaining_credits r FROM user_passes WHERE id=?").get(personalId).r) === 0, "個人 Pass 再用 1 堂");
  ok(Number(db.prepare("SELECT remaining_credits r FROM user_passes WHERE id=?").get(afterReset.id).r) === beforeCorp, "月重置後企業 Pass 餘額不變");
  ok(db.prepare("SELECT status FROM user_passes WHERE id=?").get(afterReset.id).status === "suspended", "扣堂後企業 Pass 仍是 suspended");
  let threw = false;
  try { fifo.planPassDeduction(db, { userId: "memberB", units: 1 }); } catch (e) { threw = e.code === "INSUFFICIENT_CREDITS"; }
  ok(threw, "個人堂數用完後不會改花企業 Pass");

  console.log("🧪 5. 重新啟用保留本月已用堂數；企業暫停不能啟用");
  const consumedBeforeEnable = Number(db.prepare("SELECT consumed_units_this_month c FROM corporate_employees WHERE id='e-memberA'").get().c);
  r = await post("/api/b2b/employees/e-memberA/enable", { note: "復職" }, token("hrA"));
  ok(r.status === 200 && r.body.already === false && r.body.employee.status === "verified", "HR 重新啟用", r.body);
  const enabled = db.prepare("SELECT * FROM corporate_employees WHERE id='e-memberA'").get();
  ok(enabled.status === "verified" && enabled.reenabled_by === "hrA" && Number(enabled.consumed_units_this_month) === consumedBeforeEnable, "啟用不重設本月已用堂數", { used: enabled.consumed_units_this_month, by: enabled.reenabled_by });
  const restored = passRow("corpA", "memberA");
  ok(restored.status === "active" && Number(restored.remaining_credits) === 4 - consumedBeforeEnable, "企業 Pass 恢復且餘額扣掉已用", { status: restored.status, remaining: restored.remaining_credits });
  const enableEvents = db.prepare("SELECT * FROM corporate_employee_status_events WHERE employee_id='e-memberA' AND to_status='verified'").all();
  ok(enableEvents.length === 1 && enableEvents[0].from_status === "disabled", "啟用寫入狀態事件");
  ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action_type='corporate.employee_reenabled' AND entity_id='e-memberA'").get().c === 1, "啟用寫入 audit_log");
  r = await post("/api/bookings/book-with-corporate-pass", { schedule_id: sch2 }, token("memberA"), { "idempotency-key": "emp-book-re" });
  ok(r.status === 201, "重新啟用後可再企業預約", r.status);
  ok(Number(db.prepare("SELECT consumed_units_this_month c FROM corporate_employees WHERE id='e-memberA'").get().c) === consumedBeforeEnable + 1, "再預約在原已用堂數上 +1");
  r = await post("/api/b2b/employees/e-memberA/enable", {}, token("hrA"));
  ok(r.status === 200 && r.body.already === true, "重複啟用 → 200 already", r.body);
  ok(db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action_type='corporate.employee_reenabled' AND entity_id='e-memberA'").get().c === 1, "重複啟用不加 audit");

  r = await post("/api/b2b/employees/e-memberB/enable", {}, token("outsider"));
  ok(r.status === 403 && r.body.code === "HR_REQUIRED", "無關用戶不能啟用", r.body.code);
  db.prepare("UPDATE corporate_clients SET status='suspended' WHERE id='corpB'").run();
  r = await post("/api/b2b/employees/e-memberB/enable", { note: "想復職" }, token("admin", "super_admin"));
  ok(r.status === 409 && r.body.code === "CORPORATE_SUSPENDED", "企業暫停時不能啟用", r.body);
  ok(db.prepare("SELECT status FROM corporate_employees WHERE id='e-memberB'").get().status === "disabled", "企業暫停時員工維持 disabled");
  ok(passRow("corpB", "memberB").status === "suspended", "企業暫停時企業 Pass 維持 suspended");
  db.prepare("UPDATE corporate_clients SET status='active' WHERE id='corpB'").run();

  console.log("🧪 6. 列表：遮罩、搜尋、配額、未來預約；看板權限維持原樣");
  r = await get("/api/b2b/employees?status=verified&q=陳小明", token("hrA"));
  ok(r.status === 200 && r.body.employees.length === 1 && r.body.employees[0].employee_id === "e-memberA", "HR 可搜尋姓名", r.body.employees && r.body.employees.map((e) => e.name));
  const listed = r.body.employees[0];
  ok(listed.work_email_masked.indexOf("***") >= 0 && listed.work_email_masked.indexOf("ming.chan@") < 0 && !("work_email" in listed), "工作電郵已遮罩", listed.work_email_masked);
  ok(listed.quota && listed.quota.used === 2 && listed.quota.remaining === 2, "列表帶本月配額", listed.quota);
  ok(listed.future_corporate_bookings === 2 && listed.status === "verified", "列表帶未來企業預約數", listed.future_corporate_bookings);
  ok(r.body.pagination && r.body.pagination.total === 1, "搜尋分頁 total", r.body.pagination);
  r = await get("/api/b2b/employees?status=disabled", token("hrB"));
  ok(r.status === 200 && r.body.employees.length === 1 && r.body.employees[0].employee_id === "e-memberB" && r.body.employees[0].status === "disabled", "乙公司 HR 只見自己公司的停用員工", r.body.employees);
  r = await get("/api/b2b/employees", token("admin", "super_admin"));
  ok(r.status === 400 && r.body.code === "CORPORATE_ID_REQUIRED", "平台管理員列表必須帶 corporate_id", r.body.code);
  r = await get("/api/b2b/employees?corporate_id=corpA&status=all", token("admin", "super_admin"));
  ok(r.status === 200 && r.body.pagination.total === 3, "平台管理員可列任何企業", r.body.pagination);
  r = await get("/api/b2b/dashboard", token("memberA"));
  // 2026-12-12：企業層級看板按 2026-12-07 規格只限 admin/owner/hr，普通員工 403
  ok(r.status === 403, "普通員工不可開公司層級看板（403）", r.status);
  r = await get("/api/b2b/invoice?month=" + month, token("memberA"));
  ok(r.status === 403, "普通員工不可取企業發票（403）", r.status);

  const dash = fs.readFileSync(path.join(__dirname, "../../frontend-v2/corporate-dashboard.html"), "utf8");
  const corp = fs.readFileSync(path.join(__dirname, "../../frontend-v2/corporate.html"), "utf8");
  ok(dash.includes("/b2b/employees") && dash.includes("data-act=\"disable\"") && dash.includes("data-act=\"enable\""), "看板有員工管理與停用／啟用");
  ok(dash.includes("left_company") && dash.includes("window.prompt"), "停用有原因提示");
  ok(corp.includes("EMPLOYEE_DISABLED") && corp.includes("你的企業福利已被停用，請聯絡 HR"), "認證頁顯示停用訊息");

  console.log("\n📊 結果: " + pass + " passed / " + bad + " failed");
  server.close();
  process.exit(bad ? 1 : 0);
});

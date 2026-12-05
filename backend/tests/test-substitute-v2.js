#!/usr/bin/env node
/** test-substitute-v2.js — 代課 v2：通知／接受／拒絕／撤回／過期／核准／撞期／supersede */
const os = require("os");
const path = require("path");
process.env.JWT_SECRET = "substitute…test-".repeat(4);
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-sub-v2-" + Date.now() + ".db");
const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");
initDatabase();
updateDatabase();
require("../src/services/migrate-schema").runMigrations();
const { getDb } = require("../src/services/database");
const substitution = require("../src/services/substitution");
const db = getDb();
let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));
const handlerOf = (router, method, p) => {
  const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[method]);
  return l ? l.route.stack[l.route.stack.length - 1].handle : null;
};
const call = (h, { body = {}, user, params = {}, query = {} }) => new Promise((resolve) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; resolve(this); } };
  try { h({ body, user, params, query, headers: {}, ip: "127.0.0.1" }, res); } catch (e) { resolve({ statusCode: 500, body: { error: e.message } }); }
});

db.prepare("INSERT INTO users (id,email,name,role,is_coach,coach_verified) VALUES ('a@t','a@t.hk','原教練','coach',1,1),('b@t','b@t.hk','代堂B','coach',1,1),('c@t','c@t.hk','代堂C','coach',1,1),('adm','adm@t.hk','管理員','admin',0,0)").run();
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status,venue_name) VALUES ('cl1','a@t','測試班','伸展',60,8,140,14,'active','測試場')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s1','cl1','2026-12-20 02:00:00','2026-12-20 03:00:00',8,'available')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s2','cl1','2026-12-21 02:00:00','2026-12-21 03:00:00',8,'available')").run();
db.exec(`CREATE TABLE IF NOT EXISTS coach_credentials (
  id TEXT PRIMARY KEY, user_id TEXT, status TEXT, insurance_expiry_date TEXT,
  license_expiry TEXT, created_at TEXT DEFAULT (datetime('now')))`);
for (const id of ["b@t", "c@t"]) {
  db.prepare(
    "INSERT INTO coach_credentials (id,user_id,status,insurance_expiry_date,license_expiry) VALUES (?,?, 'verified','2027-12-31','2027-12-31')",
  ).run("cred-" + id, id);
}

(async () => {
  const cs = require("../src/routes/coach-schedule");
  const submit = handlerOf(cs, "post", "/schedules/substitute");
  const list = handlerOf(cs, "get", "/substitutions");
  const accept = handlerOf(cs, "post", "/substitutions/:id/accept");
  const decline = handlerOf(cs, "post", "/substitutions/:id/decline");
  const withdraw = handlerOf(cs, "post", "/substitutions/:id/withdraw");
  const ar = require("../src/routes/admin-substitutes");
  const approve = handlerOf(ar, "post", "/substitutes/:id/approve");
  const reject = handlerOf(ar, "post", "/substitutes/:id/reject");
  const pending = handlerOf(ar, "get", "/substitutes/pending");
  ok([submit, list, accept, decline, withdraw, approve, reject, pending].every(Boolean), "handlers 齊");

  console.log("\n🧪 提交／通知／24h");
  let r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s1", target_coach_id: "b@t", reason: "身體不適" } });
  ok(r.statusCode === 200 && r.body.status === "pending", "提交成功 pending", r.body);
  const reqId = r.body.request_id;
  const row = db.prepare("SELECT * FROM coach_substitution_requests WHERE id=?").get(reqId);
  ok(!!row.expires_at, "有 expires_at");
  ok(!!db.prepare("SELECT 1 FROM notifications WHERE user_id='b@t' AND type='coach.substitute_invited'").get(), "目標教練收到通知");
  r = await call(list, { user: { id: "b@t" } });
  ok(r.statusCode === 200 && r.body.incoming.length === 1, "目標教練見到邀請");

  console.log("\n🧪 接受／重複／非目標");
  r = await call(accept, { user: { id: "a@t" }, params: { id: reqId } });
  ok(r.statusCode === 403, "非目標接受 403");
  r = await call(accept, { user: { id: "b@t" }, params: { id: reqId } });
  ok(r.statusCode === 200 && db.prepare("SELECT status FROM coach_substitution_requests WHERE id=?").get(reqId).status === "accepted", "接受成功");
  r = await call(accept, { user: { id: "b@t" }, params: { id: reqId } });
  ok(r.statusCode === 409, "重複接受 409");
  ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='coach.substitute_accepted'").get(), "接受有 audit");

  console.log("\n🧪 待回覆不可核准");
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s2", target_coach_id: "c@t", reason: "事假" } });
  const req2 = r.body.request_id;
  r = await call(approve, { user: { id: "adm", role: "admin" }, params: { id: req2 } });
  ok(r.statusCode === 409 && r.body.code === "TARGET_NOT_RESPONDED", "等待回覆不可核准");

  console.log("\n🧪 核准／override／supersede");
  r = await call(approve, { user: { id: "adm", role: "admin" }, params: { id: reqId } });
  ok(r.statusCode === 200, "核准成功", r.body);
  ok(db.prepare("SELECT coach_override_id FROM class_schedules WHERE id='s1'").get().coach_override_id === "b@t", "override 寫入 B");
  r = await call(approve, { user: { id: "adm", role: "admin" }, params: { id: reqId } });
  ok(r.statusCode === 409, "重複核准 409");

  // 同班第二個申請：接受後再核准，應 supersede 另一 pending
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s2", target_coach_id: "b@t", reason: "再搵" } });
  // s2 已被 c 申請 pending；同一 target b 可以另一 request，但會有多個
  const req3 = r.body.request_id;
  r = await call(accept, { user: { id: "b@t" }, params: { id: req3 } });
  ok(r.statusCode === 200, "第二個 target 接受");
  r = await call(approve, { user: { id: "adm", role: "admin" }, params: { id: req3 } });
  ok(r.statusCode === 200, "第二個核准");
  ok(db.prepare("SELECT status FROM coach_substitution_requests WHERE id=?").get(req2).status === "superseded", "同班其他申請 superseded");

  console.log("\n🧪 撤回");
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s1b", target_coach_id: "c@t", reason: "測試撤回" } });
  // s1b 不存在，預期 404
  ok(r.statusCode === 404, "不存在班次 404");
  // 用新時段
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s3','cl1','2026-12-22 02:00:00','2026-12-22 03:00:00',8,'available')").run();
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s3", target_coach_id: "b@t", reason: "撤回測試" } });
  const req4 = r.body.request_id;
  r = await call(withdraw, { user: { id: "a@t" }, params: { id: req4 }, body: { reason: "自己搞返" } });
  ok(r.statusCode === 200 && db.prepare("SELECT status FROM coach_substitution_requests WHERE id=?").get(req4).status === "withdrawn", "撤回成功");
  r = await call(accept, { user: { id: "b@t" }, params: { id: req4 } });
  ok(r.statusCode === 409, "已撤回不可接受");

  console.log("\n🧪 過期");
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s4','cl1','2026-12-23 02:00:00','2026-12-23 03:00:00',8,'available')").run();
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s4", target_coach_id: "c@t", reason: "過期測試" } });
  const req5 = r.body.request_id;
  db.prepare("UPDATE coach_substitution_requests SET expires_at=datetime('now','-1 hour') WHERE id=?").run(req5);
  const n = substitution.expireDue(db);
  ok(n >= 1 && db.prepare("SELECT status FROM coach_substitution_requests WHERE id=?").get(req5).status === "expired", "過期標 expired");
  ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='coach.substitute_expired' AND entity_id='s4'").get(), "過期有 audit");

  console.log("\n🧪 撞期");
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s5','cl1','2026-12-24 02:00:00','2026-12-24 03:00:00',8,'available')").run();
  db.prepare("UPDATE class_schedules SET coach_override_id='c@t' WHERE id='s5'").run();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s6','cl1','2026-12-24 02:30:00','2026-12-24 03:30:00',8,'available')").run();
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s6", target_coach_id: "c@t", reason: "撞期" } });
  ok(r.statusCode === 409 && r.body.code === "COACH_CONFLICT", "提交撞期 409", r.body);

  console.log("\n🧪 拒絕");
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s7','cl1','2026-12-25 02:00:00','2026-12-25 03:00:00',8,'available')").run();
  r = await call(submit, { user: { id: "a@t", role: "coach" }, body: { session_id: "s7", target_coach_id: "c@t", reason: "拒絕測試" } });
  const req6 = r.body.request_id;
  r = await call(decline, { user: { id: "c@t" }, params: { id: req6 } });
  ok(r.statusCode === 200 && db.prepare("SELECT status FROM coach_substitution_requests WHERE id=?").get(req6).status === "declined", "拒絕成功");
  ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='coach.substitute_declined'").get(), "拒絕有 audit");

  db.close();
  console.log(`\n${bad === 0 ? "✅" : "❌"} 代課 v2：${pass} 通過，${bad} 失敗`);
  process.exit(bad ? 1 : 0);
})();

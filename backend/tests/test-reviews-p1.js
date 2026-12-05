#!/usr/bin/env node
/** test-reviews-p1.js — 評價 P1：隱藏／還原、公開重算、回覆一次、audit */
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.JWT_SECRET = "review-p1-".repeat(6);
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-review-p1-" + Date.now() + ".db");
const initDatabase = require("../src/config/init-db");
const updateDatabase = require("../src/config/update-db");
initDatabase();
updateDatabase();
require("../src/services/migrate-schema").runMigrations();
const { getDb } = require("../src/services/database");
const db = getDb();
let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

const handlerOf = (router, method, p) => {
  const l = router.stack.find((x) => x.route && x.route.path === p && x.route.methods[method]);
  return l ? l.route.stack[l.route.stack.length - 1].handle : null;
};
const call = (h, { body = {}, user = null, params = {}, query = {} }) => new Promise((resolve) => {
  const res = { statusCode: 200, body: null, status(c) { this.statusCode = c; return this; }, json(o) { this.body = o; resolve(this); } };
  try { h({ body, user, params, query, headers: {}, ip: "127.0.0.1" }, res); } catch (e) { resolve({ statusCode: 500, body: { error: e.message } }); }
});

(async () => {
db.prepare("INSERT INTO users (id,email,name,role,is_coach) VALUES ('coach1','c@t.hk','教練','coach',1)").run();
db.prepare("INSERT INTO users (id,email,name,role) VALUES ('stu1','s@t.hk','學員','user'),('admin1','a@t.hk','管理員','admin')").run();
db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,credits_cost,status) VALUES ('cl1','coach1','測試班','伸展',90,8,100,10,'active')").run();
db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,status) VALUES ('s1','cl1','2026-12-01 02:00:00','2026-12-01 03:30:00',8,'available')").run();
db.prepare("INSERT INTO bookings (id,schedule_id,class_id,user_id,status,payment_status) VALUES ('b1','s1','cl1','stu1','attended','paid')").run();
const insertReview = (id, rating, comment, visibleAt) =>
  db.prepare(
    "INSERT INTO mutual_reviews (id,target_type,target_id,rater_role,rater_id,context_type,context_id,rating,comment,visible_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
  ).run(id, "coach", "coach1", "student", "stu1", "booking", "ctx-" + id, rating, comment, visibleAt);

console.log("🧪 1. Schema");
const cols = db.prepare("PRAGMA table_info(mutual_reviews)").all().map((c) => c.name);
ok(["coach_reply", "coach_replied_at", "moderation_status", "hidden_reason", "hidden_by", "hidden_at"].every((c) => cols.includes(c)), "P1 欄位齊");
ok(!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_mutual_moderation'").get(), "moderation index 存在");

console.log("\n🧪 2. 隱藏／還原 → 公開統計重算");
const mr = require("../src/services/mutual-review");
insertReview("r1", 5, "好好", "2026-01-01 00:00:00");
insertReview("r2", 1, "差", "2026-01-01 00:00:00");
ok(mr.summary("coach", "coach1").count === 2, "2 則可見 → count 2");
db.prepare("UPDATE mutual_reviews SET moderation_status='hidden' WHERE id='r2'").run();
ok(mr.summary("coach", "coach1").count === 1, "隱藏後 count 1");
ok(mr.coachAggregate("coach1").student_count === 1, "coachAggregate 排除 hidden");
ok(!mr.summary("coach", "coach1").comments.some((c) => c.comment === "差"), "隱藏留言不公開");
db.prepare("UPDATE mutual_reviews SET moderation_status='visible' WHERE id='r2'").run();
ok(mr.summary("coach", "coach1").count === 2, "還原後 count 2");

console.log("\n🧪 3. 教練回覆");
const mrr = require("../src/routes/mutual-reviews");
const replyH = handlerOf(mrr, "post", "/:id/reply");
ok(!!replyH, "POST /:id/reply 存在");
let r = await call(replyH, { user: { id: "coach1" }, params: { id: "r1" }, body: { reply: "多謝支持" } });
ok(r.statusCode === 200, "教練回覆成功", r.statusCode);
r = await call(replyH, { user: { id: "coach1" }, params: { id: "r1" }, body: { reply: "再回" } });
ok(r.statusCode === 409, "第二次回覆 409", r.statusCode);
r = await call(replyH, { user: { id: "stu1" }, params: { id: "r2" }, body: { reply: "唔係教練" } });
ok(r.statusCode === 403, "非該教練 403", r.statusCode);
r = await call(replyH, { user: { id: "coach1" }, params: { id: "r2" }, body: { reply: "x" } });
ok(r.statusCode === 400, "少於 2 字 400", r.statusCode);
ok(db.prepare("SELECT coach_reply FROM mutual_reviews WHERE id='r1'").get().coach_reply === "多謝支持", "回覆已寫入");
ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='review.coach_replied' AND entity_id='r1'").get(), "回覆有 audit");

console.log("\n🧪 4. 管理員隱藏／還原");
const ar = require("../src/routes/admin-reviews");
const hideH = handlerOf(ar, "post", "/reviews/:id/hide");
const restoreH = handlerOf(ar, "post", "/reviews/:id/restore");
ok(!!hideH && !!restoreH, "admin hide/restore handler 存在");
r = await call(hideH, { user: { id: "admin1", role: "admin" }, params: { id: "r1" }, body: { reason: "x" } });
ok(r.statusCode === 400, "原因太短 400", r.statusCode);
r = await call(hideH, { user: { id: "admin1", role: "admin" }, params: { id: "r1" }, body: { reason: "含個人資料" } });
ok(r.statusCode === 200 && mr.summary("coach", "coach1").count === 1, "隱藏後公開 count 減 1");
ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='review.hidden' AND entity_id='r1'").get(), "隱藏有 audit");
r = await call(replyH, { user: { id: "coach1" }, params: { id: "r2" }, body: { reply: "hi" } });
ok(r.statusCode === 200, "可見評價仍可回覆");
db.prepare("UPDATE mutual_reviews SET moderation_status='hidden' WHERE id='r2'").run();
r = await call(replyH, { user: { id: "coach1" }, params: { id: "r2" }, body: { reply: "再試" } });
ok(r.statusCode === 409, "隱藏評價不可回覆", r.statusCode);
r = await call(restoreH, { user: { id: "admin1", role: "admin" }, params: { id: "r1" } });
ok(r.statusCode === 200 && mr.summary("coach", "coach1").count === 1, "還原後重新計入");
ok(!!db.prepare("SELECT 1 FROM audit_log WHERE action_type='review.restored' AND entity_id='r1'").get(), "還原有 audit");

console.log("\n🧪 5. 公開查詢過濾（靜態）");
const web = path.join(__dirname, "../../frontend-v2");
const srcs = [
  fs.readFileSync(path.join(__dirname, "../src/services/mutual-review.js"), "utf8"),
  fs.readFileSync(path.join(__dirname, "../src/services/coach-profile.js"), "utf8"),
  fs.readFileSync(path.join(__dirname, "../src/routes/coach.js"), "utf8"),
].join("\n");
ok((srcs.match(/moderation_status/g) || []).length >= 8, "公開查詢多處過濾 hidden");
ok(fs.readFileSync(path.join(web, "coach-public.html"), "utf8").includes("cp-reply"), "公開頁有教練回覆 UI");
ok(fs.existsSync(path.join(web, "coach-reviews.html")), "coach-reviews 頁存在");
ok(fs.readFileSync(path.join(web, "admin-ops.html"), "utf8").includes('data-t="reviews"'), "admin 評價審核 tab");

db.close();
console.log(`\n${bad === 0 ? "✅" : "❌"} 評價 P1：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);
})();

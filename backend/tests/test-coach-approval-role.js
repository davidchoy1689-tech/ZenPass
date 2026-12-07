/** ZenPass — 教練批核必須開通 role='coach'（2026-12-07 P0 回歸）
 *
 * 背景：approveCoach 以前只設 is_coach=1/coach_verified=1，冇設 role；
 * 前端 roles.js guardPage("coach") 只認 role → 批核後入唔到教練中心。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env.JWT_SECRET = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const tmp = path.join(os.tmpdir(), "zenpass-coach-approve-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  // users.partner_id 有 FK 指向 partner_venues；init-db 以前靠 update-db 先建此表，
  // 測試要預先建立空表，否則 foreign_keys=ON 時 INSERT users 會報 no such table。
  const pre = new Database(tmp);
  pre.exec("CREATE TABLE IF NOT EXISTS partner_venues (id TEXT PRIMARY KEY, name TEXT)");
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();

  const { getDb } = require("../src/services/database");
  const db = getDb();
  db.prepare(
    "INSERT INTO users (id,email,name,role,is_coach,coach_verified,token_version) VALUES (?,?,?,?,0,0,0)",
  ).run("u-apply", "apply@test.hk", "申請人", "user");
  db.prepare(
    "INSERT INTO users (id,email,name,role,is_coach,coach_verified,token_version) VALUES (?,?,?,?,1,0,7)",
  ).run("u-admin", "admin@test.hk", "管理員", "admin");
  db.prepare(
    `INSERT INTO coach_applications (id,user_id,name,phone,email,status,application_reference)
     VALUES ('app-1','u-apply','申請人','91234567','apply@test.hk','pending','CA-9001')`,
  ).run();

  const { approveCoach } = require("../src/services/admin-service");
  const r = approveCoach("app-1", "u-admin");
  ok(r.status === 200, "批核成功 200");

  const u = db.prepare("SELECT role,is_coach,coach_verified,token_version FROM users WHERE id='u-apply'").get();
  ok(u.role === "coach", "role 升級為 coach");
  ok(Number(u.is_coach) === 1, "is_coach=1");
  ok(Number(u.coach_verified) === 1, "coach_verified=1");
  ok(Number(u.token_version) === 1, "token_version +1（強制重新登入）");

  const ap = db.prepare("SELECT status FROM coach_applications WHERE id='app-1'").get();
  ok(ap.status === "approved", "申請狀態 approved");

  // 管理員／職員帳號唔會被降級（用另一個 pending 申請測 admin 自己）
  db.prepare(
    `INSERT INTO coach_applications (id,user_id,name,phone,email,status,application_reference)
     VALUES ('app-2','u-admin','管理員','90000000','admin@test.hk','pending','CA-9002')`,
  ).run();
  approveCoach("app-2", "u-admin");
  const a = db.prepare("SELECT role,is_coach FROM users WHERE id='u-admin'").get();
  ok(a.role === "admin", "原 admin 角色唔會被降級");
  ok(Number(a.is_coach) === 1, "admin 仍可獲 is_coach");

  // 靜態檢查：前端 guard 認 is_coach、收款 API 認 is_coach、重複申請守門
  const root = path.join(__dirname, "..");
  const web = path.join(root, "..", "frontend-v2");
  const roles = fs.readFileSync(path.join(web, "assets/roles.js"), "utf8");
  ok(/coachFlag/.test(roles) && /is_coach/.test(roles), "roles.js 認 is_coach");
  const earnings = fs.readFileSync(path.join(root, "src/routes/coach-earnings.js"), "utf8");
  ok(/Number\(user\.is_coach\) === 1/.test(earnings), "payout-settings 認 is_coach");
  const coach = fs.readFileSync(path.join(root, "src/routes/coach.js"), "utf8");
  ok(/status IN \('pending','approved'\)/.test(coach), "已 approved 唔可以再開新申請");

  console.log(fail === 0 ? "\n🎉 全部通過" : `\n❌ ${fail} 項失敗`);
  try { fs.unlinkSync(tmp); } catch (e) {}
  process.exit(fail === 0 ? 0 : 1);
})();

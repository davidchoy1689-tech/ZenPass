#!/usr/bin/env node
/** 十二月內部班匯入：預設 dry-run、生產要確認同備份、重跑唔重複。 */
const os = require("os");
const path = require("path");
const fs = require("fs");
const { spawnSync } = require("child_process");

process.env.JWT_SECRET = process.env.JWT_SECRET || "x".repeat(64);
const dbPath = path.join(os.tmpdir(), "zenpass-dec-import-" + Date.now() + ".db");
process.env.DB_PATH = dbPath;
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const { getDb } = require("../src/services/database");
const db = getDb();
db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
  .run("coach-tsai", "tsai@t.hk", "蔡振輝", "60009001", "coach", 1, 1);

const script = path.join(__dirname, "../scripts/import-dec-2026-mindbody-term.js");
function run(args, env) {
  return spawnSync(process.execPath, [script].concat(args), {
    encoding: "utf8",
    env: Object.assign({}, process.env, env || {}),
  });
}

console.log("🧪 十二月匯入閘門");
const dry = run(["--db", dbPath]);
ok(dry.status === 0 && /"dry_run": true/.test(dry.stdout) && /"class_exists": false/.test(dry.stdout), "預設只預覽，唔寫庫", dry.stdout.slice(0, 300));
ok(db.prepare("SELECT COUNT(*) n FROM classes WHERE title=?").get("身心伸展班 十二月份A班 2026").n === 0, "dry-run 冇建立十二月班");

const prodNoConfirm = run(["--db", dbPath, "--apply"], { NODE_ENV: "production" });
ok(prodNoConfirm.status === 2 && /confirm-production-write/.test(prodNoConfirm.stderr), "生產寫入冇確認字串會拒絕", prodNoConfirm.stderr);
ok(db.prepare("SELECT COUNT(*) n FROM classes WHERE title=?").get("身心伸展班 十二月份A班 2026").n === 0, "拒絕之後仍然冇寫入");

const prodNoCoach = run(["--db", dbPath, "--apply", "--confirm-production-write", "WRITE-DEC-2026-MINDBODY"], { NODE_ENV: "production" });
ok(prodNoCoach.status === 2 && /coach-id/.test(prodNoCoach.stderr), "生產寫入冇 coach-id 會拒絕", prodNoCoach.stderr);

const backupDir = path.join(os.tmpdir(), "zenpass-dec-bak-" + Date.now());
const prodWrite = run([
  "--db", dbPath,
  "--apply",
  "--coach-id", "coach-tsai",
  "--confirm-production-write", "WRITE-DEC-2026-MINDBODY",
  "--backup-dir", backupDir,
], { NODE_ENV: "production" });
let written = {};
try { written = JSON.parse(prodWrite.stdout); } catch (e) { written = { parse_error: prodWrite.stdout, stderr: prodWrite.stderr }; }
ok(prodWrite.status === 0 && written.applied === true && written.verify && written.verify.ok, "確認後可以寫入並核對", written);
ok(written.backup && fs.existsSync(written.backup), "寫入前有備份", written.backup);
ok(written.verify.students === 20 && written.verify.received === 5890 && written.verify.booking_open === 0 && written.verify.attendance === 0, "核對 20 人、5890、內部、冇出席", written.verify);

const again = run([
  "--db", dbPath,
  "--apply",
  "--coach-id", "coach-tsai",
  "--confirm-production-write", "WRITE-DEC-2026-MINDBODY",
  "--backup-dir", backupDir,
], { NODE_ENV: "production" });
let second = {};
try { second = JSON.parse(again.stdout); } catch (e) { second = {}; }
ok(again.status === 0 && second.verify && second.verify.students === 20, "重跑仍然係二十位，冇重複", second.verify);
ok(db.prepare("SELECT COUNT(*) n FROM classes WHERE title=?").get("身心伸展班 十二月份A班 2026").n === 1, "重跑冇開第二個十二月班");

db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
  .run("coach-tsai-2", "tsai2@t.hk", "蔡振輝", "60009002", "coach", 1, 1);
const dup = run(["--db", dbPath, "--coach-id", "coach-tsai"]);
ok(dup.status === 1 && /多過一個蔡振輝/.test(dup.stdout), "多過一個蔡振輝就停止", dup.stdout.slice(0, 240));

const src = fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8");
ok(!/import-dec-2026-mindbody-term/.test(src), "啟動程式冇自動匯入十二月學生");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
process.exit(bad === 0 ? 0 : 1);

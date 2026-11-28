/** ZenPass — 積分扣減原子性（第十五輪） */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

const tmp = path.join(os.tmpdir(), "zenpass-points-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

const pre = new Database(tmp);
pre.exec(`
CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, points INTEGER DEFAULT 0, points_tier TEXT, points_tier_label TEXT, updated_at TEXT);
CREATE TABLE points_transactions (id TEXT PRIMARY KEY, user_id TEXT, type TEXT, points INTEGER, balance_after INTEGER, source TEXT, reference_id TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')));
`);
pre.prepare("INSERT INTO users (id,name,points) VALUES ('u1','甲',100)").run();
pre.close();

const { addPointsTx } = require("../src/services/points");
const { getDb } = require("../src/services/database");
const db = getDb();

console.log("🧪 積分扣減原子性 tests");

const spend1 = addPointsTx("u1", "spend", 60, "redeem", "兌換 A", "r1");
ok(spend1 && spend1.points === 40, "第一次扣 60 → 餘 40");
const spend2 = addPointsTx("u1", "spend", 60, "redeem", "兌換 B", "r2");
ok(spend2 === null, "第二次扣 60（餘額不足）→ 拒絕，唔會變 0 或負數");
ok(db.prepare("SELECT points FROM users WHERE id='u1'").get().points === 40, "餘額保持 40");
ok(db.prepare("SELECT COUNT(*) c FROM points_transactions WHERE type='spend'").get().c === 1, "只有一筆扣分紀錄");

const earn = addPointsTx("u1", "earn", 10, "checkin", "簽到", null);
ok(earn && earn.points === 50, "加分正常（40 + 10 = 50）");

const route = fs.readFileSync(path.join(__dirname, "../src/routes/points.js"), "utf8");
ok(/UPDATE points_rewards SET stock = stock - 1 WHERE id = \? AND stock > 0/.test(route), "兌換前原子扣庫存");
ok(/stock = stock \+ 1/.test(route), "扣分失敗會回滾庫存");

db.close();
try { fs.unlinkSync(tmp); } catch (e) {}
console.log(fail ? `\n❌ ${fail} 項失敗` : "\n✅ 全部通過");
process.exit(fail ? 1 : 0);

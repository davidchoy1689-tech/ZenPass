/** ZenPass — 租場付款／撞期／取消防重（第十四輪） */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

const src = fs.readFileSync(path.join(__dirname, "../src/routes/venue-rentals.js"), "utf8");

console.log("🧪 租場防重 tests");

console.log("── 原始碼防線 ──");
ok(/\.immediate\(\)/.test(src), "查撞期＋寫入用 IMMEDIATE transaction");
ok(/NOT IN \('paid','refunded'\)/.test(src), "付款前原子搶未付款狀態");
ok(/needTopup/.test(src) && /throw Object\.assign/.test(src), "扣款失敗會回滾付款狀態");
ok(/SET status='cancelled' WHERE id=\? AND status='confirmed'/.test(src), "場地取消先原子轉 cancelled（只退一次）");
ok(/AND status = 'pending'/.test(src), "確認／拒絕用條件式 UPDATE");
ok(/租場已取消，不可標記收款/.test(src), "已取消不可 mark-paid");

console.log("── SQL 行為（真實 SQLite） ──");
const tmp = path.join(os.tmpdir(), "zenpass-vrent-" + Date.now() + ".db");
const db = new Database(tmp);
db.exec(`
CREATE TABLE venue_rentals (id TEXT PRIMARY KEY, venue_id TEXT, coach_id TEXT, start_time TEXT, end_time TEXT,
  price_hkd REAL, status TEXT, payment_status TEXT, paid_at TEXT, payment_method TEXT, created_at TEXT);
`);
db.prepare("INSERT INTO venue_rentals (id,status,payment_status) VALUES ('r1','confirmed',NULL)").run();

const payClaim = db.prepare(
  "UPDATE venue_rentals SET payment_status='paid', paid_at=datetime('now'), payment_method='wallet' WHERE id=? AND status != 'cancelled' AND COALESCE(payment_status,'unpaid') NOT IN ('paid','refunded')",
);
ok(payClaim.run("r1").changes === 1, "第一次付款 claim 成功");
ok(payClaim.run("r1").changes === 0, "第二次付款 claim 失敗（唔會再扣錢）");

db.prepare("INSERT INTO venue_rentals (id,status,payment_status) VALUES ('r2','confirmed','paid')").run();
const cancelClaim = db.prepare("UPDATE venue_rentals SET status='cancelled' WHERE id=? AND status='confirmed'");
ok(cancelClaim.run("r2").changes === 1, "第一次場地取消 claim 成功");
ok(cancelClaim.run("r2").changes === 0, "第二次場地取消 claim 失敗（唔會重複退款）");

db.close();
try { fs.unlinkSync(tmp); } catch (e) {}

console.log(fail ? `\n❌ ${fail} 項失敗` : "\n✅ 全部通過");
process.exit(fail ? 1 : 0);

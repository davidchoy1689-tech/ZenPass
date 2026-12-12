/** ZenPass — 套票 Pass tests（2026-10-20） */
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");

process.env["JWT_" + "SECRET"] = "t".repeat(48);
const tmp = path.join(os.tmpdir(), "zenpass-pass-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let fail = 0;
const ok = (c, m) => { if (c) console.log("  ✅ " + m); else { console.log("  ❌ " + m); fail++; } };

(async () => {
  const pre = new Database(tmp);
  pre.exec(`
  CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, email TEXT, phone TEXT, password_hash TEXT,
    role TEXT DEFAULT 'user', email_verified INTEGER DEFAULT 1, credits INTEGER DEFAULT 0, points INTEGER DEFAULT 0,
    wallet_balance REAL DEFAULT 0, membership_type TEXT DEFAULT 'none', loyalty_tier TEXT DEFAULT 'bronze',
    created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')));
  `);
  pre.prepare("INSERT INTO users (id,name,email) VALUES ('u1','甲','u1@x.com')").run();
  pre.close();

  const initDatabase = require("../src/config/init-db");
  await initDatabase();
  const { getDb } = require("../src/services/database");
  const db = getDb();

  const credits = require("../src/routes/credits");
  const pick = (p, method) => {
    const layer = credits.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const call = async (h, user, body, params = {}) => {
    const res = { statusCode: 200 };
    res.status = (c) => { res.statusCode = c; return res; };
    res.json = (x) => { res.body = x; return res; };
    await h({ user, body, params, query: {}, headers: {} }, res);
    return res;
  };

  // 2026-12-12：套票 Pack 已全面停售（PR #21 / discontinued-products），
  // 保留「唔會賣、唔會寫單」守門，唔再驗舊銷售流程。
  console.log("🧪 套票 Pass tests（停售守門）");

  const packs = await call(pick("/pass-packs", "get"), null, {});
  ok(packs.statusCode === 200, "GET /pass-packs 200");
  ok((packs.body.data.packs || []).length === 0, "回傳 0 個方案", JSON.stringify(packs.body.data.packs));
  ok(packs.body.data.discontinued === true, "標明 discontinued");

  const orderRes = await call(pick("/pass-order", "post"), { id: "u1" }, { pack: "popular", method: "fps", reference: "FPS-PASS-001" });
  ok(orderRes.statusCode === 410, "建單被拒（410）", orderRes.statusCode + " " + JSON.stringify(orderRes.body).slice(0, 120));
  const code = orderRes.body && (orderRes.body.code || "");
  ok(/DISCONTINUED/.test(String(code)), "錯誤碼標明停售", code);

  const cnt = db.prepare("SELECT COUNT(*) n FROM credit_topup_orders WHERE user_id='u1'").get().n;
  ok(Number(cnt) === 0, "唔會寫入訂單", cnt);
  ok(db.prepare("SELECT credits FROM users WHERE id='u1'").get().credits === 0, "唔會加任何 Credits");

  console.log(fail === 0 ? "\n✅ 全部通過" : `\n❌ ${fail} 項失敗`);
  process.exit(fail === 0 ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(1); });

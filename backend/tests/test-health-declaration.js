#!/usr/bin/env node
/** test-health-declaration.js — 健康聲明 Part Q（有效期 1 年＋75 歲以上要求）2026-12-01 */
const os = require("os");
const path = require("path");

process.env.JWT_SECRET = "***".repeat(64);
const tmp = path.join(os.tmpdir(), "zenpass-health-" + Date.now() + ".db");
process.env.DB_PATH = tmp;

let pass = 0,
  bad = 0;
const ok = (c, m, x) =>
  c
    ? (pass++, console.log("  ✅ " + m))
    : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x)));

(async () => {
  await require("../src/config/init-db")();
  const { getDb } = require("../src/services/database");
  const db = getDb();

  db.exec("CREATE TABLE IF NOT EXISTS partner_venues (id TEXT PRIMARY KEY, name TEXT, address TEXT, owner_id TEXT, user_id TEXT, status TEXT DEFAULT 'active')");
  const uid = "u-health-1";
  db.prepare("INSERT INTO users (id,email,name,role,birth_year) VALUES (?,?,?,?,?)").run(
    uid, "h@test.hk", "長者甲", "user", 1945,
  );

  const router = require("../src/routes/users");
  const find = (method, p) => {
    const layer = router.stack.find((l) => l.route && l.route.path === p && l.route.methods[method]);
    return layer.route.stack[layer.route.stack.length - 1].handle;
  };
  const putProfile = find("put", "/profile");
  const getMe = find("get", "/me");

  const call = (handler, body) =>
    new Promise((resolve) => {
      const req = { user: { id: uid, role: "user" }, body, query: {}, headers: {} };
      const res = {
        statusCode: 200,
        status(c) { this.statusCode = c; return this; },
        json(j) { resolve({ status: this.statusCode, body: j }); },
      };
      try { handler(req, res); } catch (e) { resolve({ status: 500, body: { error: e.message } }); }
    });

  console.log("🧪 健康聲明（Part Q）");

  const noYes = [false, false, false, false, false, false, false];
  const anyYes = [true, false, false, false, false, false, false];

  // 0) 未做 PAR-Q → 400
  let r = await call(putProfile, { health_declared: true, birth_year: "1945" });
  ok(r.status === 400 && r.body.code === "PARQ_REQUIRED", "未完成 PAR-Q → 400", r.body);

  // 0b) PAR-Q 有「是」但未確認 → 400
  r = await call(putProfile, { health_declared: true, birth_year: "1945", health_parq: { answers: anyYes } });
  ok(r.status === 400 && r.body.code === "PARQ_CLEARANCE_REQUIRED", "PAR-Q 有『是』未確認 → 400", r.body);

  // 1) 75+ 冇揀模式 → 400
  r = await call(putProfile, { health_declared: true, birth_year: "1945", health_parq: { answers: noYes } });
  ok(r.status === 400 && r.body.code === "HEALTH_75_REQUIRED", "75+ 未揀醫生報告／自行申報 → 400", r.body);

  // 2) 選「自行申報」→ 成功
  r = await call(putProfile, { health_declared: true, birth_year: "1945", health_parq: { answers: noYes }, health_75_mode: "self", health_75_note: "自行申報" });
  ok(r.status === 200, "75+ 自行申報 → 200", r.body);
  let row = db.prepare("SELECT health_declared,health_declared_at,health_75_mode,health_75_note,health_parq_json FROM users WHERE id=?").get(uid);
  ok(Number(row.health_declared) === 1 && !!row.health_declared_at, "已記錄 health_declared + 時間");
  ok(row.health_75_mode === "self" && row.health_75_note === "自行申報", "已記錄 75+ 模式／備註", row);
  const parq = JSON.parse(row.health_parq_json || "{}");
  ok(parq.answers && parq.answers.length === 7 && parq.any_yes === false, "已記錄 PAR-Q 7 條答案", parq);

  // 3) /me → health_valid + 到期日 + is_age_75_plus
  r = await call(getMe, {});
  ok(r.status === 200 && r.body.health_valid === true, "有效期內 → health_valid=true", r.body.health_valid);
  ok(/^\d{4}-\d{2}-\d{2}$/.test(r.body.health_expires_at || ""), "有 health_expires_at", r.body.health_expires_at);
  ok(r.body.is_age_75_plus === true, "is_age_75_plus=true");

  // 4) 過期（> 1 年）→ health_valid=false
  const old = new Date(Date.now() - 400 * 86400000).toISOString();
  db.prepare("UPDATE users SET health_declared_at=? WHERE id=?").run(old, uid);
  r = await call(getMe, {});
  ok(r.body.health_valid === false, "超過 1 年 → health_valid=false", r.body.health_valid);

  // 5) 取消聲明會清 75+ 資料
  r = await call(putProfile, { health_declared: false });
  row = db.prepare("SELECT health_declared,health_75_mode,health_75_note FROM users WHERE id=?").get(uid);
  ok(Number(row.health_declared) === 0 && !row.health_75_mode && !row.health_75_note, "取消後清空 75+ 資料", row);

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  process.exit(bad === 0 ? 0 : 1);
})();

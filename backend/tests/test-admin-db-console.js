/**
 * 🗄️ 資料庫管理台（唯讀）tests — 2026-12-02
 * 覆蓋：表清單／分頁／排序／搜尋／欄位篩選／結構／CSV／敏感欄遮蔽／注入防護
 */
process.env.JWT_SECRET = "dbconsolesecret0123456789abcdefghijklmnop";
const path = require("path");
const os = require("os");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-dbconsole-" + Date.now() + ".db");

require("../src/config/init-db")();
require("../src/config/update-db")();
const { getDb } = require("../src/services/database");
const db = getDb();

let pass = 0;
let bad = 0;
const ok = (c, m, x) => {
  if (c) {
    pass++;
    console.log("  ✅ " + m);
  } else {
    bad++;
    console.log("  ❌ " + m, x == null ? "" : String(x).slice(0, 140));
  }
};

// 繞過 JWT：直接注入 admin 身份 + 放行權限檢查
const authPath = require.resolve("../src/middleware/auth");
const real = Object.assign({}, require(authPath));
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: Object.assign({}, real, {
    authenticateToken: (req, _r, next) => {
      req.user = global.__me || { id: "adm", role: "super_admin" };
      next();
    },
    requirePermission: () => (_q, _r, next) => next(),
    requireAdmin: (_q, _r, next) => next(),
  }),
};

const express = require(path.join(__dirname, "..", "node_modules", "express"));
const app = express();
app.use(express.json());
app.use("/api/admin", require("../src/routes/admin"));
const server = app.listen(0);
const port = server.address().port;

const get = (u) =>
  fetch(`http://127.0.0.1:${port}${u}`).then(async (r) => ({ status: r.status, body: await r.json().catch(() => ({})) }));
const getRaw = (u) => fetch(`http://127.0.0.1:${port}${u}`).then(async (r) => ({ status: r.status, text: await r.text(), headers: r.headers }));

// 測試表：包含敏感欄 + 可排序 + 可搜尋
db.exec(`
  CREATE TABLE IF NOT EXISTS dbc_test (
    id TEXT PRIMARY KEY, name TEXT, status TEXT, amount INTEGER,
    password_hash TEXT, bank_account TEXT, stripe_customer_id TEXT, note TEXT
  );
  CREATE INDEX IF NOT EXISTS ix_dbc_test_status ON dbc_test(status);
`);
db.prepare("DELETE FROM dbc_test").run();
const ins = db.prepare("INSERT INTO dbc_test (id,name,status,amount,password_hash,bank_account,stripe_customer_id,note) VALUES (?,?,?,?,?,?,?,?)");
ins.run("b1", "陳大文", "active", 140, "hash-abc", "123-456-789", "cus_123", "第一堂");
ins.run("a2", "李小明", "active", 280, "hash-def", "987-654-321", "cus_456", "補堂");
ins.run("c3", "黃美儀", "cancelled", 70, "hash-ghi", "555-000-111", "cus_789", "");

(async () => {
  console.log("🧪 1. 表清單 + 資料庫概況");
  let r = await get("/api/admin/db");
  ok(r.status === 200 && r.body.success, "GET /db 200");
  ok(Array.isArray(r.body.tables) && r.body.tables.some((t) => t.table === "dbc_test"), "見到測試表");
  const row = (r.body.tables || []).find((t) => t.table === "dbc_test");
  ok(row && row.count === 3, "筆數正確 3", row && row.count);
  ok(r.body.meta && r.body.meta.engine === "sqlite", "回傳 sqlite 概況");
  ok(r.body.meta && r.body.meta.file_size > 0, "有檔案大小");
  ok(typeof r.body.total_rows === "number" && r.body.total_rows > 0, "有總行數", r.body.total_rows);

  console.log("\n🧪 2. 唯讀瀏覽 + 敏感欄遮蔽");
  r = await get("/api/admin/db/dbc_test?limit=2");
  ok(r.status === 200 && r.body.total === 3, "total=3");
  ok(r.body.rows.length === 2, "limit=2 生效");
  const first = r.body.rows[0];
  ok(first.password_hash === "••••", "password_hash 已遮蔽", first.password_hash);
  ok(first.bank_account === "••••", "bank_account 已遮蔽", first.bank_account);
  ok(first.stripe_customer_id === "••••", "stripe_* 已遮蔽", first.stripe_customer_id);
  const named = r.body.rows.find((x) => x.id === "b1") || {};
  ok(named.name === "陳大文", "普通欄位照樣顯示", named.name);
  ok(!JSON.stringify(r.body).includes("hash-abc"), "原始敏感值唔會泄漏");

  console.log("\n🧪 3. 排序");
  r = await get("/api/admin/db/dbc_test?sort=amount&dir=desc&limit=1");
  ok(r.body.rows[0].amount === 280, "amount DESC 最大在前", r.body.rows[0] && r.body.rows[0].amount);
  ok(r.body.sort === "amount" && r.body.dir === "desc", "回傳排序狀態");
  r = await get("/api/admin/db/dbc_test?sort=amount&dir=asc&limit=1");
  ok(r.body.rows[0].amount === 70, "amount ASC 最細在前");

  console.log("\n🧪 4. 全表搜尋");
  r = await get("/api/admin/db/dbc_test?q=" + encodeURIComponent("李小明"));
  ok(r.body.filtered === 1 && r.body.rows[0].id === "a2", "搜尋中文名命中 1 筆", r.body.filtered);
  r = await get("/api/admin/db/dbc_test?q=cus_789");
  ok(r.body.filtered === 1, "可搜尋被遮蔽欄嘅原始值（伺服器端比對）", r.body.filtered);

  console.log("\n🧪 5. 欄位篩選");
  r = await get("/api/admin/db/dbc_test?filters=" + encodeURIComponent(JSON.stringify({ status: "active" })));
  ok(r.body.filtered === 2 && r.body.total === 3, "status=active → 2 筆（total 仍 3）", r.body.filtered);
  r = await get("/api/admin/db/dbc_test?filters=" + encodeURIComponent(JSON.stringify({ note__like: "堂" })));
  ok(r.body.filtered === 2, "note__like 模糊比對 2 筆", r.body.filtered);

  console.log("\n🧪 6. 注入 / 非法輸入防護");
  r = await get("/api/admin/db/dbc_test?sort=" + encodeURIComponent("id; DROP TABLE dbc_test"));
  ok(r.status === 200 && r.body.rows.length > 0, "非法 sort 被忽略（200，仍有資料）");
  ok(db.prepare("SELECT COUNT(*) c FROM dbc_test").get().c === 3, "表未被破壞");
  r = await get("/api/admin/db/" + encodeURIComponent("dbc_test; DROP TABLE users"));
  ok(r.status === 404, "非法表名 → 404", r.status);
  r = await get("/api/admin/db/" + encodeURIComponent("sqlite_master"));
  ok(r.status === 404, "系統表唔對外", r.status);
  r = await get("/api/admin/db/dbc_test?filters=" + encodeURIComponent(JSON.stringify({ "id) OR 1=1 --": "x" })));
  ok(r.status === 200 && r.body.filtered === 3, "非法欄名被丟棄（filter 無效 → 全表）", r.body.filtered);

  console.log("\n🧪 7. 表結構");
  r = await get("/api/admin/db/dbc_test/schema");
  ok(r.status === 200 && r.body.columns.length === 8, "8 個欄位", r.body.columns && r.body.columns.length);
  ok(r.body.columns.some((c) => c.name === "id" && c.pk), "id 標記 PK");
  ok(r.body.indexes.some((i) => i.name === "ix_dbc_test_status"), "索引列出");
  ok(typeof r.body.ddl === "string" && r.body.ddl.includes("CREATE TABLE"), "有 DDL");

  console.log("\n🧪 8. CSV 匯出");
  let raw = await getRaw("/api/admin/db/dbc_test/export?filters=" + encodeURIComponent(JSON.stringify({ status: "active" })));
  ok(raw.status === 200, "export 200");
  ok(/text\/csv/.test(raw.headers.get("content-type") || ""), "Content-Type CSV");
  const buf = Buffer.from(await (await fetch(`http://127.0.0.1:${port}/api/admin/db/dbc_test/export`)).arrayBuffer());
  ok(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, "有 UTF-8 BOM（Excel 中文正常）");
  ok(raw.text.includes("陳大文") && !raw.text.includes("hash-abc"), "CSV 有資料但敏感值已遮蔽");
  ok((raw.text.match(/\n/g) || []).length === 3, "2 筆資料 + 1 行標題（有結尾換行）", (raw.text.match(/\n/g) || []).length);

  console.log("\n🧪 9. 備份清單");
  r = await get("/api/admin/db-meta/backups");
  ok(r.status === 200 && r.body.success && Array.isArray(r.body.backups), "回傳備份陣列（可為空）");

  console.log("\n🧪 10. 角色檢視（教練／學生／商戶）");
  db.prepare("DELETE FROM users WHERE email LIKE '%@dbc.hk'").run();
  // 測試 DB 係精簡 schema：補 coach_slug 以覆蓋「姓名 → 公開專頁」
  try {
    db.exec("ALTER TABLE users ADD COLUMN coach_slug TEXT");
  } catch (e) {
    /* 已存在 */
  }
  const iu = db.prepare("INSERT INTO users (id,name,email,phone,role,credits,points,total_spent,is_coach,coach_verified,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,datetime('now'))");
  iu.run("r-stu", "學生甲", "stu@dbc.hk", "91234567", "user", 40, 120, 560, 0, 0);
  iu.run("r-stu2", "學生乙", "stu2@dbc.hk", "98765432", "user", 10, 20, 140, 0, 0);
  iu.run("r-coach", "教練丙", "coach@dbc.hk", "61112222", "coach", 0, 0, 0, 1, 1);
  db.prepare("UPDATE users SET coach_slug='coach-bing' WHERE id='r-coach'").run();
  iu.run("r-part", "場地丁", "part@dbc.hk", "63334444", "partner_owner", 0, 0, 0, 0, 0);
  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,status,district,venue_name) VALUES ('dbc-cls','r-coach','測試班','伸展',60,8,120,'active','觀塘','測試場')").run();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('dbc-s1','dbc-cls',datetime('now','+1 day'),datetime('now','+1 day','+1 hour'),8,2,'available')").run();
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status) VALUES ('dbc-s2','dbc-cls',datetime('now','+2 day'),datetime('now','+2 day','+1 hour'),8,2,'available')").run();
  db.prepare("INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at) VALUES ('dbc-bk1','r-stu','dbc-s1','dbc-cls','credits','paid',120,'attended',datetime('now'))").run();
  db.prepare("INSERT INTO bookings (id,user_id,schedule_id,class_id,payment_type,payment_status,amount,status,created_at) VALUES ('dbc-bk2','r-stu','dbc-s2','dbc-cls','credits','paid',120,'confirmed',datetime('now'))").run();

  global.__me = { id: "adm", role: "super_admin" };
  r = await get("/api/admin/db-roles");
  ok(r.status === 200 && r.body.total >= 4, "角色概覽有總數", r.body.total);
  ok(r.body.roles.some((x) => x.role === "coach" && x.label === "教練"), "教練角色有中文標籤");
  ok(r.body.roles.some((x) => x.role === "partner_owner" && /商戶/.test(x.label)), "商戶角色標籤");

  r = await get("/api/admin/db-roles/coach?q=" + encodeURIComponent("教練丙"));
  ok(r.status === 200 && r.body.total === 1, "搜尋教練命中 1");
  const coachRow = r.body.rows[0];
  ok(coachRow && coachRow.classes_count === 1, "教練附課程數", coachRow && coachRow.classes_count);
  ok(coachRow && coachRow.coach_verified === 1, "教練已核實欄");
  ok(coachRow && coachRow.email === "coach@dbc.hk", "super_admin 睇到完整 Email");
  ok(coachRow && coachRow.coach_slug === "coach-bing", "教練有 coach_slug（用嚟跳公開頁）", coachRow && coachRow.coach_slug);
  ok(coachRow && coachRow.public_page === "/c/coach-bing", "已核實教練有 public_page", coachRow && coachRow.public_page);
  // demo／測試帳號唔應該有公開頁（同 coach-profile 規則一致）
  iu.run("r-demo", "陳志豪", "demo.coach1@zenpass.hk", "60001111", "coach", 0, 0, 0, 1, 1);
  db.prepare("UPDATE users SET coach_slug='demo-coach1' WHERE id='r-demo'").run();
  r = await get("/api/admin/db-roles/coach?q=" + encodeURIComponent("陳志豪"));
  const demoRow = r.body.rows[0];
  ok(demoRow && demoRow.public_page === "", "demo 教練冇公開頁（避免 404）", demoRow && demoRow.public_page);

  r = await get("/api/admin/db-roles/user?q=" + encodeURIComponent("學生甲"));
  const stuRow = r.body.rows[0];
  ok(stuRow && stuRow.bookings_count === 2, "學生附預約數 2", stuRow && stuRow.bookings_count);
  ok(stuRow && stuRow.attended_count === 1, "學生附出席數 1");
  ok(stuRow && stuRow.guest_account === false, "正式學生唔係 guest");
  iu.run("r-guest", "訪客甲", "guest+abc@guest.zenpass.local", "60002222", "user", 0, 0, 0, 0, 0);
  r = await get("/api/admin/db-roles/user?q=" + encodeURIComponent("訪客甲"));
  ok(r.body.rows[0] && r.body.rows[0].guest_account === true, "guest 帳號有標記（前端唔跳學生頁）");

  r = await get("/api/admin/db-roles/partner_owner");
  ok(r.body.rows.some((x) => x.id === "r-part" && x.venues_count === 0), "商戶附場地數");

  // 非特權角色（auditor）睇到嘅聯絡資料要遮蔽
  global.__me = { id: "aud", role: "auditor" };
  r = await get("/api/admin/db-roles/user?q=" + encodeURIComponent("學生甲"));
  ok(r.body.masked === true, "auditor 標記為遮蔽");
  ok(r.body.rows[0].email.includes("•••"), "auditor Email 已遮蔽", r.body.rows[0].email);
  ok(r.body.rows[0].phone.includes("•••"), "auditor 電話已遮蔽", r.body.rows[0].phone);

  // 用戶全景
  global.__me = { id: "adm", role: "super_admin" };
  r = await get("/api/admin/db-users/r-stu/summary");
  ok(r.status === 200 && r.body.counts.bookings === 2, "用戶全景：預約 2", r.body.counts && r.body.counts.bookings);
  ok(r.body.recent.bookings.length === 2, "用戶全景：最近預約 2 筆");
  ok(r.body.user.credits === 40, "用戶全景：credits 40");

  r = await get("/api/admin/db-users/r-coach/summary");
  ok(r.body.coach && r.body.coach.classes_count === 1, "教練全景有課程統計");
  r = await get("/api/admin/db-users/nope/summary");
  ok(r.status === 404, "不存在用戶 → 404");

  console.log("\n🧪 11. 前端接線");
  const fe = path.join(__dirname, "../../frontend-v2");
  const page = fs.readFileSync(path.join(fe, "admin-db.html"), "utf8");
  ok(page.includes("setInterval") && page.includes("10000"), "10 秒自動更新");
  ok(page.includes("document.hidden"), "背景分頁暫停更新");
  ok(page.includes("data-col") && page.includes("SORT"), "點欄頭排序");
  ok(page.includes("/export?"), "CSV 匯出接線");
  ok(page.includes("schemaModal"), "結構彈窗");
  ok(page.includes("filters"), "欄位篩選接線");
  ok(page.includes("ZPRoles.guardPage"), "有頁面守衛");
  ok(page.includes("modeRoles") && page.includes("db-roles"), "角色檢視有接 API");
  ok(page.includes("db-users/") && page.includes("/summary"), "用戶全景接線");
  ok(page.includes("roleCols"), "角色欄位設定");
  ok(page.includes("profileLink"), "姓名可跳專頁");
  ok(page.includes("row.public_page"), "教練 → 用後端判定嘅公開專頁路徑");
  ok(page.includes("admin-coaches.html"), "冇公開頁嘅教練 → 教練名冊");
  ok(page.includes("tab=students&q="), "學生 → 學生資料頁（帶搜尋）");
  ok(page.includes("profileOpen"), "個人全景有「開啟專頁」");
  const adm = fs.readFileSync(path.join(fe, "admin.html"), "utf8");
  ok(adm.includes("admin-db.html"), "後台有入口");
  ok(adm.includes("dbconsole"), "側欄有管理台選項");
  ok(adm.includes('get("q")') && adm.includes("stuSearch"), "學生頁支援 ?q= 預填搜尋");

  console.log("\n──────────────────────────────");
  console.log((bad ? "❌" : "🎉") + ` 資料庫管理台：${pass} 通過，${bad} 失敗`);
  server.close();
  try {
    db.close();
  } catch (e) {}
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error("測試崩潰:", e);
  process.exit(1);
});

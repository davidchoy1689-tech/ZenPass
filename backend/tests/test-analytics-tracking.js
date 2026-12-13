#!/usr/bin/env node
/**
 * test-analytics-tracking.js — 流量統計（2026-12-13）
 *
 * 覆蓋：
 *  1) settings registry 有 analytics.ga4_id（預設空）
 *  2) /api/platform/config 回傳 ga4_id
 *  3) POST /api/track/pageview 寫入 + IP 只保留粗略網段
 *  4) GET /api/track/pageviews/stats 可以正常讀（以前 getDb 未 hoist 會 500）
 *  5) /api/admin/analytics/overview 真實數字要剔除 demo／guest／測試帳號
 *  6) 全站公開頁面已載入 assets/analytics.js；後台頁唔載入
 *  7) analytics.js 有私隱同安全護欄（webdriver、/admin、G- 格式）
 */
process.env.JWT_SECRET = "analyticstracksecret0123456789abcdef";
const path = require("path");
const os = require("os");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-analytics-" + Date.now() + ".db");

require("../src/config/init-db")();
try {
  require("../src/config/update-db")();
} catch (e) {}
try {
  require("../src/services/migrate-schema").runMigrations();
} catch (e) {}

const { getDb } = require("../src/services/database");
const db = getDb();

let pass = 0,
  bad = 0;
const ok = (c, m, x) => {
  if (c) {
    pass++;
    console.log("  ✅ " + m);
  } else {
    bad++;
    console.log("  ❌ " + m, x == null ? "" : String(x).slice(0, 160));
  }
};

// 繞過 JWT（同 test-admin-db-console 一致做法）
const authPath = require.resolve("../src/middleware/auth");
const real = Object.assign({}, require(authPath));
require.cache[authPath] = {
  id: authPath,
  filename: authPath,
  loaded: true,
  exports: Object.assign({}, real, {
    authenticateToken: (req, _r, next) => {
      req.user = { id: "adm1", role: "super_admin" };
      next();
    },
    requirePermission: () => (_q, _r, next) => next(),
    requireAdmin: (_q, _r, next) => next(),
  }),
};

const express = require(path.join(__dirname, "..", "node_modules", "express"));
const app = express();
app.use(express.json());
app.use("/api/platform", require("../src/routes/platform"));
app.use("/api/track", require("../src/routes/recommendations"));
app.use("/api/admin", require("../src/routes/admin"));
app.use("/api/admin", require("../src/routes/admin-analytics"));
const server = app.listen(0);
const port = server.address().port;
const base = "http://127.0.0.1:" + port;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ── 1) registry
  const registry = require("../src/config/settings-registry");
  const item = registry.BY_KEY.get("analytics.ga4_id");
  ok(!!item, "settings registry 有 analytics.ga4_id");
  ok(item && item.default === "", "GA4 ID 預設留空（只用內部統計）");
  ok(
    registry.itemsByGroup().some((g) => g.id === "analytics" && g.items.length > 0),
    "系統參數新增「📈 流量統計」分組",
  );

  // ── 2) platform config
  const cfg = await (await fetch(base + "/api/platform/config")).json();
  ok(cfg && cfg.success && typeof cfg.config.ga4_id === "string", "/api/platform/config 回傳 ga4_id");

  // ── 3) pageview 寫入
  const r1 = await fetch(base + "/api/track/pageview", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "ZPTest/1.0", "x-forwarded-for": "203.0.113.77" },
    body: JSON.stringify({ page: "/courses.html?src=ig", referrer: "https://www.instagram.com/", title: "課程" }),
  });
  const j1 = await r1.json();
  ok(j1 && j1.tracked === true, "POST /api/track/pageview 回 tracked:true");
  await sleep(50);
  const pv = db.prepare("SELECT * FROM pageviews ORDER BY id DESC LIMIT 1").get();
  ok(pv && pv.page === "/courses.html?src=ig", "pageview 有寫入 DB");
  ok(pv && pv.ip_hash === "203.0.x.x", "IP 只保留粗略網段（203.0.x.x）", pv && pv.ip_hash);

  // 缺少 page → 不記錄
  const r2 = await (await fetch(base + "/api/track/pageview", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
  const cnt = db.prepare("SELECT COUNT(*) c FROM pageviews").get().c;
  ok(r2.tracked === false && cnt === 1, "缺 page 唔會寫入");

  // ── 4) stats endpoint（回歸：以前 getDb 未 hoist → ReferenceError 500）
  const rs = await fetch(base + "/api/track/pageviews/stats");
  const js = await rs.json();
  ok(rs.status === 200 && js.total >= 1, "GET /pageviews/stats 正常回 200（getDb scoping 已修）", rs.status);
  ok(Array.isArray(js.top_pages) && Array.isArray(js.referrers), "stats 回 top_pages + referrers");

  // ── 5) 真實 vs 示範
  const insUser = db.prepare("INSERT INTO users (id,email,name,password_hash,role,created_at) VALUES (?,?,?,?,?,datetime('now'))");
  insUser.run("u_real1", "david.real@example.com", "Real One", "x", "user");
  insUser.run("u_real2", "student2@example.com", "Real Two", "x", "user");
  insUser.run("u_coach", "coach.chan@example.com", "Coach Chan", "x", "coach");
  insUser.run("u_demo1", "demo.coach1@zenpass.hk", "Demo Coach", "x", "coach");
  insUser.run("u_demo2", "demo.student@zenpass.hk", "Demo Student", "x", "user");
  insUser.run("u_guest", "guest+abc123@guest.zenpass.local", "Guest", "x", "user");
  insUser.run("u_prod", "prodtest-stu-1@prodtest.zenpass.hk", "Prod Test", "x", "user");

  // 教練身份以 is_coach 為準（同教練名冊一致）
  db.prepare("UPDATE users SET is_coach=1 WHERE id IN ('u_coach','u_demo1')").run();

  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,is_demo) VALUES (?,?,?,?,?,?,?,0)").run("c_real", "u_coach", "真實班", "fitness", 60, 140, 14);
  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,is_demo) VALUES (?,?,?,?,?,?,?,1)").run("c_demo", "u_demo1", "示範班", "fitness", 60, 140, 14);
  const insSched = db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,status) VALUES (?,?,datetime('now','+2 days'),datetime('now','+2 days','+1 hour'),'available')");
  insSched.run("s1", "c_real");
  insSched.run("s2", "c_demo");
  db.prepare("INSERT INTO bookings (id,user_id,schedule_id,class_id,amount,payment_status,status,group_size,created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))").run("b1", "u_real1", "s1", "c_real", 140, "paid", "confirmed", 1);
  db.prepare("INSERT INTO bookings (id,user_id,schedule_id,class_id,amount,payment_status,status,group_size,created_at) VALUES (?,?,?,?,?,?,?,?,datetime('now'))").run("b2", "u_demo2", "s2", "c_demo", 140, "paid", "confirmed", 1);

  const ov = await (await fetch(base + "/api/admin/analytics/overview?days=30")).json();
  ok(ov.success, "GET /api/admin/analytics/overview 成功");
  ok(ov.real.users === 3, "真實會員數剔除 demo／guest／prodtest（3）", ov.real.users);
  ok(ov.real.students === 2, "真實學生數 = 2", ov.real.students);
  ok(ov.real.coaches === 1, "真實教練數剔除 demo 教練（1）", ov.real.coaches);
  ok(ov.real.bookings_total === 1, "真實預約只計非示範班（1）", ov.real.bookings_total);
  ok(Number(ov.real.revenue_total) === 140, "真實收入只計非示範班（140）", ov.real.revenue_total);
  ok(ov.traffic.pv_30d === 1, "流量計到 1 次瀏覽", ov.traffic.pv_30d);
  ok(ov.tracking.ga4_configured === false, "未填 GA4 ID 時 ga4_configured=false");

  // 設定 GA4 後 config 生效
  db.prepare("INSERT INTO platform_settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run("analytics.ga4_id", "G-TEST12345");
  require("../src/services/settings-service").clearCache();
  const cfg2 = await (await fetch(base + "/api/platform/config")).json();
  ok(cfg2.config.ga4_id === "G-TEST12345", "填 ID 後 /api/platform/config 立即反映", cfg2.config.ga4_id);

  // ── 5b) 目的地頁面「真實資料」過濾（卡片互通）
  const adminSvc = require("../src/services/admin-service");
  const ru = adminSvc.listAllUsers({ realOnly: true });
  ok(ru.total === 3 && ru.real_only === true, "用戶列表 real=1 剔除 demo／guest／prodtest（3）", ru.total);
  ok(adminSvc.listAllUsers({ realOnly: true, role: "user" }).total === 2, "用戶列表 real=1&role=user 只得真實學生（2）", adminSvc.listAllUsers({ realOnly: true, role: "user" }).total);
  ok(adminSvc.listAllUsers({}).total === 7, "用戶列表冇 real=1 時仍然顯示全部（7）", adminSvc.listAllUsers({}).total);
  const rb = adminSvc.listAllBookings({ real: "1", limit: 10 });
  ok(rb.total === 1, "預約列表 real=1 只計非示範班（1）", rb.total);
  ok(adminSvc.listAllBookings({ limit: 10 }).total === 2, "預約列表冇 real=1 時計埋示範班（2）");
  ok(adminSvc.listAllClasses({ realOnly: true }).total === 1, "課程列表 real=1 只計真實課程（1）", adminSvc.listAllClasses({ realOnly: true }).total);
  ok(adminSvc.listAllClasses({}).total === 2, "課程列表冇 real=1 時計埋示範課程（2）");

  // ── 5c) 已完結課程：保留但標記（0 個未來時段）
  db.prepare("INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,credits_cost,is_demo) VALUES (?,?,?,?,?,?,?,0)").run("c_old", "u_coach", "舊班", "fitness", 60, 140, 14);
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,status) VALUES (?,?,datetime('now','-10 days'),datetime('now','-10 days','+1 hour'),'available')").run("s_old", "c_old");
  const clsAll = adminSvc.listAllClasses({}).classes;
  const oldCls = clsAll.find((c) => c.id === "c_old");
  ok(oldCls && Number(oldCls.total_schedules) === 1 && Number(oldCls.upcoming_schedules) === 0, "已完結課程：有 1 個過去時段、0 個未來時段", oldCls && [oldCls.total_schedules, oldCls.upcoming_schedules]);
  const liveCls = clsAll.find((c) => c.id === "c_real");
  ok(liveCls && Number(liveCls.upcoming_schedules) === 1, "未完結課程仍有 1 個未來時段");
  ok(typeof oldCls.last_start === "string" && oldCls.last_start.length >= 10, "回傳最後一堂日期（顯示用）");

  // ── 5d) 課程出席總覽（課程 → 時段 → 學員，閉環）
  db.prepare("INSERT INTO attendances (id, session_id, booking_id, student_name, status, checkin_time, created_at) VALUES (?,?,?,?,?,datetime('now'),datetime('now'))")
    .run("att1", "s1", "b1", "Real One", "present");
  const attRes = await fetch(base + "/api/admin/course-attendance/c_real");
  const att = await attRes.json();
  ok(attRes.status === 200 && att.success, "GET /course-attendance 回 200", attRes.status);
  ok(att.course && att.course.id === "c_real", "回傳課程資料");
  ok(att.sessions.length === 1, "回傳 1 個時段", att.sessions.length);
  ok(att.sessions[0].booked_seats === 1 && att.sessions[0].present === 1, "時段統計：已報 1、出席 1", att.sessions[0]);
  ok(att.sessions[0].students[0].user_id === "u_real1" && att.sessions[0].students[0].attendance_status === "present", "學員名單帶 user_id（可跳學員資料頁）");
  ok(att.totals.students === 1 && att.totals.present === 1, "總計：1 位學員、1 出席");
  const att404 = await fetch(base + "/api/admin/course-attendance/nope");
  ok(att404.status === 404, "不存在課程回 404");

  // ── 6) 靜態注入
  const feDir = path.join(__dirname, "..", "..", "frontend-v2");
  const htmls = fs.readdirSync(feDir).filter((f) => f.endsWith(".html"));
  const publicPages = htmls.filter((f) => !f.startsWith("admin") && f !== "class-card-template.html");
  const missing = publicPages.filter((f) => !fs.readFileSync(path.join(feDir, f), "utf8").includes("assets/analytics.js"));
  ok(publicPages.length >= 100, "公開頁面數量 >= 100（" + publicPages.length + "）");
  ok(missing.length === 0, "所有公開頁面已載入 analytics.js", missing.slice(0, 5));
  const adminLeak = htmls.filter(
    (f) => f.startsWith("admin") && fs.readFileSync(path.join(feDir, f), "utf8").includes("assets/analytics.js"),
  );
  ok(adminLeak.length === 0, "後台頁面唔會被追蹤（避免污染數據）", adminLeak);

  // ── 7) analytics.js 護欄
  const jsSrc = fs.readFileSync(path.join(feDir, "assets", "analytics.js"), "utf8");
  ok(jsSrc.includes("navigator.webdriver"), "analytics.js 跳過自動化測試流量");
  ok(/\\\^\\\/admin/.test(jsSrc) || jsSrc.includes("^\\/admin"), "analytics.js 跳過 /admin 頁");
  ok(jsSrc.includes("G-"), "analytics.js 驗證 GA4 ID 格式");
  ok(jsSrc.includes("KEEP"), "analytics.js 只保留推廣 query 參數（丟棄電話／token）");
  ok(jsSrc.includes("safeReferrer"), "analytics.js 會清洗 referrer（內部連結帶電話／token 都唔會寫入）");
  ok(jsSrc.includes("analytics.js?v=2") === false, "(html 版本由注入檢查覆蓋)");
  ok(jsSrc.includes("sendBeacon"), "analytics.js 用 sendBeacon（唔阻頁面載入）");
  const adminPage = fs.readFileSync(path.join(feDir, "admin-analytics.html"), "utf8");
  ok(adminPage.includes("/admin/analytics/overview"), "admin-analytics.html 接上新 API");
  ok(adminPage.includes("ZPRoles.guardPage"), "admin-analytics.html 有身份守衛");
  const adminHtml2 = fs.readFileSync(path.join(feDir, "admin.html"), "utf8");
  ok(adminHtml2.includes("以往記錄 — 已完結課程"), "課程分頁有「以往記錄 — 已完結課程」分區");
  ok(adminHtml2.includes("classEnded") && adminHtml2.includes("upcoming_schedules"), "已完結判斷用未來時段數");
  ok(/opacity:\.5;filter:grayscale\(1\)/.test(adminHtml2), "已完結課程用灰色顯示（保留可撳）");
  ok(adminHtml2.includes("openCourseStudents") && adminHtml2.includes("course-attendance"), "課程列有「👥 學員」並接出席 API");
  ok(adminHtml2.includes("data-uid") && adminHtml2.includes("openUser("), "學員姓名可撳去學員資料（閉環）");
  ok(adminHtml2.includes("class-detail.html?id="), "可跳前台課程頁");
  ok(adminHtml2.includes('get("uid")'), "支援 ?tab=users&uid= 深層連結開學員資料");
  ok(adminPage.includes("res.data"), "admin-analytics.html 用 api.js 的 {ok,status,data} 結構（唔會永遠讀取失敗）");

  // ── 8) 入口／權限 UX
  ok(/href="admin\.html\?tab=users&real=1"/.test(adminPage), "真實帳號卡可跳去用戶名單（帶 real=1）");
  ok(/href="admin\.html\?tab=users&real=1&role=user"/.test(adminPage), "學生卡可跳去用戶名單（帶 real=1&role=user）");
  ok(/href="admin-coaches\.html\?real=1"/.test(adminPage), "教練卡可跳去教練名冊（帶 real=1）");
  ok(/href="admin-ops\.html"/.test(adminPage), "收入卡可跳去資金總覽");
  ok(/href="admin\.html\?tab=classes&real=1"/.test(adminPage), "班次卡可跳去課程／時段（帶 real=1）");
  ok(/href="admin\.html\?tab=corp"/.test(adminPage), "企業卡可跳去企業客戶");
  ok((adminPage.match(/id="rUsers"/g) || []).length === 1, "卡片改成連結後 KPI id 仍然存在（數值照更新）");
  const adminHtml = fs.readFileSync(path.join(feDir, "admin.html"), "utf8");
  ok(adminHtml.includes('href="admin-analytics.html"'), "後台側欄有「📈 流量與真實營運」入口");
  const loginHtml = fs.readFileSync(path.join(feDir, "login.html"), "utf8");
  ok(loginHtml.includes("forbidden"), "登入頁可顯示「此帳號沒有後台權限」");
  const idx = fs.readFileSync(path.join(__dirname, "..", "src", "index.js"), "utf8");
  ok(!/who\.forbidden\) return res\.status\(404\)/.test(idx), "非管理員開後台唔再回 404（改為引導登入）");

  console.log("\n" + (bad === 0 ? "✅ 全部通過" : "❌ 有失敗") + "：" + pass + " pass / " + bad + " fail");
  server.close();
  process.exit(bad === 0 ? 0 : 1);
})().catch((e) => {
  console.error("測試崩潰：", e);
  server.close();
  process.exit(1);
});

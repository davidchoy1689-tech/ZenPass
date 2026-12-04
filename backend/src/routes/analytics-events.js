/**
 * analytics-events.js — 輕量前端事件收集（2026-11-16）
 * POST /api/analytics/event  { event, meta }
 * 只用作產品覆盤（安裝列曝光／關閉／成交），不含個人資料。
 */
const express = require("express");
const crypto = require("crypto");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");

const router = express.Router();
const ALLOWED = new Set([
  "install_bar_impression",
  "install_bar_dismiss_permanent",
  "install_bar_dismiss_session",
  "install_bar_click",
  "install_how_to_ios",
  "install_accepted",
  "success_install_hint_shown",
  "success_install_hint_click",
  "coach_profile_view",
  "coach_profile_book_click",
  "coach_profile_share_click",
]);

const ADMIN_ROLES = ["super_admin", "platform_manager", "platform_staff", "admin"];
const COACH_EVENTS = new Set(["coach_profile_view", "coach_profile_book_click", "coach_profile_share_click"]);

function hkDate() {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  } catch (e) {
    return new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
  }
}

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS analytics_events (
      id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      meta TEXT,
      path TEXT,
      ua TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_ae_event ON analytics_events(event, created_at);
    CREATE TABLE IF NOT EXISTS coach_funnel_daily (
      coach_slug TEXT NOT NULL,
      event TEXT NOT NULL,
      date_hk TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (coach_slug, event, date_hk)
    );
    CREATE INDEX IF NOT EXISTS idx_cfd_date ON coach_funnel_daily(date_hk);
  `);
}

router.post("/analytics/event", express.json({ limit: "4kb" }), (req, res) => {
  try {
    const event = String((req.body || {}).event || "");
    if (!ALLOWED.has(event)) return res.status(400).json({ success: false, error: "unknown event" });
    const db = getDb();
    ensureSchema(db);
    if (COACH_EVENTS.has(event)) {
      // 只存每日聚合；唔寫 IP／UA／path／個人資料
      const slug = String(((req.body || {}).meta || {}).coach_slug || "").trim().toLowerCase();
      if (!/^[a-z0-9-]{1,64}$/.test(slug)) return res.status(400).json({ success: false, error: "invalid coach_slug" });
      const day = hkDate();
      db.prepare(
        `INSERT INTO coach_funnel_daily (coach_slug,event,date_hk,count,updated_at)
         VALUES (?,?,?,1,datetime('now'))
         ON CONFLICT(coach_slug,event,date_hk)
         DO UPDATE SET count = count + 1, updated_at = datetime('now')`,
      ).run(slug, event, day);
      db.prepare("DELETE FROM coach_funnel_daily WHERE date_hk < date('now','+8 hours','-180 days')").run();
      return res.status(204).end();
    }
    const meta = JSON.stringify((req.body || {}).meta || {}).slice(0, 1000);
    db.prepare("INSERT INTO analytics_events (id, event, meta, path, ua) VALUES (?,?,?,?,?)").run(
      "ae_" + crypto.randomBytes(8).toString("hex"),
      event,
      meta,
      String(req.body.path || "").slice(0, 200),
      String(req.headers["user-agent"] || "").slice(0, 200),
    );
    res.status(204).end();
  } catch (e) {
    res.status(204).end();
  }
});

// 教練漏斗聚合查詢（Admin 可查全部／指定教練；教練只可查自己）
router.get("/analytics/coach-funnel", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const isAdmin = ADMIN_ROLES.includes(req.user.role);
    let slug = String(req.query.slug || "").trim().toLowerCase();
    if (!isAdmin) {
      const me = db.prepare("SELECT coach_slug FROM users WHERE id=?").get(req.user.id);
      slug = String((me && me.coach_slug) || "");
      if (!slug) return res.status(403).json({ success: false, error: "只限教練本人或管理員查看" });
    }
    if (slug && !/^[a-z0-9-]{1,64}$/.test(slug)) return res.status(400).json({ success: false, error: "invalid slug" });
    const days = Math.min(180, Math.max(1, parseInt(req.query.days, 10) || 30));
    const rows = slug
      ? db.prepare(
          `SELECT date_hk, event, count FROM coach_funnel_daily
            WHERE coach_slug = ? AND date_hk >= date('now','+8 hours','-' || ? || ' days')
            ORDER BY date_hk ASC, event ASC`,
        ).all(slug, days)
      : db.prepare(
          `SELECT coach_slug, event, SUM(count) AS count FROM coach_funnel_daily
            WHERE date_hk >= date('now','+8 hours','-' || ? || ' days')
            GROUP BY coach_slug, event ORDER BY coach_slug ASC, event ASC`,
        ).all(days);
    res.json({ success: true, scope: slug ? "coach" : "all", coach_slug: slug || null, days, rows });
  } catch (e) {
    res.status(500).json({ success: false, error: "讀取統計失敗" });
  }
});

module.exports = router;
module.exports.ensureSchema = ensureSchema;

/**
 * admin-analytics.js — 流量與真實營運總覽（2026-12-13）
 *
 * GET /api/admin/analytics/overview?days=30
 *   一次回傳：頁面瀏覽（今日／7／30 日、每日走勢、熱門頁、來源）、
 *   真實營運數字（真會員／教練／企業、預約、收入、未來班次座位）、
 *   GA4 是否已設定。
 *
 * 只讀，不需寫入權限；用 system.audit.view（super_admin / platform_manager / auditor）
 *
 * 重點：用戶／教練數字一律「扣走示範及測試帳號」，
 * 因為 users 表入面有 demo.*、prodtest.*、guest+*、e2e、walkin 等自動帳號，
 * 直接 COUNT(*) 會嚴重高估真實規模。
 */
const express = require("express");
const router = express.Router();
const { authenticateToken, requirePermission } = require("../middleware/auth");
const { getDb } = require("../services/database");
const settings = require("../services/settings-service");

// 非真實帳號（示範、測試、自動建立）一律剔走
const NOT_REAL = `email NOT LIKE '%demo%' AND email NOT LIKE '%prodtest%' AND email NOT LIKE '%guest%'
  AND email NOT LIKE '%e2e%' AND email NOT LIKE '%test%' AND email NOT LIKE '%sandbox%'
  AND email NOT LIKE '%walkin%' AND email NOT LIKE '%walk.%'`;

function ensureSchema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS pageviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT, page TEXT NOT NULL, referrer TEXT DEFAULT '',
    title TEXT DEFAULT '', ip_hash TEXT DEFAULT '', user_agent TEXT DEFAULT '',
    viewed_at TEXT DEFAULT (datetime('now')))`);
  db.exec("CREATE INDEX IF NOT EXISTS idx_pv_viewed ON pageviews(viewed_at)");
}

router.get("/analytics/overview", authenticateToken, requirePermission("system.audit.view"), (req, res) => {
  try {
    const db = getDb();
    ensureSchema(db);
    const days = Math.min(90, Math.max(1, parseInt(req.query.days, 10) || 30));

    const one = (sql, ...args) => {
      try {
        const r = db.prepare(sql).get(...args);
        return r ? Object.values(r)[0] || 0 : 0;
      } catch (e) {
        // 舊 DB 可能未有某些表（例如 corporate_* 由其他模組 lazy 建立）→ 當 0，唔好令整頁失敗
        return 0;
      }
    };

    // ── 流量（viewed_at 為 UTC，用 +8 小時切香港日期）──
    const pvToday = one("SELECT COUNT(*) FROM pageviews WHERE date(viewed_at,'+8 hours') = date('now','+8 hours')");
    const pvYesterday = one("SELECT COUNT(*) FROM pageviews WHERE date(viewed_at,'+8 hours') = date('now','+8 hours','-1 day')");
    const pv7 = one("SELECT COUNT(*) FROM pageviews WHERE viewed_at >= datetime('now','-7 days')");
    const pv30 = one("SELECT COUNT(*) FROM pageviews WHERE viewed_at >= datetime('now','-30 days')");
    const lastPv = db.prepare("SELECT MAX(viewed_at) AS t FROM pageviews").get();

    const daily = db
      .prepare(
        `SELECT date(viewed_at,'+8 hours') AS d, COUNT(*) AS views,
                COUNT(DISTINCT ip_hash) AS visitors
           FROM pageviews
          WHERE viewed_at >= datetime('now','-' || ? || ' days')
          GROUP BY d ORDER BY d ASC`,
      )
      .all(days);

    const topPages = db
      .prepare(
        `SELECT page, COUNT(*) AS views FROM pageviews
          WHERE viewed_at >= datetime('now','-' || ? || ' days')
          GROUP BY page ORDER BY views DESC LIMIT 15`,
      )
      .all(days);

    const referrers = db
      .prepare(
        `SELECT CASE
             WHEN referrer IS NULL OR referrer = '' THEN 'direct'
             WHEN referrer LIKE '%google%' THEN 'google'
             WHEN referrer LIKE '%instagram%' THEN 'instagram'
             WHEN referrer LIKE '%facebook%' OR referrer LIKE '%fb.%' THEN 'facebook'
             WHEN referrer LIKE '%whatsapp%' OR referrer LIKE '%wa.me%' THEN 'whatsapp'
             WHEN referrer LIKE '%zenpass%' THEN 'zenpass(內部)'
             ELSE 'other' END AS source,
           COUNT(*) AS views
          FROM pageviews WHERE viewed_at >= datetime('now','-' || ? || ' days')
          GROUP BY source ORDER BY views DESC`,
      )
      .all(days);

    // ── 真實營運（剔走示範／測試）──
    const realUsers = one(`SELECT COUNT(*) FROM users WHERE ${NOT_REAL}`);
    const realStudents = one(`SELECT COUNT(*) FROM users WHERE role='user' AND ${NOT_REAL}`);
    // 同「教練名冊」一致：以 is_coach 為準（super_admin 身兼教練亦計）
    const realCoaches = one(`SELECT COUNT(*) FROM users WHERE is_coach=1 AND ${NOT_REAL}`);
    const newUsers30 = one(`SELECT COUNT(*) FROM users WHERE ${NOT_REAL} AND created_at >= datetime('now','-30 days')`);

    const corporate = one("SELECT COUNT(*) FROM corporate_companies");
    const corporateEmployees = one("SELECT COUNT(*) FROM corporate_employees");

    const realBookings = one(
      `SELECT COUNT(*) FROM bookings b JOIN classes c ON c.id=b.class_id WHERE COALESCE(c.is_demo,0)=0`,
    );
    const realBookings30 = one(
      `SELECT COUNT(*) FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND b.created_at >= datetime('now','-30 days')`,
    );
    const revenuePaid = one(
      `SELECT COALESCE(SUM(b.amount),0) FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND b.payment_status='paid'`,
    );
    const revenue30 = one(
      `SELECT COALESCE(SUM(b.amount),0) FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND b.payment_status='paid' AND b.created_at >= datetime('now','-30 days')`,
    );
    const paidCustomers = one(
      `SELECT COUNT(DISTINCT b.user_id) FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND b.payment_status='paid'`,
    );
    const revenueByMonth = db
      .prepare(
        `SELECT substr(b.created_at,1,7) AS m, COUNT(*) AS bookings,
                COALESCE(SUM(CASE WHEN b.payment_status='paid' THEN b.amount END),0) AS revenue
           FROM bookings b JOIN classes c ON c.id=b.class_id
          WHERE COALESCE(c.is_demo,0)=0
          GROUP BY m ORDER BY m DESC LIMIT 6`,
      )
      .all();

    const classesReal = one(`SELECT COUNT(*) FROM classes WHERE COALESCE(is_demo,0)=0`);
    const upcomingSessions = one(
      `SELECT COUNT(*) FROM class_schedules s JOIN classes c ON c.id=s.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND s.start_time > datetime('now')`,
    );
    const upcomingSeats = one(
      `SELECT COALESCE(SUM(b.group_size),0) FROM bookings b
         JOIN class_schedules s ON s.id=b.schedule_id
         JOIN classes c ON c.id=b.class_id
        WHERE COALESCE(c.is_demo,0)=0 AND s.start_time > datetime('now') AND b.status='confirmed'`,
    );

    let ga4 = "";
    try {
      ga4 = String(settings.str(db, "analytics.ga4_id", "") || "");
    } catch (e) {}

    res.json({
      success: true,
      days,
      generated_at: new Date().toISOString(),
      tracking: {
        last_pageview_at: (lastPv && lastPv.t) || null,
        ga4_id: /^G-[A-Z0-9]{4,20}$/.test(ga4) ? ga4 : "",
        ga4_configured: /^G-[A-Z0-9]{4,20}$/.test(ga4),
      },
      traffic: {
        pv_today: pvToday,
        pv_yesterday: pvYesterday,
        pv_7d: pv7,
        pv_30d: pv30,
        daily,
        top_pages: topPages,
        referrers,
      },
      real: {
        users: realUsers,
        students: realStudents,
        coaches: realCoaches,
        new_users_30d: newUsers30,
        corporate_companies: corporate,
        corporate_employees: corporateEmployees,
        bookings_total: realBookings,
        bookings_30d: realBookings30,
        revenue_total: revenuePaid,
        revenue_30d: revenue30,
        paid_customers: paidCustomers,
        revenue_by_month: revenueByMonth,
        classes: classesReal,
        upcoming_sessions: upcomingSessions,
        upcoming_booked_seats: upcomingSeats,
      },
    });
  } catch (e) {
    console.error("[ADMIN ANALYTICS] error:", e.message);
    res.status(500).json({ success: false, error: "讀取統計失敗" });
  }
});

module.exports = router;

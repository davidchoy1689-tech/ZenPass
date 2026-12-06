/**
 * ZenPass 禪流 — 商戶加盟系統路由 (精簡版)
 * Business logic 已移至 services/partner-service.js
 */

const express = require("express");
const { getDb } = require("../services/database");
const {
  authenticateToken,
  requireRole,
  requireOwnInstitution,
  optionalAuth,
  ROLE_HIERARCHY,
  hasMinimumRole,
} = require("../middleware/auth");
const { ok, fail, notFound, created, serverError } = require("../services/response");
const { writeBlock } = require("../services/blockchain-audit");
const partnerService = require("../services/partner-service");
const { publicFormLimiter } = require("../middleware/public-form-limit");
const formLimiter = publicFormLimiter();

const router = express.Router();

// ===== POST /api/partner/apply — 公開申請（登入後會自動連結場地）=====
router.post("/apply", formLimiter, optionalAuth, (req, res) => {
  try {
    const result = partnerService.applyPartner(req);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/apply error:", err.message);
    return serverError(res, "申請提交失敗，請稍後再試");
  }
});

// ===== GET /api/partner/status — 查詢申請狀態 =====
router.get("/status", authenticateToken, requireRole("user"), (req, res) => {
  try {
    const result = partnerService.getPartnerStatus(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/status error:", err.message);
    return serverError(res, "查詢申請狀態失敗");
  }
});

// ===== GET /api/partner/commission-plans =====
router.get("/commission-plans", (req, res) => {
  try {
    const result = partnerService.listCommissionPlans();
    return ok(res, result.body);
  } catch (err) {
    return serverError(res, "載入佣金計劃失敗");
  }
});

// ===== GET /api/partner/dashboard — 商戶儀表板 =====
router.get("/dashboard", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.partnerDashboard(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/dashboard error:", err.message);
    return serverError(res, "載入儀表板失敗");
  }
});

// ===== GET /api/partner/venue — 我嘅場地資料（含每小時租金）=====
router.get("/venue", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.getOwnVenue(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/venue GET error:", err.message);
    return serverError(res, "載入場地資料失敗");
  }
});

// ===== PUT /api/partner/venue — 更新場地出租設定（每小時租金）=====
router.put("/venue", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.updateOwnVenue(req.user.id, req.body || {});
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/venue PUT error:", err.message);
    return serverError(res, "更新場地資料失敗");
  }
});

// ===== PUT /api/partner/venue/business-hours — 場地可租時段（owner）=====
// 2026-12-07：空值＝24h；自訂 open/close；close < open 視為通宵。
router.put("/venue/business-hours", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const canEdit = ["partner_owner", "admin", "super_admin", "platform_manager"].includes(
      String(req.user.role || ""),
    );
    if (!canEdit) {
      return res.status(403).json({ success: false, error: "只限場地負責人設定營業時間" });
    }
    const db = getDb();
    const venue = myVenue(db, req.user.id);
    if (!venue) {
      return res.status(403).json({ success: false, error: "你未有已開通嘅場地" });
    }
    const body = req.body || {};
    const mode = body.mode === "custom" ? "custom" : "24h";
    let normalized;
    if (mode === "24h") {
      normalized = { mode: "24h", open: "00:00", close: "24:00", days: [0, 1, 2, 3, 4, 5, 6] };
    } else {
      const clock = /^([01]\d|2[0-3]):([0-5]\d)$/;
      const open = String(body.open || "");
      const close = String(body.close || "");
      const openOk = clock.test(open);
      const closeOk = close === "24:00" || clock.test(close);
      if (!openOk || !closeOk) {
        return res.status(400).json({ success: false, error: "請填有效開／收時間（HH:MM）" });
      }
      if (open === close) {
        return res.status(400).json({ success: false, error: "開門同收門時間不可相同" });
      }
      const days = Array.isArray(body.days)
        ? [...new Set(body.days.map(Number).filter((d) => d >= 0 && d <= 6))]
        : [0, 1, 2, 3, 4, 5, 6];
      if (!days.length) {
        return res.status(400).json({ success: false, error: "請最少選擇一日" });
      }
      normalized = { mode: "custom", open, close, days };
    }
    db.prepare("UPDATE partner_venues SET business_hours = ?, updated_at = datetime('now') WHERE id = ?")
      .run(JSON.stringify(normalized), venue.id);
    res.json({ success: true, business_hours: normalized });
  } catch (err) {
    console.error("partner/venue/business-hours error:", err.message);
    return serverError(res, "更新營業時間失敗");
  }
});

// ===== 超出範圍租金：商戶提交申請 =====
router.post("/venue/price-request", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.createRentalPriceRequest(req.user.id, req.body || {});
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/venue/price-request POST error:", err.message);
    return serverError(res, "提交租金申請失敗");
  }
});

// ===== 商戶查自己嘅租金申請 =====
router.get("/venue/price-request", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.listOwnRentalPriceRequests(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/venue/price-request GET error:", err.message);
    return serverError(res, "載入租金申請失敗");
  }
});

// ===== 場地不可出租時段（Blackout）=====
function ensureBlackoutTable(db) {
  db.prepare(`CREATE TABLE IF NOT EXISTS venue_blackouts (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    reason TEXT,
    created_by TEXT,
    created_at TEXT DEFAULT (datetime('now'))
  )`).run();
}

function myVenue(db, userId) {
  const user = db.prepare("SELECT id,email,partner_id,role FROM users WHERE id = ?").get(userId);
  if (!user) return null;
  const v = user.partner_id
    ? db.prepare("SELECT * FROM partner_venues WHERE id = ? AND status='active'").get(user.partner_id)
    : db.prepare("SELECT * FROM partner_venues WHERE (email = ? OR user_id = ?) AND status='active'").get(user.email, userId);
  return v || null;
}

router.get("/venue/blackouts", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const db = getDb();
    ensureBlackoutTable(db);
    const v = myVenue(db, req.user.id);
    if (!v) return res.status(403).json({ success: false, error: "你未有已開通嘅場地" });
    const rows = db
      .prepare("SELECT * FROM venue_blackouts WHERE venue_id = ? AND end_time >= datetime('now','-1 day') ORDER BY start_time")
      .all(v.id);
    res.json({ success: true, venue: { id: v.id, name: v.name }, blackouts: rows });
  } catch (err) {
    console.error("blackouts GET error:", err.message);
    res.status(500).json({ success: false, error: "讀取失敗" });
  }
});

router.post("/venue/blackouts", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const db = getDb();
    ensureBlackoutTable(db);
    const v = myVenue(db, req.user.id);
    if (!v) return res.status(403).json({ success: false, error: "你未有已開通嘅場地" });
    const { start_time, end_time, reason } = req.body || {};
    const st = new Date(start_time), en = new Date(end_time);
    if (isNaN(st) || isNaN(en) || en <= st) return res.status(400).json({ success: false, error: "時間格式有誤" });
    const id = require("crypto").randomUUID();
    db.prepare("INSERT INTO venue_blackouts (id, venue_id, start_time, end_time, reason, created_by) VALUES (?,?,?,?,?,?)")
      .run(id, v.id, st.toISOString(), en.toISOString(), String(reason || "").slice(0, 120) || null, req.user.id);
    res.status(201).json({ success: true, message: "✅ 已封鎖該時段", id });
  } catch (err) {
    console.error("blackouts POST error:", err.message);
    res.status(500).json({ success: false, error: "儲存失敗" });
  }
});

router.delete("/venue/blackouts/:id", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const db = getDb();
    ensureBlackoutTable(db);
    const v = myVenue(db, req.user.id);
    if (!v) return res.status(403).json({ success: false, error: "你未有已開通嘅場地" });
    const r = db.prepare("DELETE FROM venue_blackouts WHERE id = ? AND venue_id = ?").run(req.params.id, v.id);
    if (!r.changes) return res.status(404).json({ success: false, error: "記錄不存在" });
    res.json({ success: true, message: "已解除封鎖" });
  } catch (err) {
    res.status(500).json({ success: false, error: "刪除失敗" });
  }
});

// ===== GET /api/partner/venue/schedule?days=14 — 我場地嘅課堂排期 =====
router.get("/venue/schedule", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const db = getDb();
    const v = myVenue(db, req.user.id);
    if (!v) return res.status(403).json({ success: false, error: "你未有已開通嘅場地" });
    const days = Math.min(60, Math.max(1, Number(req.query.days) || 14));
    const rows = db
      .prepare(
        `SELECT s.id, s.start_time, s.end_time, s.enrolled_count, s.max_participants, s.status, s.settled_at,
                c.id as class_id, c.title, c.coach_id, u.name as coach_name, c.price_hkd, c.duration
         FROM class_schedules s
         JOIN classes c ON c.id = s.class_id
         LEFT JOIN users u ON u.id = c.coach_id
         WHERE c.partner_venue_id = ?
           AND datetime(s.start_time) >= datetime('now','-1 day')
           AND datetime(s.start_time) <= datetime('now', ?)
         ORDER BY s.start_time ASC`,
      )
      .all(v.id, `+${days} day`);
    const hours = rows.reduce((sum, r) => sum + (Number(r.duration) || 60) / 60, 0);
    const rate = Number(v.rental_price_per_hour) || 0;
    res.json({
      success: true,
      venue: { id: v.id, name: v.name, rental_price_per_hour: rate },
      sessions: rows,
      summary: { sessions: rows.length, hours: Math.round(hours * 10) / 10, estimated_rent: Math.round(hours * rate) },
    });
  } catch (err) {
    console.error("venue schedule error:", err.message);
    res.status(500).json({ success: false, error: "讀取排期失敗" });
  }
});

// ===== GET /api/partner/revenue-report =====
router.get("/revenue-report", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.revenueReport(req.user.id, req.query);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/revenue-report error:", err.message);
    return serverError(res, "載入收入報表失敗");
  }
});

// ===== GET /api/partner/bookings — 商戶預約 =====
router.get("/bookings", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.partnerBookings(req.user.id, req.query);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/bookings error:", err.message);
    return serverError(res, "查詢預約記錄失敗");
  }
});

// ===== POST /api/partner/courses — 開新班 =====
router.post("/courses", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.createCourse(req.user.id, req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/courses POST error:", err.message);
    return serverError(res, "建立課程失敗");
  }
});

// ===== GET /api/partner/courses =====
router.get("/courses", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.listCourses(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/courses GET error:", err.message);
    return serverError(res, "查詢課程失敗");
  }
});

// ===== PUT /api/partner/courses/:id =====
router.put("/courses/:id", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.updateCourse(req.user.id, req.params.id, req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/courses PUT error:", err.message);
    return serverError(res, "更新課程失敗");
  }
});

// ===== 📉 空置時段（自動減價 / 推薦教練）=====
const vacancyService = require("../services/vacancy");

// GET /api/partner/vacant-slots — 睇場地空置時段 + 建議折扣
router.get("/vacant-slots", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const venue = partnerService._getUserVenue(req.user.id);
    if (!venue) return res.status(403).json({ success: false, error: "你未有已開通嘅商戶戶口" });
    const data = vacancyService.listVacantSchedules({
      venueId: venue.id,
      venueName: venue.name,
      withinDays: req.query.within_days,
      fillBelow: req.query.fill_below,
      limit: req.query.limit,
    });
    return res.json({ success: true, data });
  } catch (err) {
    console.error("❌ partner/vacant-slots error:", err.message);
    return serverError(res, "查詢空置時段失敗");
  }
});

// POST /api/partner/vacant-slots/config — 儲存空置減價設定
router.post("/vacant-slots/config", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const venue = partnerService._getUserVenue(req.user.id);
    if (!venue) return res.status(403).json({ success: false, error: "你未有已開通嘅商戶戶口" });
    const cfg = vacancyService.setVacancyConfig(venue.id, req.body || {});
    return res.json({ success: true, config: cfg });
  } catch (err) {
    console.error("❌ partner/vacant-slots/config error:", err.message);
    return serverError(res, "儲存設定失敗");
  }
});

// POST /api/partner/vacant-slots/publish — 一鍵發佈空置優惠碼
router.post("/vacant-slots/publish", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const venue = partnerService._getUserVenue(req.user.id);
    if (!venue) return res.status(403).json({ success: false, error: "你未有已開通嘅商戶戶口" });
    const body = Object.assign({}, req.body || {}, { venue_name: venue.name });
    const result = vacancyService.publishVacancyPromo(venue.id, body);
    if (!result.ok) return res.status(400).json({ success: false, error: result.error });
    return res.json({ success: true, promo: result.promo, message: result.message });
  } catch (err) {
    console.error("❌ partner/vacant-slots/publish error:", err.message);
    return serverError(res, "發佈優惠碼失敗");
  }
});

// POST /api/partner/vacant-slots/notify-coaches — 推薦空置時段俾教練
router.post("/vacant-slots/notify-coaches", authenticateToken, requireOwnInstitution, async (req, res) => {
  try {
    const venue = partnerService._getUserVenue(req.user.id);
    if (!venue) return res.status(403).json({ success: false, error: "你未有已開通嘅商戶戶口" });
    const data = vacancyService.listVacantSchedules({ venueId: venue.id, venueName: venue.name, limit: 20 });
    if (!data.slots.length) return res.json({ success: true, sent: 0, message: "暫時冇空置時段，唔需要通知" });
    const coaches = vacancyService.recommendedCoaches(venue.id);
    const { sendNotification } = require("../services/notification");
    let sent = 0;
    for (const coach of coaches) {
      try {
        await sendNotification("venue.vacancy", {
          recipient: coach.id,
          data: {
            venue_name: venue.name,
            count: data.slots.length,
            slots: data.slots.slice(0, 5).map((s) => ({ title: s.title, start_time: s.start_time, discount_pct: s.discount_pct })),
          },
        });
        sent++;
      } catch (e) {
        console.error("vacant notify coach error:", e.message);
      }
    }
    return res.json({ success: true, sent, coaches: coaches.length, slots: data.slots.length });
  } catch (err) {
    console.error("❌ partner/vacant-slots/notify-coaches error:", err.message);
    return serverError(res, "通知教練失敗");
  }
});

// ===== POST /api/partner/courses/:id/duplicate — 一鍵複製課程（連時段）=====
router.post("/courses/:id/duplicate", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.duplicateCourse(req.user.id, req.params.id, req.body || {});
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/courses duplicate error:", err.message);
    return serverError(res, "複製課程失敗");
  }
});

// ===== POST /api/partner/courses/:id/schedules — 加時段 =====
router.post(
  "/courses/:id/schedules",
  authenticateToken,
  requireOwnInstitution,
  (req, res) => {
    try {
      const result = partnerService.addCourseSchedule(
        req.user.id,
        req.params.id,
        req.body,
      );
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error("❌ partner/courses schedules error:", err.message);
      return serverError(res, "新增時段失敗");
    }
  },
);

// ===== GET /api/partner/coach-requests — 教練加入申請 =====
router.get(
  "/coach-requests",
  authenticateToken,
  requireOwnInstitution,
  (req, res) => {
    try {
      const result = partnerService.listCoachRequests(req.user.id);
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error("❌ partner/coach-requests error:", err.message);
      return serverError(res, "查詢教練申請失敗");
    }
  },
);

// ===== POST /api/partner/coach-requests/:id/approve =====
router.post(
  "/coach-requests/:id/approve",
  authenticateToken,
  requireOwnInstitution,
  (req, res) => {
    try {
      const result = partnerService.setCoachRequestStatus(
        req.user.id,
        req.params.id,
        "active",
      );
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error("❌ partner/coach-requests approve error:", err.message);
      return serverError(res, "批准失敗");
    }
  },
);

// ===== POST /api/partner/coach-requests/:id/reject =====
router.post(
  "/coach-requests/:id/reject",
  authenticateToken,
  requireOwnInstitution,
  (req, res) => {
    try {
      const result = partnerService.setCoachRequestStatus(
        req.user.id,
        req.params.id,
        "rejected",
      );
      return res.status(result.status).json(result.body);
    } catch (err) {
      console.error("❌ partner/coach-requests reject error:", err.message);
      return serverError(res, "拒絕失敗");
    }
  },
);

// ===== GET /api/partner/payouts =====
router.get("/payouts", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.listPayouts(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/payouts error:", err.message);
    return serverError(res, "查詢結算記錄失敗");
  }
});

// ===== POST /api/partner/book — 場地預約 =====
router.post("/book", authenticateToken, requireRole("user"), (req, res) => {
  try {
    const result = partnerService.partnerBook(req.body, req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/book error:", err.message);
    return serverError(res, "建立預約失敗");
  }
});

// ===== GET /api/partner/list — 公開場地列表 =====
router.get("/list", (req, res) => {
  try {
    const db = getDb();
    const partners = db.prepare(
      `SELECT id, name, description, category, district, logo_url, commission_plan
       FROM partner_venues WHERE status = 'active' ORDER BY created_at DESC`
    ).all();
    res.json({ partners });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ===== GET /api/partner/roles =====
router.get("/roles", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    return ok(res, {
      hierarchy: ROLE_HIERARCHY,
      roles: Object.entries(ROLE_HIERARCHY)
        .map(([role, level]) => ({
          role, level,
          label: role.replace(/_/g, " ").replace(/\b\w/g, (l) => l.toUpperCase()),
        }))
        .sort((a, b) => a.level - b.level),
    });
  } catch (err) {
    return serverError(res, "載入角色層級失敗");
  }
});

// ===== PUT /api/partner/users/:id/role =====
router.put("/users/:id/role", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const { id } = req.params;
    const { role, partner_id } = req.body;

    if (!role || !ROLE_HIERARCHY[role]) {
      return fail(res, `無效角色。可用角色: ${Object.keys(ROLE_HIERARCHY).join(", ")}`, 400);
    }

    const db = getDb();
    const user = db.prepare("SELECT id, email, role, partner_id FROM users WHERE id = ?").get(id);
    if (!user) return notFound(res, "用戶不存在");

    if (hasMinimumRole(role, "admin") && !hasMinimumRole(req.user.role, "platform_manager")) {
      return fail(res, "你無法設定管理層級角色", 403);
    }

    db.prepare("UPDATE users SET role = ?, partner_id = COALESCE(?, partner_id), updated_at = datetime('now') WHERE id = ?")
      .run(role, partner_id || null, id);

    const updated = db.prepare("SELECT id, email, name, role, partner_id FROM users WHERE id = ?").get(id);

    try {
      writeBlock({
        entityType: "user_role_change", entityId: id,
        data: { user_id: id, old_role: user.role, new_role: role, changed_by: req.user.id, reason: `Role changed by ${req.user.role}` },
      });
    } catch (bcErr) { console.error("⚠️ Blockchain write failed (role change):", bcErr.message); }

    return ok(res, { message: `已更新用戶 ${updated.name} 角色為 ${role}`, user: updated });
  } catch (err) {
    console.error("❌ partner/users/:id/role error:", err.message);
    return serverError(res, "設定用戶角色失敗");
  }
});

// ===== GET /api/partner/members =====
router.get("/members", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.listMembers(req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/members error:", err.message);
    return serverError(res, "查詢成員失敗");
  }
});

// ===== POST /api/partner/members =====
router.post("/members", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = partnerService.addMember(req.user.id, req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/members POST error:", err.message);
    return serverError(res, "新增成員失敗");
  }
});

// ===== DELETE /api/partner/members/:userId =====
router.delete("/members/:userId", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    if (!hasMinimumRole(req.user.role, "partner_admin")) {
      return fail(res, "需要管理權限先可移除成員", 403);
    }
    const result = partnerService.removeMember(req.user.id, req.params.userId);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ partner/members DELETE error:", err.message);
    return serverError(res, "移除成員失敗");
  }
});

// ===== Admin routes =====

router.get("/admin/partner-applications", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminListApplications(req.query.status);
    return ok(res, result.body);
  } catch (err) {
    console.error("❌ admin/partner-applications error:", err.message);
    return serverError(res, "查詢申請列表失敗");
  }
});

router.post("/admin/partner-approve", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminApprovePartner(req.body, req.user);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner-approve error:", err.message);
    return serverError(res, "審批操作失敗");
  }
});

router.put("/admin/partner/:id", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminUpdatePartner(req.params.id, req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner update error:", err.message);
    return serverError(res, "更新商戶設定失敗");
  }
});

// ===== 管理員：超出標準範圍租金申請 =====
router.get("/admin/rental-price-requests", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminListRentalPriceRequests(req.query.status);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/rental-price-requests error:", err.message);
    return serverError(res, "載入租金申請失敗");
  }
});

router.post("/admin/rental-price-requests/:id/review", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminReviewRentalPriceRequest(req.user.id, req.params.id, req.body || {});
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/rental-price-requests review error:", err.message);
    return serverError(res, "處理租金申請失敗");
  }
});

router.get("/admin/partner-list", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminListPartners(req.query.status);
    return ok(res, result.body);
  } catch (err) {
    console.error("❌ admin/partner-list error:", err.message);
    return serverError(res, "查詢商戶列表失敗");
  }
});

router.get("/admin/partner/:id/revenue", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminRevenueReport(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner revenue error:", err.message);
    return serverError(res, "查詢收入報表失敗");
  }
});

router.post("/admin/process-partner-payouts", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminProcessPartnerPayouts(req.body);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/process-partner-payouts error:", err.message);
    return serverError(res, "處理結算失敗");
  }
});

router.put("/admin/partner/:id/status", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminSetPartnerStatus(req.params.id, req.body.status);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner status error:", err.message);
    return serverError(res, "更新狀態失敗");
  }
});

router.get("/admin/partner/:id/courses", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminPartnerCourses(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner courses error:", err.message);
    return serverError(res, "查詢課程失敗");
  }
});

router.get("/admin/partner/:id/owner", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminGetPartnerOwner(req.params.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner owner error:", err.message);
    return serverError(res, "查詢負責人資訊失敗");
  }
});

router.put("/admin/partner/:id/owner", authenticateToken, requireRole("admin"), (req, res) => {
  try {
    const result = partnerService.adminSetPartnerOwner(req.params.id, req.body.owner_id, req.user.id);
    return res.status(result.status).json(result.body);
  } catch (err) {
    console.error("❌ admin/partner owner assign error:", err.message);
    return serverError(res, "指派負責人失敗");
  }
});

module.exports = router;

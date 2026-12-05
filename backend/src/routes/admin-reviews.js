/**
 * 評價審核（P1）— 只隱藏／還原，不刪除、不改評分
 * GET  /api/admin/reviews
 * POST /api/admin/reviews/:id/hide
 * POST /api/admin/reviews/:id/restore
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken, requireAdmin, requirePermission } = require("../middleware/auth");
const { audit } = require("../services/audit");

const router = express.Router();
router.use(authenticateToken, requireAdmin, requirePermission("reviews.moderate"));

router.get("/reviews", (req, res) => {
  try {
    const db = getDb();
    const status = ["visible", "hidden", "all"].includes(String(req.query.status))
      ? String(req.query.status)
      : "all";
    const type = ["coach", "venue", "all"].includes(String(req.query.type)) ? String(req.query.type) : "coach";
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const where = [];
    const params = [];
    if (status !== "all") {
      where.push("COALESCE(r.moderation_status,'visible')=?");
      params.push(status);
    }
    if (type !== "all") {
      where.push("r.target_type=?");
      params.push(type);
    }
    const w = where.length ? "WHERE " + where.join(" AND ") : "";
    const rows = db
      .prepare(
        `SELECT r.*, u.name AS coach_name, c.title AS class_title, b.booking_reference,
                b.user_id AS student_user_id, su.name AS student_name
           FROM mutual_reviews r
           LEFT JOIN users u ON u.id = r.target_id AND r.target_type='coach'
           LEFT JOIN bookings b ON b.id = r.context_id AND r.context_type='booking'
           LEFT JOIN classes c ON c.id = b.class_id
           LEFT JOIN users su ON su.id = b.user_id
           ${w}
          ORDER BY datetime(r.created_at) DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, (page - 1) * limit);
    const total = db
      .prepare(`SELECT COUNT(*) n FROM mutual_reviews r ${w}`)
      .get(...params).n;
    const mask = require("../services/student-privacy").maskName;
    res.json({
      success: true,
      reviews: rows.map((r) => ({
        id: r.id,
        target_type: r.target_type,
        target_id: r.target_id,
        coach_name: r.coach_name || "",
        rating: Number(r.rating) || 0,
        comment: r.comment || "",
        tags: r.tags ? String(r.tags).split(",").filter(Boolean) : [],
        reasons: r.reasons ? String(r.reasons).split(",").filter(Boolean) : [],
        created_at: r.created_at,
        visible_at: r.visible_at,
        student: r.student_name ? mask(r.student_name) : "學員",
        booking_reference: r.booking_reference || "",
        class_title: r.class_title || "",
        coach_reply: r.coach_reply || "",
        coach_replied_at: r.coach_replied_at || null,
        moderation_status: r.moderation_status || "visible",
        hidden_reason: r.hidden_reason || "",
        hidden_at: r.hidden_at || null,
      })),
      total: Number(total) || 0,
      page,
      limit,
    });
  } catch (e) {
    console.error("[ADMIN REVIEWS] list:", e.message);
    res.status(500).json({ success: false, error: "讀取評價失敗" });
  }
});

function loadReview(db, id) {
  return db.prepare("SELECT * FROM mutual_reviews WHERE id=?").get(id);
}

router.post("/reviews/:id/hide", (req, res) => {
  try {
    const db = getDb();
    const reason = String((req.body && req.body.reason) || "").trim();
    if (reason.length < 4) return res.status(400).json({ success: false, error: "請填寫隱藏原因（至少 4 字）" });
    const r = loadReview(db, req.params.id);
    if (!r) return res.status(404).json({ success: false, error: "評價不存在" });
    if (String(r.moderation_status || "visible") === "hidden") {
      return res.status(409).json({ success: false, error: "此評價已隱藏" });
    }
    db.prepare(
      "UPDATE mutual_reviews SET moderation_status='hidden', hidden_reason=?, hidden_by=?, hidden_at=datetime('now') WHERE id=?",
    ).run(reason.slice(0, 300), req.user.id, r.id);
    audit({
      actionType: "review.hidden",
      entityType: "mutual_review",
      entityId: r.id,
      userId: req.user.id,
      oldValues: { moderation_status: r.moderation_status || "visible" },
      newValues: { moderation_status: "hidden", reason },
      description: "管理員隱藏評價",
      ipAddress: req.ip,
    });
    res.json({ success: true, moderation_status: "hidden" });
  } catch (e) {
    console.error("[ADMIN REVIEWS] hide:", e.message);
    res.status(500).json({ success: false, error: "隱藏失敗" });
  }
});

router.post("/reviews/:id/restore", (req, res) => {
  try {
    const db = getDb();
    const r = loadReview(db, req.params.id);
    if (!r) return res.status(404).json({ success: false, error: "評價不存在" });
    if (String(r.moderation_status || "visible") !== "hidden") {
      return res.status(409).json({ success: false, error: "此評價未被隱藏" });
    }
    db.prepare(
      "UPDATE mutual_reviews SET moderation_status='visible', hidden_reason=NULL, hidden_by=NULL, hidden_at=NULL WHERE id=?",
    ).run(r.id);
    audit({
      actionType: "review.restored",
      entityType: "mutual_review",
      entityId: r.id,
      userId: req.user.id,
      oldValues: { moderation_status: "hidden", reason: r.hidden_reason || "" },
      newValues: { moderation_status: "visible" },
      description: "管理員還原評價",
      ipAddress: req.ip,
    });
    res.json({ success: true, moderation_status: "visible" });
  } catch (e) {
    console.error("[ADMIN REVIEWS] restore:", e.message);
    res.status(500).json({ success: false, error: "還原失敗" });
  }
});

module.exports = router;

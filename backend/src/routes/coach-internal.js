/**
 * 教練內部班：堂數／簡介／每堂內容、自有佔位、放出剩餘席位。
 * 只可以改自己嘅班。出席率唔參與任何決定。
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");
const seats = require("../services/class-seats");
const { audit } = require("../services/audit");

const router = express.Router();

function ownClass(db, classId, userId) {
  const row = db.prepare("SELECT id, coach_id, description, total_sessions FROM classes WHERE id = ?").get(classId);
  if (!row) return { status: 404, error: "課程不存在" };
  if (row.coach_id !== userId) {
    let role = "";
    try {
      const me = db.prepare("SELECT role FROM users WHERE id=?").get(userId);
      role = me && me.role;
    } catch (e) {}
    if (!require("../services/class-access").isClassAdmin(role)) {
      return { status: 403, error: "你無權限修改此課程" };
    }
  }
  return { row };
}

function parseSessions(v) {
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 60) return null;
  return n;
}

router.patch("/classes/:id/course", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    seats.ensureSeatSchema(db);
    const owned = ownClass(db, req.params.id, req.user.id);
    if (owned.error) return res.status(owned.status).json({ success: false, error: owned.error });
    const body = req.body || {};
    const updates = [];
    const params = [];
    if (body.total_sessions !== undefined) {
      const n = parseSessions(body.total_sessions);
      if (n == null) return res.status(400).json({ success: false, error: "課程堂數要係 1–60 的整數" });
      updates.push("total_sessions = ?");
      params.push(n);
    }
    if (body.description !== undefined) {
      updates.push("description = ?");
      params.push(String(body.description || "").slice(0, 2000));
    }
    if (!updates.length) return res.status(400).json({ success: false, error: "沒有需要更新的資料" });
    updates.push("updated_at = datetime('now')");
    params.push(req.params.id);
    db.prepare(`UPDATE classes SET ${updates.join(", ")} WHERE id = ?`).run(...params);
    const next = db.prepare("SELECT id, description, total_sessions, booking_open FROM classes WHERE id = ?").get(req.params.id);
    try {
      audit({
        actionType: "coach.course_edited",
        entityType: "class",
        entityId: req.params.id,
        userId: req.user.id,
        newValues: { total_sessions: next.total_sessions, description: next.description },
        description: "教練更新課程堂數或簡介",
      });
    } catch (e) {}
    res.json({
      success: true,
      message: "課程資料已更新",
      class_id: next.id,
      description: next.description || "",
      total_sessions: Math.max(1, Number(next.total_sessions) || 1),
      booking_open: Number(next.booking_open) || 0,
    });
  } catch (e) {
    console.error("[course edit]", e.message);
    res.status(500).json({ success: false, error: "更新課程失敗" });
  }
});

router.patch("/schedules/:sid/content", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    seats.ensureSeatSchema(db);
    const found = db.prepare(
      `SELECT s.id, c.coach_id FROM class_schedules s JOIN classes c ON c.id = s.class_id WHERE s.id = ?`,
    ).get(req.params.sid);
    if (!found) return res.status(404).json({ success: false, error: "時段不存在" });
    if (found.coach_id !== req.user.id && !require("../services/class-access").isClassAdmin(req.user.role)) {
      return res.status(403).json({ success: false, error: "你無權限修改此班" });
    }
    if ((req.body || {}).session_content === undefined) {
      return res.status(400).json({ success: false, error: "請提供本堂內容" });
    }
    const text = String(req.body.session_content || "").slice(0, 2000);
    db.prepare("UPDATE class_schedules SET session_content = ? WHERE id = ?").run(text, found.id);
    try {
      audit({
        actionType: "coach.session_content_edited",
        entityType: "class_schedule",
        entityId: found.id,
        userId: req.user.id,
        newValues: { session_content: text },
        description: "教練更新課堂內容",
      });
    } catch (e) {}
    res.json({ success: true, message: "本堂內容已更新", schedule_id: found.id, session_content: text });
  } catch (e) {
    console.error("[session content]", e.message);
    res.status(500).json({ success: false, error: "更新課堂內容失敗" });
  }
});

router.post("/schedules/:sid/own-seats", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const out = seats.setOwnReserved(db, req.params.sid, req.user.id, (req.body || {}).own_reserved);
    if (out.error && !out.body) {
      return res.status(out.status || 400).json({ success: false, error: out.error, code: out.code, remaining_seats: out.remaining_seats });
    }
    res.status(out.status || 200).json(out.body);
  } catch (e) {
    console.error("[own seats]", e.message);
    res.status(500).json({ success: false, error: "更新佔位失敗" });
  }
});

router.post("/schedules/:sid/publish-leftover", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    const out = seats.publishLeftover(db, req.params.sid, req.user.id);
    if (out.error && !out.body) {
      return res.status(out.status || 400).json({
        success: false,
        error: out.error,
        code: out.code,
        remaining_seats: out.remaining_seats,
      });
    }
    res.status(out.status || 200).json(out.body);
  } catch (e) {
    console.error("[publish leftover]", e.message);
    res.status(500).json({ success: false, error: "放出席位失敗" });
  }
});

module.exports = router;

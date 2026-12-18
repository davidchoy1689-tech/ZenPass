/**
 * 教練更表（工單二）— 日／週／月視圖資料、鎖時段、代堂申請
 *  GET  /api/coach/schedule?from=YYYY-MM-DD&to=YYYY-MM-DD
 *  POST /api/coach/schedules/lock-slot   { start_time, end_time, reason }
 *  POST /api/coach/schedules/substitute  { session_id, target_coach_id, reason }
 */
const express = require("express");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../services/database");
const { authenticateToken, hasMinimumRole } = require("../middleware/auth");
const { audit } = require("../services/audit");
const { dbNotification } = require("../services/notification");
const substitution = require("../services/substitution");

const router = express.Router();
router.use(authenticateToken);

function ensureTables(db) {
  substitution.ensureSchema(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_unavailability (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      reason TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_unavail_coach ON coach_unavailability(coach_id, start_time);
  `);
}

const parse = (s) => new Date(String(s || "").replace(" ", "T"));

router.get("/schedule", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const _cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    const GS = _cols.includes("group_size") ? "COALESCE(b.group_size,1)" : "1";
    const from = String(req.query.from || "").slice(0, 10);
    const to = String(req.query.to || "").slice(0, 10);
    const rows = db
      .prepare(
        `SELECT s.id, s.start_time, s.end_time, s.status, s.enrolled_count, s.max_participants, s.coach_override_id,
                c.id AS class_id, c.title, c.venue_name, c.venue_address, c.price_hkd,
                (SELECT COALESCE(SUM(${GS}),0) FROM bookings b WHERE b.schedule_id=s.id AND b.status IN ('confirmed','attended','no_show')) AS booked,
                (SELECT r.status FROM coach_substitution_requests r WHERE r.session_id=s.id ORDER BY r.created_at DESC LIMIT 1) AS sub_status
           FROM class_schedules s JOIN classes c ON c.id=s.class_id
          WHERE COALESCE(s.coach_override_id, c.coach_id)=? AND COALESCE(c.status,'active')<>'deleted'
          ORDER BY s.start_time`,
      )
      .all(req.user.id);
    let _est = {};
    try {
      _est = require("../services/coach-estimate").estimateForSchedules(db, rows.map((r) => r.id), req.user.id);
    } catch (e) {
      console.error("[schedule] estimate failed:", e.message);
    }
    let sessions = rows.map((r) => ({
      ...r,
      booked: Number(r.booked) || 0,
      start_ms: parse(r.start_time).getTime(),
      est_net: (_est[String(r.id)] && _est[String(r.id)].est_net) || 0,
      est_gross: (_est[String(r.id)] && _est[String(r.id)].est_gross) || 0,
      paid_seats: (_est[String(r.id)] && _est[String(r.id)].seats) || 0,
    }));
    if (from) sessions = sessions.filter((s) => s.start_time.slice(0, 10) >= from);
    if (to) sessions = sessions.filter((s) => s.start_time.slice(0, 10) <= to);
    try { sessions = require("../services/class-seats").decorateRows(db, sessions); } catch (e) {}

    const locks = db
      .prepare("SELECT * FROM coach_unavailability WHERE coach_id=? ORDER BY start_time")
      .all(req.user.id);
    const subs = db
      .prepare("SELECT * FROM coach_substitution_requests WHERE from_coach_id=? ORDER BY created_at DESC")
      .all(req.user.id);
    res.json({ success: true, sessions, locks, substitutions: subs });
  } catch (e) {
    console.error("[SCHEDULE] get:", e.message);
    res.status(500).json({ success: false, error: "讀取更表失敗" });
  }
});

router.post("/schedules/lock-slot", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    const { start_time, end_time, reason } = req.body || {};
    const s = parse(start_time), e = parse(end_time);
    if (isNaN(s) || isNaN(e) || e <= s) return res.status(400).json({ success: false, error: "時間範圍無效" });
    const id = uuidv4();
    db.prepare(
      "INSERT INTO coach_unavailability (id, coach_id, start_time, end_time, reason) VALUES (?,?,?,?,?)",
    ).run(id, req.user.id, start_time, end_time, String(reason || "").slice(0, 200));
    audit({
      actionType: "coach.slot_locked",
      entityType: "coach",
      entityId: req.user.id,
      userId: req.user.id,
      newValues: { start_time, end_time, reason: reason || "" },
      description: "教練鎖定私人時段",
    });
    res.json({ success: true, lock_id: id });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

router.post("/schedules/substitute", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const { session_id, target_coach_id, reason } = req.body || {};
    const s = substitution.getSession(db, session_id);
    if (!s || (s.coach_override_id || s.class_coach_id) !== req.user.id) {
      return res.status(404).json({ success: false, error: "找不到班次" });
    }
    if (String(s.status || "") === "cancelled") {
      return res.status(409).json({ success: false, error: "此班次已取消" });
    }
    if (String(target_coach_id) === String(req.user.id)) {
      return res.status(400).json({ success: false, error: "唔可以邀請自己代堂" });
    }
    const target = db.prepare("SELECT id, name, role FROM users WHERE id=?").get(target_coach_id);
    if (!target || !["coach", "admin", "platform_manager", "super_admin"].some((r) => hasMinimumRole(target.role, r))) {
      return res.status(400).json({ success: false, error: "目標教練無效" });
    }
    const conflict = substitution.findConflict(db, target_coach_id, s.id, s.start_time, s.end_time);
    if (conflict) {
      return res.status(409).json({
        success: false,
        code: "COACH_CONFLICT",
        error: `目標教練同時段已有班：${conflict.title || conflict.id}（${String(conflict.start_time).replace("T", " ").slice(0, 16)}）`,
      });
    }
    const dupe = db
      .prepare(
        "SELECT id, status FROM coach_substitution_requests WHERE session_id=? AND target_coach_id=? AND status IN ('pending','accepted') LIMIT 1",
      )
      .get(s.id, target_coach_id);
    if (dupe) {
      return res.status(409).json({ success: false, code: "ALREADY_INVITED", error: "已向此教練發出代課邀請，等待回應" });
    }
    const id = uuidv4();
    db.prepare(
      "INSERT INTO coach_substitution_requests (id, session_id, from_coach_id, target_coach_id, reason, expires_at) VALUES (?,?,?,?,?,datetime('now','+24 hours'))",
    ).run(id, session_id, req.user.id, target_coach_id, String(reason || "").slice(0, 300));
    audit({
      actionType: "coach.substitute_requested",
      entityType: "class_schedule",
      entityId: session_id,
      userId: req.user.id,
      newValues: { target_coach_id, reason: reason || "" },
      description: `代堂申請（${s.title}）`,
    });
    const when = String(s.start_time || "").replace("T", " ").slice(0, 16);
    substitution.notify(
      target_coach_id,
      "coach.substitute_invited",
      "🔁 代課邀請",
      `${s.title || "課堂"} · ${when} · ${s.venue_name || "場地待定"} — 請 24 小時內接受或拒絕。`,
      "coach-schedule.html",
    );
    res.json({ success: true, request_id: id, status: "pending", expires_in_hours: 24 });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// ===== 代課流程 v2：我的邀請／我發出的申請 =====
router.get("/substitutions", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const cols = `r.id, r.session_id, r.from_coach_id, r.target_coach_id, r.reason, r.status,
                  r.created_at, r.expires_at, r.target_responded_at, r.withdraw_reason,
                  s.start_time, s.end_time, c.title, c.venue_name,
                  f.name AS from_name, t.name AS target_name`;
    const joins = `FROM coach_substitution_requests r
      JOIN class_schedules s ON s.id=r.session_id
      JOIN classes c ON c.id=s.class_id
      LEFT JOIN users f ON f.id=r.from_coach_id
      LEFT JOIN users t ON t.id=r.target_coach_id`;
    const incoming = db
      .prepare(`SELECT ${cols} ${joins} WHERE r.target_coach_id=? AND r.status IN ('pending','accepted') ORDER BY s.start_time`)
      .all(req.user.id);
    const outgoing = db
      .prepare(`SELECT ${cols} ${joins} WHERE r.from_coach_id=? ORDER BY r.created_at DESC LIMIT 50`)
      .all(req.user.id);
    res.json({ success: true, incoming, outgoing });
  } catch (e) {
    console.error("[SUBSTITUTE] list:", e.message);
    res.status(500).json({ success: false, error: "讀取代課資料失敗" });
  }
});

router.post("/substitutions/:id/accept", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const r = db.prepare("SELECT * FROM coach_substitution_requests WHERE id=?").get(req.params.id);
    if (!r) return res.status(404).json({ success: false, error: "找不到代課邀請" });
    if (String(r.target_coach_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: "只限獲邀請的教練接受" });
    }
    if (r.status !== "pending") {
      return res.status(409).json({ success: false, error: `此邀請狀態為 ${r.status}，不可接受` });
    }
    const s = substitution.getSession(db, r.session_id);
    if (!s || String(s.status || "") === "cancelled") {
      return res.status(409).json({ success: false, error: "此班次已取消" });
    }
    const conflict = substitution.findConflict(db, req.user.id, r.session_id, s.start_time, s.end_time);
    if (conflict) {
      return res.status(409).json({
        success: false,
        code: "COACH_CONFLICT",
        error: `你同時段已有班：${conflict.title || conflict.id}（${String(conflict.start_time).replace("T", " ").slice(0, 16)}）`,
      });
    }
    const upd = db
      .prepare(
        "UPDATE coach_substitution_requests SET status='accepted', target_responded_at=datetime('now') WHERE id=? AND status='pending'",
      )
      .run(r.id);
    if (!upd.changes) return res.status(409).json({ success: false, error: "邀請狀態已被更新" });
    try {
      audit({
        actionType: "coach.substitute_accepted",
        entityType: "class_schedule",
        entityId: r.session_id,
        userId: req.user.id,
        oldValues: { status: "pending" },
        newValues: { status: "accepted", request_id: r.id },
        description: `代課教練接受邀請（${s.title || r.session_id}）`,
      });
    } catch (e) {}
    substitution.notify(
      r.from_coach_id,
      "coach.substitute_accepted",
      "✅ 代課教練已接受",
      `${s.title || "課堂"} — 已接受邀請，等待管理員最後核准。`,
      "coach-schedule.html",
    );
    res.json({ success: true, status: "accepted" });
  } catch (e) {
    console.error("[SUBSTITUTE] accept:", e.message);
    res.status(500).json({ success: false, error: "接受失敗" });
  }
});

router.post("/substitutions/:id/decline", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const r = db.prepare("SELECT * FROM coach_substitution_requests WHERE id=?").get(req.params.id);
    if (!r) return res.status(404).json({ success: false, error: "找不到代課邀請" });
    if (String(r.target_coach_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: "只限獲邀請的教練拒絕" });
    }
    const upd = db
      .prepare(
        "UPDATE coach_substitution_requests SET status='declined', target_responded_at=datetime('now') WHERE id=? AND status='pending'",
      )
      .run(r.id);
    if (!upd.changes) return res.status(409).json({ success: false, error: "邀請已處理／已過期" });
    const s = substitution.getSession(db, r.session_id);
    try {
      audit({
        actionType: "coach.substitute_declined",
        entityType: "class_schedule",
        entityId: r.session_id,
        userId: req.user.id,
        oldValues: { status: "pending" },
        newValues: { status: "declined", request_id: r.id },
        description: `代課教練拒絕邀請（${(s && s.title) || r.session_id}）`,
      });
    } catch (e) {}
    substitution.notify(
      r.from_coach_id,
      "coach.substitute_declined",
      "❌ 代課邀請被拒",
      `${(s && s.title) || "課堂"} — 對方已拒絕，請另找代課或自行處理。`,
      "coach-schedule.html",
    );
    res.json({ success: true, status: "declined" });
  } catch (e) {
    console.error("[SUBSTITUTE] decline:", e.message);
    res.status(500).json({ success: false, error: "拒絕失敗" });
  }
});

router.post("/substitutions/:id/withdraw", (req, res) => {
  try {
    const db = getDb();
    ensureTables(db);
    substitution.expireDue(db);
    const r = db.prepare("SELECT * FROM coach_substitution_requests WHERE id=?").get(req.params.id);
    if (!r) return res.status(404).json({ success: false, error: "找不到代課申請" });
    if (String(r.from_coach_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, error: "只限原教練撤回" });
    }
    const reason = String((req.body && req.body.reason) || "").slice(0, 300);
    const upd = db
      .prepare(
        "UPDATE coach_substitution_requests SET status='withdrawn', withdraw_reason=? WHERE id=? AND status IN ('pending','accepted')",
      )
      .run(reason, r.id);
    if (!upd.changes) return res.status(409).json({ success: false, error: "此申請已核准或已結束，不可撤回" });
    const s = substitution.getSession(db, r.session_id);
    try {
      audit({
        actionType: "coach.substitute_withdrawn",
        entityType: "class_schedule",
        entityId: r.session_id,
        userId: req.user.id,
        oldValues: { status: r.status },
        newValues: { status: "withdrawn", reason },
        description: `原教練撤回代課申請（${(s && s.title) || r.session_id}）`,
      });
    } catch (e) {}
    substitution.notify(
      r.target_coach_id,
      "coach.substitute_withdrawn",
      "↩️ 代課邀請已撤回",
      `${(s && s.title) || "課堂"} — 原教練已撤回邀請。`,
      "coach-schedule.html",
    );
    res.json({ success: true, status: "withdrawn" });
  } catch (e) {
    console.error("[SUBSTITUTE] withdraw:", e.message);
    res.status(500).json({ success: false, error: "撤回失敗" });
  }
});

module.exports = router;

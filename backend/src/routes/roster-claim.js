/**
 * Roster claim routes
 *  POST /api/coach/students/:id/claim-verification
 *  POST /api/coach/term/enrollments/:eid/claim-verification
 *  GET  /api/student/roster-claim
 *  GET  /api/student/roster-claim/preview?token=
 *  POST /api/student/roster-claim/confirm
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken, requireCoach } = require("../middleware/auth");
const claim = require("../services/roster-claim");

const router = express.Router();

function send(res, out) {
  if (out.error && !out.body) {
    return res.status(out.status || 400).json({ success: false, error: out.error, code: out.code });
  }
  return res.status(out.status || 200).json(out.body);
}

router.post("/coach/students/:id/claim-verification", authenticateToken, requireCoach, (req, res) => {
  try {
    const db = getDb();
    claim.ensureSchema(db);
    send(res, claim.sendClaimVerification(db, req.user.id, req.params.id));
  } catch (e) {
    console.error("[roster-claim] coach send:", e.message);
    res.status(500).json({ success: false, error: "發送驗證電郵失敗" });
  }
});

router.post("/coach/term/enrollments/:eid/claim-verification", authenticateToken, requireCoach, (req, res) => {
  try {
    const db = getDb();
    claim.ensureSchema(db);
    const enroll = db.prepare("SELECT student_id, coach_id FROM coach_term_enrollments WHERE id=?").get(req.params.eid);
    if (!enroll || String(enroll.coach_id) !== String(req.user.id)) {
      return res.status(404).json({ success: false, error: "學生不存在" });
    }
    send(res, claim.sendClaimVerification(db, req.user.id, enroll.student_id));
  } catch (e) {
    console.error("[roster-claim] term send:", e.message);
    res.status(500).json({ success: false, error: "發送驗證電郵失敗" });
  }
});

router.get("/student/roster-claim", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, claim.studentClaimState(db, req.user.id));
  } catch (e) {
    res.status(500).json({ success: false, error: "讀取認領狀態失敗" });
  }
});

router.get("/student/roster-claim/preview", (req, res) => {
  try {
    const db = getDb();
    send(res, claim.previewClaim(db, req.query.token));
  } catch (e) {
    res.status(500).json({ success: false, error: "讀取認領邀請失敗" });
  }
});

router.post("/student/roster-claim/confirm", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, claim.confirmClaim(db, req.user.id, (req.body || {}).token));
  } catch (e) {
    console.error("[roster-claim] confirm:", e.message);
    res.status(500).json({ success: false, error: "確認連結失敗" });
  }
});

module.exports = router;

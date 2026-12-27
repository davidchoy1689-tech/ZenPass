/**
 * 教練期班點名同課程管理
 *  GET   /api/coach/classes/:id/term
 *  POST  /api/coach/classes/:id/term/students
 *  POST  /api/coach/classes/:id/term/import-preview
 *  POST  /api/coach/classes/:id/term/import
 *  PATCH /api/coach/term/enrollments/:eid
 *  POST  /api/coach/term/enrollments/:eid/attendance
 *  POST  /api/coach/classes/:id/term/sessions/:sid/all-present
 *  POST  /api/coach/classes/:id/term/sessions/:sid/confirm
 *  POST  /api/coach/classes/:id/term/bulk-undo
 *  GET   /api/coach/term/enrollments/:eid/history
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");
const term = require("../services/coach-term");

const router = express.Router();

function send(res, out) {
  if (out.error && !out.body) {
    return res.status(out.status || 400).json({ success: false, error: out.error, code: out.code, unmarked_count: out.unmarked_count });
  }
  return res.status(out.status || 200).json(out.body);
}

router.get("/classes/:id/term", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.getBoard(db, req.user, req.params.id));
  } catch (e) {
    console.error("[term board]", e.message);
    res.status(500).json({ success: false, error: "讀取期班失敗" });
  }
});

router.post("/classes/:id/term/students", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.enrollStudent(db, req.user, req.params.id, req.body || {}));
  } catch (e) {
    console.error("[term enroll]", e.message);
    res.status(500).json({ success: false, error: "加入名冊失敗" });
  }
});

router.post("/classes/:id/term/import-preview", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.previewImport(db, req.user, req.params.id, (req.body || {}).text || ""));
  } catch (e) {
    console.error("[term import preview]", e.message);
    res.status(500).json({ success: false, error: "預覽名單失敗" });
  }
});

router.post("/classes/:id/term/import", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.importRoster(db, req.user, req.params.id, (req.body || {}).text || ""));
  } catch (e) {
    console.error("[term import]", e.message);
    res.status(500).json({ success: false, error: "匯入名單失敗" });
  }
});

router.patch("/term/enrollments/:eid", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.updateEnrollment(db, req.user, req.params.eid, req.body || {}));
  } catch (e) {
    console.error("[term update]", e.message);
    res.status(500).json({ success: false, error: "更新名冊失敗" });
  }
});

router.post("/classes/:id/term/sessions/:sid/all-present", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.markSessionAllPresent(db, req.user, req.params.id, req.params.sid));
  } catch (e) {
    console.error("[term all present]", e.message);
    res.status(500).json({ success: false, error: "全部已點名失敗，未有改動" });
  }
});

router.post("/classes/:id/term/sessions/:sid/confirm", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.confirmSession(db, req.user, req.params.id, req.params.sid, req.body || {}));
  } catch (e) {
    console.error("[term confirm]", e.message);
    res.status(500).json({ success: false, error: "確認失敗，未有改動" });
  }
});

router.post("/classes/:id/term/bulk-undo", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.undoSessionBulkPresent(db, req.user, req.params.id, (req.body || {}).undo_token));
  } catch (e) {
    console.error("[term bulk undo]", e.message);
    res.status(500).json({ success: false, error: "復原失敗，未有改動" });
  }
});

router.post("/term/enrollments/:eid/attendance", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.markAttendance(db, req.user, req.params.eid, req.body || {}));
  } catch (e) {
    console.error("[term attendance]", e.message);
    res.status(500).json({ success: false, error: "點名失敗" });
  }
});

router.get("/term/enrollments/:eid/history", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.historyOf(db, req.user, req.params.eid));
  } catch (e) {
    console.error("[term history]", e.message);
    res.status(500).json({ success: false, error: "讀取出席紀錄失敗" });
  }
});

module.exports = router;

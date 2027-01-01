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
 *  GET   /api/coach/classes/:id/term/unmarked-review
 *  POST  /api/coach/classes/:id/term/bulk-undo
 *  GET   /api/coach/term/enrollments/:eid/history
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");
const term = require("../services/coach-term");
const makeup = require("../services/coach-makeup");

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

router.get("/classes/:id/term/unmarked-review", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    send(res, term.unmarkedReview(db, req.user, req.params.id, { schedule_id: req.query.schedule_id }));
  } catch (e) {
    console.error("[term unmarked review]", e.message);
    res.status(500).json({ success: false, error: "讀取未點名覆檢失敗" });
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

router.get("/makeup-groups", authenticateToken, (req, res) => {
  try {
    send(res, makeup.listGroups(getDb(), req.user));
  } catch (e) {
    console.error("[makeup groups]", e.message);
    res.status(500).json({ success: false, error: "讀取補課組別失敗" });
  }
});

router.post("/makeup-groups", authenticateToken, (req, res) => {
  try {
    send(res, makeup.createGroup(getDb(), req.user, req.body || {}));
  } catch (e) {
    console.error("[makeup group create]", e.message);
    res.status(500).json({ success: false, error: "建立補課組別失敗" });
  }
});

router.post("/makeup-groups/:id/classes", authenticateToken, (req, res) => {
  try {
    send(res, makeup.bindClass(getDb(), req.user, req.params.id, (req.body || {}).class_id));
  } catch (e) {
    console.error("[makeup bind]", e.message);
    res.status(500).json({ success: false, error: "綁定班別失敗" });
  }
});

router.delete("/makeup-groups/:id/classes/:classId", authenticateToken, (req, res) => {
  try {
    send(res, makeup.unbindClass(getDb(), req.user, req.params.id, req.params.classId));
  } catch (e) {
    console.error("[makeup unbind]", e.message);
    res.status(500).json({ success: false, error: "解除綁定失敗" });
  }
});

router.get("/classes/:id/term/leave-makeups", authenticateToken, (req, res) => {
  try {
    send(res, makeup.coachRecords(getDb(), req.user, req.params.id));
  } catch (e) {
    console.error("[leave makeups]", e.message);
    res.status(500).json({ success: false, error: "讀取請假補課紀錄失敗" });
  }
});

router.post("/term/enrollments/:eid/leave", authenticateToken, (req, res) => {
  try {
    send(res, makeup.submitLeave(getDb(), req.user, Object.assign({}, req.body || {}, { enrollment_id: req.params.eid }), { asCoach: true }));
  } catch (e) {
    console.error("[coach leave]", e.message);
    res.status(500).json({ success: false, error: "記錄請假失敗" });
  }
});

router.get("/term/leave-makeups/:id/options", authenticateToken, (req, res) => {
  try {
    send(res, makeup.makeupOptions(getDb(), req.user, req.params.id, { asCoach: true }));
  } catch (e) {
    console.error("[coach makeup options]", e.message);
    res.status(500).json({ success: false, error: "讀取補課堂次失敗" });
  }
});

router.post("/term/leave-makeups/:id/book", authenticateToken, (req, res) => {
  try {
    send(res, makeup.coachBookMakeup(getDb(), req.user, req.params.id, req.body || {}));
  } catch (e) {
    console.error("[coach makeup book]", e.message);
    res.status(500).json({ success: false, error: "安排補課失敗" });
  }
});

router.post("/term/leave-makeups/:id/attendance", authenticateToken, (req, res) => {
  try {
    send(res, makeup.markVisitorAttendance(getDb(), req.user, req.params.id, req.body || {}));
  } catch (e) {
    console.error("[makeup visitor attendance]", e.message);
    res.status(500).json({ success: false, error: "補課點名失敗" });
  }
});

module.exports = router;

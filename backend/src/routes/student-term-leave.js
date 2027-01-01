/**
 * 學生自行請假同補課
 *  GET  /api/student/term-leave
 *  POST /api/student/term-leave
 *  GET  /api/student/term-leave/:id/options
 *  POST /api/student/term-leave/:id/book
 */
const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken } = require("../middleware/auth");
const makeup = require("../services/coach-makeup");

const router = express.Router();

function send(res, out) {
  if (out.error && !out.body) {
    return res.status(out.status || 400).json({ success: false, error: out.error, code: out.code });
  }
  return res.status(out.status || 200).json(out.body);
}

router.get("/term-leave", authenticateToken, (req, res) => {
  try {
    send(res, makeup.studentBoard(getDb(), req.user));
  } catch (e) {
    console.error("[student term leave]", e.message);
    res.status(500).json({ success: false, error: "讀取期班請假失敗" });
  }
});

router.post("/term-leave", authenticateToken, (req, res) => {
  try {
    send(res, makeup.submitLeave(getDb(), req.user, req.body || {}));
  } catch (e) {
    console.error("[student submit leave]", e.message);
    res.status(500).json({ success: false, error: "提交請假失敗" });
  }
});

router.get("/term-leave/:id/options", authenticateToken, (req, res) => {
  try {
    send(res, makeup.makeupOptions(getDb(), req.user, req.params.id));
  } catch (e) {
    console.error("[student makeup options]", e.message);
    res.status(500).json({ success: false, error: "讀取補課堂次失敗" });
  }
});

router.post("/term-leave/:id/book", authenticateToken, (req, res) => {
  try {
    send(res, makeup.bookMakeup(getDb(), req.user, req.params.id, req.body || {}));
  } catch (e) {
    console.error("[student makeup book]", e.message);
    res.status(500).json({ success: false, error: "預約補課失敗" });
  }
});

module.exports = router;

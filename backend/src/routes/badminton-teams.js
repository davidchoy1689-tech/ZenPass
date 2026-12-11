/**
 * 羽毛球場主組隊
 *   POST   /api/badminton-teams            場主開場
 *   GET    /api/badminton-teams/mine        場主場次
 *   POST   /api/badminton-teams/:id/cancel  場主取消（退 Credits）
 *   GET    /api/badminton-teams/open        學生睇未滿場次
 *   GET    /api/badminton-teams/joined      學生自己加入過的場次
 *   POST   /api/badminton-teams/:id/join    學生用 Credits 加入
 *   POST   /api/badminton-teams/:id/leave   學生退出（未滿先退款）
 */

const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken, requireOwnInstitution, optionalAuth } = require("../middleware/auth");
const teams = require("../services/badminton-teams");

const router = express.Router();

function sendErr(res, err) {
  const status = Number(err && err.status) || 500;
  if (status >= 500) console.error("badminton-teams:", err && err.message);
  const body = {
    success: false,
    code: (err && err.code) || "TEAM_ERROR",
    error: status >= 500 ? "羽毛球組隊操作失敗" : (err && err.message) || "操作失敗",
  };
  if (err && err.code === "INSUFFICIENT_CREDITS") {
    body.current = err.current;
    body.required = err.required;
  }
  return res.status(status).json(body);
}

router.get("/open", optionalAuth, (req, res) => {
  try {
    const db = getDb();
    const sessions = teams.listOpen(db, req.user && req.user.id, req.query || {});
    res.json({ success: true, sessions });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/mine", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const sessions = teams.listMine(getDb(), req.user.id);
    res.json({ success: true, sessions });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/joined", authenticateToken, (req, res) => {
  try {
    const joins = teams.listJoined(getDb(), req.user.id);
    res.json({ success: true, joins });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const session = teams.createSession(getDb(), req.user.id, req.body || {});
    res.status(201).json({ success: true, session, message: "已開立羽毛球場次" });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/join", authenticateToken, (req, res) => {
  try {
    const result = teams.joinSession(getDb(), req.user.id, req.params.id);
    res.json({
      success: true,
      message: `已加入，扣除 ${result.credits_charged} Credits`,
      ...result,
    });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/leave", authenticateToken, (req, res) => {
  try {
    const result = teams.leaveSession(getDb(), req.user.id, req.params.id);
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/cancel", authenticateToken, requireOwnInstitution, (req, res) => {
  try {
    const result = teams.cancelSession(getDb(), req.user.id, req.params.id);
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

module.exports = router;

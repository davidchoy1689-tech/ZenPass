/**
 * 羽毛球場主組隊 v2 API
 *
 *  場主
 *   POST   /api/badminton-teams                     開局（合作場地負責人、已租用該場地的訂場人，或填場外場地名稱）
 *   GET    /api/badminton-teams/:id/repeat-draft    再開一局：預填下一週資料
 *   POST   /api/badminton-teams/:id/repeat          再開一局（沿用開局檢查）
 *   GET    /api/badminton-teams/mine                我開的場次
 *   POST   /api/badminton-teams/:id/cancel          取消（全退）
 *   POST   /api/badminton-teams/:id/weather-cancel  8 號風球／黑雨取消（全退）
 *   POST   /api/badminton-teams/:id/attendance      點名（出席／甩底）
 *   POST   /api/badminton-teams/:id/auto-match      自動配對
 *   GET    /api/badminton-teams/:id/pairings        配對結果
 *   POST   /api/badminton-teams/:id/matches         記錄賽果（待對手確認）
 *   GET    /api/badminton-teams/:id/matches         場次賽果
 *   GET    /api/badminton-teams/courts?venue_id=    場地實際球場名單
 *   GET    /api/badminton-teams/earnings            場主應收（pending，未過數）
 *
 *  學生
 *   GET    /api/badminton-teams/open                未滿場次（可選 date / level / venue_id / venue）
 *   GET    /api/badminton-teams/joined              我加入／候補的場次
 *   POST   /api/badminton-teams/:id/join            加入（滿額自動候補）
 *   POST   /api/badminton-teams/:id/request-join    程度不符時申請加入（申請時不扣 Credits）
 *   POST   /api/badminton-teams/:id/join-requests/:requestId/approve  場主批准（此時才扣 Credits）
 *   POST   /api/badminton-teams/:id/join-requests/:requestId/reject   場主拒絕（不扣 Credits）
 *   POST   /api/badminton-teams/:id/leave           截止前退出（全退）
 *   POST   /api/badminton-teams/:id/transfer        轉位畀另一位用戶
 *   GET    /api/badminton-teams/suggestions         按積分／程度建議場次，並附積分相近的拍檔
 *
 *  賽果／排名
 *   POST   /api/badminton-teams/matches/:matchId/confirm
 *   POST   /api/badminton-teams/matches/:matchId/dispute
 *   GET    /api/badminton-teams/leaderboard?venue_id=&level=&month=
 *   GET    /api/badminton-teams/me/profile
 *   PATCH  /api/badminton-teams/me/profile
 *   GET    /api/badminton-teams/profile/:userId
 */

const express = require("express");
const { getDb } = require("../services/database");
const { authenticateToken, optionalAuth, requirePermission } = require("../middleware/auth");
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
  if (err && err.warnings) body.warnings = err.warnings;
  return res.status(status).json(body);
}

// ---- 學生 ----
router.get("/open", optionalAuth, (req, res) => {
  try {
    const sessions = teams.listOpen(getDb(), req.user && req.user.id, req.query || {});
    res.json({ success: true, sessions });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/suggestions", optionalAuth, (req, res) => {
  try {
    if (!req.user) return res.json({ success: true, sessions: [], partners: [] });
    const pack = teams.suggestionPack(getDb(), req.user.id);
    res.json({ success: true, sessions: pack.sessions, partners: pack.partners });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/joined", authenticateToken, (req, res) => {
  try {
    res.json({ success: true, joins: teams.listJoined(getDb(), req.user.id) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/earnings", authenticateToken, (req, res) => {
  try {
    res.json({
      success: true,
      earnings: teams.earningsForUser(getDb(), req.user.id, req.query && req.query.month),
    });
  } catch (err) {
    return sendErr(res, err);
  }
});

// ---- 場主 ----
router.get("/mine", authenticateToken, (req, res) => {
  try {
    res.json({ success: true, sessions: teams.listMine(getDb(), req.user.id) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/courts", optionalAuth, (req, res) => {
  try {
    const db = getDb();
    const venueId = String((req.query && req.query.venue_id) || "").trim();
    let venue = null;
    if (venueId) {
      venue = db.prepare("SELECT * FROM partner_venues WHERE id = ? AND status = 'active'").get(venueId);
    } else if (req.user) {
      venue = teams.venueForUser(db, req.user.id);
    }
    if (!venue) return res.status(404).json({ success: false, error: "找不到場地" });
    res.json({
      success: true,
      venue: {
        id: venue.id,
        name: venue.name,
        district: venue.district || null,
        courts: teams.courtOptions(db, venue),
        badminton: teams.isBadmintonVenue(venue),
      },
    });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/", authenticateToken, (req, res) => {
  try {
    const session = teams.createSession(getDb(), req.user.id, req.body || {});
    res.status(201).json({ success: true, session, message: "已開立羽毛球場次" });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/:id/repeat-draft", authenticateToken, (req, res) => {
  try {
    const draft = teams.repeatDraft(getDb(), req.user.id, req.params.id);
    res.json({ success: true, ...draft });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/repeat", authenticateToken, (req, res) => {
  try {
    const result = teams.repeatSession(getDb(), req.user.id, req.params.id, req.body || {});
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/join", authenticateToken, (req, res) => {
  try {
    const result = teams.joinSession(getDb(), req.user.id, req.params.id);
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/request-join", authenticateToken, (req, res) => {
  try {
    const result = teams.requestJoin(getDb(), req.user.id, req.params.id);
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/join-requests/:requestId/approve", authenticateToken, (req, res) => {
  try {
    const result = teams.approveJoinRequest(getDb(), req.user.id, req.params.id, req.params.requestId);
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/join-requests/:requestId/reject", authenticateToken, (req, res) => {
  try {
    const result = teams.rejectJoinRequest(getDb(), req.user.id, req.params.id, req.params.requestId, req.body || {});
    res.json({ success: true, ...result });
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

router.post("/:id/transfer", authenticateToken, (req, res) => {
  try {
    const result = teams.transferSeat(getDb(), req.user.id, req.params.id, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/cancel", authenticateToken, (req, res) => {
  try {
    const result = teams.cancelSession(getDb(), req.user.id, req.params.id, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/weather-cancel", authenticateToken, async (req, res) => {
  try {
    const result = await teams.weatherCancel(getDb(), req.user.id, req.params.id, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/attendance", authenticateToken, (req, res) => {
  try {
    const result = teams.markAttendance(getDb(), req.user.id, req.params.id, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/auto-match", authenticateToken, (req, res) => {
  try {
    const result = teams.autoMatch(getDb(), req.user.id, req.params.id, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/:id/pairings", authenticateToken, (req, res) => {
  try {
    res.json({ success: true, pairings: teams.listPairings(getDb(), req.params.id) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/:id/matches", authenticateToken, (req, res) => {
  try {
    const result = teams.recordMatch(getDb(), req.user.id, req.params.id, req.body || {});
    res.status(201).json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/:id/matches", optionalAuth, (req, res) => {
  try {
    res.json({ success: true, matches: teams.listMatches(getDb(), req.params.id) });
  } catch (err) {
    return sendErr(res, err);
  }
});

// ---- 賽果確認／爭議（literal path 要先過 /:id）----
router.post("/matches/:matchId/confirm", authenticateToken, (req, res) => {
  try {
    const result = teams.confirmMatch(getDb(), req.user.id, req.params.matchId);
    res.json({
      success: true,
      ...result,
      message: result.already ? "賽果已確認" : "已確認賽果，積分已更新",
    });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post("/matches/:matchId/dispute", authenticateToken, (req, res) => {
  try {
    const result = teams.disputeMatch(getDb(), req.user.id, req.params.matchId, req.body || {});
    res.json({ success: true, ...result });
  } catch (err) {
    return sendErr(res, err);
  }
});

// ---- 排名／個人檔案 ----
router.get("/leaderboard", optionalAuth, (req, res) => {
  try {
    res.json({ success: true, leaderboard: teams.leaderboard(getDb(), req.query || {}) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/me/profile", authenticateToken, (req, res) => {
  try {
    res.json({ success: true, ...teams.profile(getDb(), req.user.id) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.patch("/me/profile", authenticateToken, (req, res) => {
  try {
    const body = req.body || {};
    res.json({ success: true, ...teams.setProfileLevel(getDb(), req.user.id, body.level) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.get("/profile/:userId", optionalAuth, (req, res) => {
  try {
    res.json({ success: true, ...teams.profile(getDb(), req.params.userId) });
  } catch (err) {
    return sendErr(res, err);
  }
});

// ---- 管理員：場主應收（唯讀＋標記過數；唔會自動加錢包）----
router.get("/admin/earnings", authenticateToken, requirePermission("finance.payout.view"), (req, res) => {
  try {
    res.json({ success: true, earnings: teams.adminEarnings(getDb(), req.query || {}) });
  } catch (err) {
    return sendErr(res, err);
  }
});

router.post(
  "/admin/earnings/:id/mark-paid",
  authenticateToken,
  requirePermission("finance.payout.process"),
  (req, res) => {
    try {
      res.json({ success: true, ...teams.markEarningsPaid(getDb(), req.params.id, req.user.id), message: "已標記過數" });
    } catch (err) {
      return sendErr(res, err);
    }
  },
);

module.exports = router;

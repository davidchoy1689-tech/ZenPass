/**
 * 康文署收藏場地（要登入）
 * GET    /api/lcsd/favorites
 * POST   /api/lcsd/favorites
 * DELETE /api/lcsd/favorites/:id
 * GET    /api/lcsd/alerts
 * POST   /api/lcsd/alerts/seen
 *
 * 只儲存收藏同空場提示。唔訂場、唔扣 Credits、唔改錢包。
 */
const express = require("express");
const { authenticateToken } = require("../middleware/auth");
const favorites = require("../services/lcsd-favorites");

const router = express.Router();

function deny(res, status, error) {
  return res.status(status).json({
    success: false,
    error,
    books_lcsd: false,
    charges_credits: false,
  });
}

router.get("/favorites", authenticateToken, (req, res) => {
  try {
    favorites.ensureSchema();
    res.json({
      success: true,
      favorites: favorites.listFavorites(req.user.id),
      books_lcsd: false,
      charges_credits: false,
    });
  } catch (e) {
    deny(res, 500, "未能讀取收藏場地");
  }
});

router.post("/favorites", authenticateToken, (req, res) => {
  try {
    favorites.ensureSchema();
    const saved = favorites.saveFavorite(req.user.id, req.body || {});
    res.json({
      success: true,
      favorite: saved,
      books_lcsd: false,
      charges_credits: false,
    });
  } catch (e) {
    deny(res, e.status || 500, e.status ? e.message : "未能儲存收藏場地");
  }
});

router.delete("/favorites/:id", authenticateToken, (req, res) => {
  try {
    favorites.ensureSchema();
    const removed = favorites.deleteFavorite(req.user.id, req.params.id);
    if (!removed) return deny(res, 404, "找不到這筆收藏");
    res.json({
      success: true,
      books_lcsd: false,
      charges_credits: false,
    });
  } catch (e) {
    deny(res, 500, "未能刪除收藏場地");
  }
});

router.get("/alerts", authenticateToken, (req, res) => {
  try {
    favorites.ensureSchema();
    res.json({
      success: true,
      alerts: favorites.listUnseenAlerts(req.user.id),
      books_lcsd: false,
      charges_credits: false,
    });
  } catch (e) {
    deny(res, 500, "未能讀取空場提示");
  }
});

router.post("/alerts/seen", authenticateToken, (req, res) => {
  try {
    favorites.ensureSchema();
    const ids = req.body && Array.isArray(req.body.ids) ? req.body.ids : null;
    res.json({
      success: true,
      alerts: favorites.markAlertsSeen(req.user.id, ids),
      books_lcsd: false,
      charges_credits: false,
    });
  } catch (e) {
    deny(res, 500, "未能更新空場提示");
  }
});

router.all("/favorites", (req, res) => {
  res.setHeader("Allow", "GET, POST");
  deny(res, 405, "收藏場地只接受查閱或儲存");
});

module.exports = router;

/**
 * 康文署場地空場（唯讀）
 * GET /api/public/lcsd/availability
 *
 * 只讀 ZenPass 快取入面的官方開放數據。
 * 唔訂場、唔扣 Credits、唔改錢包、唔改付款規則。
 */
const express = require("express");
const lcsd = require("../services/lcsd-open-data");

const router = express.Router();

router.get("/availability", async (req, res) => {
  try {
    lcsd.startBackgroundRefresh();
    const data = await lcsd.queryAvailability({
      sport: req.query.sport,
      district: req.query.district,
      date: req.query.date,
      time: req.query.time,
      available_only: req.query.available_only,
    });
    res.setHeader("Cache-Control", "no-store");
    res.json(data);
  } catch (e) {
    res.status(500).json({
      success: false,
      error: "未能讀取康文署空場快取",
      read_only: true,
      books_lcsd: false,
      charges_credits: false,
    });
  }
});

router.all("/availability", (req, res) => {
  res.setHeader("Allow", "GET, HEAD");
  res.status(405).json({
    success: false,
    error: "此端點只供查閱，不能訂場或付款",
    read_only: true,
    books_lcsd: false,
    charges_credits: false,
  });
});

router.use((req, res) => {
  res.status(404).json({
    success: false,
    error: "沒有訂場或付款接口",
    read_only: true,
    books_lcsd: false,
    charges_credits: false,
  });
});

module.exports = router;

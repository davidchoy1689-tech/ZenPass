/**
 * 工單十一 — 學員自助改期（開課前 ≥24h）
 * POST /api/student/bookings/:id/reschedule  { new_session_id }
 * 規則已抽去 services/booking-reschedule.js，同訪客改期共用。
 */
const express = require("express");
const { authenticateToken } = require("../middleware/auth");
const { rescheduleBooking } = require("../services/booking-reschedule");

const router = express.Router();

router.post("/bookings/:id/reschedule", authenticateToken, (req, res) => {
  const newSessionId = String((req.body && req.body.new_session_id) || "");
  const isAdmin = ["super_admin", "platform_manager", "admin"].includes(req.user.role);
  const result = rescheduleBooking({
    bookingId: req.params.id,
    newSessionId,
    userId: req.user.id,
    isAdmin,
    actorType: "student",
    ip: req.ip,
    userAgent: req.headers["user-agent"] || "",
  });
  res.status(result.status).json(result.body);
});

module.exports = router;

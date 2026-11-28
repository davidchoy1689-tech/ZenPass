/**
 * ZenPass 禪流 — Waitlist（候補）路由
 * 滿座時自動排隊，有位時即時通知
 */

const express = require("express");
const crypto = require("crypto");
const { v4: uuidv4 } = require("uuid");
const { getDb } = require("../services/database");
const { authenticateToken, requireAdmin } = require("../middleware/auth");
const { sendNotification } = require("../services/notification");
const { notifyAdmins } = require("../services/admin-alerts");
const { publicFormLimiter } = require("../middleware/public-form-limit");
const formLimiter = publicFormLimiter();

const router = express.Router();

// 2026-10-25：候補登記加姓名／WhatsApp／人數（idempotent，舊 DB 自動補欄）
(function ensureWaitlistColumns() {
  try {
    const db = getDb();
    const cols = db.prepare("PRAGMA table_info(waitlist)").all().map((c) => c.name);
    const add = [
      ["name", "TEXT"],
      ["phone", "TEXT"],
      ["guests", "INTEGER DEFAULT 1"],
      ["note", "TEXT"],
    ];
    add.forEach(([n, t]) => {
      if (!cols.includes(n)) db.prepare(`ALTER TABLE waitlist ADD COLUMN ${n} ${t}`).run();
    });
  } catch (e) {
    console.error("waitlist 欄位遷移失敗:", e.message);
  }
})();

// ===== POST /api/waitlist/join — 加入候補 =====
router.post("/join", authenticateToken, (req, res) => {
  try {
    const { schedule_id } = req.body;
    if (!schedule_id) {
      return res.status(400).json({ success: false, error: "缺少時段 ID" });
    }

    const db = getDb();
    db.pragma("foreign_keys = ON");

    // Check schedule exists
    const schedule = db
      .prepare(
        "SELECT * FROM class_schedules WHERE id = ? AND status IN ('available','full')",
      )
      .get(schedule_id);
    if (!schedule) {

      return res.status(404).json({ success: false, error: "該時段不存在" });
    }

    // Check if already in waitlist
    const existing = db
      .prepare(
        "SELECT id FROM waitlist WHERE schedule_id = ? AND user_id = ? AND status = 'waiting'",
      )
      .get(schedule_id, req.user.id);
    if (existing) {

      return res
        .status(200)
        .json({ message: "你已在候補名單中", waitlist_id: existing.id });
    }

    // Check if already booked
    const booked = db
      .prepare(
        "SELECT id FROM bookings WHERE schedule_id = ? AND user_id = ? AND status IN ('confirmed','pending_payment','attended')",
      )
      .get(schedule_id, req.user.id);
    if (booked) {

      return res.status(400).json({ success: false, error: "你已預約了此課程" });
    }

    // Get position
    const position =
      db
        .prepare(
          "SELECT COUNT(*) as pos FROM waitlist WHERE schedule_id = ? AND status = 'waiting'",
        )
        .get(schedule_id).pos + 1;

    const id = uuidv4();
    // 2026-10-25：收集姓名／WhatsApp／人數（方便前台 WhatsApp 通知）
    const name = String(req.body.name || "").trim().slice(0, 40) || null;
    let phone = String(req.body.phone || "").replace(/[^0-9]/g, "").slice(-8) || null;
    if (phone && phone.length !== 8) phone = null;
    const guests = Math.min(4, Math.max(1, Number(req.body.guests) || 1));
    const note = String(req.body.note || "").trim().slice(0, 200) || null;
    db.prepare(
      "INSERT INTO waitlist (id, schedule_id, user_id, status, name, phone, guests, note) VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?)",
    ).run(id, schedule_id, req.user.id, name, phone, guests, note);

    // Get class info for response
    const classInfo = db
      .prepare(
        "SELECT c.title, c.category FROM classes c JOIN class_schedules cs ON c.id = cs.class_id WHERE cs.id = ?",
      )
      .get(schedule_id);

    res.json({
      success: true,
      message: "✅ 已加入候補名單，第 " + position + " 位",
      waitlist_id: id,
      position: position,
      guests: guests,
      phone: phone,
      class_title: classInfo?.title || "",
    });
  } catch (err) {
    console.error("Waitlist join error:", err);
    res.status(500).json({ success: false, error: "無法加入候補" });
  }
});

// ===== POST /api/waitlist/guest-join — 免登入留名候補（示範班／已滿班次） =====
// 只收集姓名＋WhatsApp＋人數，供營運跟進；唔會收錢、唔會建立 booking。
router.post("/guest-join", formLimiter, (req, res) => {
  try {
    const b = req.body || {};
    const scheduleId = String(b.schedule_id || "").trim();
    const name = String(b.name || "").trim().slice(0, 40);
    const phoneRaw = String(b.phone || "").replace(/[^0-9]/g, "");
    const phone = phoneRaw.slice(-8);
    const guests = Math.min(4, Math.max(1, Number(b.guests) || 1));
    const note = String(b.note || "").trim().slice(0, 200) || null;

    if (!scheduleId) return res.status(400).json({ success: false, error: "缺少時段" });
    if (name.length < 2) return res.status(400).json({ success: false, error: "請填寫姓名（最少 2 個字）" });
    if (!/^[4-9]\d{7}$/.test(phone)) return res.status(400).json({ success: false, error: "請填寫有效嘅 8 位香港手機號碼" });

    const db = getDb();
    db.pragma("foreign_keys = ON");

    const sched = db
      .prepare(
        `SELECT cs.id, cs.start_time, cs.status, c.title, c.id AS class_id
           FROM class_schedules cs JOIN classes c ON c.id = cs.class_id
          WHERE cs.id = ?`,
      )
      .get(scheduleId);
    if (!sched) return res.status(404).json({ success: false, error: "搵唔到時段" });
    if (sched.status === "cancelled") return res.status(400).json({ success: false, error: "此時段已取消" });

    // 用電話對應帳號：已有帳號 → 直接掛喺該用戶；否則建一個唔可以登入嘅訪客帳號（方便後台跟進）
    let userId = null;
    const existing = db
      .prepare("SELECT id FROM users WHERE phone = ? ORDER BY created_at ASC LIMIT 1")
      .get(phone);
    if (existing) userId = existing.id;
    else {
      const bcrypt = require("bcryptjs");
      const id = uuidv4();
      const ref = "W" + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString("hex").toUpperCase();
      const email = `waitlist+${id.slice(0, 8)}@guest.zenpass.local`;
      db.prepare(
        `INSERT INTO users (id, user_reference, email, password_hash, name, phone, auth_provider,
                            email_verified, agree_terms, penalty_consent, role, lead_source, tags)
         VALUES (?, ?, ?, ?, ?, ?, 'email', 1, 1, 1, 'user', 'waitlist_guest', 'guest')`,
      ).run(id, ref, email, bcrypt.hashSync(crypto.randomBytes(24).toString("hex"), 10), name, phone);
      userId = id;
    }

    // 同一時段重複留名 → 回傳原有位置（唔重複建立）
    const dup = db
      .prepare("SELECT id FROM waitlist WHERE schedule_id = ? AND user_id = ? AND status = 'waiting'")
      .get(scheduleId, userId);
    const position =
      db.prepare("SELECT COUNT(*) AS pos FROM waitlist WHERE schedule_id = ? AND status = 'waiting'").get(scheduleId).pos + 1;
    if (dup) {
      // 自己已喺名單：位置 = 前面幾多位（唔計自己）
      const ownPos =
        db
          .prepare(
            `SELECT COUNT(*) AS pos FROM waitlist
              WHERE schedule_id = ? AND status = 'waiting'
                AND created_at < (SELECT created_at FROM waitlist WHERE id = ?)`,
          )
          .get(scheduleId, dup.id).pos + 1;
      return res.json({
        success: true,
        already: true,
        message: `你已經喺候補名單（第 ${ownPos} 位），有位我哋會 WhatsApp 你。`,
        waitlist_id: dup.id,
        position: ownPos,
        class_title: sched.title,
      });
    }

    const id = uuidv4();
    db.prepare(
      "INSERT INTO waitlist (id, schedule_id, user_id, status, name, phone, guests, note) VALUES (?, ?, ?, 'waiting', ?, ?, ?, ?)",
    ).run(id, scheduleId, userId, name, phone, guests, note);

    try {
      notifyAdmins("waitlist.join", {
        class_title: sched.title,
        start_time: sched.start_time,
        name,
        phone,
        guests,
        note,
      });
    } catch (e) {}

    res.json({
      success: true,
      message: `✅ 已留名候補（第 ${position} 位）！有位或正式開班，我哋會第一時間 WhatsApp 你。`,
      waitlist_id: id,
      position,
      guests,
      phone,
      class_title: sched.title,
    });
  } catch (err) {
    console.error("Guest waitlist join error:", err);
    res.status(500).json({ success: false, error: "無法加入候補" });
  }
});

// ===== POST /api/waitlist/leave — 離開候補 =====
router.post("/leave", authenticateToken, (req, res) => {
  try {
    const { schedule_id } = req.body;
    const db = getDb();
    db.prepare(
      "UPDATE waitlist SET status = 'cancelled' WHERE schedule_id = ? AND user_id = ? AND status = 'waiting'",
    ).run(schedule_id, req.user.id);

    res.json({ success: true, message: "✅ 已離開候補名單" });
  } catch (err) {
    res.status(500).json({ success: false, error: "無法離開候補" });
  }
});

// ===== GET /api/waitlist/status?schedule_id= — 檢查候補狀態 =====
router.get("/status", authenticateToken, (req, res) => {
  try {
    const { schedule_id } = req.query;
    const db = getDb();
    const entry = db
      .prepare(
        "SELECT * FROM waitlist WHERE schedule_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(schedule_id, req.user.id);
    const total = db
      .prepare(
        "SELECT COUNT(*) as count FROM waitlist WHERE schedule_id = ? AND status = 'waiting'",
      )
      .get(schedule_id).count;

    if (entry) {
      const position =
        db
          .prepare(
            "SELECT COUNT(*) as pos FROM waitlist WHERE schedule_id = ? AND status = 'waiting' AND created_at < ?",
          )
          .get(schedule_id, entry.created_at).pos + 1;
      res.json({ in_waitlist: true, position, total, status: entry.status });
    } else {
      res.json({ in_waitlist: false, total });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: "無法獲取候補狀態" });
  }
});

// ===== POST /api/waitlist/notify-next — 通知下一位候補（admin 用，或用 cancel 自動觸發） =====
router.post("/notify-next", authenticateToken, requireAdmin, (req, res) => {
  try {
    const { schedule_id } = req.body;
    if (!schedule_id) return res.status(400).json({ success: false, error: "缺少時段 ID" });

    const db = getDb();
    db.pragma("foreign_keys = ON");

    // 搵下一位候補
    const next = db
      .prepare(
        "SELECT w.*, u.name as user_name FROM waitlist w JOIN users u ON w.user_id = u.id WHERE w.schedule_id = ? AND w.status = 'waiting' ORDER BY w.created_at ASC LIMIT 1",
      )
      .get(schedule_id);

    if (!next) {

      return res.json({ notified: false, message: "冇候補" });
    }

    // 標記為已通知
    db.prepare(
      "UPDATE waitlist SET status = 'notified', notified_at = datetime('now') WHERE id = ?",
    ).run(next.id);

    // Send notification
    const classTitle =
      db
        .prepare(
          "SELECT c.title FROM classes c JOIN class_schedules cs ON c.id = cs.class_id WHERE cs.id = ?",
        )
        .get(schedule_id)?.title || "";

    sendNotification("waitlist.opened", {
      recipient: next.user_id,
      data: { class_title: classTitle, schedule_id },
    });

    res.json({ notified: true, user: next.user_name, class_title: classTitle });
  } catch (err) {
    console.error("Waitlist notify error:", err);
    res.status(500).json({ success: false, error: "通知失敗" });
  }
});

/**
 * 當 booking 取消 / 跌出名額時調用 — 自動通知下一位候補
 */
function autoNotifyOnCancel(schedule_id, seats = 1) {
  try {
    const db = getDb();
    const limit = Math.max(1, Math.min(20, Number(seats) || 1));
    // 同行票一次放多個位：要通知足夠數量嘅候補（以前固定只通知 1 個，剩餘位白空）
    const rows = db
      .prepare(
        "SELECT w.*, u.name as user_name FROM waitlist w JOIN users u ON w.user_id = u.id WHERE w.schedule_id = ? AND w.status = 'waiting' ORDER BY w.created_at ASC LIMIT ?",
      )
      .all(schedule_id, limit);
    if (!rows.length) return 0;

    // Get class info for notification
    let classTitle = "";
    let classDate = "";
    let classTime = "";
    try {
      const db = getDb();
      const schedInfo = schedDb.prepare(
        "SELECT c.title, cs.start_time FROM classes c JOIN class_schedules cs ON c.id = cs.class_id WHERE cs.id = ?"
      ).get(schedule_id);

      if (schedInfo) {
        classTitle = schedInfo.title || "";
        // 用香港時間顯示（DB 存 UTC）
        const hk = new Date(new Date(schedInfo.start_time).getTime() + 8 * 3600 * 1000).toISOString();
        classDate = hk.slice(0, 10);
        classTime = hk.slice(11, 16);
      }
    } catch (e) {}

    for (const next of rows) {
      db.prepare(
        "UPDATE waitlist SET status = 'notified', notified_at = datetime('now') WHERE id = ?",
      ).run(next.id);
      try {
        sendNotification("waitlist.promoted", {
          recipient: next.user_id,
          data: { class_title: classTitle, date: classDate, time: classTime },
        });
      } catch (e) {}
      console.log("🔔 Waitlist notified:", next.user_name, "for schedule", schedule_id);
    }
    return rows.length;
  } catch (err) {
    console.error("autoNotifyOnCancel error:", err.message);
    return 0;
  }
}

// ===== App Waitlist =====

// POST /api/waitlist/app — 加入 App 等候名單
router.post("/app", formLimiter, function (req, res) {
  try {
    var email = (req.body && req.body.email || "").trim().toLowerCase();
    if (!email || !email.includes("@")) {
      return res.status(400).json({ success: false, error: "請輸入有效電郵" });
    }
    var db = getDb();
    db.exec("CREATE TABLE IF NOT EXISTS app_waitlist (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, source TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))");
    try {
      db.prepare("INSERT INTO app_waitlist (email, source) VALUES (?, 'app_page')").run(email);

      res.json({ message: "已加入等候名單！App 推出時會第一時間通知你 🎉" });
    } catch (e) {

      if (e.message && e.message.includes("UNIQUE")) {
        res.json({ message: "你已經喺等候名單上 📱" });
      } else {
        res.status(500).json({ success: false, error: "加入失敗" });
      }
    }
  } catch (err) {
    console.error("[APP WAITLIST] Error:", err);
    res.status(500).json({ success: false, error: "加入失敗" });
  }
});

// GET /api/waitlist/app/count — 等候人數
router.get("/app/count", function (req, res) {
  try {
    var db = getDb();
    db.exec("CREATE TABLE IF NOT EXISTS app_waitlist (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, source TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')))");
    var row = db.prepare("SELECT COUNT(*) as count FROM app_waitlist").get();

    res.json({ count: row.count });
  } catch (err) {
    console.error("[APP WAITLIST COUNT] Error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
module.exports.autoNotifyOnCancel = autoNotifyOnCancel;

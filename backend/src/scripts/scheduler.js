/**
 * ZenPass 背景排程器
 * 由 PM2 管理，負責定期執行維護任務
 */

const path = require("path");

// Run auto-backup every 24 hours
const { autoBackup } = require("./auto-backup");

// Run booking reminders every 15 minutes
const { sendBookingReminders } = require("./booking-reminder");
const { sendDayBeforeReminders } = require("./booking-reminder");
const { sendCoachReminders } = require("./booking-reminder");

console.log("⏰ ZenPass 排程器啟動");

// Initial runs
autoBackup();
sendBookingReminders();
sendDayBeforeReminders();
sendCoachReminders().catch((e) => console.error("[COACH REMINDER]", e.message));

// Run backup every 24 hours
setInterval(autoBackup, 24 * 60 * 60 * 1000);

// Run booking reminders every 15 minutes
setInterval(sendBookingReminders, 15 * 60 * 1000);

// Run day-before reminders every hour
setInterval(sendDayBeforeReminders, 60 * 60 * 1000);

// 教練課前提醒（1 日／1 小時）— 每 15 分鐘
setInterval(() => {
  sendCoachReminders().catch((e) => console.error("[COACH REMINDER]", e.message));
}, 15 * 60 * 1000);

// 代課邀請 24h 過期（每 10 分鐘）
const { expireDue: expireSubstitutions } = require("../services/substitution");
const runExpireSubstitutions = () => {
  try {
    const n = expireSubstitutions();
    if (n) console.log(`[SUBSTITUTE] expired ${n}`);
  } catch (e) {
    console.error("[SUBSTITUTE] expire failed:", e.message);
  }
};
runExpireSubstitutions();
setInterval(runExpireSubstitutions, 10 * 60 * 1000);

// Sync enrolled_count every 6 hours (fix data inconsistency from cancellations)
const { syncEnrolledCount } = require("./sync-enrolled-count");
syncEnrolledCount(); // Run on startup
setInterval(syncEnrolledCount, 6 * 60 * 60 * 1000);

// Auto settlement — weekly (every Monday)
const { runAutoSettlement } = require("./auto-settlement");

// System monitor — every 5 minutes
const { runMonitor } = require("../services/system-monitor");
setInterval(runMonitor, 5 * 60 * 1000);
// Also run once on startup after a short delay
setTimeout(runMonitor, 10000);

// No-show auto-processing — every 5 minutes
const http = require("http");
function processNoShows() {
  const req = http.request({
    hostname: "localhost", port: 3001, path: "/api/penalty/process-no-shows", method: "POST"
  }, (res) => {
    let data = "";
    res.on("data", (c) => data += c);
    res.on("end", () => {
      try {
        const r = JSON.parse(data);
        if (r.processed > 0) console.log(`[PENALTY] Auto-processed ${r.processed} no-shows`);
      } catch(e) {}
    });
  });
  req.on("error", (e) => console.error("[PENALTY] Auto-process error:", e.message));
  req.end();
}
setInterval(processNoShows, 5 * 60 * 1000);
setTimeout(processNoShows, 15000); // Run 15s after startup

// 課堂生命週期自動收尾 — 每 10 分鐘（完結班次封存、出席預約 completed_at、過期鎖位釋放）
function finalizeSessions() {
  try {
    const { getDb } = require("../services/database");
    const { finalizePastSessions } = require("../services/booking-lifecycle");
    const db = getDb();
    const stats = finalizePastSessions(db);
    if (stats.completed > 0) {
      console.log(
        `[LIFECYCLE] finalized=${stats.completed} attended=${stats.bookings_completed} holds_released=${stats.holds_released}`,
      );
    }
    try {
      const done = require("../services/session-completion").safeSync(db);
      if (done.sessions_completed || done.classes_completed || done.sessions_reopened) {
        console.log(
          `[COMPLETION] sessions=${done.sessions_completed} classes=${done.classes_completed} reopened=${done.sessions_reopened}`,
        );
      }
    } catch (e2) {
      console.error("[COMPLETION] sync error:", e2.message);
    }
  } catch (e) {
    console.error("[LIFECYCLE] finalize error:", e.message);
  }
}
setInterval(finalizeSessions, 10 * 60 * 1000);
setTimeout(finalizeSessions, 30000);

// Run once on startup (on Monday) or check
function checkAndRunSettlement() {
  const today = new Date().getDay();
  if (today === 1) {
    // Monday — 只跑一次（用 platform_settings 標記日期）
    try {
      const Database = require("better-sqlite3");
      const dbPath =
        process.env.DB_PATH || path.join(__dirname, "../../data/zenpass.db");
      const db = new Database(dbPath);
      const key = "settlement.last_run";
      const todayKey = new Date().toISOString().slice(0, 10);
      const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
      if (row && row.value === todayKey) {
        db.close();
        return;
      }
      console.log("💰 檢測到星期一，執行自動結算...");
      runAutoSettlement();
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        key,
        todayKey,
      );
      db.close();
    } catch (e) {
      console.error("[SETTLEMENT] Monday settlement error:", e.message);
    }
  }
}

// Check every hour if it's Monday
setInterval(checkAndRunSettlement, 60 * 60 * 1000);
checkAndRunSettlement();

console.log("📅 備份排程：每 24 小時");
console.log("🔔 課前提醒：每 15 分鐘");
console.log("💰 自動結算：每週一");
console.log("🔍 系統監控：每 5 分鐘");
console.log("❌ No-Show 自動處理：每 5 分鐘");
console.log("🔄 班次生命週期收尾：每 10 分鐘");

// ===== P2：拼團引擎（預設關閉；POOLING_ENABLED=1 才啟用）=====
if (process.env.POOLING_ENABLED === "1") {
  const { getDb } = require("../services/database");
  const { processPooling } = require("../services/pooling-scheduler");
  const runPooling = async () => {
    try {
      const result = await processPooling(getDb(), {
        notify: async (x) => console.log(`[POOLING] ${x.type} ${x.schedule_id} ${x.people.length}/${x.threshold}`),
      });
      if (result.succeeded.length || result.failed.length) console.log("[POOLING]", JSON.stringify(result));
    } catch (e) { console.error("[POOLING] cycle failed:", e.message); }
  };
  runPooling();
  setInterval(runPooling, 15 * 60 * 1000);
  console.log("🎯 Pooling engine enabled (15m)");
}

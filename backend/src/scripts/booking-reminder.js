/**
 * ZenPass 課前提醒腳本
 * 掃描未來 1-2 小時內開始、未發送提醒的 booking，發送通知並標記
 *
 * 用法:
 *   node backend/src/scripts/booking-reminder.js
 *
 * PM2 排程: 每 15 分鐘執行一次（由 scheduler.js 或 PM2 cron 控制）
 */

const path = require("path");
const Database = require("better-sqlite3");
const { v4: uuidv4 } = require("uuid");
const { sendNotification } = require("../services/notification");

const PROJECT_ROOT = path.resolve(__dirname, "../..");
const DB_PATH = process.env.DB_PATH || path.join(PROJECT_ROOT, "data", "zenpass.db");

// ===== 教練課前提醒（#6）=====
// 視窗同學生提醒一致：1 日 = 開課前 23–25 小時；1 小時 = 開課前 60–120 分鐘
const COACH_REMINDER_WINDOWS = {
  "1d": { minMinutes: 23 * 60, maxMinutes: 25 * 60 },
  "1h": { minMinutes: 60, maxMinutes: 120 },
};
const COACH_REMINDER_MAX_PER_RUN = 200;
const COACH_REMINDER_MAX_ATTEMPTS = 3;
const COACH_REMINDER_STALE_MS = 10 * 60 * 1000;
const COACH_ACTIVE_STATUSES = ["confirmed", "attended"];

/** UTC Date → SQLite 可比較格式（YYYY-MM-DD HH:MM:SS） */
function sqlUtc(d) {
  return new Date(d).toISOString().slice(0, 19).replace("T", " ");
}

function parseStart(value) {
  if (!value) return null;
  const raw = String(value);
  // DB 有兩種格式：帶 Z 嘅 ISO，同「YYYY-MM-DD HH:MM:SS」（UTC）
  const d = new Date(raw.includes("T") ? raw : raw.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

function hktParts(value) {
  const d = parseStart(value);
  if (!d) return { date: "—", time: "—" };
  const hkt = new Date(d.getTime() + 8 * 3600 * 1000).toISOString();
  return { date: hkt.slice(0, 10), time: hkt.slice(11, 16) };
}

function getPlatformSetting(db, key, fallback) {
  try {
    const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
    return row && row.value != null ? String(row.value) : fallback;
  } catch (e) {
    return fallback;
  }
}

/** 排程器可能早過 API 啟動 → 自己補齊必要 schema／設定（idempotent） */
function ensureCoachReminderSchema(db) {
  try {
    const cols = db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name);
    if (cols.length && !cols.includes("is_demo")) {
      db.exec("ALTER TABLE classes ADD COLUMN is_demo INTEGER DEFAULT 0");
    }
  } catch (e) {
    /* 非致命 */
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_class_reminders (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('1d','1h')),
      scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('sending','sent','failed','skipped')),
      attempts INTEGER DEFAULT 1,
      sent_at TEXT,
      channels TEXT,
      booking_count INTEGER DEFAULT 0,
      last_error TEXT,
      claimed_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE (schedule_id, coach_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_coach_reminders_status
      ON coach_class_reminders(status, scheduled_for);
    CREATE TABLE IF NOT EXISTS coach_reminder_prefs (
      coach_id TEXT PRIMARY KEY,
      push_enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try {
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('coach.reminder_1d_enabled', '1')",
    ).run();
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('coach.reminder_1h_enabled', '1')",
    ).run();
  } catch (e) {
    /* 非致命 */
  }
}

/**
 * 教練課前提醒（1 日／1 小時）
 * - 只計有學生（booked > 0）嘅班次
 * - 實際教練 = COALESCE(schedule.coach_override_id, class.coach_id)
 * - UNIQUE(schedule_id, coach_id, kind) + INSERT OR IGNORE claim 去重
 * - 每個 kind 每次最多處理 200 班
 *
 * @param {{ now?: Date, db?: import('better-sqlite3').Database, dbPath?: string }} opts
 */
async function sendCoachReminders(opts = {}) {
  const now = opts.now instanceof Date ? opts.now : new Date();
  const ownDb = !opts.db;
  const db = opts.db || new Database(opts.dbPath || DB_PATH);
  const ts = now.toISOString();
  const summary = { checked: 0, sent: 0, skipped: 0, failed: 0, byKind: {} };

  try {
    db.pragma("journal_mode = WAL");
    ensureCoachReminderSchema(db);

    for (const kind of ["1d", "1h"]) {
      const win = COACH_REMINDER_WINDOWS[kind];
      const enabledKey = `coach.reminder_${kind}_enabled`;
      if (getPlatformSetting(db, enabledKey, "1") === "0") {
        console.log(`[${ts}] ⏸️ 教練 ${kind} 提醒已停用（${enabledKey}=0）`);
        summary.byKind[kind] = { checked: 0, sent: 0, disabled: true };
        continue;
      }

      const minIso = sqlUtc(new Date(now.getTime() + win.minMinutes * 60 * 1000));
      const maxIso = sqlUtc(new Date(now.getTime() + win.maxMinutes * 60 * 1000));
      const statusPlaceholders = COACH_ACTIVE_STATUSES.map(() => "?").join(",");

      const due = db
        .prepare(
          `
          SELECT s.id AS schedule_id,
                 COALESCE(s.coach_override_id, c.coach_id) AS coach_id,
                 s.start_time, s.status AS schedule_status,
                 c.title AS class_title, c.venue_name, c.status AS class_status,
                 COALESCE(c.is_demo, 0) AS is_demo,
                 COALESCE(SUM(CASE WHEN b.status IN (${statusPlaceholders})
                                   THEN COALESCE(b.group_size, 1) ELSE 0 END), 0) AS booked
          FROM class_schedules s
          JOIN classes c ON c.id = s.class_id
          JOIN users u ON u.id = COALESCE(s.coach_override_id, c.coach_id)
          LEFT JOIN bookings b ON b.schedule_id = s.id
          WHERE datetime(s.start_time) > datetime(?)
            AND datetime(s.start_time) <= datetime(?)
            AND COALESCE(s.status, '') <> 'cancelled'
            AND COALESCE(c.status, 'active') NOT IN ('deleted', 'inactive')
            AND COALESCE(c.is_demo, 0) = 0
            AND COALESCE(s.coach_override_id, c.coach_id) IS NOT NULL
          GROUP BY s.id, COALESCE(s.coach_override_id, c.coach_id)
          HAVING booked > 0
          ORDER BY s.start_time ASC
          LIMIT ?
        `,
        )
        .all(...COACH_ACTIVE_STATUSES, minIso, maxIso, COACH_REMINDER_MAX_PER_RUN);

      const kindStats = { checked: due.length, sent: 0, failed: 0 };
      summary.checked += due.length;
      if (due.length > 0) {
        console.log(`[${ts}] 🔔 教練 ${kind} 提醒：${due.length} 班待處理`);
      }

      for (const row of due) {
        const start = parseStart(row.start_time);
        if (!start) continue;
        const minutes = (start.getTime() - now.getTime()) / 60000;
        // JS 再驗一次窗口，避免 SQLite 時區差異
        if (minutes <= win.minMinutes || minutes > win.maxMinutes) continue;

        // 1h 提醒時，若 1d 未發過（例如 scheduler 停過），記一筆 skipped 作審計；唔補發
        if (kind === "1h") {
          try {
            db.prepare(
              `INSERT OR IGNORE INTO coach_class_reminders
                 (id, schedule_id, coach_id, kind, scheduled_for, status, attempts, booking_count, claimed_at, created_at)
               VALUES (?, ?, ?, '1d', ?, 'skipped', 0, ?, ?, ?)`,
            ).run(
              uuidv4(),
              row.schedule_id,
              row.coach_id,
              start.toISOString(),
              row.booked,
              now.toISOString(),
              now.toISOString(),
            );
          } catch (e) {
            /* 只係審計紀錄，失敗唔影響 1h 提醒 */
          }
        }

        const existing = db
          .prepare(
            "SELECT * FROM coach_class_reminders WHERE schedule_id = ? AND coach_id = ? AND kind = ?",
          )
          .get(row.schedule_id, row.coach_id, kind);

        let attempts = 1;
        let moved = false;
        if (existing) {
          if (existing.status === "sent" || existing.status === "skipped") {
            summary.skipped++;
            continue;
          }
          moved =
            existing.scheduled_for &&
            Math.abs(new Date(existing.scheduled_for).getTime() - start.getTime()) >
              30 * 60 * 1000;
          if (!moved) {
            if (existing.status === "sending") {
              const age = now.getTime() - new Date(existing.claimed_at || 0).getTime();
              if (age < COACH_REMINDER_STALE_MS) {
                summary.skipped++;
                continue;
              }
            } else if (existing.status === "failed") {
              if ((existing.attempts || 0) >= COACH_REMINDER_MAX_ATTEMPTS) {
                summary.skipped++;
                continue;
              }
            }
          }
          attempts = moved
            ? 1
            : Math.max(1, Number(existing.attempts || 0) + 1);
          db.prepare("DELETE FROM coach_class_reminders WHERE id = ?").run(existing.id);
        }

        const claimId = uuidv4();
        const claim = db
          .prepare(
            `INSERT OR IGNORE INTO coach_class_reminders
               (id, schedule_id, coach_id, kind, scheduled_for, status, attempts, booking_count, claimed_at, created_at)
             VALUES (?, ?, ?, ?, ?, 'sending', ?, ?, ?, ?)`,
          )
          .run(
            claimId,
            row.schedule_id,
            row.coach_id,
            kind,
            start.toISOString(),
            attempts,
            row.booked,
            now.toISOString(),
            now.toISOString(),
          );
        if (!claim.changes) {
          summary.skipped++;
          continue;
        }

        const pref = db
          .prepare("SELECT push_enabled FROM coach_reminder_prefs WHERE coach_id = ?")
          .get(row.coach_id);
        const pushEnabled = !pref || Number(pref.push_enabled) !== 0;
        const { date, time } = hktParts(row.start_time);

        try {
          // sendNotification 會發站內（DB）通知；push_enabled=1 才發 Push
          // （notification.js 會按 URL 打開正確頁面）
          const results = await sendNotification(`coach.reminder_${kind}`, {
            recipient: row.coach_id,
            push: pushEnabled,
            data: {
              class_title: row.class_title,
              date,
              time,
              venue: row.venue_name || "—",
              booked: row.booked,
              schedule_id: row.schedule_id,
              url: `/coach-attendance.html?schedule=${encodeURIComponent(row.schedule_id)}`,
            },
          });

          let pushResult = results && results.push;
          if (!pushEnabled) {
            pushResult = { sent: 0, skipped: "opt_out" };
          }

          const ok = (results && results.db) || (pushResult && pushResult.sent > 0);
          if (ok) {
            db.prepare(
              `UPDATE coach_class_reminders
                 SET status='sent', sent_at=?, channels=?, last_error=NULL
               WHERE id=?`,
            ).run(
              new Date().toISOString(),
              JSON.stringify({
                db: !!(results && results.db),
                push: pushEnabled ? (pushResult && pushResult.sent) || 0 : "opt_out",
              }),
              claimId,
            );
            kindStats.sent++;
            summary.sent++;
            console.log(
              `   ✅ [${kind}] ${row.class_title} (${date} ${time}) → coach ${row.coach_id} · ${row.booked} 人`,
            );
          } else {
            const err =
              (pushResult && pushResult.error) ||
              (results && results.error) ||
              "通知未送出";
            db.prepare(
              `UPDATE coach_class_reminders
                 SET status='failed', last_error=?, channels=?
               WHERE id=?`,
            ).run(
              String(err).slice(0, 500),
              JSON.stringify({ db: !!(results && results.db), push: pushResult || null }),
              claimId,
            );
            kindStats.failed++;
            summary.failed++;
            console.error(`   ❌ [${kind}] schedule=${row.schedule_id}: ${err}`);
          }
        } catch (e) {
          db.prepare(
            `UPDATE coach_class_reminders SET status='failed', last_error=? WHERE id=?`,
          ).run(String(e.message || e).slice(0, 500), claimId);
          kindStats.failed++;
          summary.failed++;
          console.error(`   ❌ [${kind}] schedule=${row.schedule_id}: ${e.message}`);
        }
      }

      summary.byKind[kind] = kindStats;
      if (due.length > 0) {
        console.log(
          `[${ts}] 📊 教練 ${kind} 提醒：sent=${kindStats.sent} failed=${kindStats.failed} checked=${due.length}`,
        );
      }
    }

    return summary;
  } catch (err) {
    console.error(`[${ts}] ❌ 教練課前提醒錯誤:`, err.message);
    return { ...summary, error: err.message };
  } finally {
    if (ownDb) db.close();
  }
}

function sendBookingReminders() {
  const db = new Database(DB_PATH);
  const ts = new Date().toISOString();
  let sent = 0;

  try {
    // 啟用 WAL 模式避免 lock
    db.pragma("journal_mode = WAL");

    // 掃描 1-2 小時內且未提醒的 confirmed booking
    const due = db
      .prepare(
        `
      SELECT b.id, b.user_id, b.class_id, b.schedule_id,
             c.title as class_title, c.venue_name,
             cs.start_time, cs.end_time,
             u.name as user_name, u.email as user_email
      FROM bookings b
      JOIN classes c ON b.class_id = c.id
      JOIN class_schedules cs ON b.schedule_id = cs.id
      JOIN users u ON b.user_id = u.id
      WHERE b.status = 'confirmed'
        AND (b.reminder_sent_1h IS NULL OR b.reminder_sent_1h = 0)
        AND datetime(cs.start_time) > datetime('now', '+60 minutes')
        AND datetime(cs.start_time) < datetime('now', '+120 minutes')
    `,
      )
      .all();

    if (due.length === 0) {
      console.log(`[${ts}] ✅ 沒有待提醒的 booking`);
      return { sent: 0, checked: 0 };
    }

    console.log(`[${ts}] 🔔 發現 ${due.length} 個待提醒 booking`);

    for (const booking of due) {
      try {
        const startTime = booking.start_time;
        const date = startTime ? startTime.split("T")[0] : "—";
        const time = startTime ? startTime.split("T")[1]?.slice(0, 5) : "—";

        // 🔔 Send via notification service (Telegram + Email if configured)
        try {
          sendNotification("booking.reminder_1h", {
            recipient: booking.user_id,
            data: {
              class_title: booking.class_title,
              date,
              time,
              venue: booking.venue_name || "—",
              booking_id: booking.id,
              email: booking.user_email,
            },
          });
        } catch (notifErr) {
          console.error(
            `   ⚠️ 多通道通知失敗 (booking=${booking.id}): ${notifErr.message}`,
          );
        }

        // Mark as reminded
        db.prepare(`UPDATE bookings SET reminder_sent_1h = 1 WHERE id = ?`).run(
          booking.id,
        );

        console.log(
          `   ✅ ${booking.user_name} → ${booking.class_title} (${date} ${time})`,
        );
        sent++;
      } catch (e) {
        console.error(
          `   ❌ 提醒發送失敗 (booking=${booking.id}): ${e.message}`,
        );
      }
    }

    console.log(`[${ts}] 📊 已發送 ${sent}/${due.length} 個提醒`);
    return { sent, checked: due.length };
  } catch (err) {
    console.error(`[${ts}] ❌ 課前提醒腳本錯誤:`, err.message);
    return { sent: 0, checked: 0, error: err.message };
  } finally {
    db.close();
  }
}

// ===== 1 日前提醒 =====
function sendDayBeforeReminders() {
  const db = new Database(DB_PATH);
  const ts = new Date().toISOString();
  let sent = 0;
  try {
    db.pragma("journal_mode = WAL");
    const due = db
      .prepare(
        `
      SELECT b.id, b.user_id, b.class_id, b.schedule_id,
             c.title as class_title, c.venue_name,
             cs.start_time, cs.end_time,
             u.name as user_name, u.email as user_email
      FROM bookings b
      JOIN classes c ON b.class_id = c.id
      JOIN class_schedules cs ON b.schedule_id = cs.id
      JOIN users u ON b.user_id = u.id
      WHERE b.status = 'confirmed'
        AND (b.reminder_sent_1d IS NULL OR b.reminder_sent_1d = 0)
        AND datetime(cs.start_time) > datetime('now', '+23 hours')
        AND datetime(cs.start_time) < datetime('now', '+25 hours')
    `,
      )
      .all();
    if (due.length > 0) {
      console.log(`[${ts}] 📅 發現 ${due.length} 個明日提醒`);
      for (const b of due) {
        const d = (b.start_time || "").split("T")[0];
        const t = (b.start_time || "").split("T")[1]?.slice(0, 5) || "";

        // 🔔 Send via notification service (Telegram + Email if configured)
        try {
          sendNotification("booking.reminder_1d", {
            recipient: b.user_id,
            data: {
              class_title: b.class_title,
              date: d,
              time: t,
              venue: b.venue_name || "—",
              booking_id: b.id,
              email: b.user_email,
            },
          });
        } catch (notifErr) {
          console.error(
            `   ⚠️ 多通道通知失敗 (booking=${b.id}): ${notifErr.message}`,
          );
        }

        db.prepare(`UPDATE bookings SET reminder_sent_1d = 1 WHERE id = ?`).run(
          b.id,
        );
        console.log(`   ✅ ${b.user_name} → ${b.class_title} (明日 ${d} ${t})`);
        sent++;
      }
    }
    console.log(`[${ts}] 📊 1日前提醒: ${sent} 個`);
    return { sent, checked: due.length };
  } catch (err) {
    console.error(`[${ts}] ❌ 1日前提醒錯誤:`, err.message);
    return { sent: 0, checked: 0, error: err.message };
  } finally {
    db.close();
  }
}

// 直接執行
if (require.main === module) {
  sendBookingReminders();
}

module.exports = {
  sendBookingReminders,
  sendDayBeforeReminders,
  sendCoachReminders,
};

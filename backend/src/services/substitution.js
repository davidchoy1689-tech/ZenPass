/**
 * 代課流程 v2 — 共用 schema／狀態／過期／撞期檢查
 * 單一真相：coach_substitution_requests.status
 * pending → accepted / declined / withdrawn / expired
 * accepted → approved / rejected / withdrawn / expired
 */
const { getDb } = require("./database");
const { dbNotification } = require("./notification");
const { sendPushNotification } = require("./push");
const { audit } = require("./audit");

const ACTIVE_STATUSES = ["pending", "accepted"];

function ensureSchema(db) {
  db = db || getDb();
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_substitution_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      from_coach_id TEXT NOT NULL,
      target_coach_id TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT,
      reviewed_by TEXT,
      review_note TEXT,
      expires_at TEXT,
      target_responded_at TEXT,
      withdraw_reason TEXT,
      superseded_by TEXT
    );
  `);
  const cols = db.prepare("PRAGMA table_info(coach_substitution_requests)").all().map((c) => c.name);
  const add = (col, ddl) => {
    if (!cols.includes(col)) db.exec(`ALTER TABLE coach_substitution_requests ADD COLUMN ${col} ${ddl}`);
  };
  add("review_note", "TEXT");
  add("expires_at", "TEXT");
  add("target_responded_at", "TEXT");
  add("withdraw_reason", "TEXT");
  add("superseded_by", "TEXT");
  db.exec(`CREATE INDEX IF NOT EXISTS idx_subreq_status ON coach_substitution_requests(status, created_at);
           CREATE INDEX IF NOT EXISTS idx_subreq_expiry ON coach_substitution_requests(status, expires_at);`);
  db.prepare(
    "UPDATE coach_substitution_requests SET expires_at=datetime(created_at,'+24 hours') WHERE expires_at IS NULL",
  ).run();
  return true;
}

function getSession(db, sessionId) {
  return db
    .prepare(
      `SELECT s.id, s.class_id, s.start_time, s.end_time, s.status, s.coach_override_id,
              c.coach_id AS class_coach_id, c.title, c.venue_name
         FROM class_schedules s JOIN classes c ON c.id=s.class_id
        WHERE s.id=?`,
    )
    .get(sessionId);
}

function findConflict(db, coachId, sessionId, startTime, endTime) {
  return db
    .prepare(
      `SELECT s.id, s.start_time, s.end_time, c.title
         FROM class_schedules s JOIN classes c ON c.id=s.class_id
        WHERE s.id <> ?
          AND COALESCE(s.coach_override_id, c.coach_id) = ?
          AND COALESCE(s.status,'') <> 'cancelled'
          AND datetime(s.start_time) < datetime(?)
          AND datetime(s.end_time) > datetime(?)
        LIMIT 1`,
    )
    .get(sessionId, coachId, endTime, startTime);
}

function notify(userId, type, title, message, link) {
  try {
    dbNotification(userId, type, title, message, { link });
  } catch (e) {
    console.error("[SUBSTITUTE] dbNotification:", e.message);
  }
  try {
    sendPushNotification(userId, title, message, { url: link || "coach-schedule.html" }).catch(() => {});
  } catch (e) {}
}

/** 將過期申請標 expired；回傳受影響數量 */
function expireDue(db) {
  db = db || getDb();
  ensureSchema(db);
  const rows = db
    .prepare(
      `SELECT r.*, s.start_time, s.end_time, c.title
         FROM coach_substitution_requests r
         JOIN class_schedules s ON s.id=r.session_id
         JOIN classes c ON c.id=s.class_id
        WHERE r.status IN ('pending','accepted')
          AND r.expires_at IS NOT NULL
          AND datetime(r.expires_at) <= datetime('now')`,
    )
    .all();
  let n = 0;
  for (const r of rows) {
    const upd = db
      .prepare(
        "UPDATE coach_substitution_requests SET status='expired' WHERE id=? AND status IN ('pending','accepted')",
      )
      .run(r.id);
    if (!upd.changes) continue;
    n++;
    const when = String(r.start_time || "").replace("T", " ").slice(0, 16);
    notify(r.from_coach_id, "coach.substitute_expired", "⏳ 代課邀請已過期", `${r.title || "課堂"} · ${when} — 24 小時內未獲接受，已自動過期。`, "coach-schedule.html");
    notify(r.target_coach_id, "coach.substitute_expired", "⏳ 代課邀請已過期", `${r.title || "課堂"} · ${when} — 邀請已過期。`, "coach-schedule.html");
    try {
      audit({
        actionType: "coach.substitute_expired",
        entityType: "class_schedule",
        entityId: r.session_id,
        userId: null,
        oldValues: { status: r.status, expires_at: r.expires_at },
        newValues: { status: "expired" },
        description: `代課邀請過期（${r.title || r.session_id}）`,
      });
    } catch (e) {
      console.error("[SUBSTITUTE] audit expired:", e.message);
    }
  }
  return n;
}

module.exports = { ensureSchema, getSession, findConflict, notify, expireDue, ACTIVE_STATUSES };

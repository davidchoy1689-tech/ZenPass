/**
 * 班別可見／可改
 *
 * 管理員沿用教練班務既有定義：super_admin、platform_manager、admin
 * （見 coach.js 改班次／改期）。platform_staff 唔喺呢張班務名單。
 *
 * 內部班：booking_open=0，而且未有時段放上平台。
 * 已公開：課程 booking_open=1，或有時段 leftover／booking_open=1。
 */
const ADMIN_ROLES = ["super_admin", "platform_manager", "admin"];

function isClassAdmin(role) {
  return ADMIN_ROLES.includes(String(role || ""));
}

function actorFrom(user) {
  if (!user) return { id: "", role: "" };
  if (typeof user === "string") return { id: String(user), role: "" };
  return { id: String(user.id || ""), role: String(user.role || "") };
}

function resolveActor(db, user) {
  const actor = actorFrom(user);
  if (actor.id && !actor.role && db) {
    try {
      const row = db.prepare("SELECT role FROM users WHERE id=?").get(actor.id);
      if (row && row.role) actor.role = String(row.role);
    } catch (e) {}
  }
  return actor;
}

function classIsPublished(db, classId, bookingOpen) {
  if (Number(bookingOpen) === 1) return true;
  if (!db || !classId) return false;
  try {
    const row = db.prepare(
      `SELECT 1 AS ok FROM class_schedules
        WHERE class_id=? AND COALESCE(status,'') <> 'cancelled'
          AND (COALESCE(platform_listing,0)=1 OR COALESCE(booking_open,0)=1)
        LIMIT 1`,
    ).get(classId);
    return !!row;
  } catch (e) {
    return false;
  }
}

function parseInstant(raw) {
  const s = String(raw || "").trim();
  if (!s) return NaN;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return NaN;
  if (/[zZ]$|[+-]\d\d:?\d\d$/.test(s)) return Date.parse(s);
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(s)) return Date.parse(s.replace(" ", "T") + "Z");
  return Date.parse(s);
}

function hktDay(msOrIso) {
  const ms = typeof msOrIso === "number" ? msOrIso : parseInstant(msOrIso);
  const d = Number.isFinite(ms) ? new Date(ms) : new Date(String(msOrIso || ""));
  if (Number.isNaN(d.getTime()) && /^\d{4}-\d{2}-\d{2}/.test(String(msOrIso || ""))) {
    return String(msOrIso).slice(0, 10);
  }
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Hong_Kong",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

/**
 * 過咗完結時間就係過去。
 * 只存日期、冇完結時間：香港日曆日早過今日先算過去。
 * 今日未完結維持正常。
 */
function defaultTermSession(sessions, nowMs) {
  const list = (sessions || []).filter((s) => s && String(s.status || "") !== "cancelled");
  if (!list.length) return null;
  const ordered = list.slice().sort((a, b) => String(a.start_time || "").localeCompare(String(b.start_time || "")));
  const next = ordered.find((s) => !sessionIsPast(s, nowMs));
  return next || ordered[ordered.length - 1];
}

function sessionIsPast(sess, nowMs) {
  if (!sess) return false;
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const endMs = parseInstant(sess.end_time);
  if (Number.isFinite(endMs)) return endMs <= now;
  const startRaw = sess.start_time || sess.date || "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(startRaw).trim())) {
    const today = hktDay(now);
    return String(startRaw).trim() < today;
  }
  const startMs = parseInstant(startRaw);
  if (!Number.isFinite(startMs) && /^\d{4}-\d{2}-\d{2}/.test(String(startRaw))) {
    return String(startRaw).slice(0, 10) < hktDay(now);
  }
  if (!Number.isFinite(startMs)) return false;
  return hktDay(startMs) < hktDay(now);
}

module.exports = {
  ADMIN_ROLES,
  isClassAdmin,
  actorFrom,
  resolveActor,
  classIsPublished,
  parseInstant,
  hktDay,
  sessionIsPast,
  defaultTermSession,
};

/**
 * 新開班沿用十二月期班模式：成功的平台預約寫入期班名冊，並連結學生帳號。
 *
 * 席位：名冊同預約只計一次。
 * 收款：平台已收款唔寫入教練收據，亦唔另開第二筆收費。
 * 舊班（包括十二月班）維持 term_operating_mode=0，唔改已存資料。
 */
const crypto = require("crypto");

const SUCCESS = new Set(["confirmed", "attended", "no_show"]);
const READY = new WeakSet();

function addColumn(db, table, column, type) {
  try {
    const cols = db.prepare("PRAGMA table_info(" + table + ")").all().map((c) => c.name);
    if (!cols.includes(column)) db.prepare("ALTER TABLE " + table + " ADD COLUMN " + column + " " + type).run();
  } catch (e) {}
}

function ensureSchema(db) {
  if (!db) return;
  if (READY.has(db)) return;
  try { require("./coach-term").ensureSchema(db); } catch (e) {}
  try { require("./coach-students").ensureSchema(db); } catch (e) {}
  addColumn(db, "classes", "term_operating_mode", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "coach_term_enrollments", "source", "TEXT");
  addColumn(db, "coach_term_enrollments", "platform_booking_id", "TEXT");
  addColumn(db, "coach_term_enrollments", "platform_paid", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "coach_term_enrollments", "platform_amount_cents", "INTEGER");
  READY.add(db);
}

function classUsesTermMode(db, classId) {
  if (!db || !classId) return false;
  ensureSchema(db);
  try {
    const row = db.prepare("SELECT term_operating_mode FROM classes WHERE id=?").get(classId);
    return !!(row && Number(row.term_operating_mode) === 1);
  } catch (e) {
    return false;
  }
}

function markNewClassTermMode(db, classId) {
  if (!db || !classId) return;
  ensureSchema(db);
  try {
    db.prepare("UPDATE classes SET term_operating_mode=1 WHERE id=?").run(classId);
  } catch (e) {}
}

function bookingSucceeded(booking) {
  return !!(booking && SUCCESS.has(String(booking.status || "")));
}

function platformPaidOf(booking) {
  if (!booking) return false;
  if (String(booking.payment_status || "") === "paid") return true;
  const type = String(booking.payment_type || "");
  return type === "credits" || type === "pass" || type === "free" || type === "membership" || type === "membership_trial" || type === "corporate";
}

function amountCentsOf(booking) {
  const n = Number(booking && booking.amount);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

function loadUser(db, userId) {
  try {
    return db.prepare("SELECT id, name, phone FROM users WHERE id=?").get(userId) || null;
  } catch (e) {
    return null;
  }
}

function findRosterStudent(db, coachId, user) {
  if (!user) return null;
  const svc = require("./coach-students");
  const phone = svc.normPhone(user.phone);
  const rows = db.prepare(
    "SELECT * FROM student_onboarding_invites WHERE coach_id=? AND archived_at IS NULL",
  ).all(coachId);
  const byUser = rows.find((r) => String(r.matched_user_id || "") === String(user.id) || String(r.claimed_by_user_id || "") === String(user.id));
  if (byUser) return byUser;
  if (phone && /^[4-9]\d{7}$/.test(phone)) {
    const byPhone = rows.find((r) => svc.normPhone(r.phone) === phone);
    if (byPhone) return byPhone;
  }
  return null;
}

function ensureRosterStudent(db, coachId, user, booking) {
  const existing = findRosterStudent(db, coachId, user);
  const childName = booking && String(booking.attendee_type || "") === "child" && booking.child_name
    ? String(booking.child_name).trim()
    : "";
  const name = (childName || (user && user.name) || "平台學生").slice(0, 60);
  const svc = require("./coach-students");
  const phone = user ? svc.normPhone(user.phone) : "";
  const safePhone = /^[4-9]\d{7}$/.test(phone) ? phone : "";

  if (existing) {
    if (!existing.matched_user_id && user) {
      db.prepare(
        "UPDATE student_onboarding_invites SET matched_user_id=?, registered_at=COALESCE(registered_at, datetime('now')) WHERE id=? AND matched_user_id IS NULL",
      ).run(user.id, existing.id);
    }
    if (safePhone && !svc.normPhone(existing.phone)) {
      try {
        db.prepare("UPDATE student_onboarding_invites SET phone=? WHERE id=?").run(safePhone, existing.id);
      } catch (e) {}
    }
    try { require("./coach-term").ensureSchema(db); } catch (e) {}
    return existing.id;
  }

  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare(
    `INSERT INTO student_onboarding_invites
       (id, coach_id, student_name, phone, notes, initial_pass_quota, token, status, matched_user_id, registered_at)
     VALUES (?,?,?,?,?,1,?, 'pending', ?, datetime('now'))`,
  ).run(id, coachId, name, safePhone, "平台預約自動加入期班名冊", token, user ? user.id : null);
  try { require("./coach-term").ensureCoachNumbers(db, coachId); } catch (e) {}
  return id;
}

function rosterUserIds(db, classId) {
  ensureSchema(db);
  const ids = new Set();
  try {
    const rows = db.prepare(
      `SELECT i.matched_user_id, i.claimed_by_user_id, i.phone
         FROM coach_term_enrollments e
         JOIN student_onboarding_invites i ON i.id = e.student_id
        WHERE e.class_id=?`,
    ).all(classId);
    const phones = [];
    for (const row of rows) {
      if (row.matched_user_id) ids.add(String(row.matched_user_id));
      if (row.claimed_by_user_id) ids.add(String(row.claimed_by_user_id));
      const phone = require("./coach-students").normPhone(row.phone);
      if (phone) phones.push(phone);
    }
    if (phones.length) {
      const users = db.prepare("SELECT id, phone FROM users").all();
      for (const u of users) {
        const p = require("./coach-students").normPhone(u.phone);
        if (p && phones.includes(p)) ids.add(String(u.id));
      }
    }
  } catch (e) {}
  return ids;
}

function userOnRoster(db, classId, userId) {
  if (!userId) return false;
  return rosterUserIds(db, classId).has(String(userId));
}

function linkSuccessfulBooking(db, bookingOrId) {
  ensureSchema(db);
  let booking = bookingOrId;
  if (!booking) return { skipped: true };
  if (typeof bookingOrId === "string") {
    booking = db.prepare("SELECT * FROM bookings WHERE id=?").get(bookingOrId);
  }
  if (!booking || !bookingSucceeded(booking)) return { skipped: true, reason: "not_success" };
  const classId = booking.class_id;
  if (!classUsesTermMode(db, classId)) return { skipped: true, reason: "legacy_class" };
  const cls = db.prepare("SELECT id, coach_id, title FROM classes WHERE id=?").get(classId);
  if (!cls || !cls.coach_id) return { skipped: true, reason: "no_coach" };
  const user = loadUser(db, booking.user_id);
  if (!user) return { skipped: true, reason: "no_user" };

  const studentId = ensureRosterStudent(db, cls.coach_id, user, booking);
  const existing = db.prepare(
    "SELECT * FROM coach_term_enrollments WHERE class_id=? AND student_id=?",
  ).get(classId, studentId);

  const paid = platformPaidOf(booking) ? 1 : 0;
  const paidCents = paid ? amountCentsOf(booking) : 0;

  if (existing) {
    const nextPaid = Number(existing.platform_paid) === 1 || paid ? 1 : 0;
    const nextCents = Math.max(Number(existing.platform_amount_cents) || 0, paidCents) || existing.platform_amount_cents;
    db.prepare(
      `UPDATE coach_term_enrollments
          SET platform_paid=?,
              platform_amount_cents=?,
              platform_booking_id=COALESCE(platform_booking_id, ?),
              source=COALESCE(source, 'platform_booking')
        WHERE id=?`,
    ).run(nextPaid, nextCents, booking.id, existing.id);
    return { enrollment_id: existing.id, student_id: studentId, reused: true };
  }

  const id = "ten_" + crypto.randomBytes(8).toString("hex");
  db.prepare(
    `INSERT INTO coach_term_enrollments
       (id, coach_id, class_id, student_id, source, platform_booking_id, platform_paid, platform_amount_cents)
     VALUES (?,?,?,?, 'platform_booking', ?, ?, ?)`,
  ).run(id, cls.coach_id, classId, studentId, booking.id, paid, paidCents || null);
  return { enrollment_id: id, student_id: studentId, reused: false };
}

function syncClassBookings(db, classId) {
  ensureSchema(db);
  if (!classUsesTermMode(db, classId)) return { linked: 0 };
  let linked = 0;
  let rows = [];
  try {
    rows = db.prepare(
      "SELECT * FROM bookings WHERE class_id=? AND status IN ('confirmed','attended','no_show')",
    ).all(classId);
  } catch (e) {
    return { linked: 0 };
  }
  for (const booking of rows) {
    const out = linkSuccessfulBooking(db, booking);
    if (out && out.enrollment_id) linked += 1;
  }
  return { linked };
}

function syncScheduleBookings(db, scheduleId) {
  try {
    const row = db.prepare("SELECT class_id FROM class_schedules WHERE id=?").get(scheduleId);
    if (!row) return { linked: 0 };
    return syncClassBookings(db, row.class_id);
  } catch (e) {
    return { linked: 0 };
  }
}

function enrollmentHasCoachWork(db, enroll) {
  if (!enroll) return false;
  if (enroll.purchased_sessions != null || enroll.amount_cents != null || enroll.payment_method) return true;
  try {
    const att = db.prepare(
      "SELECT COUNT(*) n FROM coach_term_attendance WHERE enrollment_id=? AND status <> 'unmarked'",
    ).get(enroll.id);
    if (att && Number(att.n) > 0) return true;
  } catch (e) {}
  return false;
}

function releaseCancelledBooking(db, bookingOrId) {
  ensureSchema(db);
  let booking = bookingOrId;
  if (typeof bookingOrId === "string") {
    booking = db.prepare("SELECT * FROM bookings WHERE id=?").get(bookingOrId);
  }
  if (!booking || !classUsesTermMode(db, booking.class_id)) return { skipped: true };
  const remain = db.prepare(
    `SELECT COUNT(*) n FROM bookings
      WHERE class_id=? AND user_id=? AND status IN ('confirmed','attended','no_show','pending_payment')`,
  ).get(booking.class_id, booking.user_id);
  if (remain && Number(remain.n) > 0) return { kept: true, reason: "other_booking" };

  const user = loadUser(db, booking.user_id);
  const cls = db.prepare("SELECT coach_id FROM classes WHERE id=?").get(booking.class_id);
  if (!user || !cls) return { skipped: true };
  const student = findRosterStudent(db, cls.coach_id, user);
  if (!student) return { skipped: true };
  const enroll = db.prepare(
    "SELECT * FROM coach_term_enrollments WHERE class_id=? AND student_id=?",
  ).get(booking.class_id, student.id);
  if (!enroll) return { skipped: true };
  if (String(enroll.source || "") !== "platform_booking") return { kept: true, reason: "coach_roster" };
  if (enrollmentHasCoachWork(db, enroll)) return { kept: true, reason: "coach_work" };
  db.prepare("DELETE FROM coach_term_attendance WHERE enrollment_id=?").run(enroll.id);
  db.prepare("DELETE FROM coach_term_enrollments WHERE id=?").run(enroll.id);
  return { removed: true, enrollment_id: enroll.id };
}

function safeLinkBooking(db, bookingOrId) {
  try { return linkSuccessfulBooking(db, bookingOrId); } catch (e) { return { error: e.message }; }
}

function safeReleaseBooking(db, bookingOrId) {
  try { return releaseCancelledBooking(db, bookingOrId); } catch (e) { return { error: e.message }; }
}

function safeSyncClass(db, classId) {
  try { return syncClassBookings(db, classId); } catch (e) { return { error: e.message }; }
}

function safeSyncSchedule(db, scheduleId) {
  try { return syncScheduleBookings(db, scheduleId); } catch (e) { return { error: e.message }; }
}

module.exports = {
  ensureSchema,
  classUsesTermMode,
  markNewClassTermMode,
  linkSuccessfulBooking,
  syncClassBookings,
  syncScheduleBookings,
  releaseCancelledBooking,
  rosterUserIds,
  userOnRoster,
  safeLinkBooking,
  safeReleaseBooking,
  safeSyncClass,
  safeSyncSchedule,
  bookingSucceeded,
};

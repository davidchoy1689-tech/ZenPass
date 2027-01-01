/**
 * 日期／完結時間已過的課堂，自動記錄為已完成。
 *
 * 規則（香港時間）：
 *  - 時段 end_time 已過 → 該堂記錄為已完成
 *  - 期班只把已完結的堂記錄完成；未完結的堂維持原狀
 *  - 班別要全部未取消時段都完結，先記錄為已完成
 *  - 教練把過去時段改回未來 → 該堂（以及班別，如仍有未完結堂）不再是已完成
 *
 * 只記錄課堂完成狀態。不改出席／請假／缺席，不扣已購堂數，不收費，不改付款。
 */
const access = require("./class-access");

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
  try { require("./booking-lifecycle").ensureCols(db); } catch (e) {}
  addColumn(db, "class_schedules", "session_state", "TEXT DEFAULT 'scheduled'");
  addColumn(db, "class_schedules", "completed_at", "TEXT");
  addColumn(db, "classes", "completed_at", "TEXT");
  READY.add(db);
}

function nowIso(nowMs) {
  return new Date(Number.isFinite(nowMs) ? nowMs : Date.now()).toISOString();
}

function sessionEnded(sess, nowMs) {
  return access.sessionIsPast(sess, nowMs);
}

function classSessions(db, classId) {
  return db.prepare(
    "SELECT id, class_id, start_time, end_time, status, session_state, completed_at FROM class_schedules WHERE class_id=?",
  ).all(classId);
}

function classIsComplete(sessions, nowMs) {
  const live = (sessions || []).filter((s) => String(s.status || "") !== "cancelled");
  if (!live.length) return false;
  return live.every((s) => sessionEnded(s, nowMs));
}

/**
 * 依香港完結時間同步時段／班別完成紀錄。可重複執行。
 * 不寫 bookings、出席、堂數或付款。
 */
function syncCompletions(db, opts = {}) {
  if (!db) return { sessions_completed: 0, sessions_reopened: 0, classes_completed: 0, classes_reopened: 0 };
  ensureSchema(db);
  const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const stamp = nowIso(nowMs);
  const stats = { sessions_completed: 0, sessions_reopened: 0, classes_completed: 0, classes_reopened: 0 };

  const rows = db.prepare(
    `SELECT id, class_id, start_time, end_time, status,
            COALESCE(session_state,'scheduled') AS session_state, completed_at
       FROM class_schedules`,
  ).all();

  const markDone = db.prepare(
    "UPDATE class_schedules SET session_state='completed', completed_at=COALESCE(completed_at, ?) WHERE id=?",
  );
  const reopen = db.prepare(
    "UPDATE class_schedules SET session_state='scheduled', completed_at=NULL WHERE id=?",
  );

  const classIds = new Set();
  const run = db.transaction(() => {
    for (const row of rows) {
      classIds.add(row.class_id);
      if (String(row.status || "") === "cancelled" || String(row.session_state || "") === "cancelled") continue;
      const ended = sessionEnded(row, nowMs);
      if (ended && row.session_state !== "completed") {
        markDone.run(stamp, row.id);
        stats.sessions_completed++;
      } else if (!ended && row.session_state === "completed") {
        reopen.run(row.id);
        stats.sessions_reopened++;
      }
    }

    const readClass = db.prepare("SELECT id, completed_at FROM classes WHERE id=?");
    const markClass = db.prepare("UPDATE classes SET completed_at=COALESCE(completed_at, ?) WHERE id=?");
    const clearClass = db.prepare("UPDATE classes SET completed_at=NULL WHERE id=?");
    for (const classId of classIds) {
      const cls = readClass.get(classId);
      if (!cls) continue;
      const complete = classIsComplete(classSessions(db, classId), nowMs);
      if (complete && !cls.completed_at) {
        markClass.run(stamp, classId);
        stats.classes_completed++;
      } else if (!complete && cls.completed_at) {
        clearClass.run(classId);
        stats.classes_reopened++;
      }
    }
  });
  run();
  return stats;
}

function safeSync(db, opts) {
  try {
    return syncCompletions(db, opts);
  } catch (e) {
    console.error("[COMPLETION] sync failed:", e.message);
    return { sessions_completed: 0, sessions_reopened: 0, classes_completed: 0, classes_reopened: 0, error: e.message };
  }
}

function attendanceLabel(code) {
  return {
    present: "已點名",
    attended: "已簽到",
    leave: "請假",
    absent: "缺席",
    no_show: "缺席",
    unmarked: "未點名",
  }[code] || "未點名";
}

function termAttendanceForUser(db, userId, scheduleId) {
  try {
    require("./coach-term").ensureSchema(db);
    require("./coach-students").ensureSchema(db);
  } catch (e) {}
  try {
    const row = db.prepare(
      `SELECT a.status
         FROM coach_term_attendance a
         JOIN coach_term_enrollments e ON e.id = a.enrollment_id
         JOIN student_onboarding_invites i ON i.id = e.student_id
        WHERE a.schedule_id = ?
          AND (i.matched_user_id = ? OR i.claimed_by_user_id = ?)
        LIMIT 1`,
    ).get(scheduleId, userId, userId);
    if (row && row.status) return row.status;
  } catch (e) {}
  return null;
}

function bookingAttendance(booking, termStatus) {
  if (termStatus && termStatus !== "unmarked") return termStatus;
  if (booking && booking.status === "attended") return "attended";
  if (booking && booking.status === "no_show") return "no_show";
  if (termStatus) return termStatus;
  return "unmarked";
}

function decorateBooking(db, booking, nowMs) {
  if (!booking) return booking;
  ensureSchema(db);
  const ended = sessionEnded(booking, nowMs);
  const termStatus = termAttendanceForUser(db, booking.user_id, booking.schedule_id);
  const attendance = bookingAttendance(booking, termStatus);
  let classCompleted = false;
  try {
    const cls = db.prepare("SELECT completed_at FROM classes WHERE id=?").get(booking.class_id);
    classCompleted = !!(cls && cls.completed_at);
  } catch (e) {}
  booking.session_completed = ended ? 1 : 0;
  booking.class_completed = classCompleted ? 1 : 0;
  booking.attendance_status = attendance;
  booking.attendance_label = attendanceLabel(attendance);
  booking.session_content = booking.session_content || "";
  return booking;
}

function relatedUserIds(db, userId) {
  const ids = [userId];
  try {
    require("./family-wallet").ensureSchema(db);
    const rows = db.prepare(
      `SELECT fm.member_user_id AS id
         FROM family_members fm
         JOIN family_groups fg ON fg.id = fm.family_group_id
        WHERE fg.owner_user_id = ?`,
    ).all(userId);
    for (const r of rows) if (r.id && !ids.includes(r.id)) ids.push(r.id);
  } catch (e) {}
  return ids;
}

function studentPhones(db, userIds) {
  const phones = new Set();
  for (const id of userIds) {
    try {
      const u = db.prepare("SELECT phone FROM users WHERE id=?").get(id);
      const p = String((u && u.phone) || "").replace(/\D/g, "");
      if (p) phones.add(p);
    } catch (e) {}
  }
  return phones;
}

/**
 * 學生已完成／進行中的期班時段。用名冊、時段、出席同一組資料。
 */
function listStudentTermCourses(db, userId, nowMs) {
  ensureSchema(db);
  try {
    require("./coach-term").ensureSchema(db);
    require("./coach-students").ensureSchema(db);
  } catch (e) {
    return [];
  }
  const userIds = relatedUserIds(db, userId);
  const phones = studentPhones(db, userIds);
  const idPh = userIds.map(() => "?").join(",");
  let invites = [];
  try {
    invites = db.prepare(
      `SELECT id, coach_id, student_name, phone, matched_user_id, claimed_by_user_id
         FROM student_onboarding_invites
        WHERE archived_at IS NULL
          AND (matched_user_id IN (${idPh}) OR claimed_by_user_id IN (${idPh}))`,
    ).all(...userIds, ...userIds);
  } catch (e) {
    invites = [];
  }
  if (phones.size) {
    try {
      const extra = db.prepare(
        `SELECT id, coach_id, student_name, phone, matched_user_id, claimed_by_user_id
           FROM student_onboarding_invites
          WHERE archived_at IS NULL AND phone IS NOT NULL AND phone <> ''`,
      ).all();
      for (const inv of extra) {
        const p = String(inv.phone || "").replace(/\D/g, "");
        if (p && phones.has(p) && !invites.some((x) => x.id === inv.id)) invites.push(inv);
      }
    } catch (e) {}
  }
  if (!invites.length) return [];

  const booked = new Set();
  try {
    const bph = userIds.map(() => "?").join(",");
    for (const b of db.prepare(`SELECT schedule_id FROM bookings WHERE user_id IN (${bph}) AND status <> 'cancelled'`).all(...userIds)) {
      if (b.schedule_id) booked.add(b.schedule_id);
    }
  } catch (e) {}

  const out = [];
  for (const inv of invites) {
    const enrolls = db.prepare("SELECT * FROM coach_term_enrollments WHERE student_id=?").all(inv.id);
    for (const en of enrolls) {
      const cls = db.prepare(
        `SELECT c.id, c.title, c.venue_name, c.venue_address, c.coach_id, c.completed_at, c.duration,
                u.name AS coach_name
           FROM classes c LEFT JOIN users u ON u.id = c.coach_id
          WHERE c.id=?`,
      ).get(en.class_id);
      if (!cls) continue;
      const sessions = db.prepare(
        "SELECT * FROM class_schedules WHERE class_id=? AND COALESCE(status,'') <> 'cancelled' ORDER BY start_time",
      ).all(en.class_id);
      for (const s of sessions) {
        if (booked.has(s.id)) continue;
        const ended = sessionEnded(s, nowMs);
        let mark = "unmarked";
        try {
          const att = db.prepare(
            "SELECT status FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?",
          ).get(en.id, s.id);
          if (att && att.status) mark = att.status;
        } catch (e) {}
        const ownerId = inv.matched_user_id || inv.claimed_by_user_id || userId;
        out.push({
          id: "term:" + en.id + ":" + s.id,
          source: "term",
          user_id: ownerId,
          class_id: cls.id,
          schedule_id: s.id,
          title: cls.title,
          venue_name: cls.venue_name,
          venue_address: cls.venue_address,
          coach_id: cls.coach_id,
          coach_name: cls.coach_name,
          start_time: s.start_time,
          end_time: s.end_time,
          duration: cls.duration,
          status: "confirmed",
          payment_status: null,
          session_completed: ended ? 1 : 0,
          class_completed: cls.completed_at ? 1 : 0,
          attendance_status: mark,
          attendance_label: attendanceLabel(mark),
          session_content: s.session_content || "",
          student_name: inv.student_name,
        });
      }
    }
  }
  return out;
}

function sessionView(db, scheduleId, nowMs) {
  ensureSchema(db);
  const s = db.prepare(
    `SELECT s.*, c.title, c.venue_name, c.venue_address, c.completed_at AS class_completed_at, c.status AS class_status
       FROM class_schedules s JOIN classes c ON c.id = s.class_id
      WHERE s.id=?`,
  ).get(scheduleId);
  if (!s) return null;
  const ended = sessionEnded(s, nowMs);
  return {
    id: s.id,
    class_id: s.class_id,
    title: s.title,
    start_time: s.start_time,
    end_time: s.end_time,
    venue_name: s.venue_name,
    venue_address: s.venue_address,
    session_content: s.session_content || "",
    session_completed: ended ? 1 : 0,
    class_completed: s.class_completed_at ? 1 : 0,
    session_state: ended ? "completed" : (s.session_state || "scheduled"),
    completed_at: ended ? (s.completed_at || null) : null,
  };
}

module.exports = {
  ensureSchema,
  syncCompletions,
  safeSync,
  sessionEnded,
  classIsComplete,
  decorateBooking,
  listStudentTermCourses,
  attendanceLabel,
  sessionView,
};

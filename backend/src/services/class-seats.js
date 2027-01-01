/**
 * 教練內部班席位
 *
 * - 新班預設內部：唔自動上探索頁。
 * - 教練撳「放上平台收生」先放出剩餘席位，唔係成個名額。
 * - 自有學生之後加入，會收窄已放出嘅平台席位。
 * - 點名紀錄唔參與席位或上架決定。
 *
 * 已在平台公開（booking_open=1 且未用本功能標成 leftover）嘅班次唔會被拉返內部。
 */
const { audit } = require("./audit");

const READY = new WeakSet();
const BOOKED = "('confirmed','attended','pending_payment','no_show')";

function ensureSeatSchema(db) {
  if (!db || READY.has(db)) return;
  const sched = db.prepare("PRAGMA table_info(class_schedules)").all().map((c) => c.name);
  if (sched.length) {
    if (!sched.includes("booking_open")) db.exec("ALTER TABLE class_schedules ADD COLUMN booking_open INTEGER");
    if (!sched.includes("own_reserved")) db.exec("ALTER TABLE class_schedules ADD COLUMN own_reserved INTEGER NOT NULL DEFAULT 0");
    if (!sched.includes("platform_listing")) db.exec("ALTER TABLE class_schedules ADD COLUMN platform_listing INTEGER NOT NULL DEFAULT 0");
    if (!sched.includes("session_content")) db.exec("ALTER TABLE class_schedules ADD COLUMN session_content TEXT");
  }
  const classes = db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name);
  if (classes.length && !classes.includes("total_sessions")) {
    db.exec("ALTER TABLE classes ADD COLUMN total_sessions INTEGER DEFAULT 1");
  }
  try { require("./coach-term").ensureSchema(db); } catch (e) {}
  try { require("./term-booking-link").ensureSchema(db); } catch (e) {}
  READY.add(db);
}

function groupExpr(db) {
  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    return cols.includes("group_size") ? "COALESCE(b.group_size,1)" : "1";
  } catch (e) {
    return "1";
  }
}

function loadSplits(db, ids) {
  const map = new Map();
  if (!ids.length) return map;
  try { require("./coach-affiliate").ensureSchema(db); } catch (e) {}
  try { require("./term-booking-link").ensureSchema(db); } catch (e) {}
  const gs = groupExpr(db);
  const ph = ids.map(() => "?").join(",");
  const linkedSql = rosterLinkedUserSql("c.id");
  const seatSql = `CASE
                    WHEN COALESCE(c.term_operating_mode,0) = 1
                     AND b.user_id IN (${linkedSql})
                    THEN MAX(${gs} - 1, 0)
                    ELSE ${gs}
                  END`;
  let rows = [];
  try {
    rows = db.prepare(
      `SELECT b.schedule_id AS id,
              SUM(CASE
                    WHEN f.origin_coach_id IS NOT NULL
                     AND f.origin_coach_id = COALESCE(s.coach_override_id, s.coach_id, c.coach_id)
                    THEN ${seatSql} ELSE 0 END) AS own_booked,
              SUM(CASE
                    WHEN f.origin_coach_id IS NOT NULL
                     AND f.origin_coach_id = COALESCE(s.coach_override_id, s.coach_id, c.coach_id)
                    THEN 0 ELSE ${seatSql} END) AS platform_booked
         FROM bookings b
         JOIN class_schedules s ON s.id = b.schedule_id
         JOIN classes c ON c.id = s.class_id
         LEFT JOIN student_coach_affiliations f
           ON f.student_user_id = b.user_id AND f.status = 'active'
        WHERE b.schedule_id IN (${ph})
          AND b.status IN ${BOOKED}
        GROUP BY b.schedule_id`,
    ).all(...ids);
  } catch (e) {
    return map;
  }
  for (const r of rows) {
    map.set(String(r.id), {
      own_booked: Number(r.own_booked) || 0,
      platform_booked: Number(r.platform_booked) || 0,
    });
  }
  return map;
}

function termHoldSql() {
  return "COALESCE((SELECT COUNT(*) FROM coach_term_enrollments e WHERE e.class_id = class_schedules.class_id),0)";
}

function termCountOf(db, classId) {
  try { return require("./coach-term").termCountForClass(db, classId); } catch (e) { return 0; }
}

function classUsesTermMode(db, classId) {
  try { return require("./term-booking-link").classUsesTermMode(db, classId); } catch (e) { return false; }
}

function syncTermBookings(db, classId) {
  try { require("./term-booking-link").safeSyncClass(db, classId); } catch (e) {}
}

function rosterLinkedUserSql(classIdExpr) {
  return `SELECT i.matched_user_id FROM coach_term_enrollments e
            JOIN student_onboarding_invites i ON i.id = e.student_id
           WHERE e.class_id = ${classIdExpr} AND i.matched_user_id IS NOT NULL AND i.matched_user_id <> ''
          UNION
          SELECT i.claimed_by_user_id FROM coach_term_enrollments e
            JOIN student_onboarding_invites i ON i.id = e.student_id
           WHERE e.class_id = ${classIdExpr} AND i.claimed_by_user_id IS NOT NULL AND i.claimed_by_user_id <> ''`;
}

function bookingSeatRows(db, scheduleId) {
  const gs = groupExpr(db);
  try {
    return db.prepare(
      `SELECT b.user_id AS user_id, ${gs} AS seats
         FROM bookings b
        WHERE b.schedule_id=? AND b.status IN ${BOOKED}`,
    ).all(scheduleId);
  } catch (e) {
    try {
      return db.prepare(
        `SELECT user_id, 1 AS seats FROM bookings
          WHERE schedule_id=? AND status IN ${BOOKED}`,
      ).all(scheduleId);
    } catch (e2) {
      return [];
    }
  }
}

function unlinkedBookingSeats(db, scheduleId, classId) {
  const linked = (() => {
    try { return require("./term-booking-link").rosterUserIds(db, classId); } catch (e) { return new Set(); }
  })();
  let seats = 0;
  for (const row of bookingSeatRows(db, scheduleId)) {
    const n = Math.max(1, Number(row.seats) || 1);
    if (row.user_id && linked.has(String(row.user_id))) seats += Math.max(0, n - 1);
    else seats += n;
  }
  return seats;
}

function linkedBookingSeats(db, scheduleId, classId) {
  const linked = (() => {
    try { return require("./term-booking-link").rosterUserIds(db, classId); } catch (e) { return new Set(); }
  })();
  let seats = 0;
  for (const row of bookingSeatRows(db, scheduleId)) {
    const n = Math.max(1, Number(row.seats) || 1);
    if (row.user_id && linked.has(String(row.user_id))) seats += n;
  }
  return seats;
}

function bookingHoldForSchedule(db, scheduleId, classId, enrolledCount) {
  if (!classUsesTermMode(db, classId)) return Math.max(0, Number(enrolledCount) || 0);
  const unlinked = unlinkedBookingSeats(db, scheduleId, classId);
  const linked = linkedBookingSeats(db, scheduleId, classId);
  const enrolled = Math.max(0, Number(enrolledCount) || 0);
  return unlinked + Math.max(0, enrolled - linked);
}

function seatView(row, split, classBookingOpen) {
  const cap = Number(row.max_participants) || 0;
  const reserved = Math.max(0, Number(row.own_reserved) || 0);
  const ownBooked = Math.max(0, Number(split && split.own_booked) || 0);
  const platformBooked = Math.max(0, Number(split && split.platform_booked) || 0);
  const termEnrolled = Math.max(0, Number(split && split.term_enrolled) || 0);
  const makeupHeld = Math.max(0, Number(split && split.makeup_held) || 0);
  const enrolled = Math.max(0, Number(row.enrolled_count) || 0);
  const termMode = Number(split && split.term_mode) === 1 || Number(row.term_operating_mode) === 1;
  const bookingHold = termMode && split && split.booking_hold != null
    ? Math.max(0, Number(split.booking_hold) || 0)
    : (ownBooked + platformBooked);
  const occupied = (termMode
    ? bookingHold
    : Math.max(enrolled, ownBooked + platformBooked)) + termEnrolled + makeupHeld;
  const platformSeats = Math.max(0, occupied - ownBooked - termEnrolled - makeupHeld);
  const ownSeats = reserved + ownBooked + termEnrolled + makeupHeld;
  const remaining = cap - reserved - occupied;
  const listing = Number(row.platform_listing) === 1;
  const classOpen = Number(classBookingOpen) === 1;
  const schedFlag = row.schedule_booking_open;
  const scheduleIsOpen = schedFlag == null ? classOpen : Number(schedFlag) === 1;
  const legacyPublic = scheduleIsOpen && !listing && classOpen;
  const cancelled = String(row.status || "") === "cancelled";
  return {
    capacity: cap,
    own_seats: ownSeats,
    own_reserved: reserved,
    own_booked: ownBooked,
    platform_seats: platformSeats,
    remaining_seats: remaining,
    platform_listing: listing ? 1 : 0,
    legacy_public: legacyPublic ? 1 : 0,
    can_publish_leftover: !cancelled && !legacyPublic && !listing && remaining > 0 ? 1 : 0,
    class_booking_open: classOpen ? 1 : 0,
  };
}

function decorateRows(db, rows) {
  ensureSeatSchema(db);
  const list = rows || [];
  if (!list.length) return list;
  const ids = list.map((r) => String(r.id)).filter(Boolean);
  if (!ids.length) return list;
  const ph = ids.map(() => "?").join(",");
  let info = [];
  try {
    info = db.prepare(
      `SELECT s.id, s.class_id, s.own_reserved, s.platform_listing, s.booking_open AS schedule_booking_open,
              s.session_content, s.enrolled_count, s.max_participants, s.status,
              c.booking_open AS class_booking_open, c.total_sessions, c.description,
              COALESCE(c.term_operating_mode,0) AS term_operating_mode
         FROM class_schedules s JOIN classes c ON c.id = s.class_id
        WHERE s.id IN (${ph})`,
    ).all(...ids);
  } catch (e) {
    return list;
  }
  const byId = new Map(info.map((r) => [String(r.id), r]));
  const synced = new Set();
  for (const meta of info) {
    if (Number(meta.term_operating_mode) === 1 && !synced.has(meta.class_id)) {
      syncTermBookings(db, meta.class_id);
      synced.add(meta.class_id);
    }
  }
  const splits = loadSplits(db, ids);
  return list.map((r) => {
    const meta = byId.get(String(r.id));
    if (!meta) return r;
    const split = Object.assign({ own_booked: 0, platform_booked: 0 }, splits.get(String(r.id)) || {});
    split.term_enrolled = termCountOf(db, meta.class_id);
    split.term_mode = Number(meta.term_operating_mode) === 1 ? 1 : 0;
    if (split.term_mode) {
      split.booking_hold = bookingHoldForSchedule(db, meta.id, meta.class_id, meta.enrolled_count);
    }
    try { split.makeup_held = require("./coach-makeup").makeupHoldCount(db, meta.id); } catch (e) { split.makeup_held = 0; }
    const view = seatView(
      {
        max_participants: meta.max_participants != null ? meta.max_participants : r.max_participants,
        own_reserved: meta.own_reserved,
        platform_listing: meta.platform_listing,
        enrolled_count: meta.enrolled_count != null ? meta.enrolled_count : r.enrolled_count,
        status: meta.status || r.status,
        schedule_booking_open: meta.schedule_booking_open,
        term_operating_mode: meta.term_operating_mode,
      },
      split,
      meta.class_booking_open,
    );
    return Object.assign({}, r, view, {
      session_content: meta.session_content || "",
      total_sessions: Math.max(1, Number(meta.total_sessions) || 1),
      description: meta.description || "",
    });
  });
}

function loadOwned(db, scheduleId, userId) {
  ensureSeatSchema(db);
  const row = db.prepare(
    `SELECT s.*, c.coach_id AS class_coach_id, c.booking_open AS class_booking_open,
            c.title AS class_title, c.max_participants AS class_max
       FROM class_schedules s JOIN classes c ON c.id = s.class_id
      WHERE s.id = ?`,
  ).get(scheduleId);
  if (!row) return { status: 404, error: "時段不存在" };
  if (row.class_coach_id !== userId) {
    let role = "";
    try {
      const me = db.prepare("SELECT role FROM users WHERE id=?").get(userId);
      role = me && me.role;
    } catch (e) {}
    if (!require("./class-access").isClassAdmin(role)) {
      return { status: 403, error: "你無權限操作此班" };
    }
  }
  return { row };
}

function occupiedOf(db, row) {
  syncTermBookings(db, row.class_id);
  const split = loadSplits(db, [row.id]).get(String(row.id)) || { own_booked: 0, platform_booked: 0 };
  const enrolled = Number(row.enrolled_count) || 0;
  const cap = Number(row.max_participants) || Number(row.class_max) || 0;
  const termEnrolled = termCountOf(db, row.class_id);
  const termMode = classUsesTermMode(db, row.class_id);
  const bookingHold = termMode
    ? bookingHoldForSchedule(db, row.id, row.class_id, enrolled)
    : Math.max(enrolled, split.own_booked + split.platform_booked);
  return {
    split,
    cap,
    occupied: bookingHold + termEnrolled,
    ownBooked: split.own_booked,
    platformBooked: split.platform_booked,
    termEnrolled,
    termMode,
  };
}

function viewPayload(db, row) {
  const occ = occupiedOf(db, row);
  const fresh = db.prepare(
    `SELECT s.own_reserved, s.platform_listing, s.booking_open AS schedule_booking_open, s.enrolled_count,
            s.max_participants, s.status, c.booking_open AS class_booking_open
       FROM class_schedules s JOIN classes c ON c.id = s.class_id WHERE s.id = ?`,
  ).get(row.id);
  const view = seatView(
    {
      max_participants: fresh.max_participants,
      own_reserved: fresh.own_reserved,
      platform_listing: fresh.platform_listing,
      enrolled_count: fresh.enrolled_count,
      status: fresh.status,
      schedule_booking_open: fresh.schedule_booking_open,
    },
    { own_booked: occ.ownBooked, platform_booked: occ.platformBooked, term_enrolled: occ.termEnrolled },
    fresh.class_booking_open,
  );
  return Object.assign({ success: true }, view, { schedule_id: row.id, class_id: row.class_id });
}

function setOwnReserved(db, scheduleId, userId, count) {
  const owned = loadOwned(db, scheduleId, userId);
  if (owned.error) return owned;
  const n = Number(count);
  if (!Number.isInteger(n) || n < 0 || n > 500) {
    return { status: 400, error: "佔位人數要係 0 或以上的整數" };
  }
  const { occupied, cap } = occupiedOf(db, owned.row);
  if (cap > 0 && n + occupied > cap) {
    return {
      status: 409,
      error: "自有學生同平台學生唔可以佔同一個位",
      code: "SEATS_TAKEN",
      remaining_seats: Math.max(0, cap - occupied),
    };
  }
  db.prepare("UPDATE class_schedules SET own_reserved = ? WHERE id = ?").run(n, owned.row.id);
  try {
    audit({
      actionType: "coach.own_seats_set",
      entityType: "class_schedule",
      entityId: owned.row.id,
      userId,
      newValues: { own_reserved: n, occupied, capacity: cap },
      description: "教練更新自有學生佔位",
    });
  } catch (e) {}
  return { status: 200, body: viewPayload(db, owned.row) };
}

function publishLeftover(db, scheduleId, userId) {
  const owned = loadOwned(db, scheduleId, userId);
  if (owned.error) return owned;
  const row = owned.row;
  if (String(row.status || "") === "cancelled") {
    return { status: 400, error: "班次已取消" };
  }
  const listing = Number(row.platform_listing) === 1;
  const classOpen = Number(row.class_booking_open) === 1;
  const scheduleIsOpen = row.booking_open == null ? classOpen : Number(row.booking_open) === 1;
  if (!listing && scheduleIsOpen && classOpen) {
    return {
      status: 200,
      body: {
        success: true,
        already_public: true,
        message: "呢班已經喺平台公開，維持現況",
        schedule_id: row.id,
      },
    };
  }
  const reserved = Math.max(0, Number(row.own_reserved) || 0);
  const { occupied, cap } = occupiedOf(db, row);
  const remaining = cap - reserved - occupied;
  if (listing) {
    return {
      status: 200,
      body: Object.assign(viewPayload(db, row), {
        already_published: true,
        message: "剩餘席位已經喺平台",
      }),
    };
  }
  if (!(remaining > 0)) {
    return {
      status: 409,
      error: "沒有剩餘席位，班次保持內部",
      code: "FULL",
      remaining_seats: remaining,
    };
  }
  db.prepare(
    "UPDATE class_schedules SET platform_listing = 1, booking_open = 1 WHERE id = ?",
  ).run(row.id);
  try {
    audit({
      actionType: "coach.leftover_published",
      entityType: "class_schedule",
      entityId: row.id,
      userId,
      newValues: { released_seats: remaining, capacity: cap, own_reserved: reserved, occupied },
      description: "教練放出剩餘席位到平台",
    });
  } catch (e) {}
  return {
    status: 200,
    body: Object.assign(viewPayload(db, row), {
      released_seats: remaining,
      message: `已放出剩餘 ${remaining} 個席位`,
    }),
  };
}

function presentPublic(db, schedule, cls) {
  ensureSeatSchema(db);
  if (!schedule) return schedule;
  const classId = schedule.class_id || (cls && cls.id);
  syncTermBookings(db, classId);
  const listing = Number(schedule.platform_listing) === 1;
  const reserved = Math.max(0, Number(schedule.own_reserved) || 0);
  if (!listing && !reserved) return schedule;
  const split = loadSplits(db, [schedule.id]).get(String(schedule.id)) || { own_booked: 0, platform_booked: 0 };
  const cap = Number(schedule.max_participants) || Number(cls && cls.max_participants) || 0;
  const enrolled = Number(schedule.enrolled_count) || 0;
  const termEnrolled = termCountOf(db, classId);
  const termMode = classUsesTermMode(db, classId);
  if (!listing) {
    return Object.assign({}, schedule, { max_participants: Math.max(0, cap - reserved - termEnrolled) });
  }
  const occupied = (termMode
    ? (split.own_booked + split.platform_booked)
    : Math.max(enrolled, split.own_booked + split.platform_booked)) + termEnrolled;
  return Object.assign({}, schedule, {
    max_participants: Math.max(0, cap - reserved - split.own_booked - termEnrolled),
    enrolled_count: Math.max(0, occupied - split.own_booked - termEnrolled),
  });
}

function exploreSeatSql(db) {
  ensureSeatSchema(db);
  try { require("./coach-affiliate").ensureSchema(db); } catch (e) {}
  const gs = groupExpr(db);
  const coachExpr = "COALESCE(s.coach_override_id, s.coach_id, c.coach_id)";
  const linkedSql = rosterLinkedUserSql("c.id");
  const seatSql = `CASE
                    WHEN COALESCE(c.term_operating_mode,0) = 1
                     AND b.user_id IN (${linkedSql})
                    THEN MAX(${gs} - 1, 0)
                    ELSE ${gs}
                  END`;
  try {
    const modeRows = db.prepare("SELECT id FROM classes WHERE COALESCE(term_operating_mode,0)=1").all();
    for (const row of modeRows) syncTermBookings(db, row.id);
  } catch (e) {}
  const ownSql =
    `(SELECT COALESCE(SUM(${seatSql}),0) FROM bookings b
       LEFT JOIN student_coach_affiliations f ON f.student_user_id = b.user_id AND f.status = 'active'
      WHERE b.schedule_id = s.id AND b.status IN ${BOOKED}
        AND f.origin_coach_id = ${coachExpr})`;
  const platSql =
    `(SELECT COALESCE(SUM(${seatSql}),0) FROM bookings b
       LEFT JOIN student_coach_affiliations f ON f.student_user_id = b.user_id AND f.status = 'active'
      WHERE b.schedule_id = s.id AND b.status IN ${BOOKED}
        AND COALESCE(f.origin_coach_id,'') <> ${coachExpr})`;
  const rawCap = "COALESCE(s.max_participants, c.max_participants, 20)";
  const hold = "COALESCE(s.own_reserved,0)";
  let termSql = "0";
  try {
    require("./coach-term").ensureSchema(db);
    termSql = "(SELECT COUNT(*) FROM coach_term_enrollments e WHERE e.class_id = c.id)";
  } catch (e) {}
  const capacitySql =
    `CASE WHEN COALESCE(s.platform_listing,0) = 1 THEN MAX(0, ${rawCap} - ${hold} - ${ownSql} - ${termSql}) ELSE (${rawCap} - ${hold} - ${termSql}) END`;
  const enrolledSql =
    `CASE WHEN COALESCE(s.platform_listing,0) = 1 THEN ${platSql} ELSE COALESCE(s.enrolled_count,0) END`;
  return { capacitySql, enrolledSql, ownSql, hold };
}

/** 預約原子加位：已佔位的自有席位唔可以再賣一次。own_reserved 預設 0，舊班行為不變。 */
function enrollCapSql() {
  return `enrolled_count + ? <= max_participants - COALESCE(own_reserved,0) - ${termHoldSql()}`;
}

/** 已佔席位：未入名冊的自有佔位 + 有效預約（含待付款、缺席）。 */
function occupiedSeats(db, scheduleId) {
  ensureSeatSchema(db);
  let reserved = 0;
  let classId = "";
  try {
    const row = db.prepare("SELECT class_id, COALESCE(own_reserved,0) AS n FROM class_schedules WHERE id=?").get(scheduleId);
    reserved = row ? Number(row.n) || 0 : 0;
    classId = row ? row.class_id : "";
  } catch (e) {}
  if (classId) syncTermBookings(db, classId);
  let booked = 0;
  if (classId && classUsesTermMode(db, classId)) {
    let enrolledCount = 0;
    try {
      const er = db.prepare("SELECT COALESCE(enrolled_count,0) AS n FROM class_schedules WHERE id=?").get(scheduleId);
      enrolledCount = er ? Number(er.n) || 0 : 0;
    } catch (e) {}
    booked = bookingHoldForSchedule(db, scheduleId, classId, enrolledCount);
  } else {
    try {
      booked = Number(
        db.prepare(
          `SELECT COALESCE(SUM(COALESCE(group_size,1)),0) AS c
             FROM bookings WHERE schedule_id=? AND status IN ('confirmed','attended','pending_payment','no_show')`,
        ).get(scheduleId).c,
      ) || 0;
    } catch (e) {
      try {
        booked = Number(
          db.prepare(
            `SELECT COUNT(*) AS c FROM bookings
              WHERE schedule_id=? AND status IN ('confirmed','attended','pending_payment','no_show')`,
          ).get(scheduleId).c,
        ) || 0;
      } catch (e2) {
        booked = 0;
      }
    }
  }
  let termEnrolled = 0;
  try { termEnrolled = require("./coach-term").termCountForSchedule(db, scheduleId); } catch (e) {}
  let makeupHeld = 0;
  try { makeupHeld = require("./coach-makeup").makeupHoldCount(db, scheduleId); } catch (e) {}
  return reserved + booked + termEnrolled + makeupHeld;
}

module.exports = {
  ensureSeatSchema,
  decorateRows,
  setOwnReserved,
  publishLeftover,
  presentPublic,
  exploreSeatSql,
  enrollCapSql,
  occupiedSeats,
  seatView,
};

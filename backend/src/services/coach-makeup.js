/**
 * 期班請假同跨班補課。
 * 學生自己請假、用補課資格預約同組其他班；教練可為未連結登入的名冊學生代記。
 * 補課訪客唔會變成目標班的付費名冊，亦唔會扣堂、收費、退款或改錢包。
 */
const crypto = require("crypto");
const access = require("./class-access");

const ENTITLEMENTS = new Set(["unused", "booked", "attended", "expired"]);
const VISITOR_STATUSES = new Set(["present", "leave", "absent", "unmarked"]);
const READY = new WeakSet();

function ensureSchema(db) {
  if (!db) return;
  if (READY.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_makeup_groups (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      name TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_makeup_groups_coach ON coach_makeup_groups(coach_id);

    CREATE TABLE IF NOT EXISTS coach_makeup_group_classes (
      group_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (group_id, class_id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_makeup_group_class ON coach_makeup_group_classes(class_id);
    CREATE INDEX IF NOT EXISTS idx_makeup_group_coach ON coach_makeup_group_classes(coach_id, group_id);

    CREATE TABLE IF NOT EXISTS coach_term_leave_makeups (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      original_class_id TEXT NOT NULL,
      original_schedule_id TEXT NOT NULL,
      original_enrollment_id TEXT NOT NULL,
      original_class_title TEXT,
      original_start_time TEXT,
      original_price_hkd REAL NOT NULL DEFAULT 0,
      leave_recorded_at TEXT NOT NULL,
      leave_timely INTEGER NOT NULL DEFAULT 0,
      entitlement_status TEXT,
      makeup_class_id TEXT,
      makeup_schedule_id TEXT,
      makeup_class_title TEXT,
      makeup_start_time TEXT,
      makeup_price_hkd REAL,
      same_group INTEGER,
      exception_reason TEXT,
      price_diff_hkd REAL,
      price_decision TEXT,
      makeup_attendance TEXT NOT NULL DEFAULT 'unmarked',
      booked_at TEXT,
      attended_at TEXT,
      recorded_by TEXT,
      source TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(original_enrollment_id, original_schedule_id)
    );
    CREATE INDEX IF NOT EXISTS idx_leave_makeup_student ON coach_term_leave_makeups(student_id, original_class_id);
    CREATE INDEX IF NOT EXISTS idx_leave_makeup_target ON coach_term_leave_makeups(makeup_schedule_id, entitlement_status);
    CREATE INDEX IF NOT EXISTS idx_leave_makeup_coach ON coach_term_leave_makeups(coach_id, original_class_id);
  `);
  READY.add(db);
}

function hktDate(iso) {
  return require("./coach-term").hktDate(iso);
}

function hktMonth(iso) {
  return String(hktDate(iso) || "").slice(0, 7);
}

function parseStartMs(iso) {
  const raw = String(iso || "");
  const t = Date.parse(raw);
  if (Number.isFinite(t)) return t;
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return Date.parse(raw.slice(0, 10) + "T00:00:00+08:00");
  return NaN;
}

function calendarDaysBefore(sessionStart, nowMs) {
  const sessionDay = hktDate(sessionStart);
  const today = hktDate(new Date(nowMs).toISOString());
  if (!sessionDay || !today) return -1;
  const a = Date.parse(today + "T00:00:00+08:00");
  const b = Date.parse(sessionDay + "T00:00:00+08:00");
  if (!Number.isFinite(a) || !Number.isFinite(b)) return -1;
  return Math.round((b - a) / 86400000);
}

function leaveIsTimely(sessionStart, nowMs) {
  return calendarDaysBefore(sessionStart, nowMs == null ? Date.now() : nowMs) >= 3;
}

function priceOf(cls) {
  return Math.max(0, Number(cls && cls.price_hkd) || 0);
}

function moneyDiff(fromPrice, toPrice) {
  return Math.round((Number(toPrice || 0) - Number(fromPrice || 0)) * 100) / 100;
}

function priceDecisionOf(fromPrice, toPrice) {
  const diff = moneyDiff(fromPrice, toPrice);
  if (diff > 0) return "higher_coach_decision_no_auto_charge";
  if (diff < 0) return "lower_no_auto_refund";
  return null;
}

function actorId(actor) {
  if (!actor) return "";
  if (typeof actor === "string") return actor;
  return String(actor.id || "");
}

function loadUser(db, actor) {
  const id = actorId(actor);
  if (!id) return null;
  try {
    return db.prepare("SELECT id, name, phone, role, is_coach FROM users WHERE id=?").get(id) || null;
  } catch (e) {
    return { id, role: actor && actor.role };
  }
}

function normPhone(v) {
  try { return require("./coach-students").normPhone(v); } catch (e) {
    const d = String(v || "").replace(/\D/g, "");
    return d.replace(/^852/, "").replace(/^0/, "").slice(-8);
  }
}

function linkedRosterIds(db, actor) {
  ensureSchema(db);
  const user = loadUser(db, actor);
  if (!user) return [];
  const phone = normPhone(user.phone);
  const rows = db.prepare(
    `SELECT id, phone, matched_user_id, claimed_by_user_id
       FROM student_onboarding_invites
      WHERE archived_at IS NULL`,
  ).all();
  const ids = [];
  for (const row of rows) {
    if (row.matched_user_id && String(row.matched_user_id) === String(user.id)) {
      ids.push(row.id);
      continue;
    }
    if (row.claimed_by_user_id && String(row.claimed_by_user_id) === String(user.id)) {
      ids.push(row.id);
      continue;
    }
    const invitePhone = normPhone(row.phone);
    if (phone && invitePhone && phone === invitePhone) ids.push(row.id);
  }
  return ids;
}

function studentOwnsEnrollment(db, actor, enrollmentId) {
  const enroll = db.prepare("SELECT * FROM coach_term_enrollments WHERE id=?").get(enrollmentId);
  if (!enroll) return null;
  const ids = linkedRosterIds(db, actor);
  if (!ids.includes(enroll.student_id)) return null;
  return enroll;
}

function groupIdForClass(db, classId) {
  const row = db.prepare("SELECT group_id FROM coach_makeup_group_classes WHERE class_id=?").get(classId);
  return row ? row.group_id : null;
}

function classesShareGroup(db, classA, classB) {
  const a = groupIdForClass(db, classA);
  const b = groupIdForClass(db, classB);
  return !!(a && b && a === b);
}

function makeupHoldCount(db, scheduleId) {
  try {
    ensureSchema(db);
    const row = db.prepare(
      `SELECT COUNT(*) n FROM coach_term_leave_makeups
        WHERE makeup_schedule_id=? AND entitlement_status IN ('booked','attended')`,
    ).get(scheduleId);
    return Number(row && row.n) || 0;
  } catch (e) {
    return 0;
  }
}

function remainingSeats(db, scheduleId) {
  try {
    const seats = require("./class-seats");
    seats.ensureSeatSchema(db);
    const capRow = db.prepare(
      `SELECT COALESCE(s.max_participants, c.max_participants, 0) AS cap
         FROM class_schedules s JOIN classes c ON c.id = s.class_id
        WHERE s.id=?`,
    ).get(scheduleId);
    const cap = Number(capRow && capRow.cap) || 0;
    if (cap <= 0) return 0;
    const occupied = seats.occupiedSeats(db, scheduleId);
    return cap - occupied;
  } catch (e) {
    return 0;
  }
}

function expireStale(db, coachId) {
  ensureSchema(db);
  const now = Date.now();
  const rows = db.prepare(
    `SELECT id, original_class_id, entitlement_status
       FROM coach_term_leave_makeups
      WHERE entitlement_status='unused'` + (coachId ? " AND coach_id=?" : ""),
  ).all(...(coachId ? [coachId] : []));
  for (const row of rows) {
    const sessions = db.prepare(
      "SELECT start_time, end_time, status FROM class_schedules WHERE class_id=? AND COALESCE(status,'') <> 'cancelled'",
    ).all(row.original_class_id);
    if (!sessions.length) continue;
    const stillOpen = sessions.some((s) => !access.sessionIsPast(s, now));
    if (!stillOpen) {
      db.prepare(
        "UPDATE coach_term_leave_makeups SET entitlement_status='expired', updated_at=datetime('now') WHERE id=? AND entitlement_status='unused'",
      ).run(row.id);
    }
  }
}

function quotaUsed(db, studentId, classId, sessionStart) {
  const month = hktMonth(sessionStart);
  const rows = db.prepare(
    `SELECT original_start_time, entitlement_status
       FROM coach_term_leave_makeups
      WHERE student_id=? AND original_class_id=?
        AND entitlement_status IN ('unused','booked','attended','expired')`,
  ).all(studentId, classId);
  return rows.some((r) => hktMonth(r.original_start_time) === month);
}

function classTitle(db, classId) {
  const row = db.prepare("SELECT title, class_no, price_hkd FROM classes WHERE id=?").get(classId);
  return row || { title: "", class_no: "", price_hkd: 0 };
}

function recordView(db, row) {
  if (!row) return null;
  const student = db.prepare("SELECT student_name, student_no FROM student_onboarding_invites WHERE id=?").get(row.student_id);
  const original = classTitle(db, row.original_class_id);
  const makeup = row.makeup_class_id ? classTitle(db, row.makeup_class_id) : null;
  return {
    id: row.id,
    student_id: row.student_id,
    student_name: student ? student.student_name : "",
    student_no: student ? student.student_no || "" : "",
    original_class_id: row.original_class_id,
    original_class_title: row.original_class_title || original.title || "",
    original_class_no: original.class_no || "",
    original_schedule_id: row.original_schedule_id,
    original_enrollment_id: row.original_enrollment_id,
    original_start_time: row.original_start_time,
    original_date: hktDate(row.original_start_time),
    original_price_hkd: Number(row.original_price_hkd) || 0,
    leave: true,
    leave_recorded_at: row.leave_recorded_at,
    leave_timely: Number(row.leave_timely) === 1,
    entitlement_status: row.entitlement_status || null,
    makeup_class_id: row.makeup_class_id || null,
    makeup_class_title: row.makeup_class_title || (makeup && makeup.title) || "",
    makeup_class_no: makeup ? makeup.class_no || "" : "",
    makeup_schedule_id: row.makeup_schedule_id || null,
    makeup_start_time: row.makeup_start_time || null,
    makeup_date: row.makeup_start_time ? hktDate(row.makeup_start_time) : "",
    makeup_price_hkd: row.makeup_price_hkd == null ? null : Number(row.makeup_price_hkd),
    same_group: row.same_group == null ? null : Number(row.same_group) === 1,
    exception_reason: row.exception_reason || "",
    price_diff_hkd: row.price_diff_hkd == null ? null : Number(row.price_diff_hkd),
    price_decision: row.price_decision || null,
    makeup_attendance: row.makeup_attendance || "unmarked",
    booked_at: row.booked_at || null,
    source: row.source || "",
  };
}

function visitorsForSchedule(db, classId, scheduleId) {
  ensureSchema(db);
  expireStale(db);
  const rows = db.prepare(
    `SELECT * FROM coach_term_leave_makeups
      WHERE makeup_class_id=? AND makeup_schedule_id=?
        AND entitlement_status IN ('booked','attended')
      ORDER BY booked_at ASC, created_at ASC`,
  ).all(classId, scheduleId);
  return rows.map((row) => {
    const view = recordView(db, row);
    return {
      id: row.id,
      student_id: row.student_id,
      name: view.student_name,
      student_no: view.student_no,
      label: "補課",
      original_class_id: view.original_class_id,
      original_class_title: view.original_class_title,
      original_class_no: view.original_class_no,
      original_date: view.original_date,
      original_start_time: view.original_start_time,
      original_price_hkd: view.original_price_hkd,
      makeup_price_hkd: view.makeup_price_hkd,
      same_group: view.same_group,
      exception_reason: view.exception_reason,
      entitlement_status: view.entitlement_status,
      attendance: view.makeup_attendance,
    };
  });
}

function markOriginalLeave(db, enroll, sched) {
  const term = require("./coach-term");
  const date = term.hktDate(sched.start_time);
  const existing = db.prepare(
    "SELECT * FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
  ).get(sched.id, enroll.id);
  if (existing) {
    if (existing.status === "present") {
      return { error: "此堂已記出席，未能改為請假", status: 409 };
    }
    db.prepare(
      `UPDATE coach_term_attendance
          SET status='leave', deducted=0, overage=0, attended_on=?, updated_at=datetime('now')
        WHERE id=?`,
    ).run(date, existing.id);
  } else {
    db.prepare(
      `INSERT INTO coach_term_attendance
         (id, coach_id, class_id, schedule_id, enrollment_id, student_id, status, deducted, overage, attended_on)
       VALUES (?,?,?,?,?,?, 'leave', 0, 0, ?)`,
    ).run(
      "tat_" + crypto.randomBytes(8).toString("hex"),
      enroll.coach_id,
      enroll.class_id,
      sched.id,
      enroll.id,
      enroll.student_id,
      date,
    );
  }
  if (typeof term.recountEnrollment === "function") term.recountEnrollment(db, enroll.id);
  try {
    db.prepare(
      "UPDATE coach_term_attendance SET deducted=0, overage=0 WHERE enrollment_id=? AND status<>'present'",
    ).run(enroll.id);
  } catch (e) {}
  return { ok: true };
}

function upsertLeaveRecord(db, enroll, sched, cls, { source, recordedBy, nowMs }) {
  ensureSchema(db);
  const now = nowMs == null ? Date.now() : nowMs;
  const existing = db.prepare(
    "SELECT * FROM coach_term_leave_makeups WHERE original_enrollment_id=? AND original_schedule_id=?",
  ).get(enroll.id, sched.id);
  if (existing) return existing;

  const timely = leaveIsTimely(sched.start_time, now);
  const used = quotaUsed(db, enroll.student_id, enroll.class_id, sched.start_time);
  const entitlement = timely && !used ? "unused" : null;
  const id = "tlm_" + crypto.randomBytes(8).toString("hex");
  db.prepare(
    `INSERT INTO coach_term_leave_makeups
       (id, coach_id, student_id, original_class_id, original_schedule_id, original_enrollment_id,
        original_class_title, original_start_time, original_price_hkd, leave_recorded_at, leave_timely,
        entitlement_status, recorded_by, source)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    id,
    enroll.coach_id,
    enroll.student_id,
    enroll.class_id,
    sched.id,
    enroll.id,
    cls.title || "",
    sched.start_time,
    priceOf(cls),
    new Date(now).toISOString(),
    timely ? 1 : 0,
    entitlement,
    recordedBy || "",
    source || "coach",
  );
  return db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(id);
}

function onAttendanceChanged(db, enroll, sched, nextStatus, prevStatus) {
  try {
    ensureSchema(db);
    if (nextStatus === "leave") {
      const cls = db.prepare("SELECT * FROM classes WHERE id=?").get(enroll.class_id);
      upsertLeaveRecord(db, enroll, sched, cls || {}, { source: "coach", recordedBy: enroll.coach_id });
      return;
    }
    if (prevStatus === "leave" && nextStatus !== "leave") {
      const row = db.prepare(
        "SELECT * FROM coach_term_leave_makeups WHERE original_enrollment_id=? AND original_schedule_id=?",
      ).get(enroll.id, sched.id);
      if (!row) return;
      if (row.entitlement_status === "booked" || row.entitlement_status === "attended") return;
      db.prepare("DELETE FROM coach_term_leave_makeups WHERE id=?").run(row.id);
    }
  } catch (e) {
    console.error("[makeup] attendance hook:", e.message);
  }
}

function ownCoachClass(db, classId, actor) {
  return require("./coach-term").ownClass(db, classId, actor, { edit: true });
}

function listGroups(db, actor) {
  ensureSchema(db);
  const who = access.resolveActor(db, actor);
  const coachId = who.id;
  const groups = db.prepare(
    "SELECT * FROM coach_makeup_groups WHERE coach_id=? ORDER BY created_at ASC",
  ).all(coachId);
  const classes = db.prepare(
    "SELECT id, title, class_no, price_hkd FROM classes WHERE coach_id=? ORDER BY created_at ASC",
  ).all(coachId);
  return {
    status: 200,
    body: {
      success: true,
      groups: groups.map((g) => {
        const bound = db.prepare(
          `SELECT c.id, c.title, c.class_no, c.price_hkd
             FROM coach_makeup_group_classes gc
             JOIN classes c ON c.id = gc.class_id
            WHERE gc.group_id=?
            ORDER BY c.created_at ASC`,
        ).all(g.id);
        return {
          id: g.id,
          name: g.name,
          classes: bound.map((c) => ({
            id: c.id,
            title: c.title,
            class_no: c.class_no || "",
            price_per_session: priceOf(c),
          })),
        };
      }),
      classes: classes.map((c) => ({
        id: c.id,
        title: c.title,
        class_no: c.class_no || "",
        price_per_session: priceOf(c),
        group_id: groupIdForClass(db, c.id),
      })),
    },
  };
}

function createGroup(db, actor, body) {
  ensureSchema(db);
  const who = access.resolveActor(db, actor);
  const name = String((body && body.name) || "").trim().slice(0, 60);
  if (!name) return { status: 400, error: "請填寫補課組別名稱" };
  const id = "mkg_" + crypto.randomBytes(8).toString("hex");
  db.prepare("INSERT INTO coach_makeup_groups (id, coach_id, name) VALUES (?,?,?)").run(id, who.id, name);
  return { status: 201, body: Object.assign({ success: true, group_id: id }, listGroups(db, actor).body) };
}

function bindClass(db, actor, groupId, classId) {
  ensureSchema(db);
  const who = access.resolveActor(db, actor);
  const group = db.prepare("SELECT * FROM coach_makeup_groups WHERE id=? AND coach_id=?").get(groupId, who.id);
  if (!group) return { status: 404, error: "補課組別不存在" };
  const owned = ownCoachClass(db, classId, actor);
  if (owned.error) return owned;
  if (String(owned.ownerCoachId) !== String(who.id) && !access.isClassAdmin(who.role)) {
    return { status: 403, error: "只可以綁定自己的班" };
  }
  const cls = db.prepare("SELECT id, coach_id FROM classes WHERE id=?").get(classId);
  if (!cls || String(cls.coach_id) !== String(group.coach_id)) {
    return { status: 400, error: "只可以綁定同一教練的班" };
  }
  const existing = db.prepare("SELECT group_id FROM coach_makeup_group_classes WHERE class_id=?").get(classId);
  if (existing && existing.group_id !== groupId) {
    db.prepare("DELETE FROM coach_makeup_group_classes WHERE class_id=?").run(classId);
  }
  db.prepare(
    "INSERT OR IGNORE INTO coach_makeup_group_classes (group_id, class_id, coach_id) VALUES (?,?,?)",
  ).run(groupId, classId, group.coach_id);
  return { status: 200, body: Object.assign({ success: true }, listGroups(db, actor).body) };
}

function unbindClass(db, actor, groupId, classId) {
  ensureSchema(db);
  const who = access.resolveActor(db, actor);
  const group = db.prepare("SELECT * FROM coach_makeup_groups WHERE id=? AND coach_id=?").get(groupId, who.id);
  if (!group) return { status: 404, error: "補課組別不存在" };
  db.prepare("DELETE FROM coach_makeup_group_classes WHERE group_id=? AND class_id=? AND coach_id=?").run(groupId, classId, who.id);
  return { status: 200, body: Object.assign({ success: true }, listGroups(db, actor).body) };
}

function studentBoard(db, actor) {
  ensureSchema(db);
  expireStale(db);
  try {
    const link = require("./term-booking-link");
    link.ensureSchema(db);
    const modeRows = db.prepare("SELECT id FROM classes WHERE COALESCE(term_operating_mode,0)=1").all();
    for (const row of modeRows) link.safeSyncClass(db, row.id);
  } catch (e) {}
  const ids = linkedRosterIds(db, actor);
  if (!ids.length) {
    return { status: 200, body: { success: true, linked: false, enrollments: [], records: [] } };
  }
  const ph = ids.map(() => "?").join(",");
  const enrolls = db.prepare(
    `SELECT e.*, c.title, c.class_no, c.price_hkd, i.student_name
       FROM coach_term_enrollments e
       JOIN classes c ON c.id = e.class_id
       JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.student_id IN (${ph})
      ORDER BY c.title ASC`,
  ).all(...ids);
  const now = Date.now();
  const enrollments = enrolls.map((e) => {
    const sessions = db.prepare(
      "SELECT id, start_time, end_time, status FROM class_schedules WHERE class_id=? ORDER BY start_time",
    ).all(e.class_id);
    return {
      enrollment_id: e.id,
      class_id: e.class_id,
      class_title: e.title,
      class_no: e.class_no || "",
      student_id: e.student_id,
      student_name: e.student_name,
      price_per_session: priceOf(e),
      group_id: groupIdForClass(db, e.class_id),
      sessions: sessions.filter((s) => String(s.status || "") !== "cancelled").map((s) => {
        const att = db.prepare(
          "SELECT status FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?",
        ).get(e.id, s.id);
        const rec = db.prepare(
          "SELECT id, entitlement_status, leave_timely FROM coach_term_leave_makeups WHERE original_enrollment_id=? AND original_schedule_id=?",
        ).get(e.id, s.id);
        const started = parseStartMs(s.start_time) <= now;
        return {
          schedule_id: s.id,
          start_time: s.start_time,
          end_time: s.end_time,
          date: hktDate(s.start_time),
          past: access.sessionIsPast(s, now),
          started,
          attendance: (att && att.status) || "unmarked",
          can_leave: !started && (!att || att.status !== "present") && !rec,
          leave_timely_now: leaveIsTimely(s.start_time, now),
          leave_id: rec ? rec.id : null,
        };
      }),
    };
  });
  const records = db.prepare(
    `SELECT * FROM coach_term_leave_makeups WHERE student_id IN (${ph}) ORDER BY original_start_time DESC`,
  ).all(...ids).map((r) => recordView(db, r));
  return { status: 200, body: { success: true, linked: true, enrollments, records } };
}

function submitLeave(db, actor, body, opts = {}) {
  ensureSchema(db);
  const enrollmentId = String((body && (body.enrollment_id || body.enrollmentId)) || "");
  const scheduleId = String((body && (body.schedule_id || body.scheduleId)) || "");
  if (!enrollmentId || !scheduleId) return { status: 400, error: "請選擇要請假的課堂" };

  let enroll;
  let source = "student";
  if (opts.asCoach) {
    const found = require("./coach-term").ownEnrollment(db, enrollmentId, actor, { edit: true });
    if (found.error) return found;
    enroll = found.row;
    source = "coach";
  } else {
    enroll = studentOwnsEnrollment(db, actor, enrollmentId);
    if (!enroll) return { status: 403, error: "未能確認你是此班名冊學生" };
  }

  const sched = db.prepare("SELECT * FROM class_schedules WHERE id=? AND class_id=?").get(scheduleId, enroll.class_id);
  if (!sched) return { status: 404, error: "時段不存在" };
  if (String(sched.status || "") === "cancelled") return { status: 400, error: "此時段已取消" };
  if (!opts.asCoach && parseStartMs(sched.start_time) <= Date.now()) {
    return { status: 400, error: "此時段已開始，未能自行請假" };
  }

  const cls = db.prepare("SELECT * FROM classes WHERE id=?").get(enroll.class_id);
  const marked = markOriginalLeave(db, enroll, sched);
  if (marked.error) return marked;
  const row = upsertLeaveRecord(db, enroll, sched, cls || {}, {
    source,
    recordedBy: actorId(actor),
    nowMs: opts.nowMs,
  });
  const view = recordView(db, row);
  return {
    status: 200,
    body: {
      success: true,
      record: view,
      entitlement_issued: view.entitlement_status === "unused",
      message: view.entitlement_status === "unused"
        ? "已記錄請假，並發出一次補課資格"
        : (view.leave_timely ? "已記錄請假。本期／本月補課資格已用過，今次不另發補課。" : "已記錄請假。距離開課不足三天，今次不發補課資格。"),
    },
  };
}

function eligibleSessions(db, record, { allowCrossGroup }) {
  const now = Date.now();
  const originPrice = Number(record.original_price_hkd) || 0;
  const originGroup = groupIdForClass(db, record.original_class_id);
  const classes = db.prepare("SELECT id, title, class_no, price_hkd, coach_id FROM classes WHERE coach_id=?").all(record.coach_id);
  const out = [];
  for (const cls of classes) {
    if (cls.id === record.original_class_id) continue;
    const sameGroup = !!(originGroup && groupIdForClass(db, cls.id) === originGroup);
    const samePrice = priceOf(cls) === originPrice;
    if (!allowCrossGroup) {
      if (!sameGroup || !samePrice) continue;
    }
    const sessions = db.prepare(
      "SELECT id, start_time, end_time, status FROM class_schedules WHERE class_id=? ORDER BY start_time",
    ).all(cls.id);
    for (const sess of sessions) {
      if (String(sess.status || "") === "cancelled") continue;
      if (parseStartMs(sess.start_time) <= now) continue;
      const remain = remainingSeats(db, sess.id);
      out.push({
        class_id: cls.id,
        class_title: cls.title,
        class_no: cls.class_no || "",
        schedule_id: sess.id,
        start_time: sess.start_time,
        date: hktDate(sess.start_time),
        price_per_session: priceOf(cls),
        remaining_seats: remain,
        same_group: sameGroup,
        same_price: samePrice,
        full: remain <= 0,
        student_eligible: sameGroup && samePrice && remain > 0,
      });
    }
  }
  return out;
}

function makeupOptions(db, actor, leaveId, opts = {}) {
  ensureSchema(db);
  expireStale(db);
  const row = db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(leaveId);
  if (!row) return { status: 404, error: "請假紀錄不存在" };
  if (opts.asCoach) {
    const owned = ownCoachClass(db, row.original_class_id, actor);
    if (owned.error) return owned;
  } else {
    const ids = linkedRosterIds(db, actor);
    if (!ids.includes(row.student_id)) return { status: 403, error: "未能查看此請假紀錄" };
  }
  if (row.entitlement_status !== "unused") {
    return { status: 200, body: { success: true, record: recordView(db, row), sessions: [] } };
  }
  const sessions = eligibleSessions(db, row, { allowCrossGroup: !!opts.asCoach });
  return {
    status: 200,
    body: {
      success: true,
      record: recordView(db, row),
      sessions: opts.asCoach ? sessions : sessions.filter((s) => s.student_eligible || (s.same_group && s.same_price)),
    },
  };
}

function bookMakeup(db, actor, leaveId, body, opts = {}) {
  ensureSchema(db);
  expireStale(db);
  const row = db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(leaveId);
  if (!row) return { status: 404, error: "請假紀錄不存在" };
  if (row.entitlement_status !== "unused") {
    return { status: 409, error: "此補課資格未能使用", code: "NO_ENTITLEMENT" };
  }

  if (opts.asCoach) {
    const owned = ownCoachClass(db, row.original_class_id, actor);
    if (owned.error) return owned;
  } else {
    const ids = linkedRosterIds(db, actor);
    if (!ids.includes(row.student_id)) return { status: 403, error: "未能使用此補課資格" };
  }

  const scheduleId = String((body && (body.schedule_id || body.makeup_schedule_id)) || "");
  if (!scheduleId) return { status: 400, error: "請選擇補課堂次" };
  const sched = db.prepare("SELECT * FROM class_schedules WHERE id=?").get(scheduleId);
  if (!sched) return { status: 404, error: "補課時段不存在" };
  if (String(sched.status || "") === "cancelled") return { status: 400, error: "此時段已取消" };
  if (parseStartMs(sched.start_time) <= Date.now()) return { status: 400, error: "只能預約尚未開始的課堂" };

  const target = db.prepare("SELECT * FROM classes WHERE id=?").get(sched.class_id);
  if (!target) return { status: 404, error: "補課班別不存在" };
  if (String(target.coach_id) !== String(row.coach_id)) return { status: 403, error: "只能補同一教練的班" };
  if (target.id === row.original_class_id) return { status: 400, error: "請選擇另一班的課堂" };

  const sameGroup = classesShareGroup(db, row.original_class_id, target.id);
  const samePrice = priceOf(target) === (Number(row.original_price_hkd) || 0);
  const reason = String((body && (body.exception_reason || body.reason)) || "").trim();
  const needsException = !sameGroup || !samePrice;
  if (needsException) {
    if (!opts.asCoach) {
      return { status: 403, error: "跨組或不同價錢的補課要由教練批准", code: "COACH_EXCEPTION_REQUIRED" };
    }
    if (!reason) return { status: 400, error: "跨組或不同價錢補課必須記錄原因", code: "REASON_REQUIRED" };
  }

  const remain = remainingSeats(db, sched.id);
  if (remain <= 0) return { status: 409, error: "此時段已滿，未能預約補課", code: "SESSION_FULL" };

  const originEnroll = db.prepare("SELECT * FROM coach_term_enrollments WHERE id=?").get(row.original_enrollment_id);
  const usedBefore = originEnroll ? Number(originEnroll.used_sessions || 0) : 0;
  const purchasedBefore = originEnroll ? originEnroll.purchased_sessions : null;
  const amountBefore = originEnroll ? originEnroll.amount_cents : null;
  const targetEnrollCount = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(target.id).n;
  const walletBefore = (() => {
    try {
      const user = loadUser(db, actor);
      if (!user) return null;
      const u = db.prepare("SELECT credits FROM users WHERE id=?").get(user.id);
      return u ? u.credits : null;
    } catch (e) { return null; }
  })();

  const makeupPrice = priceOf(target);
  const diff = moneyDiff(row.original_price_hkd, makeupPrice);
  const decision = priceDecisionOf(row.original_price_hkd, makeupPrice);

  const tx = db.transaction(() => {
    const freshRemain = remainingSeats(db, sched.id);
    if (freshRemain <= 0) {
      const err = new Error("此時段已滿，未能預約補課");
      err.status = 409;
      err.code = "SESSION_FULL";
      throw err;
    }
    db.prepare(
      `UPDATE coach_term_leave_makeups
          SET entitlement_status='booked', makeup_class_id=?, makeup_schedule_id=?, makeup_class_title=?,
              makeup_start_time=?, makeup_price_hkd=?, same_group=?, exception_reason=?, price_diff_hkd=?,
              price_decision=?, makeup_attendance='unmarked', booked_at=?, updated_at=datetime('now')
        WHERE id=? AND entitlement_status='unused'`,
    ).run(
      target.id,
      sched.id,
      target.title || "",
      sched.start_time,
      makeupPrice,
      sameGroup ? 1 : 0,
      needsException ? reason.slice(0, 200) : (reason ? reason.slice(0, 200) : null),
      diff,
      decision,
      new Date().toISOString(),
      row.id,
    );
    const booked = db.prepare("SELECT entitlement_status FROM coach_term_leave_makeups WHERE id=?").get(row.id);
    if (!booked || booked.entitlement_status !== "booked") {
      const err = new Error("補課資格已更新，請再試");
      err.status = 409;
      throw err;
    }
  });
  try {
    tx();
  } catch (e) {
    return { status: e.status || 500, error: e.message, code: e.code };
  }

  const originAfter = db.prepare("SELECT used_sessions, purchased_sessions, amount_cents FROM coach_term_enrollments WHERE id=?").get(row.original_enrollment_id);
  const targetAfter = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(target.id).n;
  const stillPaid = db.prepare(
    "SELECT id FROM coach_term_enrollments WHERE class_id=? AND student_id=?",
  ).get(target.id, row.student_id);
  if (originAfter && Number(originAfter.used_sessions || 0) !== usedBefore) {
    console.error("[makeup] unexpected session deduction");
  }
  if (originAfter && originAfter.purchased_sessions !== purchasedBefore) {
    console.error("[makeup] unexpected purchased change");
  }
  if (originAfter && originAfter.amount_cents !== amountBefore) {
    console.error("[makeup] unexpected payment change");
  }
  if (Number(targetAfter) !== Number(targetEnrollCount) || stillPaid) {
    // visitor must not become a paid enrollment; if they already belonged to the target class that is pre-existing
  }
  if (walletBefore != null) {
    try {
      const u = db.prepare("SELECT credits FROM users WHERE id=?").get(actorId(actor));
      if (u && u.credits !== walletBefore) console.error("[makeup] unexpected wallet change");
    } catch (e) {}
  }

  const fresh = db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(row.id);
  return {
    status: 200,
    body: {
      success: true,
      record: recordView(db, fresh),
      deducted_extra_session: false,
      charged: false,
      refunded: false,
    },
  };
}

function coachRecords(db, actor, classId) {
  ensureSchema(db);
  expireStale(db);
  const owned = require("./coach-term").ownClass(db, classId, actor, { edit: false });
  if (owned.error) return owned;
  const rows = db.prepare(
    `SELECT * FROM coach_term_leave_makeups
      WHERE original_class_id=? OR makeup_class_id=?
      ORDER BY original_start_time DESC`,
  ).all(classId, classId);
  return { status: 200, body: { success: true, records: rows.map((r) => recordView(db, r)) } };
}

function markVisitorAttendance(db, actor, leaveId, body) {
  ensureSchema(db);
  const row = db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(leaveId);
  if (!row) return { status: 404, error: "補課紀錄不存在" };
  if (!row.makeup_class_id) return { status: 400, error: "尚未預約補課" };
  const owned = ownCoachClass(db, row.makeup_class_id, actor);
  if (owned.error) return owned;
  const next = String((body && body.status) || "");
  if (!VISITOR_STATUSES.has(next)) return { status: 400, error: "出席狀態無效" };
  let entitlement = row.entitlement_status;
  let attendedAt = row.attended_at;
  if (next === "present") {
    entitlement = "attended";
    attendedAt = new Date().toISOString();
  } else if (row.entitlement_status === "attended") {
    entitlement = "booked";
    attendedAt = null;
  }
  db.prepare(
    `UPDATE coach_term_leave_makeups
        SET makeup_attendance=?, entitlement_status=?, attended_at=?, updated_at=datetime('now')
      WHERE id=?`,
  ).run(next, entitlement, attendedAt, row.id);
  const fresh = db.prepare("SELECT * FROM coach_term_leave_makeups WHERE id=?").get(row.id);
  const board = require("./coach-term").getBoard(db, actor, row.makeup_class_id);
  return { status: 200, body: { success: true, record: recordView(db, fresh), board: board.body } };
}

function coachBookMakeup(db, actor, leaveId, body) {
  return bookMakeup(db, actor, leaveId, body, { asCoach: true });
}

module.exports = {
  ensureSchema,
  leaveIsTimely,
  calendarDaysBefore,
  makeupHoldCount,
  remainingSeats,
  visitorsForSchedule,
  onAttendanceChanged,
  listGroups,
  createGroup,
  bindClass,
  unbindClass,
  studentBoard,
  submitLeave,
  makeupOptions,
  bookMakeup,
  coachRecords,
  markVisitorAttendance,
  coachBookMakeup,
  linkedRosterIds,
  recordView,
  ENTITLEMENTS,
};

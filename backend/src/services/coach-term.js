/**
 * 教練期班：名冊、已購堂數、逐堂點名扣堂。
 * 出席率只作紀錄，唔會限制預約或發證書。
 * 付款方式只係教練自己記帳，唔會開平台 PayMe 收款。
 */
const crypto = require("crypto");
const access = require("./class-access");

const METHODS = new Set(["payme", "cash", "other"]);
const STATUSES = new Set(["present", "leave", "absent", "unmarked"]);
const READY = new WeakSet();

function money(centsVal) {
  return Math.round(Number(centsVal || 0)) / 100;
}
function cents(v) {
  return Math.round(Number(v || 0) * 100);
}

function ensureSettlementSchema(db) {
  if (!db) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_term_session_settlements (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      confirmed_at TEXT NOT NULL,
      confirmed_by TEXT,
      present_count INTEGER NOT NULL DEFAULT 0,
      leave_count INTEGER NOT NULL DEFAULT 0,
      absent_count INTEGER NOT NULL DEFAULT 0,
      unmarked_count INTEGER NOT NULL DEFAULT 0,
      receivable_cents INTEGER NOT NULL DEFAULT 0,
      received_cents INTEGER NOT NULL DEFAULT 0,
      outstanding_cents INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(class_id, schedule_id)
    );
    CREATE INDEX IF NOT EXISTS idx_term_settle_class ON coach_term_session_settlements(class_id, schedule_id);
  `);
}

function ensureSchema(db) {
  if (!db) return;
  if (READY.has(db)) {
    try { ensureSettlementSchema(db); } catch (e) {}
    try { require("./coach-makeup").ensureSchema(db); } catch (e) {}
    return;
  }
  try { require("./coach-students").ensureSchema(db); } catch (e) {}
  try { require("./roster-claim").ensureSchema(db); } catch (e) {}
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_term_enrollments (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      purchased_sessions INTEGER,
      amount_cents INTEGER,
      payment_method TEXT,
      used_sessions INTEGER NOT NULL DEFAULT 0,
      overage_sessions INTEGER NOT NULL DEFAULT 0,
      package_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(class_id, student_id)
    );
    CREATE INDEX IF NOT EXISTS idx_term_enroll_class ON coach_term_enrollments(class_id, coach_id);
    CREATE INDEX IF NOT EXISTS idx_term_enroll_student ON coach_term_enrollments(student_id);

    CREATE TABLE IF NOT EXISTS coach_term_attendance (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      enrollment_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unmarked' CHECK(status IN ('present','leave','absent','unmarked')),
      deducted INTEGER NOT NULL DEFAULT 0,
      overage INTEGER NOT NULL DEFAULT 0,
      attended_on TEXT,
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(schedule_id, enrollment_id)
    );
    CREATE INDEX IF NOT EXISTS idx_term_att_enroll ON coach_term_attendance(enrollment_id, status);
    CREATE INDEX IF NOT EXISTS idx_term_att_sched ON coach_term_attendance(schedule_id, status);

    CREATE TABLE IF NOT EXISTS coach_term_bulk_undo (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      enrollment_ids TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS coach_term_session_settlements (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      confirmed_at TEXT NOT NULL,
      confirmed_by TEXT,
      present_count INTEGER NOT NULL DEFAULT 0,
      leave_count INTEGER NOT NULL DEFAULT 0,
      absent_count INTEGER NOT NULL DEFAULT 0,
      unmarked_count INTEGER NOT NULL DEFAULT 0,
      receivable_cents INTEGER NOT NULL DEFAULT 0,
      received_cents INTEGER NOT NULL DEFAULT 0,
      outstanding_cents INTEGER NOT NULL DEFAULT 0,
      fingerprint TEXT NOT NULL DEFAULT '',
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(class_id, schedule_id)
    );
    CREATE INDEX IF NOT EXISTS idx_term_settle_class ON coach_term_session_settlements(class_id, schedule_id);
  `);
  addColumn(db, "student_onboarding_invites", "student_no", "TEXT");
  addColumn(db, "student_onboarding_invites", "future_booking_id", "TEXT");
  addColumn(db, "classes", "class_no", "TEXT");
  addColumn(db, "classes", "term_operating_mode", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "coach_term_enrollments", "source", "TEXT");
  addColumn(db, "coach_term_enrollments", "platform_booking_id", "TEXT");
  addColumn(db, "coach_term_enrollments", "platform_paid", "INTEGER NOT NULL DEFAULT 0");
  addColumn(db, "coach_term_enrollments", "platform_amount_cents", "INTEGER");
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_invite_coach_student_no ON student_onboarding_invites(coach_id, student_no) WHERE student_no IS NOT NULL AND student_no <> ''"); } catch (e) {}
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_classes_coach_class_no ON classes(coach_id, class_no) WHERE class_no IS NOT NULL AND class_no <> ''"); } catch (e) {}
  try { require("./coach-makeup").ensureSchema(db); } catch (e) {}
  READY.add(db);
}

function addColumn(db, table, column, type) {
  try {
    const cols = db.prepare("PRAGMA table_info(" + table + ")").all().map((c) => c.name);
    if (!cols.includes(column)) db.prepare("ALTER TABLE " + table + " ADD COLUMN " + column + " " + type).run();
  } catch (e) {}
}

function formatVisibleNo(prefix, n) {
  return prefix + String(n).padStart(3, "0");
}

function nextVisibleNo(db, sql, coachId, prefix) {
  const rows = db.prepare(sql).all(coachId);
  let max = 0;
  const re = new RegExp("^" + prefix + "(\\d+)$");
  for (const row of rows) {
    const m = re.exec(String(row.no || ""));
    if (m) max = Math.max(max, Number(m[1]) || 0);
  }
  return formatVisibleNo(prefix, max + 1);
}

function ensureStudentNo(db, coachId, studentId) {
  const row = db.prepare("SELECT student_no FROM student_onboarding_invites WHERE id=? AND coach_id=?").get(studentId, coachId);
  if (row && row.student_no) return row.student_no;
  const no = nextVisibleNo(db, "SELECT student_no AS no FROM student_onboarding_invites WHERE coach_id=? AND student_no IS NOT NULL AND student_no <> ''", coachId, "S");
  db.prepare("UPDATE student_onboarding_invites SET student_no=? WHERE id=? AND coach_id=?").run(no, studentId, coachId);
  return no;
}

function ensureClassNo(db, coachId, classId) {
  const row = db.prepare("SELECT class_no FROM classes WHERE id=? AND coach_id=?").get(classId, coachId);
  if (row && row.class_no) return row.class_no;
  const no = nextVisibleNo(db, "SELECT class_no AS no FROM classes WHERE coach_id=? AND class_no IS NOT NULL AND class_no <> ''", coachId, "C");
  db.prepare("UPDATE classes SET class_no=? WHERE id=? AND coach_id=?").run(no, classId, coachId);
  return no;
}

function ensureCoachNumbers(db, coachId) {
  ensureSchema(db);
  const students = db.prepare(
    "SELECT id FROM student_onboarding_invites WHERE coach_id=? AND (student_no IS NULL OR student_no='') ORDER BY created_at ASC, id ASC",
  ).all(coachId);
  for (const row of students) ensureStudentNo(db, coachId, row.id);
  const classes = db.prepare(
    "SELECT id FROM classes WHERE coach_id=? AND (class_no IS NULL OR class_no='') ORDER BY created_at ASC, id ASC",
  ).all(coachId);
  for (const row of classes) ensureClassNo(db, coachId, row.id);
}

function sessionHeld(sess, nowMs) {
  if (!sess || String(sess.status || "") === "cancelled") return false;
  const t = Date.parse(sess.start_time || "");
  return Number.isFinite(t) && t <= nowMs;
}

function attendanceRateOf(marks, sessions, nowMs) {
  const held = (sessions || []).filter((s) => sessionHeld(s, nowMs));
  if (!held.length) return { held_sessions: 0, present_sessions: 0, attendance_rate: null };
  let present = 0;
  for (const sess of held) {
    const st = marks && marks[sess.id] && marks[sess.id].status;
    if (st === "present") present += 1;
  }
  return {
    held_sessions: held.length,
    present_sessions: present,
    attendance_rate: Math.round((present / held.length) * 1000) / 10,
  };
}

function studentMoney(view, unit) {
  const receivable = view.purchased_sessions == null ? 0 : Math.round(view.purchased_sessions * unit * 100) / 100;
  const received = view.amount_received == null ? 0 : Number(view.amount_received) || 0;
  return {
    receivable,
    received: view.amount_received == null ? null : received,
    outstanding: Math.round((receivable - received) * 100) / 100,
  };
}

function classMoney(db, coachId, classId) {
  const board = getBoard(db, coachId, classId);
  if (board.error || !board.body) return { receivable: 0, received: 0, outstanding: 0 };
  return board.body.money;
}

function decorateCoachClasses(db, coachId, classes) {
  ensureCoachNumbers(db, coachId);
  return (classes || []).map((cls) => {
    const moneyNow = classMoney(db, coachId, cls.id);
    return Object.assign({}, cls, {
      class_no: ensureClassNo(db, coachId, cls.id),
      term_money: moneyNow,
    });
  });
}

function hktDate(iso) {
  const raw = String(iso || "");
  const d = new Date(raw);
  if (!Number.isNaN(d.getTime())) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Hong_Kong",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw.slice(0, 10);
  return "";
}

function ownClass(db, classId, actor, opts = {}) {
  const who = access.resolveActor(db, actor);
  const row = db.prepare(
    "SELECT id, coach_id, title, price_hkd, total_sessions, booking_open, max_participants, duration FROM classes WHERE id=?",
  ).get(classId);
  if (!row) return { status: 404, error: "課程不存在" };
  const owner = String(row.coach_id) === String(who.id);
  const admin = access.isClassAdmin(who.role);
  const published = access.classIsPublished(db, row.id, row.booking_open);
  const canEdit = owner || admin;
  const canView = canEdit || (!opts.edit && published);
  if (opts.edit ? !canEdit : !canView) return { status: 403, error: "你無權限操作此班" };
  return { row, ownerCoachId: row.coach_id, can_edit: canEdit, published, actor: who };
}

function ownEnrollment(db, enrollmentId, actor, opts = {}) {
  ensureSchema(db);
  const row = db.prepare("SELECT * FROM coach_term_enrollments WHERE id=?").get(enrollmentId);
  if (!row) return { status: 404, error: "名冊學生不存在" };
  const owned = ownClass(db, row.class_id, actor, opts);
  if (owned.error) return owned;
  return { row, owned };
}

function pricePerSession(cls) {
  return Math.max(0, Number(cls && cls.price_hkd) || 0);
}

function suggestSessions(amount, unitPrice) {
  const a = Number(amount);
  const p = Number(unitPrice);
  if (!Number.isFinite(a) || !Number.isFinite(p) || p <= 0 || a <= 0) return null;
  const n = a / p;
  if (Math.abs(n - Math.round(n)) > 1e-9) return null;
  const sessions = Math.round(n);
  if (sessions < 1 || sessions > 60) return null;
  return sessions;
}

function remainingOf(enroll) {
  if (enroll.purchased_sessions == null) return null;
  return Math.max(0, Number(enroll.purchased_sessions) - Number(enroll.used_sessions || 0));
}

function enrollmentView(db, enroll, student) {
  const purchased = enroll.purchased_sessions == null ? null : Number(enroll.purchased_sessions);
  const used = Math.max(0, Number(enroll.used_sessions || 0));
  const remaining = purchased == null ? null : Math.max(0, purchased - used);
  const amount = enroll.amount_cents == null ? null : money(enroll.amount_cents);
  return {
    id: enroll.id,
    student_id: enroll.student_id,
    name: student ? student.student_name : "",
    phone: student ? student.phone || "" : "",
    email: student ? student.email || "" : "",
    matched_user_id: student ? student.matched_user_id || null : null,
    claimed: !!(student && (student.matched_user_id || student.claimed_by_user_id)),
    purchased_sessions: purchased,
    used_sessions: used,
    remaining_sessions: remaining,
    overage_sessions: Math.max(0, Number(enroll.overage_sessions || 0)),
    amount_received: amount,
    payment_recorded: enroll.amount_cents != null || purchased != null || Number(enroll.platform_paid) === 1,
    payment_method: enroll.payment_method || null,
    package_id: enroll.package_id || null,
    balance_zero: remaining === 0,
    source: enroll.source || "coach",
    platform_booking_id: enroll.platform_booking_id || null,
    platform_paid: Number(enroll.platform_paid) === 1,
    platform_amount: enroll.platform_amount_cents == null ? null : money(enroll.platform_amount_cents),
  };
}

function recountEnrollment(db, enrollmentId) {
  const rows = db.prepare(
    "SELECT deducted, overage, status FROM coach_term_attendance WHERE enrollment_id=?",
  ).all(enrollmentId);
  let used = 0;
  let overage = 0;
  for (const r of rows) {
    if (r.status === "present" && Number(r.deducted) === 1) used++;
    if (r.status === "present" && Number(r.overage) === 1) overage++;
  }
  db.prepare("UPDATE coach_term_enrollments SET used_sessions=?, overage_sessions=? WHERE id=?").run(used, overage, enrollmentId);
  return { used, overage };
}

function reapplyPresentDeductions(db, enrollmentId) {
  const enroll = db.prepare("SELECT purchased_sessions FROM coach_term_enrollments WHERE id=?").get(enrollmentId);
  const presents = db.prepare(
    `SELECT a.id
       FROM coach_term_attendance a
       JOIN class_schedules s ON s.id = a.schedule_id
      WHERE a.enrollment_id=? AND a.status='present'
      ORDER BY s.start_time ASC, a.updated_at ASC`,
  ).all(enrollmentId);
  db.prepare("UPDATE coach_term_attendance SET deducted=0, overage=0 WHERE enrollment_id=? AND status<>'present'").run(enrollmentId);
  if (!enroll || enroll.purchased_sessions == null) {
    db.prepare("UPDATE coach_term_attendance SET deducted=0, overage=0 WHERE enrollment_id=? AND status='present'").run(enrollmentId);
  } else {
    let left = Math.max(0, Number(enroll.purchased_sessions) || 0);
    for (const row of presents) {
      if (left > 0) {
        db.prepare("UPDATE coach_term_attendance SET deducted=1, overage=0 WHERE id=?").run(row.id);
        left -= 1;
      } else {
        db.prepare("UPDATE coach_term_attendance SET deducted=0, overage=1 WHERE id=?").run(row.id);
      }
    }
  }
  return recountEnrollment(db, enrollmentId);
}

function findLinkedPackage(db, coachId, studentId, classTitle, packageId) {
  try { require("./coach-students").ensureSchema(db); } catch (e) { return null; }
  if (packageId) {
    const p = db.prepare("SELECT * FROM coach_student_packages WHERE id=? AND coach_id=? AND student_id=? AND status<>'void'").get(packageId, coachId, studentId);
    if (p) return p;
  }
  const rows = db.prepare(
    "SELECT * FROM coach_student_packages WHERE coach_id=? AND student_id=? AND status='active' ORDER BY created_at DESC",
  ).all(coachId, studentId);
  if (!rows.length) return null;
  const titled = rows.find((r) => String(r.title || "") === String(classTitle || ""));
  if (titled) return titled;
  if (rows.length === 1) return rows[0];
  return null;
}

function packagePresentOn(db, packageId, date) {
  if (!packageId || !date) return null;
  try {
    return db.prepare(
      "SELECT * FROM coach_package_attendance WHERE package_id=? AND attended_on=? AND status='present'",
    ).get(packageId, date) || null;
  } catch (e) {
    return null;
  }
}

function termDeductedOnDate(db, studentId, date) {
  if (!studentId || !date) return null;
  try {
    ensureSchema(db);
    return db.prepare(
      `SELECT * FROM coach_term_attendance
        WHERE student_id=? AND attended_on=? AND status='present' AND (deducted=1 OR overage=1)
        LIMIT 1`,
    ).get(studentId, date) || null;
  } catch (e) {
    return null;
  }
}

function syncPackagePresent(db, coachId, enroll, cls, date) {
  const pkg = findLinkedPackage(db, coachId, enroll.student_id, cls.title, enroll.package_id);
  if (!pkg) return;
  if (!enroll.package_id) {
    db.prepare("UPDATE coach_term_enrollments SET package_id=? WHERE id=?").run(pkg.id, enroll.id);
  }
  if (packagePresentOn(db, pkg.id, date)) return;
  const id = "att_" + crypto.randomBytes(8).toString("hex");
  db.prepare(
    "INSERT INTO coach_package_attendance (id, package_id, coach_id, attended_on, note) VALUES (?,?,?,?,?)",
  ).run(id, pkg.id, coachId, date, "期班點名");
  const used = Number(pkg.used_sessions || 0) + 1;
  const total = Number(pkg.total_sessions || 0);
  db.prepare("UPDATE coach_student_packages SET used_sessions=?, status=? WHERE id=?").run(
    used,
    total > 0 && used >= total ? "completed" : "active",
    pkg.id,
  );
}

function syncPackageUndo(db, coachId, enroll, date) {
  const pkg = findLinkedPackage(db, coachId, enroll.student_id, null, enroll.package_id);
  if (!pkg) return;
  const att = packagePresentOn(db, pkg.id, date);
  if (!att) return;
  if (String(att.note || "") !== "期班點名") return;
  db.prepare(
    "UPDATE coach_package_attendance SET status='void', voided_at=datetime('now'), voided_reason=? WHERE id=? AND status='present'",
  ).run("期班取消出席", att.id);
  const used = Math.max(0, Number(pkg.used_sessions || 0) - 1);
  db.prepare("UPDATE coach_student_packages SET used_sessions=?, status=? WHERE id=?").run(
    used,
    used >= Number(pkg.total_sessions || 0) ? "completed" : "active",
    pkg.id,
  );
}

function addNameOnlyStudent(db, coachId, { name, phone, notes, email }) {
  try { require("./coach-students").ensureSchema(db); } catch (e) {}
  try { require("./roster-claim").ensureSchema(db); } catch (e) {}
  const studentName = String(name || "").trim();
  if (!studentName) return { error: "NAME_REQUIRED" };
  const svc = require("./coach-students");
  const rawPhone = String(phone || "").trim();
  const norm = rawPhone ? svc.normPhone(rawPhone) : "";
  if (rawPhone && !/^[4-9]\d{7}$/.test(norm)) return { error: "PHONE_INVALID" };
  const parsedEmail = require("./roster-claim").parseOptionalEmail(email);
  if (parsedEmail.error) return { error: parsedEmail.error, code: parsedEmail.code };
  const emailVal = parsedEmail.skip ? "" : parsedEmail.email;
  if (norm) {
    const dup = db.prepare(
      "SELECT id FROM student_onboarding_invites WHERE coach_id=? AND phone=? AND archived_at IS NULL",
    ).get(coachId, norm);
    if (dup) {
      ensureStudentNo(db, coachId, dup.id);
      if (emailVal) {
        try { db.prepare("UPDATE student_onboarding_invites SET email=? WHERE id=?").run(emailVal, dup.id); } catch (e) {}
      }
      return { student_id: dup.id, reused: true };
    }
  }
  const id = crypto.randomUUID();
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare(
    `INSERT INTO student_onboarding_invites (id, coach_id, student_name, phone, email, notes, initial_pass_quota, token, status)
     VALUES (?,?,?,?,?,?,?,?, 'pending')`,
  ).run(id, coachId, studentName.slice(0, 60), norm, emailVal, String(notes || "").slice(0, 200), 1, token);
  ensureStudentNo(db, coachId, id);
  if (emailVal) {
    try { require("./roster-claim").tryAutoClaimForCoachEmail(db, coachId, id); } catch (e) {}
  }
  return { student_id: id, reused: false };
}

function rosterNameKey(name) {
  return String(name || "").replace(/\s+/g, " ").trim();
}

function parseRosterLine(line) {
  let s = String(line || "").replace(/\u00a0/g, " ").trim();
  if (!s) return "";
  s = s.replace(/^\d+\s*[.．、)）:：]?\s*/, "");
  s = s.replace(/[✅✔☑]/g, " ");
  s = s.replace(/\$\s*\d+(?:\.\d+)?/g, " ");
  s = s.replace(/\b(?:payme|fps|cash)\b/gi, " ");
  s = s.replace(/現金|轉數快/g, " ");
  s = s.replace(/\p{Extended_Pictographic}/gu, " ");
  s = s.replace(/[\uFE0F\u200D\u20E3]/g, "");
  s = s.replace(/[\u{1F3FB}-\u{1F3FF}]/gu, "");
  return rosterNameKey(s).slice(0, 60);
}

function parseRosterText(text) {
  const names = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const name = parseRosterLine(line);
    if (name) names.push(name);
  }
  return names;
}

function classRosterKeys(db, classId, coachId) {
  const rows = db.prepare(
    `SELECT i.student_name AS name
       FROM coach_term_enrollments e
       JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.class_id=? AND e.coach_id=?`,
  ).all(classId, coachId);
  return new Set(rows.map((r) => rosterNameKey(r.name)).filter(Boolean));
}

function previewImport(db, actor, classId, text) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: true });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  const existing = classRosterKeys(db, classId, coachId);
  const seen = new Set();
  const rows = [];
  for (const name of parseRosterText(text)) {
    const key = rosterNameKey(name);
    const duplicate = existing.has(key) || seen.has(key);
    if (!duplicate) seen.add(key);
    rows.push({ name, status: duplicate ? "duplicate" : "new" });
  }
  return {
    status: 200,
    body: {
      success: true,
      names: rows,
      new_count: rows.filter((r) => r.status === "new").length,
      duplicate_count: rows.filter((r) => r.status === "duplicate").length,
    },
  };
}

function importRoster(db, actor, classId, text) {
  const preview = previewImport(db, actor, classId, text);
  if (preview.error) return preview;
  const added = [];
  const skipped = [];
  const rejected = [];
  for (const row of preview.body.names) {
    if (row.status === "duplicate") {
      skipped.push(row.name);
      continue;
    }
    const out = enrollStudent(db, actor, classId, { name: row.name });
    if (out.status === 201) added.push(row.name);
    else if (out.code === "CLASS_FULL" || /名額/.test(String(out.error || ""))) rejected.push(row.name);
    else rejected.push(row.name);
  }
  const board = getBoard(db, actor, classId);
  return {
    status: 200,
    body: {
      success: true,
      added,
      skipped,
      rejected,
      message: rejected.length
        ? `已加入 ${added.length} 位。名額已滿，未加入：${rejected.join("、")}`
        : `已加入 ${added.length} 位` + (skipped.length ? `，略過已在名冊 ${skipped.length} 位` : ""),
      board: board.body,
    },
  };
}

function enrollStudent(db, actor, classId, body) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: true });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  let studentId = body && body.student_id ? String(body.student_id) : "";
  if (studentId) {
    const inv = db.prepare(
      "SELECT * FROM student_onboarding_invites WHERE id=? AND coach_id=? AND archived_at IS NULL",
    ).get(studentId, coachId);
    if (!inv) return { status: 404, error: "學生不存在" };
  } else {
    const created = addNameOnlyStudent(db, coachId, body || {});
    if (created.error === "NAME_REQUIRED") return { status: 400, error: "請填寫學生姓名", code: created.error };
    if (created.error === "PHONE_INVALID") return { status: 400, error: "電話格式不正確", code: created.error };
    if (created.error === "電郵格式不正確") return { status: 400, error: created.error, code: created.code };
    studentId = created.student_id;
  }
  const existing = db.prepare(
    "SELECT * FROM coach_term_enrollments WHERE class_id=? AND student_id=?",
  ).get(classId, studentId);
  if (existing) return { status: 200, body: { success: true, enrollment: existing, reused: true } };

  // 教練手動加入同匯入名冊可以超過班別名額。平台預約同剩餘席位仍然用 max_participants。
  const id = "ten_" + crypto.randomBytes(8).toString("hex");
  const pkg = findLinkedPackage(db, coachId, studentId, owned.row.title, null);
  db.prepare(
    `INSERT INTO coach_term_enrollments (id, coach_id, class_id, student_id, package_id)
     VALUES (?,?,?,?,?)`,
  ).run(id, coachId, classId, studentId, pkg ? pkg.id : null);
  return { status: 201, body: { success: true, enrollment_id: id, student_id: studentId } };
}

function updateEnrollment(db, actor, enrollmentId, body) {
  const found = ownEnrollment(db, enrollmentId, actor, { edit: true });
  if (found.error) return found;
  const enroll = found.row;
  const owned = found.owned;
  const coachId = owned.ownerCoachId;
  const b = body || {};

  if (b.phone != null || b.name != null || b.email != null) {
    try { require("./roster-claim").ensureSchema(db); } catch (e) {}
    const inv = db.prepare("SELECT * FROM student_onboarding_invites WHERE id=? AND coach_id=?").get(enroll.student_id, coachId);
    if (!inv) return { status: 404, error: "學生不存在" };
    let name = inv.student_name;
    let phone = inv.phone || "";
    let email = inv.email || "";
    if (b.name != null) {
      name = String(b.name).trim().slice(0, 60);
      if (!name) return { status: 400, error: "姓名不可空白" };
    }
    if (b.phone != null) {
      const raw = String(b.phone).trim();
      if (!raw) phone = "";
      else {
        const svc = require("./coach-students");
        const p = svc.normPhone(raw);
        if (!/^[4-9]\d{7}$/.test(p)) return { status: 400, error: "電話格式不正確", code: "PHONE_INVALID" };
        const dup = db.prepare(
          "SELECT id FROM student_onboarding_invites WHERE coach_id=? AND phone=? AND id<>? AND archived_at IS NULL",
        ).get(coachId, p, inv.id);
        if (dup) return { status: 409, error: "此電話已在名冊", code: "DUPLICATE" };
        phone = p;
      }
    }
    if (b.email != null) {
      const parsed = require("./roster-claim").parseOptionalEmail(b.email);
      if (parsed.error) return { status: 400, error: parsed.error, code: parsed.code };
      email = parsed.email;
    }
    db.prepare("UPDATE student_onboarding_invites SET student_name=?, phone=?, email=? WHERE id=?").run(name, phone, email, inv.id);
    if (email) {
      try { require("./roster-claim").tryAutoClaimForCoachEmail(db, coachId, inv.id); } catch (e) {}
    }
  }

  let purchased = enroll.purchased_sessions;
  let amountCents = enroll.amount_cents;
  let method = enroll.payment_method;
  const unit = pricePerSession(owned.row);

  if (b.amount_received !== undefined || b.amount !== undefined) {
    const raw = b.amount_received !== undefined ? b.amount_received : b.amount;
    if (raw === "" || raw == null) amountCents = null;
    else {
      const c = cents(raw);
      if (!Number.isFinite(c) || c < 0) return { status: 400, error: "已收金額無效" };
      amountCents = c;
      if (purchased == null && b.purchased_sessions === undefined) {
        const suggested = suggestSessions(money(c), unit);
        if (suggested != null) purchased = suggested;
      }
    }
  }
  if (b.purchased_sessions !== undefined) {
    if (b.purchased_sessions === "" || b.purchased_sessions == null) purchased = null;
    else {
      const n = Number(b.purchased_sessions);
      if (!Number.isInteger(n) || n < 0 || n > 60) return { status: 400, error: "已購堂數要係 0–60 的整數" };
      purchased = n;
    }
  }
  if (b.payment_method !== undefined) {
    if (b.payment_method === "" || b.payment_method == null) method = null;
    else if (!METHODS.has(String(b.payment_method))) return { status: 400, error: "付款方式只可記 PayMe、現金或其他" };
    else method = String(b.payment_method);
  }

  db.prepare(
    "UPDATE coach_term_enrollments SET purchased_sessions=?, amount_cents=?, payment_method=? WHERE id=?",
  ).run(purchased, amountCents, method, enroll.id);
  reapplyPresentDeductions(db, enroll.id);
  return { status: 200, body: { success: true, board: getBoard(db, actor, enroll.class_id).body } };
}

function applyPresent(db, enroll, alreadyPackage) {
  const purchased = enroll.purchased_sessions;
  if (purchased == null) return { deducted: 0, overage: 0 };
  const used = Number(enroll.used_sessions || 0);
  if (alreadyPackage) {
    if (used < Number(purchased)) return { deducted: 1, overage: 0 };
    return { deducted: 0, overage: 1 };
  }
  if (used < Number(purchased)) return { deducted: 1, overage: 0 };
  return { deducted: 0, overage: 1 };
}

function markAttendance(db, actor, enrollmentId, { schedule_id, status }, opts = {}) {
  ensureSchema(db);
  const found = ownEnrollment(db, enrollmentId, actor, { edit: true });
  if (found.error) return found;
  const enroll = found.row;
  const owned = found.owned;
  const coachId = owned.ownerCoachId;
  const next = String(status || "");
  if (!STATUSES.has(next)) return { status: 400, error: "出席狀態無效" };
  const sched = db.prepare("SELECT * FROM class_schedules WHERE id=? AND class_id=?").get(schedule_id, enroll.class_id);
  if (!sched) return { status: 404, error: "時段不存在" };
  if (String(sched.status || "") === "cancelled") return { status: 400, error: "此時段已取消" };
  const date = hktDate(sched.start_time);

  const existing = db.prepare(
    "SELECT * FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
  ).get(sched.id, enroll.id);
  const prevStatus = existing ? existing.status : "unmarked";
  const prevDeducted = existing ? Number(existing.deducted) === 1 : false;

  const tx = db.transaction(() => {
    let deducted = 0;
    let overage = 0;
    if (next === "present") {
      if (prevStatus === "present") {
        deducted = existing ? Number(existing.deducted) || 0 : 0;
        overage = existing ? Number(existing.overage) || 0 : 0;
      } else {
        const pkg = findLinkedPackage(db, coachId, enroll.student_id, owned.row.title, enroll.package_id);
        const alreadyPkg = !!(pkg && packagePresentOn(db, pkg.id, date));
        const fresh = db.prepare("SELECT * FROM coach_term_enrollments WHERE id=?").get(enroll.id);
        const applied = applyPresent(db, fresh, alreadyPkg && !opts.fromPackage);
        deducted = applied.deducted;
        overage = applied.overage;
        if (!opts.skipPackageSync) syncPackagePresent(db, coachId, fresh, owned.row, date);
      }
    } else if (prevStatus === "present") {
      if (!opts.skipPackageSync) syncPackageUndo(db, coachId, enroll, date);
    }

    if (existing) {
      db.prepare(
        `UPDATE coach_term_attendance
            SET status=?, deducted=?, overage=?, attended_on=?, updated_at=datetime('now')
          WHERE id=?`,
      ).run(next, deducted, overage, date, existing.id);
    } else {
      db.prepare(
        `INSERT INTO coach_term_attendance
           (id, coach_id, class_id, schedule_id, enrollment_id, student_id, status, deducted, overage, attended_on)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ).run(
        "tat_" + crypto.randomBytes(8).toString("hex"),
        coachId,
        enroll.class_id,
        sched.id,
        enroll.id,
        enroll.student_id,
        next,
        deducted,
        overage,
        date,
      );
    }
    recountEnrollment(db, enroll.id);
  });
  tx();
  try { require("./coach-makeup").onAttendanceChanged(db, enroll, sched, next, prevStatus); } catch (e) {}
  return { status: 200, body: { success: true, board: getBoard(db, actor, enroll.class_id).body } };
}

const BULK_UNDO_MS = 60 * 1000;

function markSessionAllPresent(db, actor, classId, scheduleId) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: true });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  const sched = db.prepare("SELECT * FROM class_schedules WHERE id=? AND class_id=?").get(scheduleId, classId);
  if (!sched) return { status: 404, error: "時段不存在" };
  if (String(sched.status || "") === "cancelled") return { status: 400, error: "此時段已取消" };

  const enrolls = db.prepare(
    "SELECT id FROM coach_term_enrollments WHERE class_id=? AND coach_id=? ORDER BY created_at ASC",
  ).all(classId, coachId);
  const marked = [];
  try {
    const tx = db.transaction(() => {
      for (const enroll of enrolls) {
        const existing = db.prepare(
          "SELECT status FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
        ).get(scheduleId, enroll.id);
        const status = existing ? existing.status : "unmarked";
        if (status !== "unmarked") continue;
        const out = markAttendance(db, actor, enroll.id, { schedule_id: scheduleId, status: "present" });
        if (out.error || out.status !== 200) {
          const err = new Error(out.error || "全部已點名失敗，未有改動");
          err.out = out;
          throw err;
        }
        marked.push(enroll.id);
      }
      const token = "tbu_" + crypto.randomBytes(8).toString("hex");
      const expires = new Date(Date.now() + BULK_UNDO_MS).toISOString();
      db.prepare(
        "INSERT INTO coach_term_bulk_undo (id, coach_id, class_id, schedule_id, enrollment_ids, expires_at) VALUES (?,?,?,?,?,?)",
      ).run(token, coachId, classId, scheduleId, JSON.stringify(marked), expires);
      return token;
    });
    const token = tx();
    return {
      status: 200,
      body: {
        success: true,
        marked_count: marked.length,
        undo_token: marked.length ? token : "",
        undo_seconds: 30,
        board: getBoard(db, actor, classId).body,
      },
    };
  } catch (e) {
    return { status: (e.out && e.out.status) || 500, error: e.message || "全部已點名失敗，未有改動" };
  }
}

function undoSessionBulkPresent(db, actor, classId, token) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: true });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  const row = db.prepare(
    "SELECT * FROM coach_term_bulk_undo WHERE id=? AND coach_id=? AND class_id=?",
  ).get(String(token || ""), coachId, classId);
  if (!row) return { status: 404, error: "冇得復原" };
  if (Date.parse(row.expires_at) < Date.now()) return { status: 400, error: "復原時間已過" };
  let ids = [];
  try { ids = JSON.parse(row.enrollment_ids || "[]"); } catch (e) { ids = []; }
  try {
    const tx = db.transaction(() => {
      for (const eid of ids) {
        const att = db.prepare(
          "SELECT status FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
        ).get(row.schedule_id, eid);
        if (!att || att.status !== "present") continue;
        const out = markAttendance(db, actor, eid, { schedule_id: row.schedule_id, status: "unmarked" });
        if (out.error || out.status !== 200) {
          const err = new Error(out.error || "復原失敗，未有改動");
          err.out = out;
          throw err;
        }
      }
      db.prepare("DELETE FROM coach_term_bulk_undo WHERE id=?").run(row.id);
    });
    tx();
    return { status: 200, body: { success: true, board: getBoard(db, actor, classId).body } };
  } catch (e) {
    return { status: (e.out && e.out.status) || 500, error: e.message || "復原失敗，未有改動" };
  }
}

function syncFromPackage(db, coachId, studentId, date, present) {
  try {
    ensureSchema(db);
    const enrolls = db.prepare(
      "SELECT * FROM coach_term_enrollments WHERE coach_id=? AND student_id=?",
    ).all(coachId, studentId);
    for (const enroll of enrolls) {
      const sessions = db.prepare(
        "SELECT id, start_time, status FROM class_schedules WHERE class_id=? AND COALESCE(status,'') <> 'cancelled' ORDER BY start_time",
      ).all(enroll.class_id);
      const match = sessions.find((s) => hktDate(s.start_time) === date);
      if (!match) continue;
      if (present) {
        markAttendance(db, coachId, enroll.id, { schedule_id: match.id, status: "present" }, { skipPackageSync: true, fromPackage: true });
      } else {
        const att = db.prepare(
          "SELECT status FROM coach_term_attendance WHERE enrollment_id=? AND schedule_id=?",
        ).get(enroll.id, match.id);
        if (att && att.status === "present") {
          markAttendance(db, coachId, enroll.id, { schedule_id: match.id, status: "unmarked" }, { skipPackageSync: true });
        }
      }
    }
  } catch (e) {
    console.error("[COACH-TERM] package sync:", e.message);
  }
}

function historyOf(db, actor, enrollmentId) {
  const found = ownEnrollment(db, enrollmentId, actor, { edit: false });
  if (found.error) return found;
  const rows = db.prepare(
    `SELECT a.status, a.attended_on, a.overage, a.deducted, a.schedule_id, s.start_time, s.end_time, s.session_content
       FROM coach_term_attendance a
       JOIN class_schedules s ON s.id = a.schedule_id
      WHERE a.enrollment_id=? AND a.status='present'
      ORDER BY s.start_time ASC`,
  ).all(enrollmentId);
  const student = db.prepare("SELECT student_name, phone, email, student_no, future_booking_id, matched_user_id, claimed_by_user_id FROM student_onboarding_invites WHERE id=?").get(found.row.student_id);
  return {
    status: 200,
    body: {
      success: true,
      student: {
        name: student ? student.student_name : "",
        phone: student ? student.phone || "" : "",
        email: student ? student.email || "" : "",
        student_no: student ? student.student_no || "" : "",
        future_booking_id: student && student.future_booking_id ? student.future_booking_id : null,
      },
      enrollment: enrollmentView(db, db.prepare("SELECT * FROM coach_term_enrollments WHERE id=?").get(enrollmentId), student),
      dates: rows.map((r) => ({
        date: r.attended_on || hktDate(r.start_time),
        start_time: r.start_time,
        end_time: r.end_time,
        schedule_id: r.schedule_id,
        overage: Number(r.overage) === 1,
        deducted: Number(r.deducted) === 1,
        session_content: r.session_content || "",
      })),
    },
  };
}

function sessionCounts(db, scheduleId) {
  const rows = db.prepare(
    "SELECT status, COUNT(*) n FROM coach_term_attendance WHERE schedule_id=? GROUP BY status",
  ).all(scheduleId);
  const out = { present: 0, leave: 0, absent: 0, unmarked: 0 };
  for (const r of rows) {
    if (out[r.status] != null) out[r.status] = Number(r.n) || 0;
  }
  return out;
}

function sessionRosterTally(db, classId, coachId, scheduleId) {
  const enrolls = db.prepare(
    "SELECT id FROM coach_term_enrollments WHERE class_id=? AND coach_id=?",
  ).all(classId, coachId);
  const tally = { present: 0, leave: 0, absent: 0, unmarked: 0 };
  for (const enroll of enrolls) {
    const att = db.prepare(
      "SELECT status FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
    ).get(scheduleId, enroll.id);
    const status = att && att.status;
    if (status === "present" || status === "leave" || status === "absent") tally[status] += 1;
    else tally.unmarked += 1;
  }
  return tally;
}

function sessionFingerprint(db, classId, coachId, scheduleId) {
  const enrolls = db.prepare(
    "SELECT id, purchased_sessions, amount_cents, payment_method FROM coach_term_enrollments WHERE class_id=? AND coach_id=? ORDER BY id",
  ).all(classId, coachId);
  const bits = [];
  for (const enroll of enrolls) {
    const att = db.prepare(
      "SELECT status FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
    ).get(scheduleId, enroll.id);
    bits.push([
      enroll.id,
      (att && att.status) || "unmarked",
      enroll.purchased_sessions == null ? "" : String(enroll.purchased_sessions),
      enroll.amount_cents == null ? "" : String(enroll.amount_cents),
      enroll.payment_method || "",
    ].join(":"));
  }
  return crypto.createHash("sha256").update(bits.join("|")).digest("hex");
}

function settlementView(row, fingerprintNow) {
  if (!row) return null;
  return {
    confirmed_at: row.confirmed_at,
    confirmed_by: row.confirmed_by || null,
    present: Number(row.present_count) || 0,
    leave: Number(row.leave_count) || 0,
    absent: Number(row.absent_count) || 0,
    unmarked: Number(row.unmarked_count) || 0,
    receivable: money(row.receivable_cents),
    received: money(row.received_cents),
    outstanding: money(row.outstanding_cents),
    stale: String(row.fingerprint || "") !== String(fingerprintNow || ""),
  };
}

function typedPaymentValue(value) {
  return !(value === undefined || value === null || value === "");
}

function applyConfirmPayments(db, actor, classId, payments) {
  if (!Array.isArray(payments) || !payments.length) return null;
  for (const row of payments) {
    const enrollmentId = String((row && (row.enrollment_id || row.id)) || "");
    if (!enrollmentId) continue;
    const enroll = db.prepare(
      "SELECT * FROM coach_term_enrollments WHERE id=? AND class_id=?",
    ).get(enrollmentId, classId);
    if (!enroll) return { status: 404, error: "名冊學生不存在" };
    const patch = {};
    if (typedPaymentValue(row.amount_received)) patch.amount_received = row.amount_received;
    if (typedPaymentValue(row.purchased_sessions)) patch.purchased_sessions = row.purchased_sessions;
    if (typedPaymentValue(row.payment_method)) patch.payment_method = row.payment_method;
    if (!Object.keys(patch).length) continue;
    const sameAmount = patch.amount_received === undefined
      || (enroll.amount_cents == null && (patch.amount_received === "" || patch.amount_received == null))
      || (enroll.amount_cents != null && cents(patch.amount_received) === Number(enroll.amount_cents));
    const sameSessions = patch.purchased_sessions === undefined
      || (enroll.purchased_sessions == null && (patch.purchased_sessions === "" || patch.purchased_sessions == null))
      || (enroll.purchased_sessions != null && Number(patch.purchased_sessions) === Number(enroll.purchased_sessions));
    const sameMethod = patch.payment_method === undefined
      || String(patch.payment_method || "") === String(enroll.payment_method || "");
    if (sameAmount && sameSessions && sameMethod) continue;
    const out = updateEnrollment(db, actor, enrollmentId, patch);
    if (out.error || (out.status && out.status >= 400)) return out;
  }
  return null;
}

function confirmSession(db, actor, classId, scheduleId, body) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: true });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  const sched = db.prepare("SELECT * FROM class_schedules WHERE id=? AND class_id=?").get(scheduleId, classId);
  if (!sched) return { status: 404, error: "時段不存在" };
  if (String(sched.status || "") === "cancelled") return { status: 400, error: "此時段已取消" };

  const tallyBefore = sessionRosterTally(db, classId, coachId, scheduleId);
  if (tallyBefore.unmarked > 0 && !(body && body.confirm_unmarked)) {
    return {
      status: 409,
      error: "尚有 " + tallyBefore.unmarked + " 位未點名",
      code: "UNMARKED",
      body: {
        success: false,
        error: "尚有 " + tallyBefore.unmarked + " 位未點名",
        code: "UNMARKED",
        unmarked_count: tallyBefore.unmarked,
      },
    };
  }

  const payErr = applyConfirmPayments(db, actor, classId, body && body.payments);
  if (payErr) return payErr;

  const tally = sessionRosterTally(db, classId, coachId, scheduleId);
  const board = getBoard(db, actor, classId);
  if (board.error || !board.body) return board.error ? board : { status: 500, error: "讀取期班失敗" };
  const classMoneyNow = board.body.money || { receivable: 0, received: 0, outstanding: 0 };
  const fingerprint = sessionFingerprint(db, classId, coachId, scheduleId);
  const confirmedAt = new Date().toISOString();
  const confirmedBy = owned.actor && owned.actor.id ? String(owned.actor.id) : "";
  const existing = db.prepare(
    "SELECT id FROM coach_term_session_settlements WHERE class_id=? AND schedule_id=?",
  ).get(classId, scheduleId);
  if (existing) {
    db.prepare(
      `UPDATE coach_term_session_settlements
          SET confirmed_at=?, confirmed_by=?, present_count=?, leave_count=?, absent_count=?, unmarked_count=?,
              receivable_cents=?, received_cents=?, outstanding_cents=?, fingerprint=?, updated_at=datetime('now')
        WHERE id=?`,
    ).run(
      confirmedAt,
      confirmedBy,
      tally.present,
      tally.leave,
      tally.absent,
      tally.unmarked,
      cents(classMoneyNow.receivable),
      cents(classMoneyNow.received),
      cents(classMoneyNow.outstanding),
      fingerprint,
      existing.id,
    );
  } else {
    db.prepare(
      `INSERT INTO coach_term_session_settlements
         (id, coach_id, class_id, schedule_id, confirmed_at, confirmed_by,
          present_count, leave_count, absent_count, unmarked_count,
          receivable_cents, received_cents, outstanding_cents, fingerprint)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "tss_" + crypto.randomBytes(8).toString("hex"),
      coachId,
      classId,
      scheduleId,
      confirmedAt,
      confirmedBy,
      tally.present,
      tally.leave,
      tally.absent,
      tally.unmarked,
      cents(classMoneyNow.receivable),
      cents(classMoneyNow.received),
      cents(classMoneyNow.outstanding),
      fingerprint,
    );
  }

  const fresh = getBoard(db, actor, classId);
  const session = ((fresh.body && fresh.body.sessions) || []).find((s) => s.id === scheduleId);
  return {
    status: 200,
    body: {
      success: true,
      settlement: session && session.settlement ? session.settlement : {
        confirmed_at: confirmedAt,
        present: tally.present,
        leave: tally.leave,
        absent: tally.absent,
        unmarked: tally.unmarked,
        receivable: classMoneyNow.receivable,
        received: classMoneyNow.received,
        outstanding: classMoneyNow.outstanding,
        stale: false,
      },
      board: fresh.body,
    },
  };
}

function unmarkedStudentsForSession(db, classId, coachId, scheduleId) {
  const enrolls = db.prepare(
    `SELECT e.id, e.student_id, i.student_name, i.student_no
       FROM coach_term_enrollments e
       LEFT JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.class_id=? AND e.coach_id=?
      ORDER BY e.created_at ASC`,
  ).all(classId, coachId);
  const unmarked = [];
  for (const enroll of enrolls) {
    const att = db.prepare(
      "SELECT status FROM coach_term_attendance WHERE schedule_id=? AND enrollment_id=?",
    ).get(scheduleId, enroll.id);
    const status = (att && att.status) || "unmarked";
    if (status !== "unmarked") continue;
    unmarked.push({
      enrollment_id: enroll.id,
      student_id: enroll.student_id,
      name: (enroll.student_name) || "",
      student_no: enroll.student_no || "",
      status: "unmarked",
    });
  }
  return unmarked;
}

function unmarkedReview(db, actor, classId, opts = {}) {
  ensureSchema(db);
  const owned = ownClass(db, classId, actor, { edit: false });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  const nowMs = Date.now();
  const sessionsRaw = db.prepare(
    "SELECT * FROM class_schedules WHERE class_id=? ORDER BY start_time ASC",
  ).all(classId);
  const sessions = [];
  for (const sess of sessionsRaw) {
    if (String(sess.status || "") === "cancelled") continue;
    const students = unmarkedStudentsForSession(db, classId, coachId, sess.id);
    if (!students.length) continue;
    sessions.push({
      id: sess.id,
      start_time: sess.start_time,
      end_time: sess.end_time,
      past: access.sessionIsPast(sess, nowMs),
      unmarked_count: students.length,
      students,
    });
  }
  const wanted = String((opts && (opts.schedule_id || opts.scheduleId)) || "");
  let current = null;
  if (wanted) {
    const sched = sessionsRaw.find((s) => s.id === wanted);
    if (!sched) return { status: 404, error: "時段不存在" };
    const found = sessions.find((s) => s.id === wanted);
    current = found || {
      id: sched.id,
      start_time: sched.start_time,
      end_time: sched.end_time,
      past: access.sessionIsPast(sched, nowMs),
      unmarked_count: 0,
      students: [],
    };
  }
  return {
    status: 200,
    body: {
      success: true,
      class_id: classId,
      schedule_id: wanted || null,
      unmarked_count: current ? current.unmarked_count : sessions.reduce((n, s) => n + s.unmarked_count, 0),
      students: current ? current.students : [],
      session: current,
      sessions,
      past_sessions: sessions.filter((s) => s.past),
    },
  };
}

function getBoard(db, actor, classId) {
  ensureSchema(db);
  try { require("./session-completion").safeSync(db); } catch (e) {}
  try { require("./term-booking-link").safeSyncClass(db, classId); } catch (e) {}
  const owned = ownClass(db, classId, actor, { edit: false });
  if (owned.error) return owned;
  const coachId = owned.ownerCoachId;
  ensureCoachNumbers(db, coachId);
  const classNo = ensureClassNo(db, coachId, classId);
  const nowMs = Date.now();
  try { require("./class-seats").ensureSeatSchema(db); } catch (e) {}
  const cls = db.prepare("SELECT * FROM classes WHERE id=?").get(classId) || owned.row;
  const unit = pricePerSession(cls);
  const sessionsRaw = db.prepare(
    "SELECT * FROM class_schedules WHERE class_id=? ORDER BY start_time ASC",
  ).all(classId);
  let sessions = sessionsRaw;
  try { sessions = require("./class-seats").decorateRows(db, sessionsRaw); } catch (e) {}

  const enrolls = db.prepare(
    "SELECT * FROM coach_term_enrollments WHERE class_id=? AND coach_id=? ORDER BY created_at ASC",
  ).all(classId, coachId);
  const students = [];
  let receivable = 0;
  let received = 0;
  for (const e of enrolls) {
    const stu = db.prepare("SELECT student_name, phone, email, student_no, future_booking_id, matched_user_id, claimed_by_user_id FROM student_onboarding_invites WHERE id=?").get(e.student_id);
    const view = enrollmentView(db, e, stu);
    view.student_no = (stu && stu.student_no) || ensureStudentNo(db, coachId, e.student_id);
    view.future_booking_id = stu && stu.future_booking_id ? stu.future_booking_id : null;
    const moneyNow = studentMoney(view, unit);
    view.receivable = moneyNow.receivable;
    view.outstanding = moneyNow.outstanding;
    if (view.purchased_sessions != null) receivable += view.purchased_sessions * unit;
    if (view.amount_received != null) received += view.amount_received;
    const marks = {};
    for (const a of db.prepare("SELECT schedule_id, status, deducted, overage FROM coach_term_attendance WHERE enrollment_id=?").all(e.id)) {
      marks[a.schedule_id] = { status: a.status, deducted: Number(a.deducted) === 1, overage: Number(a.overage) === 1 };
    }
    view.attendance = marks;
    Object.assign(view, attendanceRateOf(marks, sessions, nowMs));
    students.push(view);
  }
  receivable = Math.round(receivable * 100) / 100;
  received = Math.round(received * 100) / 100;
  const outstanding = Math.round((receivable - received) * 100) / 100;

  return {
    status: 200,
    body: {
      success: true,
      class: {
        id: cls.id,
        title: cls.title,
        class_no: classNo,
        price_per_session: unit,
        total_sessions: Math.max(1, Number(cls.total_sessions) || sessions.length || 1),
        booking_open: Number(cls.booking_open) || 0,
        max_participants: Number(cls.max_participants) || 0,
        visibility: owned.published ? "public" : "internal",
        can_edit: !!owned.can_edit,
        completed: cls.completed_at ? 1 : 0,
        completed_at: cls.completed_at || null,
        term_operating_mode: Number(cls.term_operating_mode) === 1 ? 1 : 0,
      },
      money: { receivable, received, outstanding },
      students,
      default_session_id: (access.defaultTermSession(sessions, nowMs) || {}).id || null,
      sessions: sessions.map((s) => {
        const counts = sessionCounts(db, s.id);
        const fingerprint = sessionFingerprint(db, classId, coachId, s.id);
        const settled = db.prepare(
          "SELECT * FROM coach_term_session_settlements WHERE class_id=? AND schedule_id=?",
        ).get(classId, s.id);
        return {
          id: s.id,
          label: classNo + " · " + hktDate(s.start_time),
          held: sessionHeld(s, nowMs),
          past: access.sessionIsPast(s, nowMs),
          completed: access.sessionIsPast(s, nowMs) ? 1 : 0,
          start_time: s.start_time,
          end_time: s.end_time,
          status: s.status,
          session_state: access.sessionIsPast(s, nowMs) ? "completed" : (s.session_state || "scheduled"),
          session_content: s.session_content || "",
          remaining_seats: s.remaining_seats,
          can_publish_leftover: s.can_publish_leftover,
          platform_listing: s.platform_listing,
          capacity: s.capacity,
          own_seats: s.own_seats,
          present: counts.present,
          leave: counts.leave,
          absent: counts.absent,
          settlement: settlementView(settled, fingerprint),
          makeup_visitors: (() => {
            try { return require("./coach-makeup").visitorsForSchedule(db, classId, s.id); } catch (e) { return []; }
          })(),
        };
      }),
      leave_makeups: (() => {
        try {
          const rec = require("./coach-makeup").coachRecords(db, actor, classId);
          return (rec.body && rec.body.records) || [];
        } catch (e) { return []; }
      })(),
    },
  };
}

function termCountForClass(db, classId) {
  try {
    ensureSchema(db);
    const row = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classId);
    return Number(row && row.n) || 0;
  } catch (e) {
    return 0;
  }
}

function termCountForSchedule(db, scheduleId) {
  try {
    ensureSchema(db);
    const row = db.prepare("SELECT class_id FROM class_schedules WHERE id=?").get(scheduleId);
    if (!row) return 0;
    return termCountForClass(db, row.class_id);
  } catch (e) {
    return 0;
  }
}

module.exports = {
  ensureSchema,
  getBoard,
  enrollStudent,
  parseRosterLine,
  parseRosterText,
  previewImport,
  importRoster,
  updateEnrollment,
  markAttendance,
  markSessionAllPresent,
  undoSessionBulkPresent,
  confirmSession,
  unmarkedReview,
  historyOf,
  suggestSessions,
  termCountForClass,
  termCountForSchedule,
  termDeductedOnDate,
  syncFromPackage,
  hktDate,
  decorateCoachClasses,
  ensureCoachNumbers,
  sessionIsPast: access.sessionIsPast,
  ownClass,
  ownEnrollment,
  recountEnrollment,
};

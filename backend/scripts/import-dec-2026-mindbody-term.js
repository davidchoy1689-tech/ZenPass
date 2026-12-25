#!/usr/bin/env node
/**
 * 身心伸展班 十二月份A班 2026 — 內部班名冊匯入
 *
 * 預設只預覽，唔寫庫。
 * 本機寫入：
 *   node scripts/import-dec-2026-mindbody-term.js --db /tmp/local.db --apply
 *
 * 生產寫入必須同時具備：
 *   --apply
 *   --coach-id <蔡振輝帳號>
 *   --confirm-production-write WRITE-DEC-2026-MINDBODY
 * 寫入前會先備份資料庫。預設仍然係 dry-run。
 * 唔會喺 app 啟動或部署時自動執行。
 * 唔會建立教練帳號，唔會公開呢班，唔會寫出席，唔會發明電話。
 *
 * 生產一次性步驟（要喺有生產資料庫嘅機器上執行）：
 *   1. 先 dry-run，確認只有一個蔡振輝，同十二月班是否已存在
 *   2. 確認備份成功
 *   3. 先至 --apply 加確認字串
 *   4. 核對 20 位學生、已收 5890、booking_open=0、出席 0
 */
const fs = require("fs");
const path = require("path");

const CLASS_TITLE = "身心伸展班 十二月份A班 2026";
const COACH_NAME = "蔡振輝";
const PUBLIC_COACH_ID = "803c0fdf-a45d-41a5-a341-9c6248f1da48";
const CONFIRM_PHRASE = "WRITE-DEC-2026-MINDBODY";
const VENUE_NAME = "楓樹窩體育館（活動室）";
const VENUE_ADDRESS = "青衣楓樹窩路 1 號";
const PRICE = 95;
const SESSIONS = ["2026-12-01", "2026-12-08", "2026-12-15", "2026-12-29"];
const STUDENTS = [
  { name: "美娜", amount: 380, sessions: 4, method: "payme" },
  { name: "美美", amount: 380, sessions: 4, method: "payme" },
  { name: "惠貞", amount: 380, sessions: 4, method: null },
  { name: "Tanny", amount: 190, sessions: 2, method: "payme" },
  { name: "林美玲", amount: 380, sessions: 4, method: "payme" },
  { name: "秀珍", amount: 380, sessions: 4, method: null },
  { name: "Janet Ho", amount: 190, sessions: 2, method: null },
  { name: "Jenny 美華", amount: 380, sessions: 4, method: null },
  { name: "李紅蘭", amount: null, sessions: null, method: null },
  { name: "李群英", amount: 380, sessions: 4, method: "payme" },
  { name: "黃紫霞", amount: 285, sessions: 3, method: "payme" },
  { name: "Ki 其其", amount: 380, sessions: 4, method: "payme" },
  { name: "馬灼芳", amount: 380, sessions: 4, method: null },
  { name: "Stanley", amount: null, sessions: null, method: null },
  { name: "陳美玲", amount: 380, sessions: 4, method: "payme" },
  { name: "梁妙卿", amount: 380, sessions: 4, method: null },
  { name: "駱玉英", amount: null, sessions: null, method: null },
  { name: "李燦榮", amount: 380, sessions: 4, method: null },
  { name: "陳宇棠", amount: 285, sessions: 3, method: null },
  { name: "Sue Pang", amount: 380, sessions: 4, method: null },
];

function arg(name) {
  const i = process.argv.indexOf("--" + name);
  return i > -1 ? process.argv[i + 1] : "";
}
function hasFlag(name) {
  return process.argv.includes("--" + name);
}

function hkSlot(date) {
  return {
    start_time: date + "T04:00:00.000Z",
    end_time: date + "T06:00:00.000Z",
  };
}

function looksLikeProduction(dbPath) {
  const raw = String(dbPath || "");
  const resolved = path.resolve(raw);
  if (process.env.NODE_ENV === "production") return true;
  if (/zenpass\.hk/i.test(raw) || /zenpass\.hk/i.test(resolved)) return true;
  if (resolved === "/var/lib/zenpass/zenpass.db") return true;
  if (resolved === "/var/www/zenpass/backend/data/zenpass.db") return true;
  if (resolved === "/var/www/zenpass/data/zenpass.db") return true;
  if (/\/var\/www\//.test(resolved) || /\/home\/.*\/zenpass\.db$/.test(resolved)) return true;
  return false;
}

function recordedTotal() {
  return STUDENTS.reduce((sum, s) => sum + (s.amount == null ? 0 : s.amount), 0);
}

function listNamedCoaches(db) {
  return db.prepare(
    "SELECT id, name, email, is_coach, role FROM users WHERE name=?",
  ).all(COACH_NAME);
}

function findCoach(db, coachId) {
  const named = listNamedCoaches(db);
  const coaches = named.filter((r) => Number(r.is_coach) === 1);
  if (coachId) {
    const row = db.prepare("SELECT id, name, email, is_coach, role FROM users WHERE id=?").get(coachId);
    if (!row) return { error: "指定 coach-id 不存在", named_coaches: named };
    if (String(row.name) !== COACH_NAME) return { error: "指定帳號名稱不是蔡振輝", named_coaches: named };
    if (Number(row.is_coach) !== 1) return { error: "指定帳號不是已批核教練", named_coaches: named };
    if (coaches.length > 1) {
      return {
        error: "有多過一個蔡振輝教練帳號，停止匯入",
        coaches: coaches.map((r) => r.id),
        named_coaches: named,
      };
    }
    if (coaches.length === 1 && coaches[0].id !== row.id) {
      return { error: "指定 coach-id 不是唯一的蔡振輝教練帳號", named_coaches: named };
    }
    return { coach: row, named_coaches: named, coach_count: coaches.length };
  }
  if (!coaches.length) return { error: "資料庫入面搵唔到已批核教練蔡振輝", named_coaches: named };
  if (coaches.length > 1) {
    return { error: "有多過一個蔡振輝教練帳號，未指定 --coach-id，停止匯入", coaches: coaches.map((r) => r.id), named_coaches: named };
  }
  return { coach: coaches[0], named_coaches: named, coach_count: 1 };
}

function findClass(db, coachId) {
  return db.prepare(
    "SELECT * FROM classes WHERE coach_id=? AND title=? AND COALESCE(status,'active') <> 'deleted'",
  ).all(coachId, CLASS_TITLE);
}

function planImport(db, opts = {}) {
  const found = findCoach(db, opts.coachId || "");
  if (found.error) {
    return {
      ok: false,
      error: found.error,
      coaches: found.coaches || [],
      named_coaches: found.named_coaches || [],
      would_write: null,
    };
  }
  const coach = found.coach;
  const existing = findClass(db, coach.id);
  if (existing.length > 1) {
    return { ok: false, error: "同一教練有多過一個同名十二月班，停止匯入", class_ids: existing.map((c) => c.id) };
  }
  const cls = existing[0] || null;
  if (cls && Number(cls.booking_open) === 1) {
    return { ok: false, error: "同名班已經公開，唔會改公開班，亦唔會把內部名冊寫入公開班", class_id: cls.id };
  }
  const sessions = cls
    ? db.prepare("SELECT id, start_time, end_time, booking_open, platform_listing FROM class_schedules WHERE class_id=? ORDER BY start_time").all(cls.id)
    : [];
  const roster = [];
  for (const stu of STUDENTS) {
    const matches = db.prepare(
      "SELECT id, student_name, phone FROM student_onboarding_invites WHERE coach_id=? AND student_name=? AND archived_at IS NULL",
    ).all(coach.id, stu.name);
    if (matches.length > 1) {
      return { ok: false, error: "學生姓名重複，未有電話可分辨：" + stu.name };
    }
    const existingStu = matches[0] || null;
    let enrollment = null;
    if (cls && existingStu) {
      enrollment = db.prepare(
        "SELECT id, purchased_sessions, amount_cents, payment_method FROM coach_term_enrollments WHERE class_id=? AND student_id=?",
      ).get(cls.id, existingStu.id) || null;
    }
    roster.push({
      name: stu.name,
      amount: stu.amount,
      purchased_sessions: stu.sessions,
      payment_method: stu.method,
      phone: "",
      student_exists: !!existingStu,
      enrollment_exists: !!enrollment,
    });
  }
  return {
    ok: true,
    coach: { id: coach.id, name: coach.name, email: coach.email || "" },
    coach_count: found.coach_count || 1,
    named_coaches: (found.named_coaches || []).map((r) => ({ id: r.id, name: r.name, is_coach: r.is_coach })),
    class_exists: !!cls,
    class_id: cls ? cls.id : null,
    class_booking_open: cls ? Number(cls.booking_open) || 0 : 0,
    existing_sessions: sessions.map((s) => s.start_time),
    would_write: {
      class: {
        title: CLASS_TITLE,
        venue_name: VENUE_NAME,
        venue_address: VENUE_ADDRESS,
        duration: 120,
        price_hkd: PRICE,
        total_sessions: 4,
        max_participants: 20,
        booking_open: 0,
        visibility: "internal",
        sessions: SESSIONS.map((d) => Object.assign({ date: d, weekday: "Tuesday", time: "12:00-14:00 Asia/Hong_Kong" }, hkSlot(d))),
      },
      students: roster,
      recorded_receipts_total: recordedTotal(),
      attendance_marks: 0,
      phones_invented: 0,
      publish: false,
    },
  };
}

function applyImport(db, plan) {
  const { v4: uuidv4 } = require("uuid");
  require("../src/services/class-seats").ensureSeatSchema(db);
  require("../src/services/coach-students").ensureSchema(db);
  require("../src/services/coach-term").ensureSchema(db);
  try {
    const cols = db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name);
    if (!cols.includes("min_participants")) db.exec("ALTER TABLE classes ADD COLUMN min_participants INTEGER DEFAULT 1");
  } catch (e) {}

  const coachId = plan.coach.id;
  let classId = plan.class_id;
  const credits = Math.max(3, require("../src/utils/credits-cost").hkdToCredits(PRICE));

  const tx = db.transaction(() => {
    if (!classId) {
      classId = uuidv4();
      db.prepare(
        `INSERT INTO classes (id, coach_id, title, description, category, difficulty,
           duration, max_participants, price_hkd, credits_cost, venue_name, venue_address,
           status, booking_open, min_participants, total_sessions, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'active', 0, 1, 4, datetime('now'), datetime('now'))`,
      ).run(
        classId, coachId, CLASS_TITLE, "內部期班，未放上平台收生。", "身心伸展", "beginner",
        120, 20, PRICE, credits, VENUE_NAME, VENUE_ADDRESS,
      );
    } else {
      db.prepare(
        "UPDATE classes SET booking_open=0, price_hkd=?, duration=120, total_sessions=4, max_participants=CASE WHEN COALESCE(max_participants,0) < 20 THEN 20 ELSE max_participants END, venue_name=?, venue_address=?, updated_at=datetime('now') WHERE id=? AND coach_id=?",
      ).run(PRICE, VENUE_NAME, VENUE_ADDRESS, classId, coachId);
    }

    const existingSessions = db.prepare("SELECT id, start_time FROM class_schedules WHERE class_id=?").all(classId);
    const have = new Set(existingSessions.map((s) => String(s.start_time).slice(0, 10) === "" ? "" : require("../src/services/coach-term").hktDate(s.start_time)));
    for (const date of SESSIONS) {
      if (have.has(date)) continue;
      const slot = hkSlot(date);
      db.prepare(
        `INSERT INTO class_schedules (id, class_id, start_time, end_time, max_participants, enrolled_count, status, booking_open, own_reserved, platform_listing, created_at)
         VALUES (?,?,?,?,20,0,'available',0,0,0,datetime('now'))`,
      ).run(uuidv4(), classId, slot.start_time, slot.end_time);
    }

    const term = require("../src/services/coach-term");
    for (const stu of STUDENTS) {
      const matches = db.prepare(
        "SELECT id FROM student_onboarding_invites WHERE coach_id=? AND student_name=? AND archived_at IS NULL",
      ).all(coachId, stu.name);
      let studentId = matches[0] && matches[0].id;
      if (!studentId) {
        const created = term.enrollStudent(db, { id: coachId, role: "coach" }, classId, { name: stu.name });
        if (created.error) throw new Error(created.error);
        studentId = created.body.student_id;
      } else {
        const enrolled = term.enrollStudent(db, { id: coachId, role: "coach" }, classId, { student_id: studentId });
        if (enrolled.error && enrolled.status !== 200) throw new Error(enrolled.error);
      }
      const enroll = db.prepare("SELECT id FROM coach_term_enrollments WHERE class_id=? AND student_id=?").get(classId, studentId);
      const amountCents = stu.amount == null ? null : Math.round(stu.amount * 100);
      db.prepare(
        "UPDATE coach_term_enrollments SET purchased_sessions=?, amount_cents=?, payment_method=? WHERE id=?",
      ).run(stu.sessions, amountCents, stu.method, enroll.id);
    }
    db.prepare("UPDATE classes SET booking_open=0 WHERE id=?").run(classId);
    db.prepare("UPDATE class_schedules SET booking_open=0, platform_listing=0 WHERE class_id=?").run(classId);
  });
  tx();
  return classId;
}

async function backupDatabase(db, dbPath, backupDir) {
  const dir = backupDir || path.join(path.dirname(path.resolve(dbPath)), "backups");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = path.join(dir, "zenpass-before-dec-import-" + stamp + ".db");
  await db.backup(dest);
  if (!fs.existsSync(dest) || fs.statSync(dest).size < 1) {
    throw new Error("備份失敗，未寫入十二月班");
  }
  const Database = require("better-sqlite3");
  const check = new Database(dest, { readonly: true });
  try {
    const row = check.prepare("PRAGMA integrity_check").get();
    const status = row && (row.integrity_check || row["integrity_check"]);
    if (String(status || "") !== "ok") throw new Error("備份完整性檢查失敗，未寫入十二月班");
  } finally {
    check.close();
  }
  return dest;
}

function verifyWrite(db, classId) {
  const cls = db.prepare("SELECT id, booking_open, price_hkd, total_sessions FROM classes WHERE id=?").get(classId);
  const students = db.prepare("SELECT COUNT(*) n FROM coach_term_enrollments WHERE class_id=?").get(classId).n;
  const received = db.prepare("SELECT COALESCE(SUM(amount_cents),0) n FROM coach_term_enrollments WHERE class_id=?").get(classId).n / 100;
  const attendance = db.prepare("SELECT COUNT(*) n FROM coach_term_attendance WHERE class_id=?").get(classId).n;
  const sessions = db.prepare("SELECT COUNT(*) n FROM class_schedules WHERE class_id=?").get(classId).n;
  const published = db.prepare(
    "SELECT COUNT(*) n FROM class_schedules WHERE class_id=? AND (COALESCE(booking_open,0)=1 OR COALESCE(platform_listing,0)=1)",
  ).get(classId).n;
  const blanks = db.prepare(
    `SELECT i.student_name AS name, e.purchased_sessions, e.amount_cents
       FROM coach_term_enrollments e
       JOIN student_onboarding_invites i ON i.id = e.student_id
      WHERE e.class_id=? AND i.student_name IN ('李紅蘭','Stanley','駱玉英')`,
  ).all(classId);
  const ok = !!cls
    && Number(cls.booking_open) === 0
    && Number(students) === 20
    && Number(received) === 5890
    && Number(attendance) === 0
    && Number(sessions) === 4
    && Number(published) === 0
    && blanks.length === 3
    && blanks.every((r) => r.purchased_sessions == null && r.amount_cents == null);
  return {
    ok,
    class_id: classId,
    booking_open: cls ? Number(cls.booking_open) : null,
    students: Number(students) || 0,
    received: Number(received) || 0,
    attendance: Number(attendance) || 0,
    sessions: Number(sessions) || 0,
    published_sessions: Number(published) || 0,
    blank_students: blanks,
  };
}

function productionWriteAllowed(dbPath) {
  if (!looksLikeProduction(dbPath)) return { ok: true, production: false };
  if (arg("confirm-production-write") !== CONFIRM_PHRASE) {
    return { ok: false, production: true, error: "生產寫入需要 --confirm-production-write " + CONFIRM_PHRASE };
  }
  if (!arg("coach-id")) {
    return { ok: false, production: true, error: "生產寫入需要 --coach-id，並核對只有一個蔡振輝" };
  }
  return { ok: true, production: true };
}

async function main() {
  const dbPath = arg("db") || process.env.DB_PATH || "";
  const apply = hasFlag("apply");
  if (!dbPath) {
    console.error("請用 --db 指定資料庫路徑。預設只預覽，唔會寫入。");
    process.exit(2);
  }
  if (!fs.existsSync(dbPath) && apply) {
    console.error("資料庫不存在，未建立新庫，亦未寫入。");
    process.exit(2);
  }
  if (!fs.existsSync(dbPath)) {
    console.log(JSON.stringify({
      dry_run: true,
      db: dbPath,
      db_exists: false,
      coach_in_repo: false,
      public_coach_id_hint: PUBLIC_COACH_ID,
      note: "未有呢個資料庫。公開網站可以見到教練蔡振輝，但倉庫本身冇生產帳號資料。匯入未執行。",
      would_write: {
        class_title: CLASS_TITLE,
        students: STUDENTS,
        recorded_receipts_total: recordedTotal(),
      },
    }, null, 2));
    return;
  }

  process.env.DB_PATH = dbPath;
  const Database = require("better-sqlite3");
  const db = new Database(dbPath);
  try {
    require("../src/services/coach-students").ensureSchema(db);
    require("../src/services/coach-term").ensureSchema(db);
    const plan = planImport(db, { coachId: arg("coach-id") });
    const out = Object.assign({
      dry_run: !apply,
      db: dbPath,
      applied: false,
      production_target: looksLikeProduction(dbPath),
    }, plan);
    if (!plan.ok) {
      console.log(JSON.stringify(out, null, 2));
      process.exit(1);
    }
    if (!apply) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    const gate = productionWriteAllowed(dbPath);
    if (!gate.ok) {
      console.error(gate.error + "。今次冇改任何資料。");
      process.exit(2);
    }
    let backupPath = "";
    if (gate.production || hasFlag("backup")) {
      backupPath = await backupDatabase(db, dbPath, arg("backup-dir"));
    }
    const classId = applyImport(db, plan);
    const verified = verifyWrite(db, classId);
    console.log(JSON.stringify({
      dry_run: false,
      applied: true,
      production_target: gate.production,
      backup: backupPath || null,
      verify: verified,
    }, null, 2));
    if (!verified.ok) process.exit(1);
  } finally {
    db.close();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  CLASS_TITLE,
  COACH_NAME,
  PUBLIC_COACH_ID,
  CONFIRM_PHRASE,
  STUDENTS,
  SESSIONS,
  recordedTotal,
  planImport,
  applyImport,
  looksLikeProduction,
  backupDatabase,
  verifyWrite,
  productionWriteAllowed,
  findCoach,
};

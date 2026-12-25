#!/usr/bin/env node
/**
 * 舊 SQLite trigger 用 RAISE(ABORT, "...") 雙引號字串。
 * DQS 關閉後，ALTER TABLE RENAME 會令羽毛球 schema 啟動失敗。
 * 呢份測試用獨立 sqlite，唔掂生產庫，亦唔改業務資料。
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const {
  repairLegacyQuotedTriggers,
  rewriteDoubleQuotedRaiseLiterals,
} = require("../src/services/financial-protection");
const teams = require("../src/services/badminton-teams");

let pass = 0;
let fail = 0;
const ok = (cond, msg, extra) => {
  if (cond) {
    console.log("  ✅ " + msg);
    pass++;
  } else {
    console.log("  ❌ " + msg, extra == null ? "" : extra);
    fail++;
  }
};

function triggerSql(db, name) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?")
    .get(name);
  return row ? row.sql : null;
}

function installLegacyQuotedTriggers(db) {
  db.exec(`
    CREATE TRIGGER protect_bookings_delete
    BEFORE DELETE ON bookings
    BEGIN
      SELECT RAISE(ABORT, "legacy delete blocked bookings");
    END;
  `);
  db.exec(`
    CREATE TRIGGER prevent_delete_bookings
    BEFORE DELETE ON bookings
    BEGIN
      SELECT RAISE(ABORT, "DELETE blocked on financial table: bookings");
    END;
  `);
  db.exec(`
    CREATE TRIGGER protect_audit_log_update
    BEFORE UPDATE ON audit_log
    BEGIN
      SELECT RAISE(ABORT, "legacy audit update blocked");
    END;
  `);
}

function installSingleQuotedTriggers(db) {
  db.exec(`
    CREATE TRIGGER protect_bookings_delete
    BEFORE DELETE ON bookings
    BEGIN
      SELECT RAISE(ABORT, 'legacy delete blocked bookings');
    END;
  `);
  db.exec(`
    CREATE TRIGGER prevent_delete_bookings
    BEFORE DELETE ON bookings
    BEGIN
      SELECT RAISE(ABORT, 'DELETE blocked on financial table: bookings');
    END;
  `);
}

function seedBusinessRows(db) {
  db.exec(`
    CREATE TABLE bookings (
      id TEXT PRIMARY KEY,
      status TEXT,
      amount REAL
    );
    CREATE TABLE audit_log (
      id TEXT PRIMARY KEY,
      description TEXT
    );
  `);
  db.prepare(
    "INSERT INTO bookings (id, status, amount) VALUES ('keep-booking', 'confirmed', 120)",
  ).run();
  db.prepare(
    "INSERT INTO audit_log (id, description) VALUES ('keep-audit', 'original')",
  ).run();
}

function oldBadmintonSessions(db) {
  db.exec(`CREATE TABLE badminton_team_sessions (
    id TEXT PRIMARY KEY,
    venue_id TEXT NOT NULL,
    court TEXT NOT NULL,
    skill_level TEXT NOT NULL,
    capacity INTEGER NOT NULL,
    price_credits REAL NOT NULL,
    start_time TEXT NOT NULL,
    end_time TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open',
    created_by TEXT NOT NULL
  )`);
  db.prepare(
    `INSERT INTO badminton_team_sessions
      (id, venue_id, court, skill_level, capacity, price_credits, start_time, end_time, created_by)
     VALUES ('old1','venue1','1號場','初級',4,10,'2026-12-20 10:00:00','2026-12-20 11:00:00','owner1')`,
  ).run();
}

console.log("\n🧪 legacy double-quoted RAISE triggers\n");

{
  const rewritten = rewriteDoubleQuotedRaiseLiterals(
    `CREATE TRIGGER t BEFORE DELETE ON bookings BEGIN SELECT RAISE(ABORT, "can't delete"); END`,
  );
  ok(
    rewritten.includes("RAISE(ABORT, 'can''t delete')") &&
      !rewritten.includes('"can\'t delete"'),
    "雙引號 RAISE 字串會改成等價單引號，並保留原本訊息",
    rewritten,
  );
}

{
  const db = new Database(":memory:");
  seedBusinessRows(db);
  installLegacyQuotedTriggers(db);
  const before = {
    protect: triggerSql(db, "protect_bookings_delete"),
    prevent: triggerSql(db, "prevent_delete_bookings"),
    audit: triggerSql(db, "protect_audit_log_update"),
  };
  ok(
    /RAISE\(ABORT,\s*"legacy delete blocked bookings"\)/.test(before.protect) &&
      /RAISE\(ABORT,\s*"DELETE blocked on financial table: bookings"\)/.test(
        before.prevent,
      ),
    "測試庫已裝上舊雙引號 protect_bookings_delete / prevent_delete_bookings",
    before,
  );

  let renameFailed = false;
  try {
    db.exec("ALTER TABLE bookings RENAME TO bookings__probe");
  } catch (e) {
    renameFailed = /no such column: "/.test(e.message);
  }
  ok(renameFailed, "未修補前，ALTER TABLE RENAME 會因舊雙引號 trigger 失敗");

  const result = repairLegacyQuotedTriggers(db);
  const afterProtect = triggerSql(db, "protect_bookings_delete");
  const afterPrevent = triggerSql(db, "prevent_delete_bookings");
  const afterAudit = triggerSql(db, "protect_audit_log_update");
  ok(
    result.count === 3 &&
      result.repaired.includes("protect_bookings_delete") &&
      result.repaired.includes("prevent_delete_bookings"),
    "啟動修補會改寫舊雙引號 trigger",
    result,
  );
  ok(
    /RAISE\(ABORT,\s*'legacy delete blocked bookings'\)/.test(afterProtect) &&
      /RAISE\(ABORT,\s*'DELETE blocked on financial table: bookings'\)/.test(
        afterPrevent,
      ) &&
      /RAISE\(ABORT,\s*'legacy audit update blocked'\)/.test(afterAudit) &&
      !/"legacy delete blocked bookings"/.test(afterProtect) &&
      !/"DELETE blocked on financial table: bookings"/.test(afterPrevent),
    "改寫後 trigger SQL 改用單引號字串",
    { afterProtect, afterPrevent, afterAudit },
  );

  const booking = db
    .prepare("SELECT id, status, amount FROM bookings WHERE id='keep-booking'")
    .get();
  ok(
    booking &&
      booking.id === "keep-booking" &&
      booking.status === "confirmed" &&
      Number(booking.amount) === 120 &&
      db.prepare("SELECT COUNT(*) c FROM bookings").get().c === 1,
    "修補唔會刪除或改寫 booking 業務資料",
    booking,
  );

  let deleteBlocked = false;
  let deleteMessage = "";
  try {
    db.prepare("DELETE FROM bookings WHERE id='keep-booking'").run();
  } catch (e) {
    deleteBlocked = true;
    deleteMessage = e.message;
  }
  ok(
    deleteBlocked &&
      /legacy delete blocked bookings|DELETE blocked on financial table: bookings/.test(
        deleteMessage,
      ) &&
      db.prepare("SELECT id FROM bookings WHERE id='keep-booking'").get(),
    "修補後刪除受保護 bookings 仍然被阻止",
    deleteMessage,
  );

  let updateBlocked = false;
  try {
    db.prepare("UPDATE audit_log SET description='changed' WHERE id='keep-audit'").run();
  } catch (e) {
    updateBlocked = /legacy audit update blocked/.test(e.message);
  }
  ok(
    updateBlocked &&
      db.prepare("SELECT description FROM audit_log WHERE id='keep-audit'").get()
        .description === "original",
    "修補後 audit_log UPDATE 保護仍然有效",
  );

  const second = repairLegacyQuotedTriggers(db);
  ok(second.count === 0, "已經修好的 trigger 再次修補會保持不變", second);
  db.close();
}

{
  const db = new Database(":memory:");
  seedBusinessRows(db);
  installSingleQuotedTriggers(db);
  db.exec(`
    CREATE TRIGGER keep_valid_ident
    BEFORE DELETE ON bookings
    BEGIN
      SELECT RAISE(ABORT, 'already valid');
    END;
  `);
  const before = {
    protect: triggerSql(db, "protect_bookings_delete"),
    prevent: triggerSql(db, "prevent_delete_bookings"),
    valid: triggerSql(db, "keep_valid_ident"),
  };
  const result = repairLegacyQuotedTriggers(db);
  ok(
    result.count === 0 &&
      triggerSql(db, "protect_bookings_delete") === before.protect &&
      triggerSql(db, "prevent_delete_bookings") === before.prevent &&
      triggerSql(db, "keep_valid_ident") === before.valid,
    "本身已係單引號或合法的 trigger 唔會被改寫",
    { result, before },
  );
  db.close();
}

{
  const db = new Database(":memory:");
  seedBusinessRows(db);
  installLegacyQuotedTriggers(db);
  oldBadmintonSessions(db);

  let unrepairedFailed = false;
  try {
    teams.ensureSchema(db);
  } catch (e) {
    unrepairedFailed = /protect_bookings_delete|no such column: "/.test(e.message);
  }
  ok(
    unrepairedFailed,
    "未修補時，需要 ALTER TABLE RENAME 的羽毛球 schema setup 會失敗",
  );

  repairLegacyQuotedTriggers(db);
  let schemaOk = false;
  let schemaErr = null;
  try {
    teams.ensureSchema(db);
    schemaOk = true;
  } catch (e) {
    schemaErr = e.message;
  }
  const kept = db
    .prepare("SELECT id, venue_id FROM badminton_team_sessions WHERE id='old1'")
    .get();
  const venue = db
    .prepare("PRAGMA table_info(badminton_team_sessions)")
    .all()
    .find((c) => c.name === "venue_id");
  ok(
    schemaOk &&
      kept &&
      kept.venue_id === "venue1" &&
      venue &&
      Number(venue.notnull) === 0,
    "修補後羽毛球 schema setup 可以完成，舊場次仍在",
    { schemaErr, kept, venue },
  );
  ok(
    db.prepare("SELECT id FROM bookings WHERE id='keep-booking'").get(),
    "羽毛球 schema setup 之後 booking 資料仍然在",
  );
  db.close();
}

{
  const indexSrc = fs.readFileSync(
    path.join(__dirname, "../src/index.js"),
    "utf8",
  );
  const initSrc = fs.readFileSync(
    path.join(__dirname, "../src/config/init-db.js"),
    "utf8",
  );
  const repairAt = indexSrc.indexOf("repairLegacyQuotedTriggers");
  const badmintonAt = indexSrc.indexOf(
    'require("./services/badminton-teams").ensureSchema',
  );
  const installAt = indexSrc.indexOf("installDeleteTriggers()");
  const initRepairAt = initSrc.indexOf("repairLegacyQuotedTriggers");
  const initRenameAt = initSrc.indexOf("ALTER TABLE users__new RENAME TO users");
  ok(
    repairAt !== -1 &&
      badmintonAt !== -1 &&
      repairAt < badmintonAt &&
      installAt > badmintonAt,
    "index.js 會在 badminton schema migration 之前修補舊 trigger",
    { repairAt, badmintonAt, installAt },
  );
  ok(
    initRepairAt !== -1 && initRenameAt !== -1 && initRepairAt < initRenameAt,
    "init-db.js 會在 users 表 RENAME 之前修補舊 trigger",
    { initRepairAt, initRenameAt },
  );
}

{
  const tmp = path.join(
    os.tmpdir(),
    "zenpass-legacy-triggers-" + Date.now() + "-" + process.pid + ".db",
  );
  const db = new Database(tmp);
  seedBusinessRows(db);
  installLegacyQuotedTriggers(db);
  oldBadmintonSessions(db);
  db.close();

  const reopened = new Database(tmp);
  repairLegacyQuotedTriggers(reopened);
  let schemaOk = false;
  try {
    teams.ensureSchema(reopened);
    schemaOk = true;
  } catch (e) {
    schemaOk = false;
    console.log("    reopen ensureSchema:", e.message);
  }
  ok(schemaOk, "還原後重開資料庫，修補完羽毛球 schema setup 仍然可以完成");
  reopened.close();
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      fs.unlinkSync(tmp + suffix);
    } catch (e) {}
  }
}

console.log(fail ? `\n❌ ${fail} 項失敗，${pass} 項通過` : `\n✅ 全部通過（${pass}）`);
process.exit(fail ? 1 : 0);

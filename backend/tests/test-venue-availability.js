#!/usr/bin/env node
/** 場地可用性共用層 tests（2026-12-07） */
const fs = require("fs");
const os = require("os");
const path = require("path");
const Database = require("better-sqlite3");
const assert = require("assert");

const tmp = path.join(os.tmpdir(), "zenpass-vavail-" + Date.now() + ".db");
const db = new Database(tmp);
db.exec(`
CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, business_hours TEXT);
CREATE TABLE classes (id TEXT PRIMARY KEY, title TEXT, partner_venue_id TEXT, status TEXT DEFAULT 'active');
CREATE TABLE class_schedules (id TEXT PRIMARY KEY, class_id TEXT, start_time TEXT, end_time TEXT, status TEXT DEFAULT 'available');
CREATE TABLE venue_rentals (id TEXT PRIMARY KEY, venue_id TEXT, start_time TEXT, end_time TEXT, status TEXT);
CREATE TABLE venue_blackouts (id TEXT PRIMARY KEY, venue_id TEXT, start_time TEXT, end_time TEXT, reason TEXT);
`);
db.prepare("INSERT INTO partner_venues (id,name,business_hours) VALUES ('v1','測試場',?)").run("{}");
db.prepare("INSERT INTO venue_blackouts VALUES ('bo1','v1','2026-12-10 06:00:00','2026-12-10 07:00:00','維修')").run();
db.prepare("INSERT INTO classes (id,title,partner_venue_id) VALUES ('c1','木柱班','v1')").run();
db.prepare("INSERT INTO class_schedules VALUES ('cs1','c1','2026-12-10 08:00:00','2026-12-10 09:00:00','available')").run();
db.prepare("INSERT INTO venue_rentals VALUES ('r1','v1','2026-12-10 10:00:00','2026-12-10 11:00:00','confirmed')").run();

const {
  businessHours,
  findVenueConflict,
  venueBlockedSlots,
} = require("../src/services/venue-availability");

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log("  ✅ " + name);
  } catch (e) {
    fail++;
    console.log("  ❌ " + name + " — " + e.message);
  }
}

console.log("🧪 場地可用性 tests");
ok("預設 business_hours = 09:00–22:00", () => {
  const h = businessHours({ business_hours: "{}" });
  assert.strictEqual(h.default.open, 540);
  assert.strictEqual(h.default.close, 1320);
});
ok("空閒時段可租", () => {
  assert.strictEqual(findVenueConflict(db, "v1", "2026-12-10T03:00:00Z", "2026-12-10T04:00:00Z"), null);
});
ok("營業時間外 → OUTSIDE_BUSINESS_HOURS", () => {
  const c = findVenueConflict(db, "v1", "2026-12-10T00:00:00Z", "2026-12-10T01:00:00Z");
  assert.strictEqual(c && c.code, "OUTSIDE_BUSINESS_HOURS");
});
ok("Blackout → VENUE_BLACKOUT", () => {
  const c = findVenueConflict(db, "v1", "2026-12-10T06:30:00Z", "2026-12-10T07:30:00Z");
  assert.strictEqual(c && c.code, "VENUE_BLACKOUT");
});
ok("課堂撞期 → VENUE_CLASS_CONFLICT", () => {
  const c = findVenueConflict(db, "v1", "2026-12-10T08:30:00Z", "2026-12-10T09:30:00Z");
  assert.strictEqual(c && c.code, "VENUE_CLASS_CONFLICT");
});
ok("租場撞期 → VENUE_RENTAL_CONFLICT", () => {
  const c = findVenueConflict(db, "v1", "2026-12-10T10:30:00Z", "2026-12-10T11:30:00Z");
  assert.strictEqual(c && c.code, "VENUE_RENTAL_CONFLICT");
});
ok("緊接時段（10:00–11:00 後 11:00 開始）唔算撞", () => {
  assert.strictEqual(findVenueConflict(db, "v1", "2026-12-10T11:00:00Z", "2026-12-10T12:00:00Z"), null);
});
ok("excludeRentalId 可排除自己", () => {
  assert.strictEqual(
    findVenueConflict(db, "v1", "2026-12-10T10:30:00Z", "2026-12-10T11:30:00Z", { excludeRentalId: "r1" }),
    null,
  );
});
ok("指定星期一 10:00–18:00", () => {
  db.prepare("UPDATE partner_venues SET business_hours=? WHERE id='v1'").run(
    JSON.stringify({ mon: { open: "10:00", close: "18:00" } }),
  );
  assert.strictEqual(findVenueConflict(db, "v1", "2026-12-14T02:00:00Z", "2026-12-14T03:00:00Z"), null); // 10–11 HKT
  const c = findVenueConflict(db, "v1", "2026-12-14T01:00:00Z", "2026-12-14T02:00:00Z"); // 09–10 HKT
  assert.strictEqual(c && c.code, "OUTSIDE_BUSINESS_HOURS");
});
ok("blocked slots 回傳 classes/blackouts/rentals", () => {
  const b = venueBlockedSlots(db, "v1", "2026-12-10T00:00:00Z", "2026-12-11T00:00:00Z");
  assert.ok(b.classes.length >= 1);
  assert.ok(b.blackouts.length >= 1);
  assert.ok(b.rentals.length >= 1);
});

db.close();
try { fs.unlinkSync(tmp); } catch (e) {}
console.log(fail ? `\n❌ ${fail} 項失敗` : "\n✅ 全部通過");
process.exit(fail ? 1 : 0);

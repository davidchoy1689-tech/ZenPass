#!/usr/bin/env node
/**
 * 羽毛球組隊 v2：最低人數／截止／候補／轉位／點名／天氣取消／賽果 Elo／排名／自動配對。
 * 用獨立 sqlite 檔，唔會掂生產庫；只會新增 ledger 行，唔會改舊行。
 */
process.env.JWT_SECRET = "badminton-team-v2-test-secret-0123456789abcdef";
process.env.DB_PATH = require("path").join(require("os").tmpdir(), "zenpass-bmt-v2-" + Date.now() + "-" + process.pid + ".db");

const fs = require("fs");
const express = require("express");
const jwt = require("jsonwebtoken");
const { getDb, closeDb } = require("../src/services/database");
const teams = require("../src/services/badminton-teams");
const venueSettlement = require("../src/services/venue-settlement");
const { findVenueConflict, teamSessionsBlocking } = require("../src/services/venue-availability");

const db = getDb();
db.exec(`
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT,
  name TEXT,
  phone TEXT,
  role TEXT,
  is_coach INTEGER DEFAULT 0,
  coach_verified INTEGER DEFAULT 0,
  partner_id TEXT,
  credits REAL DEFAULT 0,
  membership_type TEXT,
  avatar_url TEXT,
  token_version INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  updated_at TEXT
);
CREATE TABLE partner_venues (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  owner_id TEXT,
  email TEXT,
  name TEXT,
  category TEXT,
  facilities TEXT,
  status TEXT,
  business_hours TEXT,
  district TEXT,
  address TEXT,
  commission_rate REAL DEFAULT 0
);
CREATE TABLE classes (
  id TEXT PRIMARY KEY,
  title TEXT,
  partner_venue_id TEXT,
  status TEXT DEFAULT 'active'
);
CREATE TABLE class_schedules (
  id TEXT PRIMARY KEY,
  class_id TEXT,
  start_time TEXT,
  end_time TEXT,
  status TEXT DEFAULT 'available'
);
CREATE TABLE venue_rentals (
  id TEXT PRIMARY KEY,
  venue_id TEXT,
  coach_id TEXT,
  start_time TEXT,
  end_time TEXT,
  price_hkd REAL DEFAULT 0,
  status TEXT,
  payment_status TEXT DEFAULT 'paid',
  commission_rate REAL DEFAULT 0.15,
  commission_amount REAL DEFAULT 0,
  venue_earned REAL DEFAULT 0,
  court TEXT
);
CREATE TABLE credit_transactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('earn','spend','refund','adjust')),
  credits REAL NOT NULL,
  balance_after REAL NOT NULL,
  source TEXT,
  reference_id TEXT,
  description TEXT,
  actor_id TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT,
  type TEXT,
  title TEXT,
  message TEXT,
  data TEXT,
  is_read INTEGER DEFAULT 0,
  created_at TEXT DEFAULT (datetime('now'))
);
`);
teams.ensureSchema(db);

function addUser(id, name, role, partnerId, credits, phone) {
  db.prepare(
    `INSERT INTO users (id, email, name, phone, role, partner_id, credits, token_version, is_active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)`,
  ).run(id, id + "@t.hk", name, phone || "60000000", role, partnerId, credits);
}
addUser("owner1", "場主", "partner_owner", "venue1", 0);
addUser("owner2", "瑜伽場主", "partner_owner", "venue2", 0);
addUser("booker", "訂場人", "coach", null, 0);
addUser("stu1", "學員一", "user", null, 40.25, "61111111");
addUser("stu2", "學員二", "user", null, 60, "62222222");
addUser("stu3", "學員三", "user", null, 60, "63333333");
addUser("stu4", "學員四", "user", null, 60, "64444444");
addUser("stu5", "學員五", "user", null, 60, "65555555");
addUser("stu6", "學員六", "user", null, 60, "66666666");
addUser("stu_low", "學員不足", "user", null, 12.24, "67777777");
addUser("stu_out", "程度不符", "user", null, 40, "68888881");
addUser("stu_out2", "程度不符二", "user", null, 40, "68888882");
addUser("stu_out_low", "程度不符不足", "user", null, 5, "68888883");

db.prepare(
  "INSERT INTO partner_venues (id, user_id, owner_id, email, name, category, facilities, status, business_hours, district, commission_rate) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
).run("venue1", "owner1", "owner1", "owner1@t.hk", "青衣羽毛球中心", "羽毛球", "羽毛球場 4 個", "active", "{}", "葵青", 0.2);
db.prepare(
  "INSERT INTO partner_venues (id, user_id, owner_id, email, name, category, facilities, status, business_hours, district, commission_rate) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
).run("venue2", "owner2", "owner2", "owner2@t.hk", "寧靜瑜伽", "瑜伽", "", "active", "{}", "中西區", 0.2);

const opening = {
  id: "opening-stu1",
  user_id: "stu1",
  type: "adjust",
  credits: 40.25,
  balance_after: 40.25,
  source: "opening",
  reference_id: null,
  description: "期初結餘",
  actor_id: null,
};
db.prepare(
  `INSERT INTO credit_transactions (id, user_id, type, credits, balance_after, source, reference_id, description, actor_id)
   VALUES (@id, @user_id, @type, @credits, @balance_after, @source, @reference_id, @description, @actor_id)`,
).run(opening);

const token = (id, role) => jwt.sign({ id, role, tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const T = {
  owner: token("owner1", "partner_owner"),
  owner2: token("owner2", "partner_owner"),
  booker: token("booker", "coach"),
  stu1: token("stu1", "user"),
  stu2: token("stu2", "user"),
  stu3: token("stu3", "user"),
  stu4: token("stu4", "user"),
  stu5: token("stu5", "user"),
  stu6: token("stu6", "user"),
  low: token("stu_low", "user"),
  out: token("stu_out", "user"),
  out2: token("stu_out2", "user"),
  outLow: token("stu_out_low", "user"),
};

let pass = 0;
let fail = 0;
function ok(cond, name, extra) {
  if (cond) {
    pass++;
    console.log("  ✅ " + name);
  } else {
    fail++;
    console.log("  ❌ " + name + (extra == null ? "" : " — " + (typeof extra === "string" ? extra : JSON.stringify(extra))));
  }
}
function creditsOf(id) {
  return db.prepare("SELECT credits FROM users WHERE id = ?").get(id).credits;
}
function snap(id) {
  return db
    .prepare(
      `SELECT id, user_id, type, credits, balance_after, source, reference_id, description, actor_id
         FROM credit_transactions WHERE id = ?`,
    )
    .get(id);
}
function atHour(hours) {
  const start = new Date(Date.now() + hours * 3600000);
  start.setUTCSeconds(0, 0);
  return { start_time: start.toISOString(), end_time: new Date(start.getTime() + 60 * 60000).toISOString() };
}
function hkMonth(iso) {
  const d = new Date(iso);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 7);
}
function hkDate(iso) {
  const d = new Date(iso);
  return new Date(d.getTime() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

const app = express();
app.use(express.json());
app.use("/api/badminton-teams", require("../src/routes/badminton-teams"));
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const call = (method, url, body, tk) =>
    fetch(base + url, {
      method,
      headers: { "content-type": "application/json", ...(tk ? { authorization: "Bearer " + tk } : {}) },
      body: body == null ? undefined : JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const post = (url, body, tk) => call("POST", url, body, tk);
  const get = (url, tk) => call("GET", url, null, tk);
  const patch = (url, body, tk) => call("PATCH", url, body, tk);

  try {
    console.log("🧪 開局權限、場地與參數");
    const slot = atHour(48);
    const range = { skill_min: "初級", skill_max: "初中" };
    const baseBody = { ...slot, court: "1號場", ...range, capacity: 4, min_players: 2, price_credits: 12.25, deadline_minutes_before: 60 };

    const notBadminton = await post("/api/badminton-teams", { ...baseBody, venue_id: "venue2" }, T.owner2);
    ok(notBadminton.status === 400 && notBadminton.body.code === "NOT_BADMINTON_VENUE", "非羽毛球場地不能開局", notBadminton.body);

    const noVenue = await post("/api/badminton-teams", baseBody, T.stu1);
    ok(noVenue.status === 403, "冇場地／冇租場的學生不能開局", noVenue.body);

    const badMin = await post("/api/badminton-teams", { ...baseBody, capacity: 4, min_players: 5 }, T.owner);
    ok(badMin.status === 400 && badMin.body.code === "INVALID_MIN_PLAYERS", "最低人數不可大過上限", badMin.body);

    const badDeadline = await post("/api/badminton-teams", { ...baseBody, join_deadline: slot.end_time }, T.owner);
    ok(badDeadline.status === 400 && badDeadline.body.code === "INVALID_DEADLINE", "截止時間要早過開場", badDeadline.body);

    const created = await post("/api/badminton-teams", baseBody, T.owner);
    ok(created.status === 201 && created.body.session.status === "open", "場主開立場次", created.body);
    const sid = created.body.session.id;
    ok(created.body.session.min_players === 2 && created.body.session.capacity === 4, "最低成局人數與上限分開設定", created.body.session);
    ok(created.body.session.skill_min === "初級" && created.body.session.skill_max === "初中", "程度可揀 7 級範圍", created.body.session);
    ok(created.body.session.price_credits === 12.25 && created.body.session.price_hkd === 122.5, "價錢 2 位小數，1 Credit = HK$10", created.body.session);

    const courts = await get("/api/badminton-teams/courts?venue_id=venue1");
    ok(courts.status === 200 && courts.body.venue.courts.length === 4 && courts.body.venue.courts[0] === "1號場", "由場地實際球場名單揀場號", courts.body);

    // 訂場人（已租用該場地）可以開局，並連結租場
    const rentalSlot = atHour(96);
    const rentStart = new Date(new Date(rentalSlot.start_time).getTime() - 3600000);
    const rentEnd = new Date(new Date(rentalSlot.end_time).getTime() + 3600000);
    db.prepare(
      "INSERT INTO venue_rentals (id, venue_id, coach_id, start_time, end_time, status) VALUES ('rent-booker','venue1','booker',?,?, 'confirmed')",
    ).run(teams.toSqlUtc(rentStart), teams.toSqlUtc(rentEnd));
    const bookerRes = await post("/api/badminton-teams", { ...rentalSlot, venue_id: "venue1", court: "2號場", skill_level: "不限", capacity: 4, price_credits: 10 }, T.booker);
    ok(bookerRes.status === 201, "訂場開局的人可以用自己租場開局", bookerRes.body);
    ok(bookerRes.body.session.venue_id === "venue1", "場次連結正確場地", bookerRes.body.session);
    const noRentalVenue = await post("/api/badminton-teams", { ...atHour(100), venue_id: "venue1", court: "2號場", capacity: 4, price_credits: 10 }, T.booker);
    ok(noRentalVenue.status === 403, "租場時段以外不能開局", noRentalVenue.body);

    const otherCourt = await post("/api/badminton-teams", { ...baseBody, court: "2號場" }, T.owner);
    ok(otherCourt.status === 201, "同一場地另一個球場同時段可以開局", otherCourt.body);
    const sameCourt = await post("/api/badminton-teams", { ...baseBody, court: "1號場" }, T.owner);
    ok(sameCourt.status === 409 && sameCourt.body.code === "TEAM_COURT_CONFLICT", "同一球場撞期被拒", sameCourt.body);

    console.log("🧪 場外場地");
    const outSlot = atHour(200);
    const outside = await post("/api/badminton-teams", {
      ...outSlot, venue_name: "維多利亞公園體育館", court: "3號場",
      skill_min: "初級", skill_max: "初中", capacity: 4, min_players: 2, price_credits: 10,
    }, T.stu1);
    ok(outside.status === 201 && outside.body.session.venue_source === "outside" && outside.body.session.outside_venue === true, "學生可以只填場外場地名稱開局", outside.body);
    ok(!outside.body.session.venue_id && outside.body.session.venue_name === "維多利亞公園體育館" && outside.body.session.court === "3號場", "場外場次保存名稱同場號，冇合作場地 id", outside.body.session);
    const outsideAgain = await post("/api/badminton-teams", {
      ...outSlot, venue_name: "  維多利亞公園體育館  ", court: "3號場", capacity: 4, price_credits: 10,
    }, T.stu2);
    ok(outsideAgain.status === 409 && outsideAgain.body.code === "TEAM_COURT_CONFLICT", "同一場外名稱同場號撞期被拒", outsideAgain.body);
    const otherOutside = await post("/api/badminton-teams", {
      ...outSlot, venue_name: "鰂魚涌公園體育館", court: "3號場", capacity: 4, price_credits: 10,
    }, T.stu2);
    ok(otherOutside.status === 201 && otherOutside.body.session.venue_name === "鰂魚涌公園體育館", "另一個場外場地同時段可以開局", otherOutside.body);
    const zenSameTime = await post("/api/badminton-teams", { ...outSlot, court: "4號場", capacity: 4, price_credits: 10 }, T.owner);
    ok(zenSameTime.status === 201 && zenSameTime.body.session.venue_id === "venue1", "場外場次唔會擋住合作場地同時段開局", zenSameTime.body);
    const block = teamSessionsBlocking(db, "venue1", outSlot.start_time, outSlot.end_time, null);
    ok(!block || block.ref !== outside.body.session.id, "檔期檢查唔會把場外場次當成 ZenPass 場地佔用", block);
    const namedBypass = await post("/api/badminton-teams", {
      ...atHour(210), venue_id: "venue1", venue_name: "假康文署場", court: "1號場", capacity: 4, price_credits: 10,
    }, T.stu1);
    ok(namedBypass.status === 403 && namedBypass.body.code === "NO_VENUE_OR_RENTAL", "有 venue_id 但冇租場時，唔會變成場外場地", namedBypass.body);

    const clashSlot = atHour(220);
    const clashStart = teams.parseTime(clashSlot.start_time);
    const clashEnd = teams.parseTime(clashSlot.end_time);
    db.prepare("INSERT INTO classes (id, title, partner_venue_id, status) VALUES ('cls-block','擋期班','venue1','active')").run();
    db.prepare("INSERT INTO class_schedules (id, class_id, start_time, end_time, status) VALUES ('sch-block','cls-block',?,?, 'available')").run(teams.toSqlUtc(clashStart), teams.toSqlUtc(clashEnd));
    const outsideDuringClass = await post("/api/badminton-teams", {
      ...clashSlot, venue_name: "摩士公園體育館", court: "A場", capacity: 4, price_credits: 10,
    }, T.stu2);
    ok(outsideDuringClass.status === 201, "場外場地唔受 ZenPass 課堂檔期阻擋", outsideDuringClass.body);
    const partnerBlocked = await post("/api/badminton-teams", { ...clashSlot, court: "1號場", capacity: 4, price_credits: 10 }, T.owner);
    ok(partnerBlocked.status === 409 && partnerBlocked.body.code === "VENUE_CLASS_CONFLICT", "合作場地同時段仍然檢查檔期", partnerBlocked.body);
    const classHit = findVenueConflict(db, "venue1", clashSlot.start_time, clashSlot.end_time);
    ok(classHit && classHit.type === "class" && classHit.ref !== outsideDuringClass.body.session.id, "檔期衝突仍然係課堂，唔係場外組隊", classHit);

    console.log("🧪 招募中場次篩選");
    const openAll = await get("/api/badminton-teams/open");
    ok(openAll.status === 200 && openAll.body.sessions.length >= 4, "冇篩選時仍返回招募中場次", openAll.body.sessions.length);
    ok(
      openAll.body.sessions.some((s) => s.id === sid) &&
        openAll.body.sessions.some((s) => s.venue_name === "維多利亞公園體育館"),
      "冇篩選時合作場地同場外場地都列出",
      openAll.body.sessions.map((s) => s.venue_name),
    );
    const openDate = await get("/api/badminton-teams/open?date=" + hkDate(slot.start_time));
    ok(
      openDate.status === 200 &&
        openDate.body.sessions.length >= 1 &&
        openDate.body.sessions.every((s) => hkDate(s.start_time) === hkDate(slot.start_time)),
      "可以按日期篩選",
      openDate.body.sessions.map((s) => s.start_time),
    );
    ok(!openDate.body.sessions.some((s) => s.id === outside.body.session.id), "日期篩選唔會列出其他日子的場外場次");
    const openLevelHit = await get("/api/badminton-teams/open?level=" + encodeURIComponent("初級"));
    const openLevelMiss = await get("/api/badminton-teams/open?level=" + encodeURIComponent("中級"));
    ok(openLevelHit.body.sessions.some((s) => s.id === sid), "程度篩選包含範圍內場次", openLevelHit.body.sessions.map((s) => s.skill_level));
    ok(!openLevelMiss.body.sessions.some((s) => s.id === sid), "程度篩選排除範圍外場次", openLevelMiss.body.sessions.map((s) => s.id));
    const openVenueId = await get("/api/badminton-teams/open?venue_id=venue1");
    ok(
      openVenueId.body.sessions.length >= 1 && openVenueId.body.sessions.every((s) => s.venue_id === "venue1"),
      "venue_id 篩選仍然只返回該合作場地",
      openVenueId.body.sessions.map((s) => s.venue_id),
    );
    const openOutside = await get("/api/badminton-teams/open?venue=" + encodeURIComponent("維多利亞公園體育館"));
    ok(
      openOutside.status === 200 &&
        openOutside.body.sessions.length >= 1 &&
        openOutside.body.sessions.every((s) => s.venue_name === "維多利亞公園體育館") &&
        openOutside.body.sessions.some((s) => s.id === outside.body.session.id),
      "可以按場外場地名稱篩選",
      openOutside.body.sessions,
    );
    const openPartnerName = await get("/api/badminton-teams/open?venue=" + encodeURIComponent("青衣羽毛球中心"));
    ok(
      openPartnerName.body.sessions.length >= 1 && openPartnerName.body.sessions.every((s) => s.venue_name === "青衣羽毛球中心"),
      "可以按合作場地名稱篩選",
      openPartnerName.body.sessions.map((s) => s.venue_name),
    );
    const openCombo = await get(
      "/api/badminton-teams/open?date=" +
        hkDate(outSlot.start_time) +
        "&level=" +
        encodeURIComponent("初級") +
        "&venue=" +
        encodeURIComponent("維多利亞公園體育館"),
    );
    ok(
      openCombo.body.sessions.length === 1 && openCombo.body.sessions[0].id === outside.body.session.id,
      "日期、程度、場地可以一齊篩選",
      openCombo.body.sessions,
    );

    {
      const Database = require("better-sqlite3");
      const old = new Database(":memory:");
      old.exec(`CREATE TABLE badminton_team_sessions (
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
      old.prepare(
        `INSERT INTO badminton_team_sessions (id, venue_id, court, skill_level, capacity, price_credits, start_time, end_time, created_by)
         VALUES ('old1','venue1','1號場','初級',4,10,'2026-12-20 10:00:00','2026-12-20 11:00:00','owner1')`,
      ).run();
      teams.ensureSchema(old);
      const kept = old.prepare("SELECT venue_id, venue_source FROM badminton_team_sessions WHERE id='old1'").get();
      ok(kept && kept.venue_id === "venue1" && kept.venue_source === "partner", "舊場次遷移後仍然綁住合作場地", kept);
      const info = old.prepare("PRAGMA table_info(badminton_team_sessions)").all().find((c) => c.name === "venue_id");
      ok(info && Number(info.notnull) === 0, "遷移後 venue_id 可以留空");
      old.prepare(
        `INSERT INTO badminton_team_sessions
           (id, venue_id, outside_venue_name, venue_source, court, skill_level, capacity, min_players, price_credits, start_time, end_time, status, created_by)
         VALUES ('out-mig', NULL, '公園', 'outside', '1號場', '初級', 4, 2, 10, '2026-12-21 10:00:00', '2026-12-21 11:00:00', 'open', 'stu1')`,
      ).run();
      ok(old.prepare("SELECT outside_venue_name FROM badminton_team_sessions WHERE id='out-mig'").get().outside_venue_name === "公園", "遷移後可以寫入場外場次");
      old.close();
    }

    console.log("🧪 leftover 遷移恢復");
    {
      const Database = require("better-sqlite3");
      const path = require("path");
      const os = require("os");
      const { spawnSync } = require("child_process");

      function oldSessions(db) {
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
          `INSERT INTO badminton_team_sessions (id, venue_id, court, skill_level, capacity, price_credits, start_time, end_time, created_by)
           VALUES ('old1','venue1','1號場','初級',4,10,'2026-12-28 10:00:00','2026-12-28 11:00:00','owner1')`,
        ).run();
      }
      function bakTables(db, prefix) {
        return db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ?").all(prefix + "%").map((r) => r.name);
      }
      function bakIndexes(db, prefix) {
        return db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE ?").all(prefix + "%").map((r) => r.name);
      }
      function venueNullable(db) {
        const info = db.prepare("PRAGMA table_info(badminton_team_sessions)").all().find((c) => c.name === "venue_id");
        return info && Number(info.notnull) === 0;
      }
      function supportTables(db) {
        db.exec(`
          CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT, badminton_level TEXT);
          CREATE TABLE partner_venues (id TEXT PRIMARY KEY, name TEXT, district TEXT, status TEXT);
        `);
        db.prepare("INSERT INTO users (id, name) VALUES ('owner1','場主')").run();
        db.prepare("INSERT INTO partner_venues (id, name, district, status) VALUES ('venue1','青衣羽毛球中心','葵青','active')").run();
      }
      function recoveredHttp(dbPath) {
        const script = `
          process.env.JWT_SECRET = ${JSON.stringify(process.env.JWT_SECRET)};
          process.env.DB_PATH = ${JSON.stringify(dbPath)};
          const express = require("express");
          const app = express();
          app.use(express.json());
          app.use("/api/badminton-teams", require("./src/routes/badminton-teams"));
          const server = app.listen(0, async () => {
            const base = "http://127.0.0.1:" + server.address().port;
            const get = async (url) => {
              const r = await fetch(base + url);
              return { status: r.status, body: await r.json() };
            };
            try {
              const open = await get("/api/badminton-teams/open");
              const lb = await get("/api/badminton-teams/leaderboard");
              const missing = await get("/api/badminton-teams/profile/no-such-user");
              const matches = await get("/api/badminton-teams/old1/matches");
              process.stdout.write(JSON.stringify({ open, lb, missing, matches }));
              server.close();
              process.exit(0);
            } catch (e) {
              console.error(e && e.stack ? e.stack : e);
              process.exit(1);
            }
          });
        `;
        const ran = spawnSync(process.execPath, ["-e", script], {
          cwd: path.join(__dirname, ".."),
          encoding: "utf8",
          env: { ...process.env, DB_PATH: dbPath, JWT_SECRET: process.env.JWT_SECRET },
        });
        if (ran.status !== 0) return { error: ran.stderr || ran.stdout || "child failed" };
        try { return JSON.parse(ran.stdout); } catch (e) { return { error: ran.stdout || String(e) }; }
      }

      {
        const mem = new Database(":memory:");
        supportTables(mem);
        oldSessions(mem);
        mem.exec("CREATE TABLE badminton_team_sessions_pre_outside (id TEXT PRIMARY KEY, note TEXT)");
        mem.prepare("INSERT INTO badminton_team_sessions_pre_outside (id, note) VALUES ('leftover-row','keep-me')").run();
        const before = mem.prepare("SELECT COUNT(*) c FROM badminton_team_sessions").get().c;
        teams.ensureSchema(mem);
        ok(venueNullable(mem), "leftover pre_outside 表存在時仍可完成 venue_id 可空遷移");
        ok(mem.prepare("SELECT venue_id FROM badminton_team_sessions WHERE id='old1'").get().venue_id === "venue1", "leftover 表恢復後舊場次仍在");
        ok(mem.prepare("SELECT COUNT(*) c FROM badminton_team_sessions").get().c === before, "leftover 表恢復後場次行數不變");
        const baks = bakTables(mem, "badminton_team_sessions_pre_outside_bak_");
        ok(baks.length === 1 && mem.prepare("SELECT note FROM " + baks[0] + " WHERE id='leftover-row'").get().note === "keep-me", "leftover pre_outside 表改名保留，冇刪除", baks);
        ok(!mem.prepare("SELECT 1 FROM sqlite_master WHERE name='badminton_team_sessions_pre_outside'").get(), "遷移暫用名已釋放");
        const listed = teams.listOpen(mem, null, {});
        ok(Array.isArray(listed), "leftover 表恢復後 listOpen 可用", listed);
        let missingErr = null;
        try { teams.profile(mem, "no-such-user"); } catch (e) { missingErr = e; }
        ok(missingErr && missingErr.status === 404 && missingErr.message === "用戶不存在", "leftover 表恢復後缺失用戶係 404", missingErr && missingErr.message);
        mem.close();
      }

      {
        const mem = new Database(":memory:");
        oldSessions(mem);
        mem.exec("CREATE INDEX badminton_team_sessions_pre_outside ON badminton_team_sessions(court)");
        teams.ensureSchema(mem);
        ok(venueNullable(mem), "leftover pre_outside 索引存在時仍可完成遷移");
        ok(mem.prepare("SELECT id FROM badminton_team_sessions WHERE id='old1'").get().id === "old1", "leftover 索引恢復後舊場次仍在");
        const bakIdx = bakIndexes(mem, "badminton_team_sessions_pre_outside_bak_");
        ok(bakIdx.length === 1, "leftover pre_outside 索引改名保留，冇刪除", bakIdx);
        mem.close();
      }

      {
        const mem = new Database(":memory:");
        oldSessions(mem);
        mem.exec(`CREATE TABLE badminton_team_joins (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          credits_charged REAL NOT NULL,
          status TEXT NOT NULL DEFAULT 'joined' CHECK(status IN ('joined','refunded')),
          joined_at TEXT DEFAULT (datetime('now')),
          refunded_at TEXT
        )`);
        mem.prepare("INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status) VALUES ('j1','old1','stu1',10,'joined')").run();
        mem.exec("CREATE TABLE badminton_team_joins_v1 (id TEXT PRIMARY KEY, note TEXT)");
        mem.prepare("INSERT INTO badminton_team_joins_v1 (id, note) VALUES ('oldjoin','keep')").run();
        const beforeJoins = mem.prepare("SELECT COUNT(*) c FROM badminton_team_joins").get().c;
        teams.ensureSchema(mem);
        const joinSql = mem.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='badminton_team_joins'").get().sql;
        ok(joinSql.includes("'waitlist'"), "leftover joins_v1 存在時仍可完成 joins 遷移");
        ok(mem.prepare("SELECT status FROM badminton_team_joins WHERE id='j1'").get().status === "joined", "joins 遷移後原參加紀錄仍在");
        ok(mem.prepare("SELECT COUNT(*) c FROM badminton_team_joins").get().c === beforeJoins, "joins 遷移後行數不變");
        const baks = bakTables(mem, "badminton_team_joins_v1_bak_");
        ok(baks.length === 1 && mem.prepare("SELECT note FROM " + baks[0] + " WHERE id='oldjoin'").get().note === "keep", "leftover joins_v1 改名保留，冇刪除", baks);
        mem.close();
      }

      {
        const mem = new Database(":memory:");
        oldSessions(mem);
        teams.ensureSchema(mem);
        mem.exec("CREATE TABLE badminton_team_sessions_pre_outside (id TEXT PRIMARY KEY, note TEXT)");
        mem.prepare("INSERT INTO badminton_team_sessions_pre_outside (id, note) VALUES ('after-mig','keep-me')").run();
        mem.exec(`CREATE TABLE badminton_team_joins_v1 (
          id TEXT PRIMARY KEY, session_id TEXT NOT NULL, user_id TEXT NOT NULL,
          credits_charged REAL NOT NULL DEFAULT 0, status TEXT NOT NULL DEFAULT 'joined',
          joined_at TEXT, refunded_at TEXT, note TEXT
        )`);
        mem.prepare("INSERT INTO badminton_team_joins_v1 (id, session_id, user_id, credits_charged, status) VALUES ('missing-join','old1','stu9',10,'joined')").run();
        const before = mem.prepare("SELECT COUNT(*) c FROM badminton_team_sessions").get().c;
        teams.ensureSchema(mem);
        ok(mem.prepare("SELECT note FROM badminton_team_sessions_pre_outside WHERE id='after-mig'").get().note === "keep-me", "已遷移後 leftover pre_outside 保持原名同資料");
        ok(bakTables(mem, "badminton_team_sessions_pre_outside_bak_").length === 0, "已遷移後唔會再改 leftover pre_outside 名");
        ok(mem.prepare("SELECT COUNT(*) c FROM badminton_team_sessions").get().c === before, "已遷移後再跑 schema 場次行數不變");
        ok(mem.prepare("SELECT user_id FROM badminton_team_joins WHERE id='missing-join'").get().user_id === "stu9", "已遷移後會補回 leftover joins_v1 缺少的行");
        ok(mem.prepare("SELECT id FROM badminton_team_joins_v1 WHERE id='missing-join'").get().id === "missing-join", "補行後 leftover joins_v1 仍然保留");
        mem.close();
      }

      {
        const mem = new Database(":memory:");
        oldSessions(mem);
        mem.exec("ALTER TABLE badminton_team_sessions RENAME TO badminton_team_sessions_pre_outside");
        teams.ensureSchema(mem);
        ok(mem.prepare("SELECT venue_id FROM badminton_team_sessions WHERE id='old1'").get().venue_id === "venue1", "sessions 表缺失時會由 pre_outside 還原舊行");
        ok(!mem.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='badminton_team_sessions_pre_outside'").get(), "還原後唔會留下空白新表蓋住舊資料");
        ok(venueNullable(mem), "由 pre_outside 還原後仍會完成 venue_id 可空遷移");
        mem.close();
      }

      {
        const mem = new Database(":memory:");
        oldSessions(mem);
        const origExec = mem.exec.bind(mem);
        mem.exec = (sql) => {
          const result = origExec(sql);
          if (String(sql).includes("ALTER TABLE badminton_team_sessions RENAME TO badminton_team_sessions_pre_outside")) {
            throw new Error("simulated crash mid-migration");
          }
          return result;
        };
        let crashed = null;
        try { teams.ensureSchema(mem); } catch (e) { crashed = e; }
        mem.exec = origExec;
        ok(crashed && /simulated crash/.test(crashed.message), "可以模擬遷移中途失敗", crashed && crashed.message);
        const venue = mem.prepare("PRAGMA table_info(badminton_team_sessions)").all().find((c) => c.name === "venue_id");
        ok(venue && Number(venue.notnull) === 1, "中途失敗會回滾，venue_id 仍然 NOT NULL");
        ok(mem.prepare("SELECT id FROM badminton_team_sessions WHERE id='old1'").get().id === "old1", "中途失敗回滾後舊場次仍在");
        ok(!mem.prepare("SELECT 1 FROM sqlite_master WHERE name='badminton_team_sessions_pre_outside'").get(), "中途失敗回滾後唔會留下 pre_outside");
        teams.ensureSchema(mem);
        ok(venueNullable(mem) && mem.prepare("SELECT id FROM badminton_team_sessions WHERE id='old1'").get().id === "old1", "中途失敗後再次 ensureSchema 可以完成遷移");
        mem.close();
      }

      {
        const dbPath = path.join(os.tmpdir(), "zenpass-bmt-recover-" + Date.now() + "-" + process.pid + ".db");
        const fileDb = new Database(dbPath);
        supportTables(fileDb);
        oldSessions(fileDb);
        fileDb.exec("CREATE TABLE badminton_team_sessions_pre_outside (id TEXT PRIMARY KEY, note TEXT)");
        fileDb.prepare("INSERT INTO badminton_team_sessions_pre_outside (id, note) VALUES ('leftover-row','keep-me')").run();
        fileDb.close();
        const http = recoveredHttp(dbPath);
        ok(http.open && http.open.status === 200 && Array.isArray(http.open.body.sessions), "恢復後 GET /open 返回 200", http);
        ok(http.lb && http.lb.status === 200 && Array.isArray(http.lb.body.leaderboard), "恢復後 GET /leaderboard 返回 200", http.lb);
        ok(http.missing && http.missing.status === 404 && http.missing.body.error === "用戶不存在", "恢復後缺失用戶 profile 係 404 而唔係 500", http.missing);
        ok(http.matches && http.matches.status === 200 && Array.isArray(http.matches.body.matches), "恢復後 GET /:id/matches 返回 200", http.matches);
        for (const suffix of ["", "-wal", "-shm"]) {
          try { fs.unlinkSync(dbPath + suffix); } catch (e) {}
        }
      }
    }

    console.log("🧪 加入、候補、截止前退出、自動補上");
    const low = await post("/api/badminton-teams/" + sid + "/join", {}, T.low);
    ok(low.status === 400 && low.body.code === "INSUFFICIENT_CREDITS", "Credits 不足被拒", low.body);
    ok(creditsOf("stu_low") === 12.24, "不足時餘額不變");

    const join1 = await post("/api/badminton-teams/" + sid + "/join", {}, T.stu1);
    ok(join1.status === 200 && join1.body.credits_charged === 12.25, "學員一加入扣 12.25 Credits", join1.body);
    const spendRow = db.prepare("SELECT * FROM credit_transactions WHERE user_id='stu1' AND type='spend'").get();
    ok(spendRow && spendRow.source === "badminton_team" && spendRow.reference_id === join1.body.join_id, "扣款寫新流水");
    const spendSnap = snap(spendRow.id);
    ok(JSON.stringify(snap("opening-stu1")) === JSON.stringify(opening), "期初 ledger 行不變");

    const join2 = await post("/api/badminton-teams/" + sid + "/join", {}, T.stu2);
    const join3 = await post("/api/badminton-teams/" + sid + "/join", {}, T.stu3);
    const join4 = await post("/api/badminton-teams/" + sid + "/join", {}, T.stu4);
    ok(join2.status === 200 && join3.status === 200 && join4.status === 200, "學員二至四加入");
    ok(join4.body.session.status === "full" && join4.body.session.spots_left === 0, "滿額狀態 full", join4.body.session);

    const wait = await post("/api/badminton-teams/" + sid + "/join", {}, T.stu5);
    ok(wait.status === 200 && wait.body.waitlisted === true && wait.body.position === 1, "滿額可以排候補第 1 位", wait.body);
    ok(creditsOf("stu5") === 60, "候補未扣 Credits");

    const leftFull = await post("/api/badminton-teams/" + sid + "/leave", {}, T.stu1);
    ok(leftFull.status === 200 && leftFull.body.credits_refunded === 12.25, "截止前退出（即使已滿）全退", leftFull.body);
    ok(leftFull.body.promoted === 1, "有人退出會自動補候補", leftFull.body);
    ok(creditsOf("stu5") === 47.75, "候補補上後扣 12.25", creditsOf("stu5"));
    const waitRow = db.prepare("SELECT status FROM badminton_team_joins WHERE session_id=? AND user_id='stu5'").get(sid);
    ok(waitRow.status === "joined", "候補者成為正式參加者");
    const procMain = teams.processSession(db, sid);
    ok(procMain.confirmed === true, "主場次夠最低人數成局並寫入應收", procMain);

    console.log("🧪 截止後：唔退但可轉位；最低人數成局");
    const lateSlot = atHour(2);
    const lateRes = await post("/api/badminton-teams", {
      ...lateSlot,
      court: "3號場",
      skill_level: "不限",
      capacity: 4,
      min_players: 2,
      price_credits: 12.25,
      join_deadline: new Date(Date.now() + 2000).toISOString(),
    }, T.owner);
    const lateId = lateRes.body.session.id;
    await post("/api/badminton-teams/" + lateId + "/join", {}, T.stu2);
    await post("/api/badminton-teams/" + lateId + "/join", {}, T.stu3);
    await new Promise((r) => setTimeout(r, 2500));
    const deadline = teams.parseTime(db.prepare("SELECT join_deadline FROM badminton_team_sessions WHERE id=?").get(lateId).join_deadline);
    const proc = teams.processSession(db, lateId);
    ok(proc.confirmed === true, "夠最低人數（2 ≥ 2）在截止時成局", proc);
    const lateLeave = await post("/api/badminton-teams/" + lateId + "/leave", {}, T.stu2);
    ok(lateLeave.status === 409 && lateLeave.body.code === "NO_REFUND_AFTER_DEADLINE", "截止後退出唔退款", lateLeave.body);
    ok(creditsOf("stu2") === 35.5, "截止後退出餘額不變（已扣場費）");

    const transfer = await post("/api/badminton-teams/" + lateId + "/transfer", { email: "stu6@t.hk" }, T.stu2);
    ok(transfer.status === 200, "截止後可以轉位", transfer.body);
    ok(creditsOf("stu2") === 35.5 + 12.25, "轉位後原用戶取回 Credits");
    ok(creditsOf("stu6") === 47.75, "接收者扣 12.25 Credits");

    console.log("🧪 最低人數不足 → 全退");
    const unfillSlot = atHour(72);
    const unfillRes = await post("/api/badminton-teams", { ...unfillSlot, court: "3號場", skill_level: "不限", capacity: 4, min_players: 3, price_credits: 12.25 }, T.owner);
    const uid2 = unfillRes.body.session.id;
    await post("/api/badminton-teams/" + uid2 + "/join", {}, T.stu3);
    await post("/api/badminton-teams/" + uid2 + "/join", {}, T.stu4);
    const before = creditsOf("stu3");
    const unfillProc = teams.processSession(db, uid2);
    ok(unfillProc.unfilled === true && unfillProc.refunded === 2, "少過最低人數 → unfilled 並退款", unfillProc);
    ok(creditsOf("stu3") === before + 12.25, "未成局 Credits 全退");

    console.log("🧪 點名：出席／甩底");
    const attSlot = atHour(0.4);
    const attRes = await post("/api/badminton-teams", {
      ...attSlot, court: "4號場", skill_level: "不限", capacity: 4, min_players: 2, price_credits: 10,
      join_deadline: new Date(Date.now() + 10 * 60000).toISOString(),
    }, T.owner);
    const aid = attRes.body.session.id;
    const a1 = await post("/api/badminton-teams/" + aid + "/join", {}, T.stu1);
    const a2 = await post("/api/badminton-teams/" + aid + "/join", {}, T.stu2);
    const att = await post("/api/badminton-teams/" + aid + "/attendance", {
      records: [
        { join_id: a1.body.join_id, status: "attended" },
        { join_id: a2.body.join_id, status: "no_show" },
      ],
    }, T.owner);
    ok(att.status === 200 && att.body.attended === 1 && att.body.no_show === 1, "場主可以點名", att.body);
    const noShow = db.prepare("SELECT no_shows FROM badminton_player_stats WHERE user_id='stu2'").get();
    ok(noShow && noShow.no_shows === 1, "冇到計入甩底紀錄", noShow);

    console.log("🧪 天氣取消");
    const weatherSlot = atHour(120);
    const wRes = await post("/api/badminton-teams", { ...weatherSlot, court: "1號場", skill_level: "不限", capacity: 4, min_players: 2, price_credits: 10 }, T.owner);
    const wid = wRes.body.session.id;
    await post("/api/badminton-teams/" + wid + "/join", {}, T.stu1);
    await post("/api/badminton-teams/" + wid + "/join", {}, T.stu2);
    const b1 = creditsOf("stu1");
    const wc = await post("/api/badminton-teams/" + wid + "/weather-cancel", { force: true, reason: "黑雨" }, T.owner);
    ok(wc.status === 200 && wc.body.session.status === "cancelled" && wc.body.session.weather_cancelled === true, "天氣取消並標記", wc.body);
    ok(creditsOf("stu1") === b1 + 10, "天氣取消全退");

    console.log("🧪 賽果、對手確認、Elo、爭議、排名");
    const m1 = await post("/api/badminton-teams/" + sid + "/matches", {
      round_no: 1,
      side_a: ["stu3", "stu4"],
      side_b: ["stu5", "stu2"],
      score_a: 21,
      score_b: 18,
    }, T.stu3);
    ok(m1.status === 201 && m1.body.match.status === "pending", "記錄賽果後待對手確認", m1.body);
    const mid = m1.body.match.id;
    const confirmBySubmitter = await post("/api/badminton-teams/matches/" + mid + "/confirm", {}, T.stu3);
    ok(confirmBySubmitter.status === 403, "提交者自己不能確認", confirmBySubmitter.body);
    const confirmed = await post("/api/badminton-teams/matches/" + mid + "/confirm", {}, T.stu5);
    ok(confirmed.status === 200 && confirmed.body.match.status === "confirmed", "對手確認後計入排名", confirmed.body);
    const r3 = db.prepare("SELECT rating, wins, matches FROM badminton_player_stats WHERE user_id='stu3'").get();
    const r5 = db.prepare("SELECT rating, losses FROM badminton_player_stats WHERE user_id='stu5'").get();
    ok(r3.rating > 1000 && r3.wins === 1, "勝方 Elo 上升、勝場 +1", r3);
    ok(r5.rating < 1000 && r5.losses === 1, "負方 Elo 下降、負場 +1", r5);
    const again = await post("/api/badminton-teams/matches/" + mid + "/confirm", {}, T.stu1);
    const r3after = db.prepare("SELECT rating FROM badminton_player_stats WHERE user_id='stu3'").get().rating;
    ok(again.status === 200 && r3after === r3.rating, "重複確認不會重複計分", { again: again.body, r3after });

    const m2 = await post("/api/badminton-teams/" + sid + "/matches", {
      round_no: 2,
      side_a: ["stu3", "stu2"],
      side_b: ["stu4", "stu5"],
      score_a: 15,
      score_b: 21,
    }, T.stu3);
    const disp = await post("/api/badminton-teams/matches/" + m2.body.match.id + "/dispute", { reason: "比分錯誤" }, T.stu4);
    ok(disp.status === 200 && disp.body.match.status === "disputed", "對手可以爭議賽果", disp.body);
    const r4 = db.prepare("SELECT rating, matches FROM badminton_player_stats WHERE user_id='stu4'").get();
    ok(r4.matches === 1, "爭議賽果不計入排名", r4);

    const lbVenue = await get("/api/badminton-teams/leaderboard?venue_id=venue1&month=" + hkMonth(slot.start_time));
    ok(lbVenue.status === 200 && lbVenue.body.leaderboard.some((x) => x.user_id === "stu3" && x.rank === 1), "排名榜按場地／月份", lbVenue.body);
    const lbLevelHit = await get("/api/badminton-teams/leaderboard?level=初級");
    const lbLevelMiss = await get("/api/badminton-teams/leaderboard?level=中級");
    ok(lbLevelHit.body.leaderboard.length >= 1 && lbLevelMiss.body.leaderboard.length === 0, "排名榜按程度範圍過濾", { hit: lbLevelHit.body.leaderboard.length, miss: lbLevelMiss.body.leaderboard.length });

    const profile = await get("/api/badminton-teams/me/profile", T.stu3);
    ok(profile.status === 200 && profile.body.stats.wins >= 1 && profile.body.matches.length >= 1, "個人頁顯示成績與最近賽果", profile.body);
    const lvl = await patch("/api/badminton-teams/me/profile", { level: "中級" }, T.stu1);
    ok(lvl.status === 200 && lvl.body.user.level === "中級", "可以更新個人 7 級程度", lvl.body);

    console.log("🧪 自動配對與建議");
    const autoSlot = atHour(144);
    const autoRes = await post("/api/badminton-teams", { ...autoSlot, court: "2號場", skill_level: "不限", capacity: 8, min_players: 4, price_credits: 8 }, T.owner);
    const aid2 = autoRes.body.session.id;
    for (const tk of [T.stu1, T.stu2, T.stu3, T.stu4]) await post("/api/badminton-teams/" + aid2 + "/join", {}, tk);
    const auto = await post("/api/badminton-teams/" + aid2 + "/auto-match", { rounds: 3 }, T.owner);
    ok(auto.status === 200 && auto.body.rounds === 3 && auto.body.pairings.length === 3, "自動配對 3 輪", auto.body);
    const round1 = auto.body.pairings[0].players;
    ok(round1.length === 4, "每輪 4 位參加者都有配對");
    ok(round1.every((p) => p.partner.id !== p.user_id && p.opponents.length === 2), "每人有拍檔及兩名對手", round1);
    const p1 = round1.find((x) => x.user_id === "stu1");
    const p2 = auto.body.pairings[1].players.find((x) => x.user_id === "stu1");
    ok(!!p1 && !!p2 && p1.partner.id !== p2.partner.id, "輪換配對，避免每次同一拍檔", { r1: p1 && p1.partner.id, r2: p2 && p2.partner.id });
    const autoTooFew = await post("/api/badminton-teams/" + wid + "/auto-match", {}, T.owner);
    ok(autoTooFew.status === 409, "已取消場次不能配對", autoTooFew.body);
    db.prepare(
      "INSERT INTO badminton_player_stats (user_id, matches, wins, losses, points_for, points_against, no_shows, rating) VALUES ('stu6', 4, 3, 1, 80, 40, 0, 1600)",
    ).run();
    const sugg = await get("/api/badminton-teams/suggestions", T.stu3);
    ok(sugg.status === 200 && Array.isArray(sugg.body.sessions) && Array.isArray(sugg.body.partners), "按積分／程度建議場次，並附拍檔", sugg.body);
    ok(
      sugg.body.partners.some((p) => p.user_id === "stu5" && p.rating_gap <= 120) &&
        sugg.body.partners.every((p) => p.user_id !== "stu3" && p.rating_gap <= 120 && !p.email && !p.phone),
      "確認賽果後建議積分相近的其他球員，唔包括自己",
      sugg.body.partners,
    );
    ok(!sugg.body.partners.some((p) => p.user_id === "stu6"), "積分差距太大的球員唔會建議", sugg.body.partners);
    const note = db.prepare(
      "SELECT title, message FROM notifications WHERE user_id='stu3' AND title='🏸 下一場建議' ORDER BY created_at DESC LIMIT 1",
    ).get();
    ok(note && note.message.includes("平均積分") && note.message.includes("積分相近的拍檔") && note.message.includes("學員五"), "下一場建議通知同時列出拍檔", note);

    console.log("🧪 場主應收與場地月結");
    const earn = await get("/api/badminton-teams/earnings", T.owner);
    ok(earn.status === 200 && earn.body.earnings.some((e) => e.session_id === sid && e.status === "pending"), "成局後寫入場主應收（pending，未過數）", earn.body.earnings.map((e) => e.session_id));
    const earnRow = earn.body.earnings.find((e) => e.session_id === sid);
    ok(earnRow.gross_hkd === 490 && earnRow.commission_hkd === 98 && earnRow.net_hkd === 392, "應收 = 4 × 12.25 Credits × HK$10，平台 20%", earnRow);
    const adminList = teams.adminEarnings(db, { month: hkMonth(slot.start_time) });
    ok(adminList.length >= 1 && adminList.some((e) => e.id === earnRow.id), "管理員可以列出場主應收", adminList.length);

    const month = hkMonth(slot.start_time);
    const st = venueSettlement.computeSettlement("venue1", month);
    ok(st.team_session_count >= 1 && st.gross_hkd >= 490, "場地月結包含羽毛球組隊收入", st);
    ok(st.net_hkd >= 392, "月結淨額已扣平台佣金", st);
    const paid = teams.markEarningsPaid(db, earnRow.id, "admin1");
    ok(paid.earnings.status === "paid", "管理員標記過數（唔會自動加錢包）", paid.earnings);
    const paidAgain = (() => { try { teams.markEarningsPaid(db, earnRow.id, "admin1"); return null; } catch (e) { return e; } })();
    ok(paidAgain && paidAgain.code === "ALREADY_PROCESSED", "重複標記過數會拒絕", paidAgain && paidAgain.code);

    // 2026-12-12：示範場次唔可以加入（唔會收真錢）
    {
      const balBeforeDemo = db.prepare("SELECT credits FROM users WHERE id='stu1'").get().credits;
      const st = new Date(Date.now() + 2 * 86400000);
      const f = (x) => x.toISOString().slice(0, 19).replace("T", " ");
      db.prepare(
        `INSERT INTO badminton_team_sessions (id,venue_id,rental_id,payee_user_id,court,skill_level,skill_min,skill_max,capacity,min_players,price_credits,join_deadline,start_time,end_time,status,created_by,is_demo)
         VALUES ('demo-sess-1','venue1',NULL,'booker','示範場','初級','快樂','中級',8,4,12,?,?,?,'open','booker',1)`,
      ).run(f(new Date(st.getTime() - 3600000)), f(st), f(new Date(st.getTime() + 7200000)));
      let demoErr = null;
      try { teams.joinSession(db, "stu1", "demo-sess-1"); } catch (e) { demoErr = e; }
      ok(demoErr && demoErr.code === "DEMO_SESSION", "示範場次加入 → 409 DEMO_SESSION", demoErr && demoErr.code);
      const balAfter = db.prepare("SELECT credits FROM users WHERE id='stu1'").get().credits;
      ok(Number(balAfter) === Number(balBeforeDemo), "示範場次唔會扣 Credits", balAfter);
      const joinCount = db.prepare("SELECT COUNT(*) c FROM badminton_team_joins WHERE session_id='demo-sess-1'").get().c;
      ok(Number(joinCount) === 0, "示範場次唔會寫入參加紀錄", joinCount);
    }

    console.log("🧪 成局進度提醒");
    const remindSlot = atHour(50);
    const remindRes = await post("/api/badminton-teams", {
      ...remindSlot, court: "1號場", skill_level: "不限", capacity: 4, min_players: 3, price_credits: 9.5,
      deadline_minutes_before: 60,
    }, T.owner);
    ok(remindRes.status === 201, "進度提醒測試場次已開立", remindRes.body);
    const rid = remindRes.body.session.id;
    await post("/api/badminton-teams/" + rid + "/join", {}, T.stu1);
    await post("/api/badminton-teams/" + rid + "/join", {}, T.stu2);
    db.prepare(
      "INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status) VALUES ('wait-remind', ?, 'stu6', 0, 'waitlist')",
    ).run(rid);
    const mineProgress = await get("/api/badminton-teams/mine", T.owner);
    const mineRow = (mineProgress.body.sessions || []).find((s) => s.id === rid);
    ok(
      mineRow && mineRow.joined_count === 2 && mineRow.needed_to_form === 1 && mineRow.waitlist_count === 1,
      "場主列表顯示已加入、尚欠成局人數同候補",
      mineRow,
    );
    const creditsBeforeRemind = {
      stu1: creditsOf("stu1"),
      stu2: creditsOf("stu2"),
      owner: creditsOf("owner1"),
    };
    const joinStatusBefore = db.prepare("SELECT user_id, status FROM badminton_team_joins WHERE session_id=? ORDER BY user_id").all(rid);
    const remindDeadline = teams.parseTime(db.prepare("SELECT join_deadline, created_at FROM badminton_team_sessions WHERE id=?").get(rid).join_deadline);
    db.prepare("UPDATE badminton_team_sessions SET created_at=? WHERE id=?").run(
      teams.toSqlUtc(new Date(remindDeadline.getTime() - 48 * 3600000)),
      rid,
    );
    const tooEarly = teams.sendProgressReminders(db, new Date(remindDeadline.getTime() - 30 * 3600000));
    ok(tooEarly.sent === 0, "未到提醒時間唔會發送", tooEarly);
    const t24 = teams.sendProgressReminders(db, new Date(remindDeadline.getTime() - 23 * 3600000));
    ok(t24.sent >= 1 && db.prepare("SELECT 1 FROM badminton_team_reminders WHERE session_id=? AND kind='t24h'").get(rid), "窗口夠長時會發截止前 24 小時進度提醒", t24);
    const hostNote = db.prepare("SELECT title, message FROM notifications WHERE user_id='owner1' AND type='badminton_team' AND title='🏸 成局進度' AND data LIKE ? ORDER BY created_at DESC LIMIT 1").get("%" + rid + "%");
    const playerNote = db.prepare("SELECT title, message FROM notifications WHERE user_id='stu1' AND type='badminton_team' AND title='🏸 成局進度' AND data LIKE ? ORDER BY created_at DESC LIMIT 1").get("%" + rid + "%");
    const waitNote = db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id='stu6' AND type='badminton_team' AND title='🏸 成局進度' AND data LIKE ?").get("%" + rid + "%");
    ok(hostNote && hostNote.message.includes("已加入 2 人") && hostNote.message.includes("尚欠 1 人") && hostNote.message.includes("候補 1 人"), "場主收到成局進度", hostNote);
    ok(playerNote && playerNote.message.includes("已加入 2 人") && playerNote.message.includes("尚欠 1 人") && playerNote.message.includes("候補 1 人"), "已加入球員收到成局進度", playerNote);
    ok(Number(waitNote.c) === 0, "候補球員唔會收到成局進度提醒", waitNote);
    const t24again = teams.sendProgressReminders(db, new Date(remindDeadline.getTime() - 22 * 3600000));
    const hostCount24 = db.prepare("SELECT COUNT(*) AS c FROM notifications WHERE user_id='owner1' AND type='badminton_team' AND title='🏸 成局進度' AND data LIKE ?").get("%" + rid + "%");
    ok(Number(hostCount24.c) === 1 && db.prepare("SELECT COUNT(*) AS c FROM badminton_team_reminders WHERE session_id=? AND kind='t24h'").get(rid).c === 1, "同一類提醒唔會重複發送", { t24again, hostCount24 });
    const t2 = teams.sendProgressReminders(db, new Date(remindDeadline.getTime() - 90 * 60000));
    ok(t2.sent === 1, "窗口夠長時會發截止前 2 小時進度提醒", t2);
    const recorded = db.prepare("SELECT kind FROM badminton_team_reminders WHERE session_id=? ORDER BY kind").all(rid).map((r) => r.kind);
    ok(recorded.includes("t24h") && recorded.includes("t2h"), "已記錄提醒發送", recorded);

    const shortSlot = atHour(0.3);
    const shortRes = await post("/api/badminton-teams", {
      ...shortSlot, court: "2號場", skill_level: "不限", capacity: 4, min_players: 3, price_credits: 8,
      join_deadline: new Date(Date.now() + 5 * 60000).toISOString(),
    }, T.owner);
    ok(shortRes.status === 201, "最短截止窗口場次可以開立", shortRes.body);
    const shortId = shortRes.body.session.id;
    await post("/api/badminton-teams/" + shortId + "/join", {}, T.stu3);
    const shortDeadline = teams.parseTime(db.prepare("SELECT join_deadline FROM badminton_team_sessions WHERE id=?").get(shortId).join_deadline);
    db.prepare("UPDATE badminton_team_sessions SET created_at=? WHERE id=?").run(
      teams.toSqlUtc(new Date(shortDeadline.getTime() - 5 * 60000)),
      shortId,
    );
    const shortEarly = teams.sendProgressReminders(db, new Date(shortDeadline.getTime() - 4 * 60000));
    ok(!db.prepare("SELECT 1 FROM badminton_team_reminders WHERE session_id=? AND kind='t24h'").get(shortId), "短窗口唔會發 24 小時提醒");
    ok(!db.prepare("SELECT 1 FROM badminton_team_reminders WHERE session_id=? AND kind='t2h'").get(shortId), "短窗口唔會發 2 小時提醒");
    const shortDue = teams.sendProgressReminders(db, new Date(shortDeadline.getTime() - 2 * 60000));
    ok(shortDue.sent >= 1 && db.prepare("SELECT 1 FROM badminton_team_reminders WHERE session_id=? AND kind='short'").get(shortId), "短窗口會發一次進度提醒", { shortEarly, shortDue });
    const shortAgain = teams.sendProgressReminders(db, new Date(shortDeadline.getTime() - 1 * 60000));
    ok(shortAgain.sent === 0, "短窗口提醒唔會重複", shortAgain);

    db.exec("ALTER TABLE notifications RENAME TO notifications_bak_remind");
    const failSlot = atHour(8);
    const failRes = await post("/api/badminton-teams", {
      ...failSlot, court: "3號場", skill_level: "不限", capacity: 4, min_players: 2, price_credits: 8,
      deadline_minutes_before: 60,
    }, T.owner);
    const failId = failRes.body.session.id;
    const failDeadline = teams.parseTime(db.prepare("SELECT join_deadline FROM badminton_team_sessions WHERE id=?").get(failId).join_deadline);
    db.prepare("UPDATE badminton_team_sessions SET created_at=? WHERE id=?").run(
      teams.toSqlUtc(new Date(failDeadline.getTime() - 3 * 3600000)),
      failId,
    );
    let notifyFail = null;
    try {
      notifyFail = teams.sendProgressReminders(db, new Date(failDeadline.getTime() - 90 * 60000));
    } catch (e) {
      notifyFail = e;
    }
    db.exec("ALTER TABLE notifications_bak_remind RENAME TO notifications");
    ok(notifyFail && notifyFail.sent === 1, "通知失敗都唔會令提醒流程中斷", notifyFail);
    ok(db.prepare("SELECT status FROM badminton_team_sessions WHERE id=?").get(failId).status === "open", "通知失敗唔會取消場次");
    ok(creditsOf("stu1") === creditsBeforeRemind.stu1 && creditsOf("stu2") === creditsBeforeRemind.stu2 && creditsOf("owner1") === creditsBeforeRemind.owner, "進度提醒唔會扣或退 Credits");
    const joinStatusAfter = db.prepare("SELECT user_id, status FROM badminton_team_joins WHERE session_id=? ORDER BY user_id").all(rid);
    ok(JSON.stringify(joinStatusAfter) === JSON.stringify(joinStatusBefore), "進度提醒唔會改出席或候補狀態", joinStatusAfter);

    console.log("🧪 再開一局");
    const repeatSlot = atHour(340);
    const repeatSrc = await post("/api/badminton-teams", {
      ...repeatSlot, court: "1號場", skill_min: "初級", skill_max: "初中",
      capacity: 6, min_players: 3, price_credits: 11.5, deadline_minutes_before: 90,
    }, T.owner);
    ok(repeatSrc.status === 201, "再開一局來源場次已開立", repeatSrc.body);
    const repeatId = repeatSrc.body.session.id;
    const draft = await get("/api/badminton-teams/" + repeatId + "/repeat-draft", T.owner);
    ok(draft.status === 200 && draft.body.payload && draft.body.payload.court === "1號場", "場主可以取得再開一局預填資料", draft.body);
    ok(draft.body.payload.skill_min === "初級" && draft.body.payload.skill_max === "初中", "預填程度範圍", draft.body.payload);
    ok(draft.body.payload.capacity === 6 && draft.body.payload.min_players === 3, "預填人數上限同最低人數", draft.body.payload);
    ok(draft.body.payload.price_credits === 11.5 && draft.body.payload.deadline_minutes_before === 90, "預填 Credits 同截止分鐘", draft.body.payload);
    const origStart = new Date(repeatSrc.body.session.start_time);
    const draftStart = new Date(draft.body.payload.start_time);
    ok(draftStart.getTime() - origStart.getTime() === 7 * 86400000, "預填日期係下一週同一時間", {
      orig: repeatSrc.body.session.start_time, next: draft.body.payload.start_time,
    });
    const repeated = await post("/api/badminton-teams/" + repeatId + "/repeat", {}, T.owner);
    ok(repeated.status === 201 && repeated.body.session && repeated.body.session.id !== repeatId, "場主可以再開一局", repeated.body);
    ok(repeated.body.session.court === "1號場" && repeated.body.session.capacity === 6 && repeated.body.session.min_players === 3, "新場次保留球場同人數", repeated.body.session);
    ok(repeated.body.session.skill_min === "初級" && repeated.body.session.price_credits === 11.5, "新場次保留程度同 Credits", repeated.body.session);
    ok(new Date(repeated.body.session.start_time).getTime() - origStart.getTime() === 7 * 86400000, "新場次開始時間係下一週", repeated.body.session.start_time);
    const repeatConflict = await post("/api/badminton-teams/" + repeatId + "/repeat", {}, T.owner);
    ok(repeatConflict.status === 409 && repeatConflict.body.code === "TEAM_COURT_CONFLICT", "下一週同一球場已有場次時拒絕再開", repeatConflict.body);
    const strangerRepeat = await post("/api/badminton-teams/" + repeatId + "/repeat", {}, T.stu1);
    ok(strangerRepeat.status === 403, "非場主不能再開一局", strangerRepeat.body);

    const rentalRepeatSlot = atHour(360);
    const rentalRepeatStart = new Date(new Date(rentalRepeatSlot.start_time).getTime() - 3600000);
    const rentalRepeatEnd = new Date(new Date(rentalRepeatSlot.end_time).getTime() + 3600000);
    db.prepare(
      "INSERT INTO venue_rentals (id, venue_id, coach_id, start_time, end_time, status) VALUES ('rent-repeat-1','venue1','booker',?,?, 'confirmed')",
    ).run(teams.toSqlUtc(rentalRepeatStart), teams.toSqlUtc(rentalRepeatEnd));
    const rentalSrc = await post("/api/badminton-teams", {
      ...rentalRepeatSlot, venue_id: "venue1", court: "4號場", skill_level: "不限", capacity: 4, price_credits: 10,
    }, T.booker);
    ok(rentalSrc.status === 201 && rentalSrc.body.session.rental_id === "rent-repeat-1", "租場開局會連結租場", rentalSrc.body.session);
    const rentalDraftMissing = await get("/api/badminton-teams/" + rentalSrc.body.session.id + "/repeat-draft", T.booker);
    ok(rentalDraftMissing.status === 200 && rentalDraftMissing.body.needs_rental === true && rentalDraftMissing.body.rental_covers_next === false, "下一週未有覆蓋租場時預填會標示", rentalDraftMissing.body);
    const rentalRepeatNoCover = await post("/api/badminton-teams/" + rentalSrc.body.session.id + "/repeat", {}, T.booker);
    ok(rentalRepeatNoCover.status === 403 && rentalRepeatNoCover.body.code === "NO_VENUE_OR_RENTAL", "租場未覆蓋下一週時段不能再開", rentalRepeatNoCover.body);
    const nextRentalStart = new Date(rentalRepeatStart.getTime() + 7 * 86400000);
    const nextRentalEnd = new Date(rentalRepeatEnd.getTime() + 7 * 86400000);
    db.prepare(
      "INSERT INTO venue_rentals (id, venue_id, coach_id, start_time, end_time, status) VALUES ('rent-repeat-2','venue1','booker',?,?, 'confirmed')",
    ).run(teams.toSqlUtc(nextRentalStart), teams.toSqlUtc(nextRentalEnd));
    const rentalRepeatOk = await post("/api/badminton-teams/" + rentalSrc.body.session.id + "/repeat", {}, T.booker);
    ok(rentalRepeatOk.status === 201 && rentalRepeatOk.body.session.rental_id === "rent-repeat-2", "有覆蓋下一週的租場就可以再開", rentalRepeatOk.body);

    const outsideRepeatSlot = atHour(380);
    const outsideSrc = await post("/api/badminton-teams", {
      ...outsideRepeatSlot, venue_name: "維多利亞公園體育館", court: "5號場",
      skill_min: "近初", skill_max: "初級", capacity: 4, min_players: 2, price_credits: 9,
    }, T.stu2);
    ok(outsideSrc.status === 201, "場外場次可以作為再開來源", outsideSrc.body);
    const outsideRepeat = await post("/api/badminton-teams/" + outsideSrc.body.session.id + "/repeat", {}, T.stu2);
    ok(
      outsideRepeat.status === 201 &&
        outsideRepeat.body.session.outside_venue === true &&
        outsideRepeat.body.session.venue_name === "維多利亞公園體育館" &&
        outsideRepeat.body.session.court === "5號場",
      "場外場地再開會保留名稱同場號",
      outsideRepeat.body.session,
    );

    console.log("🧪 程度不符申請加入");
    db.prepare("UPDATE users SET badminton_level = '中級' WHERE id IN ('stu_out','stu_out2','stu_out_low')").run();
    db.prepare("UPDATE users SET badminton_level = '初級' WHERE id = 'stu3'").run();
    const levelSlot = atHour(400);
    const levelSrc = await post("/api/badminton-teams", {
      ...levelSlot, court: "2號場", skill_min: "初級", skill_max: "初中",
      capacity: 4, min_players: 2, price_credits: 12.25, deadline_minutes_before: 60,
    }, T.owner);
    ok(levelSrc.status === 201, "程度申請測試場次已開立", levelSrc.body);
    const levelId = levelSrc.body.session.id;
    const matchJoin = await post("/api/badminton-teams/" + levelId + "/join", {}, T.stu3);
    ok(matchJoin.status === 200 && matchJoin.body.credits_charged === 12.25, "符合程度仍然可以直接加入並扣 Credits", matchJoin.body);
    const mismatchJoin = await post("/api/badminton-teams/" + levelId + "/join", {}, T.out);
    ok(mismatchJoin.status === 409 && mismatchJoin.body.code === "SKILL_MISMATCH", "程度不符不能直接加入", mismatchJoin.body);
    const beforeReq = creditsOf("stu_out");
    const reqJoin = await post("/api/badminton-teams/" + levelId + "/request-join", {}, T.out);
    ok(reqJoin.status === 200 && reqJoin.body.credits_charged === 0, "程度不符可以申請加入且不扣 Credits", reqJoin.body);
    ok(creditsOf("stu_out") === beforeReq, "提交申請後餘額不變", creditsOf("stu_out"));
    const reqRow = db.prepare("SELECT status FROM badminton_team_join_requests WHERE session_id=? AND user_id='stu_out'").get(levelId);
    ok(reqRow && reqRow.status === "pending", "申請紀錄為待審批", reqRow);
    const mineReq = await get("/api/badminton-teams/mine", T.owner);
    const mineLevel = (mineReq.body.sessions || []).find((s) => s.id === levelId);
    ok(mineLevel && (mineLevel.join_requests || []).some((r) => r.user_id === "stu_out" && r.status === "pending"), "場主列表顯示待審批申請", mineLevel && mineLevel.join_requests);
    const playerApprove = await post(
      "/api/badminton-teams/" + levelId + "/join-requests/" + reqJoin.body.request_id + "/approve",
      {},
      T.stu3,
    );
    ok(playerApprove.status === 403, "其他球員不能批准申請", playerApprove.body);
    const approved = await post(
      "/api/badminton-teams/" + levelId + "/join-requests/" + reqJoin.body.request_id + "/approve",
      {},
      T.owner,
    );
    ok(approved.status === 200 && approved.body.credits_charged === 12.25, "場主批准後才扣加入 Credits", approved.body);
    ok(creditsOf("stu_out") === beforeReq - 12.25, "批准後申請人餘額減少", creditsOf("stu_out"));
    const approvedJoin = db.prepare("SELECT status, credits_charged FROM badminton_team_joins WHERE session_id=? AND user_id='stu_out'").get(levelId);
    ok(approvedJoin && approvedJoin.status === "joined" && Number(approvedJoin.credits_charged) === 12.25, "批准後寫入已加入並記錄扣款", approvedJoin);
    const spendReq = db.prepare("SELECT source, credits FROM credit_transactions WHERE user_id='stu_out' AND type='spend' ORDER BY created_at DESC LIMIT 1").get();
    ok(spendReq && spendReq.source === "badminton_team" && Number(spendReq.credits) === 12.25, "批准扣款沿用組隊 ledger 規則", spendReq);

    const beforeReject = creditsOf("stu_out2");
    const req2 = await post("/api/badminton-teams/" + levelId + "/request-join", {}, T.out2);
    ok(req2.status === 200 && creditsOf("stu_out2") === beforeReject, "第二個申請同樣不扣 Credits", req2.body);
    const rejected = await post(
      "/api/badminton-teams/" + levelId + "/join-requests/" + req2.body.request_id + "/reject",
      {},
      T.owner,
    );
    ok(rejected.status === 200 && rejected.body.credits_charged === 0, "場主拒絕申請", rejected.body);
    ok(creditsOf("stu_out2") === beforeReject, "拒絕後餘額不變", creditsOf("stu_out2"));
    const rejectedJoin = db.prepare("SELECT 1 AS ok FROM badminton_team_joins WHERE session_id=? AND user_id='stu_out2' AND status IN ('joined','waitlist')").get(levelId);
    ok(!rejectedJoin, "拒絕後不會加入名單", rejectedJoin);

    const beforeLow = creditsOf("stu_out_low");
    const reqLow = await post("/api/badminton-teams/" + levelId + "/request-join", {}, T.outLow);
    ok(reqLow.status === 200 && creditsOf("stu_out_low") === beforeLow, "Credits 不足仍可先申請", reqLow.body);
    const approveLow = await post(
      "/api/badminton-teams/" + levelId + "/join-requests/" + reqLow.body.request_id + "/approve",
      {},
      T.owner,
    );
    ok(approveLow.status === 400 && approveLow.body.code === "INSUFFICIENT_CREDITS", "批准時 Credits 不足會拒絕加入", approveLow.body);
    ok(String(approveLow.body.error || "").includes("Credits 不足"), "不足時會清楚說明", approveLow.body);
    ok(creditsOf("stu_out_low") === beforeLow, "批准失敗不會扣 Credits", creditsOf("stu_out_low"));
    const lowJoin = db.prepare("SELECT 1 AS ok FROM badminton_team_joins WHERE session_id=? AND user_id='stu_out_low' AND status IN ('joined','waitlist')").get(levelId);
    ok(!lowJoin, "Credits 不足時不會加入名單", lowJoin);
    const lowReqStill = db.prepare("SELECT status FROM badminton_team_join_requests WHERE id=?").get(reqLow.body.request_id);
    ok(lowReqStill && lowReqStill.status === "pending", "扣款失敗後申請仍待處理", lowReqStill);

    const openNow = await get("/api/badminton-teams/open");
    ok(openNow.status === 200 && Array.isArray(openNow.body.sessions), "GET /open 正常返回", openNow.body);
    const missingProfile = await get("/api/badminton-teams/profile/no-such-user");
    ok(missingProfile.status === 404 && missingProfile.body.error === "用戶不存在", "缺失用戶 profile 係 404", missingProfile.body);

    ok(JSON.stringify(snap("opening-stu1")) === JSON.stringify(opening), "全部操作後，期初 ledger 行仍然不變");
    ok(JSON.stringify(snap(spendRow.id)) === JSON.stringify(spendSnap), "扣款行唔會被退款改寫");
  } catch (err) {
    fail++;
    console.log("  ❌ 測試中斷 — " + err.stack);
  } finally {
    server.close();
    closeDb();
    for (const suffix of ["", "-wal", "-shm"]) {
      try { fs.unlinkSync(process.env.DB_PATH + suffix); } catch (e) {}
    }
    console.log(fail ? `\n❌ ${fail} 項失敗，${pass} 項通過` : `\n✅ 全部通過（${pass}）`);
    process.exit(fail ? 1 : 0);
  }
});

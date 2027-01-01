/**
 * 羽毛球組隊 v2（場主＝自己訂場開局的人／場地負責人）
 *
 * 規則：
 *  - 合作場地或已租用該場地的訂場人，沿用原有開局；場主由場地實際球場名單揀場號。
 *  - 場外場地（例如康文署）只需填場地名稱同場號，唔需要合作場地或 ZenPass 租場。
 *    場外場地冇訂場紀錄可核實，亦唔會鎖定其他 ZenPass 場地檔期。
 *  - 場主分開設定「最低成局人數」同「人數上限」，並設定報名截止時間。
 *  - 截止前退出全退；截止後退出唔退，但可以將個位轉畀另一位用戶。
 *  - 滿額可以排候補，有人退出會自動補上並扣 Credits。
 *  - 程度用香港常用 7 級，可揀範圍。
 *  - 組隊只佔用指定球場（同場地其他球場可以另有組隊）。
 *  - 加入／退出／成局／取消／候補補上／轉位都有通知（站內＋可用嘅 WhatsApp／SMS）。
 *  - 場主可以點名；冇到會計入甩底紀錄。
 *  - 8 號風球／黑雨可以一鍵取消並全退。
 *  - 賽果要對手確認先計入 Elo 排名；可按場地／程度／月份睇排名。
 *  - 自動配對：按積分及程度分隊、輪換配對，推送每位參加者嘅拍檔、對手同出場次序。
 *
 * 金錢：
 *  - 1 Credit = HK$10，2 位小數；扣款／退款只經 credit-ledger.applyCredits 新增流水，
 *    永不改舊 ledger 行，亦唔會經 FPS／PayMe 或現金錢包。
 *  - 場主應收只寫入 badminton_team_earnings（pending）；實際過數仍由管理員確認，
 *    唔會自動加錢包。
 */

const { v4: uuidv4 } = require("uuid");
const { applyCredits } = require("./credit-ledger");
const { roundCredits } = require("../utils/credits-cost");
const { findVenueConflict } = require("./venue-availability");

const SKILL_LEVELS = ["快樂", "近初", "初級", "近初中", "初中", "初高", "中級"];
const LEGACY_SKILL_MAP = {
  不限: SKILL_LEVELS,
  初學: ["快樂", "近初", "初級"],
  中級: ["近初中", "初中", "初高"],
  高級: ["中級"],
};
const MIN_CAPACITY = 2;
const MAX_CAPACITY = 16;
const MIN_MINUTES = 30;
const MAX_MINUTES = 240;
const MAX_PRICE = 999.99;
const DEFAULT_DEADLINE_MINUTES = 60;
const DEFAULT_COMMISSION_RATE = 0.15;
const PARTNER_RATING_GAP = 120;
const PARTNER_LIMIT = 5;
const ACTIVE = ["open", "full", "confirmed"];
const JOIN_ACTIVE = ["joined", "attended", "no_show"];
const BADMINTON_HINTS = ["羽毛球", "羽球", "badminton"];
const NON_BADMINTON_HINTS = ["瑜伽", "健身", "游泳", "舞蹈", "拳擊", "泰拳", "攀石", "乒乓球", "籃球"];

function teamError(code, status, message, extra) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  if (extra) Object.assign(err, extra);
  return err;
}

function parseTime(value) {
  if (value == null || value === "") return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const raw = String(value).trim();
  if (!raw) return null;
  const zoned = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw);
  const d = zoned ? new Date(raw) : new Date(raw.includes("T") ? raw + "Z" : raw.replace(" ", "T") + "Z");
  return Number.isNaN(d.getTime()) ? null : d;
}

function toSqlUtc(d) {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function toIso(value) {
  const d = parseTime(value);
  return d ? d.toISOString() : value;
}

function creditsToHkd(credits) {
  return roundCredits(roundCredits(credits) * 10);
}

function monthKeyHkt(value) {
  const d = parseTime(value) || new Date();
  const hk = new Date(d.getTime() + 8 * 3600 * 1000);
  return hk.toISOString().slice(0, 7);
}

function tableExists(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch (e) {
    return false;
  }
}

function columnExists(db, table, column) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);
  } catch (e) {
    return false;
  }
}

function addColumn(db, table, column, ddl) {
  if (!columnExists(db, table, column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

function quoteIdent(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ""))) {
    throw new Error("invalid sqlite identifier");
  }
  return name;
}

function sqliteObject(db, name) {
  try {
    return db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name = ?").get(name) || null;
  } catch (e) {
    return null;
  }
}

function uniqueBakName(db, base) {
  const stamp = Date.now();
  let name = `${base}_bak_${stamp}`;
  let n = 0;
  while (sqliteObject(db, name)) {
    n += 1;
    name = `${base}_bak_${stamp}_${n}`;
  }
  return quoteIdent(name);
}

function rewriteCreatedIndexName(sql, from, to) {
  const re = new RegExp(
    "^(CREATE\\s+(?:UNIQUE\\s+)?INDEX\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?)([\"`\\[]?)" + from + "([\"`\\]]?)",
    "i",
  );
  if (!sql || !re.test(sql)) throw new Error("cannot rewrite leftover index " + from);
  return sql.replace(re, `$1$2${to}$3`);
}

/**
 * 遷移暫用名如果已被舊表／索引佔用，先改去唯一 bak 名。
 * 永不刪除呢啲 leftover；SQLite 冇 ALTER INDEX RENAME，索引會先用 bak 名重建再釋放舊名。
 */
function moveLeftoverAside(db, name) {
  const obj = sqliteObject(db, name);
  if (!obj) return null;
  const bak = uniqueBakName(db, name);
  const from = quoteIdent(name);
  if (obj.type === "table" || obj.type === "view") {
    db.exec(`ALTER TABLE ${from} RENAME TO ${bak}`);
    return { bak, type: obj.type };
  }
  if (obj.type === "index") {
    const bakSql = rewriteCreatedIndexName(obj.sql, name, bak);
    db.exec(bakSql);
    db.exec(`DROP INDEX IF EXISTS ${from}`);
    return { bak, type: "index", sql: bakSql, table: obj.tbl_name };
  }
  throw new Error("unsupported leftover sqlite object " + obj.type + " " + name);
}

function preserveMovedIndex(db, moved, liveTable) {
  if (!moved || moved.type !== "index" || !moved.sql) return;
  if (sqliteObject(db, moved.bak)) return;
  let sql = moved.sql;
  if (moved.table && liveTable && !tableExists(db, moved.table) && tableExists(db, liveTable)) {
    sql = sql.replace(new RegExp("\\bON\\s+" + moved.table + "\\b", "i"), "ON " + liveTable);
  }
  try { db.exec(sql); } catch (e) {}
}

function restoreTableFromLeftover(db, liveName, leftoverName) {
  if (tableExists(db, liveName)) return false;
  if (!tableExists(db, leftoverName)) return false;
  db.exec(`ALTER TABLE ${quoteIdent(leftoverName)} RENAME TO ${quoteIdent(liveName)}`);
  return true;
}

function ensureSessionColumns(db) {
  if (!tableExists(db, "badminton_team_sessions")) return;
  try { db.exec("ALTER TABLE badminton_team_sessions ADD COLUMN is_demo INTEGER DEFAULT 0"); } catch (e) {}
  addColumn(db, "badminton_team_sessions", "rental_id", "TEXT");
  addColumn(db, "badminton_team_sessions", "payee_user_id", "TEXT");
  addColumn(db, "badminton_team_sessions", "skill_min", "TEXT");
  addColumn(db, "badminton_team_sessions", "skill_max", "TEXT");
  addColumn(db, "badminton_team_sessions", "min_players", "INTEGER NOT NULL DEFAULT 2");
  addColumn(db, "badminton_team_sessions", "join_deadline", "TEXT");
  addColumn(db, "badminton_team_sessions", "cancel_reason", "TEXT");
  addColumn(db, "badminton_team_sessions", "weather_cancelled", "INTEGER DEFAULT 0");
  addColumn(db, "badminton_team_sessions", "cancelled_by", "TEXT");
  addColumn(db, "badminton_team_sessions", "deadline_processed_at", "TEXT");
  addColumn(db, "badminton_team_sessions", "outside_venue_name", "TEXT");
  addColumn(db, "badminton_team_sessions", "venue_source", "TEXT DEFAULT 'partner'");
  addColumn(db, "badminton_team_sessions", "created_at", "TEXT");
  addColumn(db, "badminton_team_sessions", "updated_at", "TEXT");
  addColumn(db, "badminton_team_sessions", "cancelled_at", "TEXT");
  addColumn(db, "badminton_team_sessions", "settled_at", "TEXT");
  try {
    db.prepare(
      "UPDATE badminton_team_sessions SET venue_source = 'partner' WHERE venue_source IS NULL OR venue_source = ''",
    ).run();
  } catch (e) {}
}

function copyMissingJoinRows(db, fromTable) {
  if (!tableExists(db, fromTable) || !tableExists(db, "badminton_team_joins")) return;
  const srcCols = db.prepare(`PRAGMA table_info(${quoteIdent(fromTable)})`).all().map((c) => c.name);
  const dstCols = new Set(db.prepare("PRAGMA table_info(badminton_team_joins)").all().map((c) => c.name));
  const cols = srcCols.filter((n) => dstCols.has(n) && /^[A-Za-z_][A-Za-z0-9_]*$/.test(n));
  if (!cols.includes("id") || !cols.length) return;
  const list = cols.map(quoteIdent).join(", ");
  const rows = db.prepare(`SELECT ${list} FROM ${quoteIdent(fromTable)}`).all();
  const exists = db.prepare("SELECT 1 AS ok FROM badminton_team_joins WHERE id = ?");
  const ins = db.prepare(
    `INSERT INTO badminton_team_joins (${list}) VALUES (${cols.map(() => "?").join(", ")})`,
  );
  for (const row of rows) {
    if (exists.get(row.id)) continue;
    try {
      ins.run(...cols.map((c) => (c === "credits_charged" ? roundCredits(row[c]) : row[c])));
    } catch (e) {}
  }
}

function joinsTableIsLegacy(db) {
  const row = db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='badminton_team_joins'")
    .get();
  return !!(row && row.sql && !row.sql.includes("'waitlist'"));
}

const SESSIONS_DDL = `
    CREATE TABLE badminton_team_sessions (
      id TEXT PRIMARY KEY,
      venue_id TEXT,
      outside_venue_name TEXT,
      venue_source TEXT NOT NULL DEFAULT 'partner',
      rental_id TEXT,
      payee_user_id TEXT,
      court TEXT NOT NULL,
      skill_level TEXT NOT NULL,
      skill_min TEXT,
      skill_max TEXT,
      capacity INTEGER NOT NULL,
      min_players INTEGER NOT NULL DEFAULT 2,
      price_credits REAL NOT NULL,
      join_deadline TEXT,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','full','confirmed','cancelled','unfilled')),
      cancel_reason TEXT,
      weather_cancelled INTEGER DEFAULT 0,
      cancelled_by TEXT,
      deadline_processed_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      cancelled_at TEXT,
      settled_at TEXT,
      is_demo INTEGER DEFAULT 0
    );`;

function recreateSessionIndexes(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bmt_venue_time ON badminton_team_sessions(venue_id, start_time);
    CREATE INDEX IF NOT EXISTS idx_bmt_status_start ON badminton_team_sessions(status, start_time);
    CREATE INDEX IF NOT EXISTS idx_bmt_deadline ON badminton_team_sessions(status, join_deadline);
    CREATE INDEX IF NOT EXISTS idx_bmt_outside_name ON badminton_team_sessions(venue_source, outside_venue_name, court, start_time);
  `);
}

/**
 * 舊表 venue_id 係 NOT NULL。重建時保留全部舊行，新行先可以唔綁合作場地。
 * 已係可空的表唔會重建。
 * 如果遷移暫用名已被 leftover 佔用，先改去 bak 名，再做正常重建。
 */
function migrateNullableVenueId(db) {
  restoreTableFromLeftover(db, "badminton_team_sessions", "badminton_team_sessions_pre_outside");
  if (!tableExists(db, "badminton_team_sessions")) return;
  const info = db.prepare("PRAGMA table_info(badminton_team_sessions)").all();
  const venue = info.find((c) => c.name === "venue_id");
  if (!venue || Number(venue.notnull) !== 1) {
    recreateSessionIndexes(db);
    return;
  }
  const oldNames = info.map((c) => c.name);
  const tx = db.transaction(() => {
    const moved = moveLeftoverAside(db, "badminton_team_sessions_pre_outside");
    db.exec("DROP INDEX IF EXISTS idx_bmt_venue_time");
    db.exec("DROP INDEX IF EXISTS idx_bmt_status_start");
    db.exec("DROP INDEX IF EXISTS idx_bmt_deadline");
    db.exec("DROP INDEX IF EXISTS idx_bmt_outside_name");
    try {
      db.prepare(
        "UPDATE badminton_team_sessions SET venue_source = 'partner' WHERE venue_source IS NULL OR venue_source = ''",
      ).run();
    } catch (e) {}
    db.exec("ALTER TABLE badminton_team_sessions RENAME TO badminton_team_sessions_pre_outside");
    db.exec(SESSIONS_DDL);
    const newNames = new Set(db.prepare("PRAGMA table_info(badminton_team_sessions)").all().map((c) => c.name));
    const cols = oldNames.filter((n) => newNames.has(n));
    if (!cols.length) throw new Error("badminton session migration has no shared columns");
    const list = cols.join(", ");
    db.exec(
      `INSERT INTO badminton_team_sessions (${list}) SELECT ${list} FROM badminton_team_sessions_pre_outside`,
    );
    db.exec("DROP TABLE badminton_team_sessions_pre_outside");
    recreateSessionIndexes(db);
    preserveMovedIndex(db, moved, "badminton_team_sessions");
  });
  tx();
}

function ensureSchema(db) {
  restoreTableFromLeftover(db, "badminton_team_sessions", "badminton_team_sessions_pre_outside");
  if (!tableExists(db, "badminton_team_sessions")) db.exec(SESSIONS_DDL);
  restoreTableFromLeftover(db, "badminton_team_joins", "badminton_team_joins_v1");
  db.exec(`
    CREATE TABLE IF NOT EXISTS badminton_team_joins (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits_charged REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'joined'
        CHECK(status IN ('joined','waitlist','promoted','refunded','transferred','attended','no_show')),
      joined_at TEXT DEFAULT (datetime('now')),
      refunded_at TEXT,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bmt_join_session ON badminton_team_joins(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_bmt_join_user ON badminton_team_joins(user_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_bmt_join_once
      ON badminton_team_joins(session_id, user_id)
      WHERE status IN ('joined','waitlist','attended','no_show');

    CREATE TABLE IF NOT EXISTS badminton_team_matches (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      round_no INTEGER NOT NULL DEFAULT 1,
      court TEXT,
      score_a INTEGER NOT NULL,
      score_b INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','disputed')),
      submitted_by TEXT NOT NULL,
      confirmed_by TEXT,
      confirmed_at TEXT,
      disputed_by TEXT,
      disputed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS badminton_team_match_players (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('a','b')),
      rating_before REAL,
      rating_after REAL,
      rating_delta REAL,
      UNIQUE(match_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS badminton_player_stats (
      user_id TEXT PRIMARY KEY,
      matches INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      points_for INTEGER NOT NULL DEFAULT 0,
      points_against INTEGER NOT NULL DEFAULT 0,
      no_shows INTEGER NOT NULL DEFAULT 0,
      rating REAL NOT NULL DEFAULT 1000,
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS badminton_rating_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      match_id TEXT NOT NULL,
      before REAL NOT NULL,
      after REAL NOT NULL,
      delta REAL NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, match_id)
    );
    CREATE TABLE IF NOT EXISTS badminton_team_pairings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      round_no INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      partner_id TEXT,
      opp1_id TEXT,
      opp2_id TEXT,
      slot INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(session_id, round_no, user_id)
    );
    CREATE TABLE IF NOT EXISTS badminton_team_earnings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      venue_id TEXT,
      payee_user_id TEXT NOT NULL,
      month TEXT NOT NULL,
      joined_count INTEGER NOT NULL DEFAULT 0,
      gross_hkd REAL NOT NULL DEFAULT 0,
      commission_rate REAL NOT NULL DEFAULT 0,
      commission_hkd REAL NOT NULL DEFAULT 0,
      net_hkd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','void')),
      created_at TEXT DEFAULT (datetime('now')),
      paid_at TEXT
    );
    CREATE TABLE IF NOT EXISTS badminton_team_reminders (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(session_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_bmt_reminders_session ON badminton_team_reminders(session_id, kind);
    CREATE TABLE IF NOT EXISTS badminton_team_join_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','rejected','cancelled')),
      created_at TEXT DEFAULT (datetime('now')),
      decided_at TEXT,
      decided_by TEXT,
      note TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bmt_req_session ON badminton_team_join_requests(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_bmt_req_user ON badminton_team_join_requests(user_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_bmt_req_pending
      ON badminton_team_join_requests(session_id, user_id)
      WHERE status = 'pending';
  `);
  // 舊表補欄（同名表可能由 v1 建立）；遷移後再補一次，避免重建漏欄
  ensureSessionColumns(db);
  migrateNullableVenueId(db);
  ensureSessionColumns(db);

  migrateJoinsTable(db);
  ensureSessionColumns(db);

  if (tableExists(db, "users") && !columnExists(db, "users", "badminton_level")) {
    try {
      db.exec("ALTER TABLE users ADD COLUMN badminton_level TEXT");
    } catch (e) {}
  }
  if (tableExists(db, "partner_venues") && !columnExists(db, "partner_venues", "courts")) {
    try {
      db.exec("ALTER TABLE partner_venues ADD COLUMN courts TEXT");
    } catch (e) {}
  }

  // 舊場次如果冇 join_deadline，用開始時間前 60 分鐘
  try {
    db.prepare(
      `UPDATE badminton_team_sessions
          SET join_deadline = datetime(start_time, '-60 minutes')
        WHERE (join_deadline IS NULL OR join_deadline = '') AND status IN ('open','full')`,
    ).run();
  } catch (e) {}

  // 舊場次（v1）只有 skill_level：補回 7 級範圍
  try {
    const legacy = db
      .prepare(
        `SELECT id, skill_level FROM badminton_team_sessions
          WHERE (skill_min IS NULL OR skill_min = '') OR (skill_max IS NULL OR skill_max = '')`,
      )
      .all();
    const upd = db.prepare("UPDATE badminton_team_sessions SET skill_min = ?, skill_max = ? WHERE id = ?");
    for (const row of legacy) {
      const arr = LEGACY_SKILL_MAP[row.skill_level] || SKILL_LEVELS;
      upd.run(arr[0], arr[arr.length - 1], row.id);
    }
  } catch (e) {}
}

/** v1 的 joins 表 CHECK 唔准 waitlist／attended／no_show；有需要就重建並保留原有資料。 */
function migrateJoinsTable(db) {
  restoreTableFromLeftover(db, "badminton_team_joins", "badminton_team_joins_v1");
  if (!tableExists(db, "badminton_team_joins")) return;
  if (!joinsTableIsLegacy(db)) {
    if (tableExists(db, "badminton_team_joins_v1")) {
      copyMissingJoinRows(db, "badminton_team_joins_v1");
    }
    db.exec("CREATE INDEX IF NOT EXISTS idx_bmt_join_session ON badminton_team_joins(session_id, status)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_bmt_join_user ON badminton_team_joins(user_id, status)");
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_bmt_join_once
               ON badminton_team_joins(session_id, user_id)
               WHERE status IN ('joined','waitlist','attended','no_show')`);
    return;
  }

  const tx = db.transaction(() => {
    const moved = moveLeftoverAside(db, "badminton_team_joins_v1");
    const oldRows = db.prepare("SELECT * FROM badminton_team_joins").all();
    db.exec("DROP INDEX IF EXISTS idx_bmt_join_session");
    db.exec("DROP INDEX IF EXISTS idx_bmt_join_user");
    db.exec("DROP INDEX IF EXISTS ux_bmt_join_once");
    db.exec("ALTER TABLE badminton_team_joins RENAME TO badminton_team_joins_v1");
    db.exec(`
      CREATE TABLE badminton_team_joins (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        credits_charged REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'joined'
          CHECK(status IN ('joined','waitlist','promoted','refunded','transferred','attended','no_show')),
        joined_at TEXT DEFAULT (datetime('now')),
        refunded_at TEXT,
        note TEXT
      );
    `);
    const ins = db.prepare(
      `INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status, joined_at, refunded_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const r of oldRows) {
      ins.run(
        r.id,
        r.session_id,
        r.user_id,
        roundCredits(r.credits_charged),
        r.status,
        r.joined_at,
        r.refunded_at,
        r.note || null,
      );
    }
    db.exec("DROP TABLE badminton_team_joins_v1");
    db.exec("CREATE INDEX IF NOT EXISTS idx_bmt_join_session ON badminton_team_joins(session_id, status)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_bmt_join_user ON badminton_team_joins(user_id, status)");
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ux_bmt_join_once
               ON badminton_team_joins(session_id, user_id)
               WHERE status IN ('joined','waitlist','attended','no_show')`);
    preserveMovedIndex(db, moved, "badminton_team_joins");
  });
  tx();
}

function venueForUser(db, userId) {
  const user = db.prepare("SELECT id, email, partner_id, role FROM users WHERE id = ?").get(userId);
  if (!user) return null;
  if (user.partner_id) {
    const byPartner = db
      .prepare("SELECT * FROM partner_venues WHERE id = ? AND status = 'active'")
      .get(user.partner_id);
    if (byPartner) return byPartner;
  }
  try {
    return (
      db
        .prepare("SELECT * FROM partner_venues WHERE (email = ? OR user_id = ?) AND status = 'active'")
        .get(user.email, userId) || null
    );
  } catch (e) {
    return null;
  }
}

function findBookingRental(db, userId, venueId, start, end) {
  const params = [userId, toSqlUtc(start), toSqlUtc(end)];
  let sql = `SELECT * FROM venue_rentals
              WHERE coach_id = ?
                AND status IN ('pending','confirmed','completed')
                AND datetime(start_time) <= datetime(?)
                AND datetime(end_time) >= datetime(?)`;
  if (venueId) {
    sql += " AND venue_id = ?";
    params.push(venueId);
  }
  sql += " ORDER BY datetime(start_time) DESC LIMIT 1";
  try {
    return db.prepare(sql).get(...params) || null;
  } catch (e) {
    return null;
  }
}

function isBadmintonVenue(venue) {
  const hay = [venue && venue.name, venue && venue.category, venue && venue.facilities]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();
  if (BADMINTON_HINTS.some((h) => hay.includes(h.toLowerCase()))) return true;
  if (NON_BADMINTON_HINTS.some((h) => hay.includes(h))) return false;
  return true; // 未設定類別時容許，避免誤擋
}

function courtOptions(db, venue) {
  if (!venue) return [];
  if (venue.courts) {
    try {
      const arr = typeof venue.courts === "string" ? JSON.parse(venue.courts) : venue.courts;
      if (Array.isArray(arr)) return arr.map((x) => String(x).trim()).filter(Boolean).slice(0, 40);
    } catch (e) {}
  }
  const text = String(venue.facilities || "");
  const m = /羽毛球[^0-9]{0,8}(\d{1,2})\s*(?:個|片|塊|條|面)?/.exec(text);
  const n = m ? Math.min(20, Math.max(1, Number(m[1]))) : 0;
  if (n) return Array.from({ length: n }, (_, i) => `${i + 1}號場`);
  return [];
}

function cleanVenueName(name) {
  return String(name || "").replace(/\s+/g, " ").trim();
}

/**
 * 冇 venue_id、但有場地名稱（或明確標成 outside）先係場外場地。
 * 有 venue_id 就一定走返合作場地／租場，避免用名稱繞過檔期檢查。
 */
function outsideVenueRequest(body) {
  const src = body || {};
  if (String(src.venue_id || "").trim()) return null;
  const name = cleanVenueName(src.venue_name || src.outside_venue_name || "");
  const flagged =
    src.outside_venue === true ||
    src.outside_venue === 1 ||
    String(src.outside_venue || "").toLowerCase() === "true" ||
    String(src.venue_source || "").trim() === "outside";
  if (!name && !flagged) return null;
  return { name };
}

function resolveVenueAccess(db, userId, body, start, end) {
  const own = venueForUser(db, userId);
  const wanted = String((body && body.venue_id) || "").trim();
  if (own && (!wanted || wanted === own.id)) {
    return {
      venue: own,
      rental: null,
      payee: own.user_id || own.owner_id || userId,
    };
  }
  const rental = findBookingRental(db, userId, wanted || null, start, end);
  if (rental) {
    const venue = db
      .prepare("SELECT * FROM partner_venues WHERE id = ? AND status = 'active'")
      .get(rental.venue_id);
    if (venue) return { venue, rental, payee: userId };
  }
  if (own) throw teamError("VENUE_NOT_YOURS", 403, "你只可以喺自己場地開局");
  throw teamError(
    "NO_VENUE_OR_RENTAL",
    403,
    "只有已租用此場地嘅用戶（訂場開局的人）或場地負責人可以開局；請先預約場地",
  );
}

function joinedCount(db, sessionId) {
  return Number(
    db
      .prepare(
        `SELECT COUNT(*) AS c FROM badminton_team_joins
          WHERE session_id = ? AND status IN ('joined','attended','no_show')`,
      )
      .get(sessionId).c,
  );
}

function waitlistRows(db, sessionId) {
  return db
    .prepare(
      `SELECT * FROM badminton_team_joins
        WHERE session_id = ? AND status = 'waitlist'
        ORDER BY datetime(joined_at) ASC, rowid ASC`,
    )
    .all(sessionId);
}

function userIdsJoined(db, sessionId) {
  return db
    .prepare(
      `SELECT user_id FROM badminton_team_joins
        WHERE session_id = ? AND status IN ('joined','attended','no_show')`,
    )
    .all(sessionId)
    .map((r) => r.user_id);
}

function activeUserIds(db, sessionId) {
  return db
    .prepare(
      `SELECT DISTINCT user_id FROM badminton_team_joins
        WHERE session_id = ? AND status IN ('joined','waitlist','attended','no_show')`,
    )
    .all(sessionId)
    .map((r) => r.user_id);
}

function userName(db, userId) {
  const u = db.prepare("SELECT name, phone FROM users WHERE id = ?").get(userId);
  return { name: (u && u.name) || "學員", phone: u && u.phone };
}

/** 站內通知（同步）＋ WhatsApp／SMS（fire-and-forget）。通知失敗不影響交易。 */
function notifyUser(db, userId, title, message, meta) {
  if (!userId) return;
  try {
    require("./notification").dbNotification(userId, "badminton_team", title, message, meta || {});
  } catch (e) {}
  try {
    const u = userName(db, userId);
    if (u.phone) {
      const svc = require("./notification-service");
      Promise.resolve(
        svc.sendSmsAndWhatsApp({
          phone: u.phone,
          message: `${title}\n${message}`,
          userId,
          title,
          meta: meta || {},
        }),
      ).catch(() => {});
    }
  } catch (e) {}
}

function refundDescription(reason) {
  if (reason === "cancel") return "場主取消羽毛球組隊，退回 Credits";
  if (reason === "weather") return "天文台警告（8 號風球／黑雨）取消羽毛球組隊，退回 Credits";
  if (reason === "leave") return "截止前退出羽毛球組隊，退回 Credits";
  if (reason === "transfer") return "轉位後退回羽毛球組隊 Credits";
  return "羽毛球組隊未達最低人數，退回 Credits";
}

/** 只新增退款流水。呼叫方要包喺 transaction 裡面。返回實際退咗幾多個名額。 */
function refundAllJoined(db, session, reason) {
  const rows = db
    .prepare("SELECT * FROM badminton_team_joins WHERE session_id = ? AND status = 'joined'")
    .all(session.id);
  let n = 0;
  for (const row of rows) {
    if (refundJoinRow(db, row, reason)) n += 1;
  }
  // 候補未扣款，直接清走
  db.prepare(
    "UPDATE badminton_team_joins SET status = 'refunded', refunded_at = datetime('now'), note = ? WHERE session_id = ? AND status = 'waitlist'",
  ).run(reason || "cleared", session.id);
  return n;
}

function refundJoinRow(db, join, reason) {
  const locked = db
    .prepare(
      "UPDATE badminton_team_joins SET status = 'refunded', refunded_at = datetime('now'), note = ? WHERE id = ? AND status = 'joined'",
    )
    .run(reason || null, join.id);
  if (!locked.changes) return false;
  const credits = roundCredits(join.credits_charged);
  if (credits > 0) {
    applyCredits(db, {
      userId: join.user_id,
      credits,
      type: "refund",
      source: "badminton_team_refund",
      referenceId: join.id,
      description: refundDescription(reason),
    });
  }
  return true;
}

function participantsOf(db, sessionId) {
  return db
    .prepare(
      `SELECT j.id, j.user_id, j.credits_charged, j.status, j.joined_at, j.note, u.name,
              COALESCE(st.rating, 1000) AS rating, u.badminton_level
         FROM badminton_team_joins j
         LEFT JOIN users u ON u.id = j.user_id
         LEFT JOIN badminton_player_stats st ON st.user_id = j.user_id
        WHERE j.session_id = ?
        ORDER BY CASE j.status WHEN 'joined' THEN 0 WHEN 'attended' THEN 0 WHEN 'no_show' THEN 1
                               WHEN 'waitlist' THEN 2 ELSE 3 END,
                 datetime(j.joined_at) ASC, j.rowid ASC`,
    )
    .all(sessionId)
    .map((p) => ({
      id: p.id,
      user_id: p.user_id,
      name: p.name || "學員",
      credits_charged: roundCredits(p.credits_charged),
      status: p.status,
      joined_at: p.joined_at,
      note: p.note || null,
      rating: Math.round(Number(p.rating) || 1000),
      level: p.badminton_level || null,
    }));
}

function skillLabel(min, max) {
  if (!min || !max) return "不限";
  if (min === SKILL_LEVELS[0] && max === SKILL_LEVELS[SKILL_LEVELS.length - 1]) return "不限";
  return min === max ? min : `${min}–${max}`;
}

function skillRangeFromBody(body) {
  const src = body || {};
  let min = String(src.skill_min || "").trim();
  let max = String(src.skill_max || "").trim();
  if (!min && !max) {
    const legacy = String(src.skill_level || src.skill || "").trim();
    if (!legacy) return { min: SKILL_LEVELS[0], max: SKILL_LEVELS[SKILL_LEVELS.length - 1] };
    if (LEGACY_SKILL_MAP[legacy]) {
      const arr = LEGACY_SKILL_MAP[legacy];
      return { min: arr[0], max: arr[arr.length - 1] };
    }
    if (SKILL_LEVELS.includes(legacy)) return { min: legacy, max: legacy };
    return { error: true };
  }
  if (!min) min = SKILL_LEVELS[0];
  if (!max) max = SKILL_LEVELS[SKILL_LEVELS.length - 1];
  if (!SKILL_LEVELS.includes(min) || !SKILL_LEVELS.includes(max)) return { error: true };
  const lo = SKILL_LEVELS.indexOf(min);
  const hi = SKILL_LEVELS.indexOf(max);
  if (lo > hi) return { error: true };
  return { min, max };
}

function skillOverlaps(session, level) {
  if (!level || !SKILL_LEVELS.includes(level)) return true;
  const lo = session.skill_min || SKILL_LEVELS[0];
  const hi = session.skill_max || SKILL_LEVELS[SKILL_LEVELS.length - 1];
  if (!SKILL_LEVELS.includes(lo) || !SKILL_LEVELS.includes(hi)) return true;
  return SKILL_LEVELS.indexOf(level) >= SKILL_LEVELS.indexOf(lo) &&
    SKILL_LEVELS.indexOf(level) <= SKILL_LEVELS.indexOf(hi);
}

function shapeSession(row, extra) {
  const joined = Number(row.joined_count != null ? row.joined_count : extra && extra.joined_count) || 0;
  const waitlisted = Number(row.waitlist_count != null ? row.waitlist_count : 0) || 0;
  const capacity = Number(row.capacity);
  const minPlayers = Number(row.min_players != null ? row.min_players : capacity) || 2;
  const price = roundCredits(row.price_credits);
  const deadline = parseTime(row.join_deadline);
  const now = (extra && extra.now) || new Date();
  const start = parseTime(row.start_time);
  const deadlinePassed = !!(deadline && now.getTime() >= deadline.getTime());
  const started = !!(start && now.getTime() >= start.getTime());
  const open = ["open", "full"].includes(row.status) && !deadlinePassed && !started;
  const myStatus = (extra && extra.my_status) || null;
  const outside = row.venue_source === "outside" || (!row.venue_id && !!row.outside_venue_name);
  return {
    id: row.id,
    venue_id: row.venue_id || null,
    venue_name: row.venue_name || row.outside_venue_name || (extra && extra.venue_name) || null,
    venue_source: outside ? "outside" : "partner",
    outside_venue: outside,
    district: row.venue_district || row.district || null,
    court: row.court,
    skill_level: row.skill_level || skillLabel(row.skill_min, row.skill_max),
    skill_min: row.skill_min || SKILL_LEVELS[0],
    skill_max: row.skill_max || SKILL_LEVELS[SKILL_LEVELS.length - 1],
    capacity,
    min_players: minPlayers,
    joined_count: joined,
    waitlist_count: waitlisted,
    needed_to_form: Math.max(0, minPlayers - joined),
    formation_ready: joined >= minPlayers,
    spots_left: Math.max(0, capacity - joined),
    price_credits: price,
    price_hkd: creditsToHkd(price),
    start_time: toIso(row.start_time),
    end_time: toIso(row.end_time),
    join_deadline: row.join_deadline ? toIso(row.join_deadline) : null,
    deadline_passed: deadlinePassed,
    status: row.status,
    cancel_reason: row.cancel_reason || null,
    weather_cancelled: !!row.weather_cancelled,
    joined: myStatus === "joined" || myStatus === "attended" || myStatus === "no_show",
    my_status: myStatus,
    my_request_status: (extra && extra.my_request_status) || null,
    skill_match: extra && extra.skill_match != null ? !!extra.skill_match : true,
    rental_id: row.rental_id || null,
    created_by: row.created_by || null,
    can_join: open && joined < capacity && myStatus == null,
    can_waitlist: open && joined >= capacity && myStatus == null,
    can_request_join:
      open &&
      myStatus == null &&
      extra &&
      extra.skill_match === false &&
      extra.my_request_status !== "pending",
    can_leave: open && myStatus === "joined",
    can_transfer: !started && ["open", "full", "confirmed"].includes(row.status) && myStatus === "joined",
    can_cancel_waitlist: open && myStatus === "waitlist",
    is_demo: Number(row.is_demo) === 1,
    created_at: row.created_at,
  };
}

function userBadmintonLevel(db, userId) {
  if (!userId) return null;
  try {
    return (db.prepare("SELECT badminton_level FROM users WHERE id = ?").get(userId) || {}).badminton_level || null;
  } catch (e) {
    return null;
  }
}

function pendingJoinRequest(db, sessionId, userId) {
  if (!userId || !tableExists(db, "badminton_team_join_requests")) return null;
  return (
    db
      .prepare(
        `SELECT * FROM badminton_team_join_requests
          WHERE session_id = ? AND user_id = ? AND status = 'pending'
          LIMIT 1`,
      )
      .get(sessionId, userId) || null
  );
}

function listJoinRequests(db, sessionId, status) {
  if (!tableExists(db, "badminton_team_join_requests")) return [];
  const params = [sessionId];
  let where = "WHERE r.session_id = ?";
  if (status) {
    where += " AND r.status = ?";
    params.push(status);
  }
  return db
    .prepare(
      `SELECT r.*, u.name, u.badminton_level
         FROM badminton_team_join_requests r
         LEFT JOIN users u ON u.id = r.user_id
         ${where}
        ORDER BY datetime(r.created_at) ASC, r.rowid ASC`,
    )
    .all(...params)
    .map((r) => ({
      id: r.id,
      session_id: r.session_id,
      user_id: r.user_id,
      name: r.name || "學員",
      level: r.badminton_level || null,
      status: r.status,
      created_at: r.created_at,
      decided_at: r.decided_at || null,
      note: r.note || null,
    }));
}

function closePendingJoinRequests(db, sessionId, note) {
  if (!tableExists(db, "badminton_team_join_requests")) return 0;
  const result = db
    .prepare(
      `UPDATE badminton_team_join_requests
          SET status = 'cancelled', decided_at = datetime('now'), note = ?
        WHERE session_id = ? AND status = 'pending'`,
    )
    .run(note || "session_closed", sessionId);
  return Number(result.changes) || 0;
}

function isSessionHost(db, userId, session) {
  if (!session || !userId) return false;
  if (session.created_by === userId) return true;
  const venue = venueForUser(db, userId);
  return !!(venue && session.venue_id && session.venue_id === venue.id);
}

function sessionSelectSql(where) {
  return `SELECT s.*, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name, v.district AS venue_district,
                 (SELECT COUNT(*) FROM badminton_team_joins j
                   WHERE j.session_id = s.id AND j.status IN ('joined','attended','no_show')) AS joined_count,
                 (SELECT COUNT(*) FROM badminton_team_joins j
                   WHERE j.session_id = s.id AND j.status = 'waitlist') AS waitlist_count
            FROM badminton_team_sessions s
            LEFT JOIN partner_venues v ON v.id = s.venue_id
            ${where || ""}`;
}

function loadSessionRow(db, sessionId, userId, opts) {
  const row = db.prepare(sessionSelectSql("WHERE s.id = ?")).get(sessionId);
  if (!row) return null;
  let myStatus = null;
  if (userId) {
    const j = db
      .prepare(
        `SELECT status FROM badminton_team_joins
          WHERE session_id = ? AND user_id = ?
            AND status IN ('joined','waitlist','attended','no_show')
          ORDER BY CASE status WHEN 'joined' THEN 0 WHEN 'waitlist' THEN 1 ELSE 2 END LIMIT 1`,
      )
      .get(sessionId, userId);
    myStatus = j ? j.status : null;
  }
  const myLevel = userBadmintonLevel(db, userId);
  const pending = pendingJoinRequest(db, sessionId, userId);
  const shaped = shapeSession(row, {
    my_status: myStatus,
    my_request_status: pending ? "pending" : null,
    skill_match: skillOverlaps(row, myLevel),
    now: opts && opts.now,
  });
  if (opts && opts.participants) shaped.participants = participantsOf(db, sessionId);
  if (opts && opts.join_requests) shaped.join_requests = listJoinRequests(db, sessionId, "pending");
  return shaped;
}

function resolveTimes(body) {
  const src = body || {};
  if (src.start_time) {
    const start = parseTime(src.start_time);
    let end = src.end_time ? parseTime(src.end_time) : null;
    if (start && !end) {
      const mins = Number(src.duration_minutes) > 0 ? Number(src.duration_minutes) : 60;
      end = new Date(start.getTime() + mins * 60000);
    }
    return { start, end };
  }
  const date = String(src.date || "").trim();
  const startClock = String(src.start || src.start_hm || "").trim();
  const endClock = String(src.end || src.end_hm || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(startClock)) {
    return { start: null, end: null };
  }
  const start = parseTime(`${date}T${startClock}:00+08:00`);
  let end = null;
  if (/^\d{2}:\d{2}$/.test(endClock)) end = parseTime(`${date}T${endClock}:00+08:00`);
  else {
    const mins = Number(src.duration_minutes) > 0 ? Number(src.duration_minutes) : 60;
    end = start ? new Date(start.getTime() + mins * 60000) : null;
  }
  return { start, end };
}

function sameCourtClash(db, venueId, court, start, end, excludeId) {
  const row = db
    .prepare(
      `SELECT id, court, start_time FROM badminton_team_sessions
        WHERE venue_id = ?
          AND court = ?
          AND status IN ('open','full','confirmed')
          AND datetime(start_time) < datetime(?)
          AND datetime(end_time) > datetime(?)
          AND (? IS NULL OR id <> ?)
        LIMIT 1`,
    )
    .get(venueId, court, toSqlUtc(end), toSqlUtc(start), excludeId || null, excludeId || null);
  if (!row) return null;
  return {
    code: "TEAM_COURT_CONFLICT",
    reason: `此時段此場（${court}）已有羽毛球組隊`,
    ref: row.id,
  };
}

function outsideCourtClash(db, venueName, court, start, end, excludeId) {
  const row = db
    .prepare(
      `SELECT id, court, outside_venue_name, start_time FROM badminton_team_sessions
        WHERE COALESCE(venue_source, 'partner') = 'outside'
          AND lower(outside_venue_name) = lower(?)
          AND court = ?
          AND status IN ('open','full','confirmed')
          AND datetime(start_time) < datetime(?)
          AND datetime(end_time) > datetime(?)
          AND (? IS NULL OR id <> ?)
        LIMIT 1`,
    )
    .get(venueName, court, toSqlUtc(end), toSqlUtc(start), excludeId || null, excludeId || null);
  if (!row) return null;
  return {
    code: "TEAM_COURT_CONFLICT",
    reason: `此時段此場外場地（${venueName} ${court}）已有羽毛球組隊`,
    ref: row.id,
  };
}

function createSession(db, userId, body, now = new Date()) {
  ensureSchema(db);
  const src = body || {};
  const { start, end } = resolveTimes(src);
  if (!start || !end) throw teamError("INVALID_TIME", 400, "請填日期同開始、結束時間");
  if (end <= start) throw teamError("INVALID_TIME", 400, "結束時間要遲過開始時間");
  if (start.getTime() <= now.getTime()) throw teamError("INVALID_TIME", 400, "不可建立已開始的場次");

  const outside = outsideVenueRequest(src);
  let venue = null;
  let rental = null;
  let payee = userId;
  let outsideName = null;
  let court = String(src.court || "").trim().slice(0, 40);
  if (outside) {
    outsideName = outside.name;
    if (!outsideName) throw teamError("INVALID_VENUE", 400, "請填場外場地名稱");
    if (outsideName.length > 80) throw teamError("INVALID_VENUE", 400, "場地名稱最多 80 字");
    if (!court) throw teamError("INVALID_COURT", 400, "請填球場（例如 1號場）");
  } else {
    const access = resolveVenueAccess(db, userId, src, start, end);
    venue = access.venue;
    rental = access.rental;
    payee = access.payee;
    if (!isBadmintonVenue(venue)) {
      throw teamError("NOT_BADMINTON_VENUE", 400, "只有羽毛球場地可以開局");
    }
    const options = courtOptions(db, venue);
    if (!court && options.length) court = options[0];
    if (!court) throw teamError("INVALID_COURT", 400, "請填球場（例如 1號場）");
    if (venue.courts && options.length && !options.includes(court)) {
      throw teamError("INVALID_COURT", 400, `請由場地實際球場名單揀場號：${options.join("、")}`);
    }
  }

  const range = skillRangeFromBody(src);
  if (range.error) {
    throw teamError("INVALID_SKILL", 400, `程度須為：${SKILL_LEVELS.join("、")}`);
  }

  const capacity = Number(src.capacity);
  if (!Number.isInteger(capacity) || capacity < MIN_CAPACITY || capacity > MAX_CAPACITY) {
    throw teamError("INVALID_CAPACITY", 400, `人數上限須為 ${MIN_CAPACITY} 至 ${MAX_CAPACITY} 的整數`);
  }
  const minPlayers = src.min_players == null ? Math.min(2, capacity) : Number(src.min_players);
  if (!Number.isInteger(minPlayers) || minPlayers < MIN_CAPACITY || minPlayers > capacity) {
    throw teamError("INVALID_MIN_PLAYERS", 400, `最低成局人數須為 ${MIN_CAPACITY} 至 ${capacity} 的整數`);
  }

  const price = roundCredits(src.price_credits != null ? src.price_credits : src.price);
  if (!(price > 0) || price > MAX_PRICE) {
    throw teamError("INVALID_PRICE", 400, "每人 Credits 須大於 0，最多 999.99，保留兩位小數（1 Credit = HK$10）");
  }

  const minutes = (end.getTime() - start.getTime()) / 60000;
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    throw teamError("INVALID_TIME", 400, "組隊時長須為 30 分鐘至 4 小時");
  }

  let deadline = src.join_deadline ? parseTime(src.join_deadline) : null;
  if (!src.join_deadline && src.deadline_minutes_before != null) {
    const mins = Number(src.deadline_minutes_before);
    if (Number.isFinite(mins) && mins > 0) deadline = new Date(start.getTime() - mins * 60000);
  }
  if (!deadline) {
    deadline = new Date(start.getTime() - DEFAULT_DEADLINE_MINUTES * 60000);
    if (deadline.getTime() <= now.getTime() + 5 * 60000) {
      deadline = new Date(Math.min(start.getTime() - 60000, now.getTime() + 30 * 60000));
    }
  }
  if (deadline.getTime() <= now.getTime()) {
    throw teamError("INVALID_DEADLINE", 400, "報名截止時間要喺現在之後");
  }
  if (deadline.getTime() >= start.getTime()) {
    throw teamError("INVALID_DEADLINE", 400, "報名截止時間要早過開場時間");
  }

  const id = uuidv4();
  const tx = db.transaction(() => {
    if (outsideName) {
      // 場外場地冇 ZenPass 訂場紀錄，唔查、唔鎖合作場地檔期。
      const courtHit = outsideCourtClash(db, outsideName, court, start, end, null);
      if (courtHit) throw teamError(courtHit.code, 409, courtHit.reason);
    } else {
      const conflict = findVenueConflict(db, venue.id, start.toISOString(), end.toISOString(), {
        ignoreTeamSessions: true,
        excludeRentalId: rental ? rental.id : null,
      });
      if (conflict) {
        const status = ["VENUE_NOT_FOUND", "INVALID_TIME", "OUTSIDE_BUSINESS_HOURS"].includes(conflict.code) ? 400 : 409;
        throw teamError(conflict.code || "SCHEDULE_CONFLICT", status, conflict.reason || "此時段與場地檔期衝突");
      }
      const courtHit = sameCourtClash(db, venue.id, court, start, end, null);
      if (courtHit) throw teamError(courtHit.code, 409, courtHit.reason);
    }
    db.prepare(
      `INSERT INTO badminton_team_sessions
         (id, venue_id, outside_venue_name, venue_source, rental_id, payee_user_id, court, skill_level, skill_min, skill_max,
          capacity, min_players, price_credits, join_deadline, start_time, end_time, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(
      id,
      venue ? venue.id : null,
      outsideName,
      outsideName ? "outside" : "partner",
      rental ? rental.id : null,
      payee,
      court,
      skillLabel(range.min, range.max),
      range.min,
      range.max,
      capacity,
      minPlayers,
      price,
      toSqlUtc(deadline),
      toSqlUtc(start),
      toSqlUtc(end),
      userId,
      toSqlUtc(now),
    );
    return id;
  });
  tx.immediate();
  return loadSessionRow(db, id, userId, { participants: true, now });
}

function listMine(db, userId, now = new Date()) {
  ensureSchema(db);
  processDue(db, now);
  const own = venueForUser(db, userId);
  const rows = db
    .prepare(
      sessionSelectSql(
        `WHERE (s.created_by = ? ${own ? "OR s.venue_id = ?" : ""})
         ORDER BY datetime(s.start_time) DESC LIMIT 300`,
      ),
    )
    .all(...(own ? [userId, own.id] : [userId]));
  return rows.map((row) => {
    const shaped = shapeSession(row, { now });
    shaped.participants = participantsOf(db, row.id);
    shaped.earnings = getEarningsForSession(db, row.id);
    shaped.join_requests = listJoinRequests(db, row.id, "pending");
    return shaped;
  });
}

function listOpen(db, userId, query, now = new Date()) {
  ensureSchema(db);
  processDue(db, now);
  const nowSql = toSqlUtc(now);
  const params = [nowSql];
  let extra = "";
  const date = query && String(query.date || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    extra += " AND date(s.start_time, '+8 hours') = ?";
    params.push(date);
  }
  const venueId = query && String(query.venue_id || "").trim();
  if (venueId) {
    extra += " AND s.venue_id = ?";
    params.push(venueId);
  }
  const venueName = query && String(query.venue || query.venue_name || "").replace(/\s+/g, " ").trim();
  if (venueName) {
    extra += ` AND (
      lower(trim(COALESCE(NULLIF(v.name, ''), ''))) = lower(?)
      OR lower(trim(COALESCE(s.outside_venue_name, ''))) = lower(?)
    )`;
    params.push(venueName, venueName);
  }
  const level = query && String(query.level || query.skill_level || "").trim();
  const rows = db
    .prepare(
      sessionSelectSql(
        `WHERE s.status IN ('open','full')
           AND datetime(s.join_deadline) > datetime(?)
           AND datetime(s.start_time) > datetime(?)
           ${extra}
         ORDER BY datetime(s.start_time) ASC LIMIT 150`,
      ),
    )
    .all(nowSql, ...params);
  const myLevel = userId
    ? (db.prepare("SELECT badminton_level FROM users WHERE id = ?").get(userId) || {}).badminton_level
    : null;
  return rows
    .filter((row) => {
      if (!level || level === "不限") return true;
      const shaped = shapeSession(row, { now });
      return skillOverlaps(shaped, level);
    })
    .map((row) => {
      let myStatus = null;
      if (userId) {
        const j = db
          .prepare(
            `SELECT status FROM badminton_team_joins WHERE session_id = ? AND user_id = ?
              AND status IN ('joined','waitlist','attended','no_show') LIMIT 1`,
          )
          .get(row.id, userId);
        myStatus = j ? j.status : null;
      }
      const pending = pendingJoinRequest(db, row.id, userId);
      const skillMatch = skillOverlaps(row, myLevel);
      const shaped = shapeSession(row, {
        my_status: myStatus,
        my_request_status: pending ? "pending" : null,
        skill_match: skillMatch,
        now,
      });
      shaped.skill_match = skillMatch;
      return shaped;
    });
}

function listJoined(db, userId, now = new Date()) {
  ensureSchema(db);
  processDue(db, now);
  const rows = db
    .prepare(
      `SELECT j.id AS join_id, j.status AS join_status, j.credits_charged, j.joined_at, j.refunded_at, j.note,
              s.*, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins jj
                WHERE jj.session_id = s.id AND jj.status IN ('joined','attended','no_show')) AS joined_count,
              (SELECT COUNT(*) FROM badminton_team_joins jj
                WHERE jj.session_id = s.id AND jj.status = 'waitlist') AS waitlist_count
         FROM badminton_team_joins j
         JOIN badminton_team_sessions s ON s.id = j.session_id
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE j.user_id = ?
        ORDER BY datetime(s.start_time) DESC LIMIT 80`,
    )
    .all(userId);
  const joins = rows.map((row) => {
    const session = shapeSession(row, { my_status: row.join_status, now });
    return {
      join_id: row.join_id,
      join_status: row.join_status,
      credits_charged: roundCredits(row.credits_charged),
      joined_at: row.joined_at,
      refunded_at: row.refunded_at,
      note: row.note || null,
      can_leave: session.can_leave,
      can_transfer: session.can_transfer,
      session,
    };
  });
  if (!tableExists(db, "badminton_team_join_requests")) return joins;
  const requests = db
    .prepare(
      `SELECT r.id AS request_id, r.status AS request_status, r.created_at, r.note,
              s.*, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins jj
                WHERE jj.session_id = s.id AND jj.status IN ('joined','attended','no_show')) AS joined_count,
              (SELECT COUNT(*) FROM badminton_team_joins jj
                WHERE jj.session_id = s.id AND jj.status = 'waitlist') AS waitlist_count
         FROM badminton_team_join_requests r
         JOIN badminton_team_sessions s ON s.id = r.session_id
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE r.user_id = ? AND r.status IN ('pending','rejected')
        ORDER BY datetime(s.start_time) DESC LIMIT 40`,
    )
    .all(userId);
  const requestRows = requests.map((row) => {
    const session = shapeSession(row, {
      my_request_status: row.request_status === "pending" ? "pending" : null,
      skill_match: false,
      now,
    });
    return {
      join_id: row.request_id,
      join_status: row.request_status === "pending" ? "requested" : "request_rejected",
      credits_charged: 0,
      joined_at: row.created_at,
      refunded_at: null,
      note: row.note || null,
      can_leave: false,
      can_transfer: false,
      session,
    };
  });
  return joins.concat(requestRows);
}

function balanceOf(db, userId) {
  const u = db.prepare("SELECT credits FROM users WHERE id = ?").get(userId);
  return roundCredits(u && u.credits);
}

function chargeJoin(db, session, userId) {
  const price = roundCredits(session.price_credits);
  const joinId = uuidv4();
  try {
    applyCredits(db, {
      userId,
      credits: -price,
      type: "spend",
      source: "badminton_team",
      referenceId: joinId,
      description: `羽毛球組隊 ${session.court}（${session.skill_level}）`,
    });
  } catch (e) {
    if (e.code === "INSUFFICIENT_CREDITS") {
      throw teamError(
        "INSUFFICIENT_CREDITS",
        400,
        `Credits 不足（現有 ${roundCredits(e.current)}，需要 ${roundCredits(e.required)}）`,
        { current: roundCredits(e.current), required: roundCredits(e.required) },
      );
    }
    throw e;
  }
  try {
    db.prepare(
      `INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status)
       VALUES (?, ?, ?, ?, 'joined')`,
    ).run(joinId, session.id, userId, price);
  } catch (e) {
    if (String(e.message || "").includes("UNIQUE")) {
      throw teamError("ALREADY_JOINED", 409, "你已加入此場次，不可重複扣 Credits");
    }
    throw e;
  }
  return { join_id: joinId, price };
}

function joinSession(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  if (!userId) throw teamError("AUTH", 401, "需要登入認證");
  const user = db.prepare("SELECT id, badminton_level FROM users WHERE id = ?").get(userId);
  if (!user) throw teamError("AUTH", 401, "用戶不存在");

  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    if (Number(session.is_demo) === 1) {
      throw teamError("DEMO_SESSION", 409, "示範場次：唔會收費，亦唔可以加入");
    }
    const start = parseTime(session.start_time);
    const deadline = parseTime(session.join_deadline);
    if (!["open", "full"].includes(session.status) || (start && start.getTime() <= now.getTime())) {
      throw teamError("SESSION_CLOSED", 409, "此場次已截止報名或已開始");
    }
    if (deadline && now.getTime() >= deadline.getTime()) {
      throw teamError("DEADLINE_PASSED", 409, "已過報名截止時間，不能再加入");
    }
    if (!skillOverlaps(session, user.badminton_level)) {
      throw teamError("SKILL_MISMATCH", 409, "此場次程度範圍與你的程度不符，請先更新個人程度");
    }
    const existing = db
      .prepare(
        `SELECT id, status FROM badminton_team_joins WHERE session_id = ? AND user_id = ?
          AND status IN ('joined','waitlist','attended','no_show')`,
      )
      .get(sessionId, userId);
    if (existing) {
      throw teamError(
        "ALREADY_JOINED",
        409,
        existing.status === "waitlist" ? "你已喺此場次候補名單" : "你已加入此場次，不可重複扣 Credits",
      );
    }
    const count = joinedCount(db, sessionId);
    if (count >= Number(session.capacity)) {
      const waitId = uuidv4();
      db.prepare(
        "INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status) VALUES (?, ?, ?, 0, 'waitlist')",
      ).run(waitId, sessionId, userId);
      const pos = waitlistRows(db, sessionId).findIndex((r) => r.id === waitId) + 1;
      return { waitlisted: true, position: pos, price: roundCredits(session.price_credits), balance: balanceOf(db, userId) };
    }
    const charged = chargeJoin(db, session, userId);
    const after = count + 1;
    if (after >= Number(session.capacity)) {
      db.prepare("UPDATE badminton_team_sessions SET status = 'full', updated_at = datetime('now') WHERE id = ?").run(sessionId);
    } else {
      db.prepare("UPDATE badminton_team_sessions SET updated_at = datetime('now') WHERE id = ?").run(sessionId);
    }
    return { join_id: charged.join_id, credits_charged: charged.price, balance: balanceOf(db, userId) };
  });

  const outcome = tx.immediate();
  if (outcome.waitlisted) {
    notifyUser(
      db,
      userId,
      "🏸 已加入候補",
      `場次已滿，你排候補第 ${outcome.position} 位；有人退出會自動補上並扣 ${outcome.price.toFixed(2)} Credits。`,
      { session_id: sessionId },
    );
    return {
      waitlisted: true,
      position: outcome.position,
      credits_charged: 0,
      balance: outcome.balance,
      message: `已加入候補（第 ${outcome.position} 位），有人退出會自動補上`,
      session: loadSessionRow(db, sessionId, userId, { now }),
    };
  }
  notifyUser(
    db,
    userId,
    "🏸 已加入羽毛球組隊",
    `已扣 ${outcome.credits_charged.toFixed(2)} Credits；截止前可退出全退。`,
    { session_id: sessionId },
  );
  return {
    join_id: outcome.join_id,
    credits_charged: outcome.credits_charged,
    balance: outcome.balance,
    message: `已加入，扣除 ${outcome.credits_charged} Credits`,
    session: loadSessionRow(db, sessionId, userId, { now }),
  };
}

/** 有位時自動補候補；返回補咗幾多人。 */
function promoteWaitlist(db, session, now) {
  let promoted = 0;
  for (;;) {
    const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(session.id);
    if (!fresh || !["open", "full"].includes(fresh.status)) break;
    const deadline = parseTime(fresh.join_deadline);
    if (deadline && now.getTime() >= deadline.getTime()) break;
    if (joinedCount(db, session.id) >= Number(fresh.capacity)) {
      db.prepare("UPDATE badminton_team_sessions SET status='full', updated_at=datetime('now') WHERE id=?").run(session.id);
      break;
    }
    const next = waitlistRows(db, session.id)[0];
    if (!next) {
      if (joinedCount(db, session.id) < Number(fresh.capacity)) {
        db.prepare("UPDATE badminton_team_sessions SET status='open', updated_at=datetime('now') WHERE id=?").run(session.id);
      }
      break;
    }
    try {
      const claimed = db
        .prepare("UPDATE badminton_team_joins SET status = 'promoted', note = 'promoted' WHERE id = ? AND status = 'waitlist'")
        .run(next.id);
      if (!claimed.changes) continue;
      let charged;
      try {
        charged = chargeJoin(db, fresh, next.user_id);
      } catch (chargeErr) {
        db.prepare("UPDATE badminton_team_joins SET status = 'waitlist', note = 'promote_failed' WHERE id = ?").run(next.id);
        throw chargeErr;
      }
      promoted += 1;
      notifyUser(
        db,
        next.user_id,
        "🏸 候補補上",
        `有人退出，你已由候補補上；已扣 ${charged.price.toFixed(2)} Credits。`,
        { session_id: session.id },
      );
    } catch (e) {
      // 候補者 Credits 不足：保留候補，通知佢增值；試下一位
      notifyUser(
        db,
        next.user_id,
        "🏸 候補有位但 Credits 不足",
        `你排到候補但 Credits 不足（需要 ${roundCredits(fresh.price_credits).toFixed(2)}）。請增值，或會被下一位補上。`,
        { session_id: session.id },
      );
      db.prepare("UPDATE badminton_team_joins SET note = 'insufficient_credits' WHERE id = ?").run(next.id);
      // 將呢位候補移去隊尾，避免卡死
      db.prepare("UPDATE badminton_team_joins SET joined_at = datetime('now', '+1 second') WHERE id = ?").run(next.id);
      break;
    }
  }
  return promoted;
}

function leaveSession(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    const join = db
      .prepare(
        `SELECT * FROM badminton_team_joins WHERE session_id = ? AND user_id = ?
          AND status IN ('joined','waitlist') LIMIT 1`,
      )
      .get(sessionId, userId);
    if (!join) {
      const pending = pendingJoinRequest(db, sessionId, userId);
      if (pending) {
        db.prepare(
          `UPDATE badminton_team_join_requests
              SET status = 'cancelled', decided_at = datetime('now'), note = 'withdrawn'
            WHERE id = ? AND status = 'pending'`,
        ).run(pending.id);
        return { left: true, request: true, credits_refunded: 0, balance: balanceOf(db, userId) };
      }
      throw teamError("NOT_JOINED", 400, "你未有加入此場次");
    }
    const start = parseTime(session.start_time);
    if (!["open", "full", "confirmed"].includes(session.status) || (start && start.getTime() <= now.getTime())) {
      throw teamError("SESSION_CLOSED", 409, "此場次已開始或已取消");
    }
    if (join.status === "waitlist") {
      db.prepare("UPDATE badminton_team_joins SET status='refunded', refunded_at=datetime('now'), note='left_waitlist' WHERE id=?").run(join.id);
      return { left: true, waitlist: true, credits_refunded: 0, balance: balanceOf(db, userId) };
    }
    const deadline = parseTime(session.join_deadline);
    if (deadline && now.getTime() >= deadline.getTime()) {
      throw teamError(
        "NO_REFUND_AFTER_DEADLINE",
        409,
        "已過報名截止時間，退出唔會退款。你可以將個位轉畀另一位用戶（轉位會由對方付款、你取回 Credits）。",
      );
    }
    refundJoinRow(db, join, "leave");
    const promoted = promoteWaitlist(db, session, now);
    return {
      left: true,
      credits_refunded: roundCredits(join.credits_charged),
      balance: balanceOf(db, userId),
      promoted,
    };
  });
  const outcome = tx.immediate();
  if (outcome.left && !outcome.waitlist && !outcome.request) {
    notifyUser(
      db,
      userId,
      "🏸 已退出羽毛球組隊",
      `已退回 ${Number(outcome.credits_refunded || 0).toFixed(2)} Credits。`,
      { session_id: sessionId },
    );
  }
  return {
    balance: outcome.balance,
    credits_refunded: outcome.credits_refunded || null,
    promoted: outcome.promoted || 0,
    message: outcome.request
      ? "已撤回加入申請，未有扣除 Credits"
      : outcome.waitlist
        ? "已退出候補"
        : `已退出，${Number(outcome.credits_refunded || 0).toFixed(2)} Credits 已退回`,
    session: loadSessionRow(db, sessionId, userId, { now }),
  };
}

function transferSeat(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const targetKey = String((body && (body.to_user_id || body.email || body.phone || body.to)) || "").trim();
  if (!targetKey) throw teamError("INVALID_TARGET", 400, "請提供接收者（用戶 ID／Email／電話）");

  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    const start = parseTime(session.start_time);
    if (!["open", "full", "confirmed"].includes(session.status) || (start && start.getTime() <= now.getTime())) {
      throw teamError("SESSION_CLOSED", 409, "此場次已開始或已取消，不能轉位");
    }
    const join = db
      .prepare("SELECT * FROM badminton_team_joins WHERE session_id = ? AND user_id = ? AND status = 'joined'")
      .get(sessionId, userId);
    if (!join) throw teamError("NOT_JOINED", 400, "你未有加入此場次");
    const target = db
      .prepare(
        `SELECT id, name, email, phone, badminton_level FROM users
          WHERE id = ? OR email = ? OR phone = ? LIMIT 1`,
      )
      .get(targetKey, targetKey, targetKey);
    if (!target) throw teamError("TARGET_NOT_FOUND", 404, "找不到接收者帳戶");
    if (target.id === userId) throw teamError("INVALID_TARGET", 400, "唔可以轉畀自己");
    const dup = db
      .prepare(
        `SELECT 1 AS ok FROM badminton_team_joins WHERE session_id = ? AND user_id = ?
          AND status IN ('joined','waitlist','attended','no_show')`,
      )
      .get(sessionId, target.id);
    if (dup) throw teamError("TARGET_ALREADY_IN", 409, "接收者已喺此場次或候補名單");
    if (!skillOverlaps(session, target.badminton_level)) {
      throw teamError("SKILL_MISMATCH", 409, "接收者程度與此場次範圍不符");
    }
    const price = roundCredits(session.price_credits);
    // 對方先付款（新流水），再退返原用戶（新流水）；唔改舊行
    const newJoinId = uuidv4();
    try {
      applyCredits(db, {
        userId: target.id,
        credits: -price,
        type: "spend",
        source: "badminton_team_transfer",
        referenceId: newJoinId,
        description: `承接羽毛球組隊 ${session.court}（轉位）`,
      });
    } catch (e) {
      if (e.code === "INSUFFICIENT_CREDITS") {
        throw teamError("TARGET_INSUFFICIENT_CREDITS", 400, `接收者 Credits 不足（需要 ${price.toFixed(2)}）`);
      }
      throw e;
    }
    db.prepare("UPDATE badminton_team_joins SET status='transferred', refunded_at=datetime('now'), note=? WHERE id=?").run(
      `to:${target.id}`,
      join.id,
    );
    db.prepare(
      "INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status, note) VALUES (?, ?, ?, ?, 'joined', ?)",
    ).run(newJoinId, sessionId, target.id, price, `from:${userId}`);
    const refundCredits = roundCredits(join.credits_charged);
    if (refundCredits > 0) {
      applyCredits(db, {
        userId,
        credits: refundCredits,
        type: "refund",
        source: "badminton_team_refund",
        referenceId: join.id,
        description: refundDescription("transfer"),
      });
    }
    return { target, price, new_join_id: newJoinId };
  });
  const outcome = tx.immediate();
  notifyUser(db, userId, "🏸 已轉位", `個位已轉畀 ${outcome.target.name}，Credits 已退回。`, { session_id: sessionId });
  notifyUser(db, outcome.target.id, "🏸 收到轉位", `你已承接一個羽毛球組隊名額，已扣 ${outcome.price.toFixed(2)} Credits。`, {
    session_id: sessionId,
  });
  return {
    transferred_to: { id: outcome.target.id, name: outcome.target.name },
    credits_charged: outcome.price,
    message: `已轉位畀 ${outcome.target.name}，你的 Credits 已退回`,
    session: loadSessionRow(db, sessionId, userId, { now }),
  };
}

function cancelSession(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const venue = venueForUser(db, userId);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  const isOwner = session.created_by === userId || (venue && session.venue_id === venue.id);
  if (!isOwner) throw teamError("FORBIDDEN", 403, "只有場主可以取消此場次");

  const reason = String((body && body.reason) || "owner").slice(0, 40);
  const tx = db.transaction(() => {
    const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!fresh) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    if (["cancelled", "unfilled"].includes(fresh.status)) return { already: true };
    const end = parseTime(fresh.end_time);
    if (end && end.getTime() <= now.getTime()) throw teamError("SESSION_ENDED", 400, "場次已結束，不能取消");
    const affected = activeUserIds(db, sessionId);
    const n = refundAllJoined(db, fresh, "cancel");
    closePendingJoinRequests(db, sessionId, "cancel");
    db.prepare(
      `UPDATE badminton_team_sessions
          SET status='cancelled', cancel_reason=?, cancelled_by=?, cancelled_at=datetime('now'),
              settled_at=datetime('now'), updated_at=datetime('now')
        WHERE id=?`,
    ).run(reason, userId, sessionId);
    voidEarnings(db, sessionId);
    return { already: false, refunded_joins: n, affected };
  });
  const outcome = tx.immediate();
  if (!outcome.already) {
    for (const uid of outcome.affected || []) {
      notifyUser(db, uid, "🏸 場次已取消", "場主已取消此羽毛球組隊，已扣 Credits 將全數退回。", { session_id: sessionId });
    }
    notifyUser(db, session.created_by, "🏸 場次已取消", "你已取消此羽毛球組隊，已扣 Credits 已退回參加者。", {
      session_id: sessionId,
    });
  }
  return {
    already: outcome.already,
    refunded_joins: outcome.refunded_joins || 0,
    message: outcome.already ? "此場次已經取消或已退款" : "已取消場次，已扣 Credits 已退回",
    session: loadSessionRow(db, sessionId, userId, { participants: true, now }),
  };
}

async function weatherCancel(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  const venue = venueForUser(db, userId);
  const isOwner = session.created_by === userId || (venue && session.venue_id === venue.id);
  if (!isOwner) throw teamError("FORBIDDEN", 403, "只有場主可以天氣取消");

  const force = !!(body && body.force);
  let warnings = null;
  if (!force) {
    try {
      warnings = await require("./hko-warnings").fetchWarnings();
    } catch (e) {}
  }
  const suspended = !!(warnings && warnings.activity_suspended);
  if (!suspended && !force) {
    throw teamError(
      "NO_WEATHER_WARNING",
      409,
      warnings && warnings.ok === false
        ? "暫時讀取唔到天文台警告；如已懸掛 8 號風球／黑雨，可選擇強制取消"
        : "天文台現時沒有 8 號或以上風球／黑色暴雨警告；如仍要取消，請確認強制取消",
      { warnings },
    );
  }
  const reasonText = String((body && body.reason) || (suspended ? "8號風球／黑雨" : "場主天氣取消")).slice(0, 60);
  const tx = db.transaction(() => {
    const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!fresh) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    if (["cancelled", "unfilled"].includes(fresh.status)) return { already: true };
    const affected = activeUserIds(db, sessionId);
    const n = refundAllJoined(db, fresh, "weather");
    closePendingJoinRequests(db, sessionId, "weather");
    db.prepare(
      `UPDATE badminton_team_sessions
          SET status='cancelled', cancel_reason=?, weather_cancelled=1, cancelled_by=?,
              cancelled_at=datetime('now'), settled_at=datetime('now'), updated_at=datetime('now')
        WHERE id=?`,
    ).run(reasonText, userId, sessionId);
    voidEarnings(db, sessionId);
    return { already: false, refunded: n, affected };
  });
  const outcome = tx.immediate();
  if (!outcome.already) {
    for (const uid of outcome.affected || []) {
      notifyUser(db, uid, "🌪️ 天氣取消羽毛球組隊", `${reasonText}：場次已取消，Credits 已全數退回。`, {
        session_id: sessionId,
      });
    }
  }
  return {
    already: outcome.already,
    refunded_joins: outcome.refunded || 0,
    warnings,
    message: outcome.already ? "此場次已經取消" : `已因天氣取消，${outcome.refunded} 位參加者 Credits 已全退`,
    session: loadSessionRow(db, sessionId, userId, { participants: true, now }),
  };
}

function markAttendance(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  const venue = venueForUser(db, userId);
  const isOwner = session.created_by === userId || (venue && session.venue_id === venue.id);
  if (!isOwner) throw teamError("FORBIDDEN", 403, "只有場主可以點名");
  const start = parseTime(session.start_time);
  if (start && now.getTime() < start.getTime() - 30 * 60000) {
    throw teamError("TOO_EARLY", 400, "開場前 30 分鐘才可點名");
  }
  const records = Array.isArray(body && body.records) ? body.records : [];
  if (!records.length) throw teamError("INVALID_RECORDS", 400, "請提供點名紀錄");
  const tx = db.transaction(() => {
    let attended = 0;
    let noShow = 0;
    for (const rec of records) {
      const status = String(rec.status || "").trim();
      if (!["attended", "no_show"].includes(status)) continue;
      const join = db
        .prepare("SELECT * FROM badminton_team_joins WHERE id = ? AND session_id = ? AND status = 'joined'")
        .get(rec.join_id, sessionId);
      if (!join) continue;
      db.prepare("UPDATE badminton_team_joins SET status = ?, note = ? WHERE id = ?").run(status, rec.note || null, join.id);
      ensureStats(db, join.user_id);
      if (status === "no_show") {
        db.prepare(
          "UPDATE badminton_player_stats SET no_shows = no_shows + 1, updated_at = datetime('now') WHERE user_id = ?",
        ).run(join.user_id);
        noShow += 1;
      } else {
        attended += 1;
      }
    }
    return { attended, no_show: noShow };
  });
  return { ...tx.immediate(), session: loadSessionRow(db, sessionId, userId, { participants: true, now }) };
}

function ensureStats(db, userId) {
  db.prepare(
    "INSERT INTO badminton_player_stats (user_id) VALUES (?) ON CONFLICT(user_id) DO NOTHING",
  ).run(userId);
  return db.prepare("SELECT * FROM badminton_player_stats WHERE user_id = ?").get(userId);
}

function voidEarnings(db, sessionId) {
  try {
    db.prepare("UPDATE badminton_team_earnings SET status='void' WHERE session_id = ? AND status='pending'").run(sessionId);
  } catch (e) {}
}

function getEarningsForSession(db, sessionId) {
  try {
    return db.prepare("SELECT * FROM badminton_team_earnings WHERE session_id = ?").get(sessionId) || null;
  } catch (e) {
    return null;
  }
}

function commissionRateFor(db, venueId) {
  try {
    const row = db.prepare("SELECT commission_rate FROM partner_venues WHERE id = ?").get(venueId);
    const rate = Number(row && row.commission_rate);
    return rate > 0 && rate < 1 ? rate : DEFAULT_COMMISSION_RATE;
  } catch (e) {
    return DEFAULT_COMMISSION_RATE;
  }
}

function recordEarnings(db, session) {
  try {
    const exists = db.prepare("SELECT id FROM badminton_team_earnings WHERE session_id = ?").get(session.id);
    if (exists) return exists.id;
    const joined = joinedCount(db, session.id);
    if (joined <= 0) return null;
    const gross = roundCredits(roundCredits(session.price_credits) * joined * 10);
    const rate = commissionRateFor(db, session.venue_id);
    const commission = roundCredits(gross * rate);
    const net = roundCredits(Math.max(0, gross - commission));
    const id = uuidv4();
    const payee = session.payee_user_id || session.created_by;
    db.prepare(
      `INSERT INTO badminton_team_earnings
         (id, session_id, venue_id, payee_user_id, month, joined_count, gross_hkd, commission_rate, commission_hkd, net_hkd, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
    ).run(id, session.id, session.venue_id, payee, monthKeyHkt(session.start_time), joined, gross, rate, commission, net);
    return id;
  } catch (e) {
    return null;
  }
}

const REMINDER_T24_MS = 24 * 3600 * 1000;
const REMINDER_T2_MS = 2 * 3600 * 1000;

function formationSnapshot(db, session) {
  const joined = joinedCount(db, session.id);
  const waitlist = waitlistRows(db, session.id).length;
  const minPlayers = Number(session.min_players) || 2;
  return {
    joined,
    waitlist,
    minPlayers,
    needed: Math.max(0, minPlayers - joined),
  };
}

function recruitingWindowMs(session, now) {
  const deadline = parseTime(session && session.join_deadline);
  if (!deadline) return 0;
  const created = parseTime(session && session.created_at);
  if (created) return Math.max(0, deadline.getTime() - created.getTime());
  return Math.max(0, deadline.getTime() - now.getTime());
}

/** 截止窗口最短可以係開場前 5 分鐘：只發出趕得切嘅提醒。 */
function reminderKindsDue(session, now = new Date()) {
  if (!session || !["open", "full"].includes(session.status)) return [];
  if (Number(session.is_demo) === 1) return [];
  const deadline = parseTime(session.join_deadline);
  if (!deadline || now.getTime() >= deadline.getTime()) return [];
  const start = parseTime(session.start_time);
  if (start && now.getTime() >= start.getTime()) return [];
  const windowMs = recruitingWindowMs(session, now);
  const remaining = deadline.getTime() - now.getTime();
  const kinds = [];
  if (windowMs >= REMINDER_T24_MS && remaining <= REMINDER_T24_MS) kinds.push("t24h");
  if (windowMs >= REMINDER_T2_MS && remaining <= REMINDER_T2_MS) kinds.push("t2h");
  if (windowMs > 0 && windowMs < REMINDER_T2_MS) {
    const trigger = Math.max(60 * 1000, Math.floor(windowMs / 2));
    if (remaining <= trigger) kinds.push("short");
  }
  return kinds;
}

function progressNoticeText(snap, role) {
  const needText = snap.needed > 0
    ? `尚欠 ${snap.needed} 人達到最低 ${snap.minPlayers} 人`
    : `已達最低 ${snap.minPlayers} 人`;
  const base = `已加入 ${snap.joined} 人，${needText}，候補 ${snap.waitlist} 人。`;
  if (role === "host") return `${base}可分享場次連結邀請球友。截止前退出仍會全數退回 Credits。`;
  return `${base}截止前退出可全數退回 Credits。`;
}

function claimReminder(db, sessionId, kind) {
  try {
    const info = db
      .prepare(
        `INSERT OR IGNORE INTO badminton_team_reminders (id, session_id, kind, sent_at)
         VALUES (?, ?, ?, datetime('now'))`,
      )
      .run(uuidv4(), sessionId, kind);
    return Number(info.changes) > 0;
  } catch (e) {
    return false;
  }
}

/**
 * 截止前提醒場主同已加入球員：已加入人數、尚欠成局人數、候補人數。
 * 唔改報名／退款／出席，亦唔扣 Credits。通知失敗唔影響場次。
 */
function sendProgressReminders(db, now = new Date()) {
  ensureSchema(db);
  const nowSql = toSqlUtc(now);
  let rows = [];
  try {
    rows = db
      .prepare(
        `SELECT * FROM badminton_team_sessions
          WHERE status IN ('open','full')
            AND datetime(join_deadline) > datetime(?)
            AND datetime(start_time) > datetime(?)`,
      )
      .all(nowSql, nowSql);
  } catch (e) {
    return { sent: 0 };
  }
  let sent = 0;
  for (const session of rows) {
    const due = reminderKindsDue(session, now);
    if (!due.length) continue;
    const claimed = due.filter((kind) => claimReminder(db, session.id, kind));
    if (!claimed.length) continue;
    const snap = formationSnapshot(db, session);
    const meta = {
      session_id: session.id,
      reminder: claimed[claimed.length - 1],
      joined_count: snap.joined,
      needed_to_form: snap.needed,
      waitlist_count: snap.waitlist,
      min_players: snap.minPlayers,
    };
    const hostId = session.created_by;
    try {
      notifyUser(db, hostId, "🏸 成局進度", progressNoticeText(snap, "host"), meta);
    } catch (e) {}
    for (const uid of userIdsJoined(db, session.id)) {
      if (!uid || uid === hostId) continue;
      try {
        notifyUser(db, uid, "🏸 成局進度", progressNoticeText(snap, "player"), meta);
      } catch (e) {}
    }
    sent += 1;
  }
  return { sent };
}

/** 截止／開場處理：夠最低人數 → 成局；唔夠 → 退款；已滿而夠數 → 確認。 */
function processDue(db, now = new Date()) {
  ensureSchema(db);
  try {
    sendProgressReminders(db, now);
  } catch (e) {}
  const nowSql = toSqlUtc(now);
  const due = db
    .prepare(
      `SELECT * FROM badminton_team_sessions
        WHERE status IN ('open','full')
          AND (datetime(join_deadline) <= datetime(?) OR datetime(start_time) <= datetime(?))`,
    )
    .all(nowSql, nowSql);
  let confirmed = 0;
  let unfilled = 0;
  let refundedJoins = 0;
  for (const s of due) {
    const result = processSession(db, s.id);
    if (!result) continue;
    if (result.confirmed) {
      confirmed += 1;
      for (const uid of result.affected || []) {
        notifyUser(
          db,
          uid,
          "🏸 已成局",
          `已達最低人數 ${result.minPlayers} 人，場次確認成局（${result.count} 人）。記得準時出席。`,
          { session_id: s.id },
        );
      }
    } else if (result.unfilled) {
      unfilled += 1;
      refundedJoins += result.refunded || 0;
      for (const uid of result.affected || []) {
        notifyUser(db, uid, "🏸 未能成局", `未達最低人數 ${result.minPlayers} 人，場次已取消並全數退回 Credits。`, {
          session_id: s.id,
        });
      }
    }
  }
  return { confirmed, unfilled, refunded_joins: refundedJoins };
}

/** 處理單一場次（截止／開場）。返回 null 代表唔需要處理。 */
function processSession(db, sessionId) {
  return db.transaction(() => {
    const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!fresh || !["open", "full"].includes(fresh.status)) return null;
    const count = joinedCount(db, fresh.id);
    const minPlayers = Number(fresh.min_players) || 2;
    if (count >= minPlayers) {
      db.prepare(
        `UPDATE badminton_team_sessions
            SET status='confirmed', deadline_processed_at=COALESCE(deadline_processed_at, datetime('now')),
                settled_at=datetime('now'), updated_at=datetime('now')
          WHERE id=? AND status IN ('open','full')`,
      ).run(fresh.id);
      recordEarnings(db, fresh);
      closePendingJoinRequests(db, fresh.id, "deadline");
      return { confirmed: true, count, minPlayers, affected: activeUserIds(db, fresh.id) };
    }
    const affected = activeUserIds(db, fresh.id);
    const n = refundAllJoined(db, fresh, "unfilled");
    closePendingJoinRequests(db, fresh.id, "unfilled");
    db.prepare(
      `UPDATE badminton_team_sessions
          SET status='unfilled', deadline_processed_at=datetime('now'),
              settled_at=datetime('now'), updated_at=datetime('now')
        WHERE id=? AND status IN ('open','full')`,
    ).run(fresh.id);
    voidEarnings(db, fresh.id);
    return { unfilled: true, count, minPlayers, refunded: n, affected };
  }).immediate();
}

// 兼容 v1 名稱：班次開場仍未夠人 → 退款
function settleUnfilled(db, now = new Date()) {
  return processDue(db, now);
}

// ===== 賽果、排名、配對 =====

function participantIds(db, sessionId) {
  return new Set(
    db
      .prepare(
        `SELECT user_id FROM badminton_team_joins
          WHERE session_id = ? AND status IN ('joined','waitlist','attended','no_show')`,
      )
      .all(sessionId)
      .map((r) => r.user_id),
  );
}

function recordMatch(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  const participants = participantIds(db, sessionId);
  if (!participants.has(userId)) throw teamError("FORBIDDEN", 403, "只有此場次參加者可以記錄賽果");
  const sideA = Array.isArray(body && body.side_a) ? body.side_a.filter(Boolean).slice(0, 2) : [];
  const sideB = Array.isArray(body && body.side_b) ? body.side_b.filter(Boolean).slice(0, 2) : [];
  if (!sideA.length || sideA.length !== sideB.length) {
    throw teamError("INVALID_TEAMS", 400, "請提供兩邊人數相同的拍檔／對手");
  }
  const all = [...sideA, ...sideB];
  if (new Set(all).size !== all.length) throw teamError("DUPLICATE_PLAYER", 400, "同一球員不可出現在兩邊");
  for (const uid of all) {
    if (!participants.has(uid)) throw teamError("NOT_PARTICIPANT", 400, "賽果只可記錄此場次參加者");
  }
  const scoreA = Number(body && body.score_a);
  const scoreB = Number(body && body.score_b);
  if (!Number.isInteger(scoreA) || !Number.isInteger(scoreB) || scoreA < 0 || scoreB < 0 || scoreA === scoreB) {
    throw teamError("INVALID_SCORE", 400, "比分須為非負整數，且不可打和（羽毛球）");
  }
  const roundNo = Number(body && body.round_no) > 0 ? Number(body.round_no) : 1;
  const id = uuidv4();
  const tx = db.transaction(() => {
    db.prepare(
      `INSERT INTO badminton_team_matches
         (id, session_id, round_no, court, score_a, score_b, status, submitted_by)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
    ).run(id, sessionId, roundNo, body.court || session.court, scoreA, scoreB, userId);
    const ins = db.prepare(
      "INSERT INTO badminton_team_match_players (id, match_id, user_id, side) VALUES (?, ?, ?, ?)",
    );
    for (const uid of sideA) ins.run(uuidv4(), id, uid, "a");
    for (const uid of sideB) ins.run(uuidv4(), id, uid, "b");
    return id;
  });
  tx.immediate();
  // 通知對手確認
  const submitterSide = sideA.includes(userId) ? sideB : sideA;
  for (const uid of submitterSide) {
    if (uid !== userId) {
      notifyUser(db, uid, "🏸 賽果待你確認", `有人記錄了比分 ${scoreA}:${scoreB}，請確認或提出爭議。`, {
        session_id: sessionId,
        match_id: id,
      });
    }
  }
  return { match: getMatch(db, id), message: "已記錄賽果，待對手確認後才計入排名" };
}

function getMatch(db, matchId) {
  const m = db.prepare("SELECT * FROM badminton_team_matches WHERE id = ?").get(matchId);
  if (!m) return null;
  const players = db
    .prepare(
      `SELECT p.user_id, p.side, p.rating_before, p.rating_after, p.rating_delta, u.name
         FROM badminton_team_match_players p LEFT JOIN users u ON u.id = p.user_id
        WHERE p.match_id = ? ORDER BY p.side, p.rowid`,
    )
    .all(matchId);
  return {
    ...m,
    side_a: players.filter((p) => p.side === "a"),
    side_b: players.filter((p) => p.side === "b"),
  };
}

function listMatches(db, sessionId) {
  ensureSchema(db);
  const rows = db
    .prepare("SELECT id FROM badminton_team_matches WHERE session_id = ? ORDER BY round_no ASC, datetime(created_at) ASC")
    .all(sessionId);
  return rows.map((r) => getMatch(db, r.id));
}

function expectedScore(rating, oppRating) {
  return 1 / (1 + Math.pow(10, (oppRating - rating) / 400));
}

function applyElo(db, match) {
  const K = 24;
  const players = db
    .prepare("SELECT * FROM badminton_team_match_players WHERE match_id = ?")
    .all(match.id);
  const a = players.filter((p) => p.side === "a");
  const b = players.filter((p) => p.side === "b");
  const stats = {};
  for (const p of players) stats[p.user_id] = ensureStats(db, p.user_id);
  const avgA = a.reduce((s, p) => s + Number(stats[p.user_id].rating), 0) / a.length;
  const avgB = b.reduce((s, p) => s + Number(stats[p.user_id].rating), 0) / b.length;
  const aWon = match.score_a > match.score_b;
  for (const p of players) {
    const isA = p.side === "a";
    const before = Number(stats[p.user_id].rating);
    const exp = expectedScore(isA ? avgA : avgB, isA ? avgB : avgA);
    const score = (isA ? aWon : !aWon) ? 1 : 0;
    const delta = Math.round(K * (score - exp) * 100) / 100;
    const after = Math.round((before + delta) * 100) / 100;
    const won = score === 1 ? 1 : 0;
    const lost = score === 0 ? 1 : 0;
    const pf = isA ? match.score_a : match.score_b;
    const pa = isA ? match.score_b : match.score_a;
    db.prepare(
      `UPDATE badminton_player_stats
          SET matches = matches + 1, wins = wins + ?, losses = losses + ?,
              points_for = points_for + ?, points_against = points_against + ?,
              rating = ?, updated_at = datetime('now')
        WHERE user_id = ?`,
    ).run(won, lost, pf, pa, after, p.user_id);
    db.prepare(
      "UPDATE badminton_team_match_players SET rating_before = ?, rating_after = ?, rating_delta = ? WHERE match_id = ? AND user_id = ?",
    ).run(before, after, delta, match.id, p.user_id);
    db.prepare(
      `INSERT INTO badminton_rating_history (id, user_id, match_id, before, after, delta)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, match_id) DO NOTHING`,
    ).run(uuidv4(), p.user_id, match.id, before, after, delta);
  }
}

function confirmMatch(db, userId, matchId) {
  ensureSchema(db);
  const match = db.prepare("SELECT * FROM badminton_team_matches WHERE id = ?").get(matchId);
  if (!match) throw teamError("NOT_FOUND", 404, "找不到賽果");
  if (match.status === "confirmed") return { already: true, match: getMatch(db, matchId) };
  if (match.status === "disputed") throw teamError("MATCH_DISPUTED", 409, "賽果有爭議，請場主處理");
  const players = db.prepare("SELECT user_id, side FROM badminton_team_match_players WHERE match_id = ?").all(matchId);
  const submitterSide = players.find((p) => p.user_id === match.submitted_by);
  const isOpponent = players.some((p) => p.user_id === userId && (!submitterSide || p.side !== submitterSide.side));
  if (!isOpponent) throw teamError("FORBIDDEN", 403, "要由對手確認賽果");
  const tx = db.transaction(() => {
    const claim = db
      .prepare(
        "UPDATE badminton_team_matches SET status='confirmed', confirmed_by=?, confirmed_at=datetime('now') WHERE id=? AND status='pending'",
      )
      .run(userId, matchId);
    if (!claim.changes) return { already: true };
    applyElo(db, match);
    return { already: false };
  });
  const outcome = tx.immediate();
  if (!outcome.already) {
    const m = getMatch(db, matchId);
    for (const p of [...m.side_a, ...m.side_b]) {
      notifyUser(
        db,
        p.user_id,
        "🏸 賽果已確認",
        `比分 ${m.score_a}:${m.score_b} 已計入排名（積分 ${p.rating_delta >= 0 ? "+" : ""}${p.rating_delta}）。`,
        { match_id: matchId, session_id: m.session_id },
      );
      try {
        const pack = suggestionPack(db, p.user_id);
        const next = pack.sessions[0];
        const partners = pack.partners || [];
        if (next || partners.length) {
          const lines = [];
          if (next) {
            lines.push(
              `${next.venue_name || "場地"} · ${next.court}（${next.skill_level}）${toIso(next.start_time).slice(0, 16).replace("T", " ")}，平均積分 ${next.avg_rating}。`,
            );
          }
          if (partners.length) {
            lines.push(
              "積分相近的拍檔：" +
                partners.map((x) => `${x.name}（${x.rating}，差距 ${x.rating_gap}）`).join("、"),
            );
          }
          notifyUser(db, p.user_id, next ? "🏸 下一場建議" : "🏸 建議拍檔", lines.join("\n"), {
            session_id: next ? next.id : null,
            partner_ids: partners.map((x) => x.user_id),
          });
        }
      } catch (e) {}
    }
  }
  return { already: outcome.already, match: getMatch(db, matchId) };
}

function disputeMatch(db, userId, matchId, body) {
  ensureSchema(db);
  const match = db.prepare("SELECT * FROM badminton_team_matches WHERE id = ?").get(matchId);
  if (!match) throw teamError("NOT_FOUND", 404, "找不到賽果");
  if (match.status !== "pending") throw teamError("NOT_PENDING", 409, "賽果已確認或已有爭議");
  const players = db.prepare("SELECT user_id, side FROM badminton_team_match_players WHERE match_id = ?").all(matchId);
  const submitterSide = players.find((p) => p.user_id === match.submitted_by);
  const isOpponent = players.some((p) => p.user_id === userId && (!submitterSide || p.side !== submitterSide.side));
  if (!isOpponent) throw teamError("FORBIDDEN", 403, "只有對手可以提出爭議");
  const claim = db
    .prepare(
      "UPDATE badminton_team_matches SET status='disputed', disputed_by=?, disputed_at=datetime('now') WHERE id=? AND status='pending'",
    )
    .run(userId, matchId);
  if (!claim.changes) throw teamError("NOT_PENDING", 409, "賽果已更新");
  notifyUser(db, match.submitted_by, "🏸 賽果有爭議", "對手對比分提出爭議，未計入排名，請場主處理。", {
    match_id: matchId,
    session_id: match.session_id,
  });
  return { match: getMatch(db, matchId), message: "已提出爭議，賽果唔會計入排名" };
}

function leaderboard(db, query) {
  ensureSchema(db);
  const params = [];
  let where = "WHERE m.status='confirmed'";
  const venueId = query && String(query.venue_id || "").trim();
  if (venueId) {
    where += " AND s.venue_id = ?";
    params.push(venueId);
  }
  const month = query && String(query.month || "").trim();
  if (/^\d{4}-\d{2}$/.test(month)) {
    where += " AND strftime('%Y-%m', datetime(s.start_time, '+8 hours')) = ?";
    params.push(month);
  }
  const level = query && String(query.level || "").trim();
  if (SKILL_LEVELS.includes(level)) {
    // 7 級係固定次序，字串比較唔可靠 → 先喺 JS 找出符合程度範圍嘅場次
    const sessions = db
      .prepare("SELECT id, skill_min, skill_max FROM badminton_team_sessions")
      .all()
      .filter((s) => skillOverlaps(s, level))
      .map((s) => s.id);
    if (!sessions.length) return [];
    where += ` AND m.session_id IN (${sessions.map(() => "?").join(",")})`;
    params.push(...sessions);
  }
  const limit = Math.max(1, Math.min(200, Number(query && query.limit) || 50));
  const rows = db
    .prepare(
      `SELECT p.user_id, u.name, u.badminton_level,
              COUNT(*) AS matches,
              SUM(CASE WHEN (p.side='a' AND m.score_a > m.score_b) OR (p.side='b' AND m.score_b > m.score_a) THEN 1 ELSE 0 END) AS wins,
              SUM(CASE WHEN (p.side='a' AND m.score_a < m.score_b) OR (p.side='b' AND m.score_b < m.score_a) THEN 1 ELSE 0 END) AS losses,
              SUM(CASE WHEN p.side='a' THEN m.score_a ELSE m.score_b END) AS points_for,
              SUM(CASE WHEN p.side='a' THEN m.score_b ELSE m.score_a END) AS points_against,
              COALESCE(st.rating, 1000) AS rating,
              COALESCE(st.no_shows, 0) AS no_shows
         FROM badminton_team_match_players p
         JOIN badminton_team_matches m ON m.id = p.match_id
         JOIN badminton_team_sessions s ON s.id = m.session_id
         LEFT JOIN users u ON u.id = p.user_id
         LEFT JOIN badminton_player_stats st ON st.user_id = p.user_id
         ${where}
        GROUP BY p.user_id
        ORDER BY wins DESC, (points_for - points_against) DESC, rating DESC
        LIMIT ?`,
    )
    .all(...params, limit);
  const list = rows.map((r, i) => ({
    rank: i + 1,
    user_id: r.user_id,
    name: r.name || "球員",
    level: r.badminton_level || null,
    matches: Number(r.matches) || 0,
    wins: Number(r.wins) || 0,
    losses: Number(r.losses) || 0,
    win_rate: r.matches ? Math.round((Number(r.wins) / Number(r.matches)) * 1000) / 10 : 0,
    points_for: Number(r.points_for) || 0,
    points_against: Number(r.points_against) || 0,
    point_diff: (Number(r.points_for) || 0) - (Number(r.points_against) || 0),
    rating: Math.round(Number(r.rating) || 1000),
    no_shows: Number(r.no_shows) || 0,
  }));
  return list;
}

function profile(db, userId) {
  ensureSchema(db);
  const u = db.prepare("SELECT id, name, badminton_level FROM users WHERE id = ?").get(userId);
  if (!u) throw teamError("NOT_FOUND", 404, "用戶不存在");
  const stats = db.prepare("SELECT * FROM badminton_player_stats WHERE user_id = ?").get(userId) || {
    matches: 0,
    wins: 0,
    losses: 0,
    points_for: 0,
    points_against: 0,
    no_shows: 0,
    rating: 1000,
  };
  const matches = db
    .prepare(
      `SELECT m.*, s.venue_id, s.court, s.start_time, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name
         FROM badminton_team_match_players p
         JOIN badminton_team_matches m ON m.id = p.match_id
         JOIN badminton_team_sessions s ON s.id = m.session_id
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE p.user_id = ? AND m.status IN ('confirmed','pending','disputed')
        ORDER BY datetime(s.start_time) DESC LIMIT 10`,
    )
    .all(userId)
    .map((m) => {
      const mp = db
        .prepare(
          `SELECT user_id, side, rating_delta, rating_after, u.name
             FROM badminton_team_match_players p LEFT JOIN users u ON u.id = p.user_id
            WHERE p.match_id = ?`,
        )
        .all(m.id);
      const me = mp.find((x) => x.user_id === userId);
      return {
        id: m.id,
        session_id: m.session_id,
        venue_name: m.venue_name,
        court: m.court,
        start_time: toIso(m.start_time),
        round_no: m.round_no,
        score_a: m.score_a,
        score_b: m.score_b,
        status: m.status,
        my_side: me ? me.side : null,
        won:
          me && m.status === "confirmed"
            ? me.side === "a"
              ? m.score_a > m.score_b
              : m.score_b > m.score_a
            : null,
        rating_delta: me ? me.rating_delta : null,
        rating_after: me ? me.rating_after : null,
        side_a: mp.filter((x) => x.side === "a").map((x) => x.name || x.user_id),
        side_b: mp.filter((x) => x.side === "b").map((x) => x.name || x.user_id),
      };
    });
  const history = db
    .prepare(
      "SELECT before, after, delta, created_at FROM badminton_rating_history WHERE user_id = ? ORDER BY datetime(created_at) DESC LIMIT 20",
    )
    .all(userId);
  return {
    user: { id: u.id, name: u.name, level: u.badminton_level || null },
    stats: {
      matches: Number(stats.matches) || 0,
      wins: Number(stats.wins) || 0,
      losses: Number(stats.losses) || 0,
      win_rate: stats.matches ? Math.round((Number(stats.wins) / Number(stats.matches)) * 1000) / 10 : 0,
      points_for: Number(stats.points_for) || 0,
      points_against: Number(stats.points_against) || 0,
      no_shows: Number(stats.no_shows) || 0,
      rating: Math.round(Number(stats.rating) || 1000),
    },
    matches,
    rating_history: history,
  };
}

function setProfileLevel(db, userId, level) {
  ensureSchema(db);
  if (level == null || level === "") return profile(db, userId);
  if (!SKILL_LEVELS.includes(level)) throw teamError("INVALID_SKILL", 400, `程度須為：${SKILL_LEVELS.join("、")}`);
  db.prepare("UPDATE users SET badminton_level = ?, updated_at = datetime('now') WHERE id = ?").run(level, userId);
  return profile(db, userId);
}

function ratingsFor(db, userIds) {
  const out = {};
  const stmt = db.prepare("SELECT rating FROM badminton_player_stats WHERE user_id = ?");
  for (const id of userIds) {
    const r = stmt.get(id);
    out[id] = Math.round(Number(r && r.rating) || 1000);
  }
  return out;
}

function generatePairings(db, sessionId, rounds) {
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  const players = db
    .prepare(
      `SELECT j.user_id, u.name, u.badminton_level, COALESCE(st.rating, 1000) AS rating
         FROM badminton_team_joins j
         JOIN users u ON u.id = j.user_id
         LEFT JOIN badminton_player_stats st ON st.user_id = j.user_id
        WHERE j.session_id = ? AND j.status IN ('joined','attended')
        ORDER BY rating DESC, u.name ASC`,
    )
    .all(sessionId);
  if (players.length < 4) throw teamError("NOT_ENOUGH_PLAYERS", 400, "至少要 4 位參加者才可自動配對");
  const r = Math.max(1, Math.min(6, Number(rounds) || Math.ceil(players.length / 4)));
  const base = players.slice().sort((a, b) => b.rating - a.rating);
  const plan = [];
  for (let round = 1; round <= r; round++) {
    const rotated = base.slice();
    const shift = (round - 1) % rotated.length;
    const ordered = rotated.slice(shift).concat(rotated.slice(0, shift));
    if (round % 2 === 0) ordered.reverse();
    const pairs = [];
    for (let i = 0; i < Math.floor(ordered.length / 2); i++) {
      pairs.push([ordered[i], ordered[ordered.length - 1 - i]]);
    }
    const bench = ordered.length % 2 ? [ordered[Math.floor(ordered.length / 2)]] : [];
    const matches = [];
    for (let j = 0; j < Math.floor(pairs.length / 2); j++) {
      const A = pairs[j];
      const B = pairs[pairs.length - 1 - j];
      const [a1, a2] = A;
      const [b1, b2] = B;
      matches.push({ a: [a1, a2], b: [round % 2 === 0 ? b2 : b1, round % 2 === 0 ? b1 : b2] });
    }
    // 奇數對數嘅中間一對做候場
    if (pairs.length % 2) bench.push(...pairs[Math.floor(pairs.length / 2)]);
    plan.push({ round, matches, bench });
  }
  return { session, players, plan };
}

function savePairings(db, sessionId, plan) {
  db.prepare("DELETE FROM badminton_team_pairings WHERE session_id = ?").run(sessionId);
  const ins = db.prepare(
    `INSERT INTO badminton_team_pairings
       (id, session_id, round_no, user_id, partner_id, opp1_id, opp2_id, slot)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const round of plan) {
    round.matches.forEach((m, idx) => {
      const [a1, a2] = m.a;
      const [b1, b2] = m.b;
      ins.run(uuidv4(), sessionId, round.round, a1.user_id, a2.user_id, b1.user_id, b2.user_id, idx + 1);
      ins.run(uuidv4(), sessionId, round.round, a2.user_id, a1.user_id, b1.user_id, b2.user_id, idx + 1);
      ins.run(uuidv4(), sessionId, round.round, b1.user_id, b2.user_id, a1.user_id, a2.user_id, idx + 1);
      ins.run(uuidv4(), sessionId, round.round, b2.user_id, b1.user_id, a1.user_id, a2.user_id, idx + 1);
    });
  }
}

function autoMatch(db, userId, sessionId, body, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  const venue = venueForUser(db, userId);
  const isOwner = session.created_by === userId || (venue && session.venue_id === venue.id);
  if (!isOwner) throw teamError("FORBIDDEN", 403, "只有場主可以自動配對");
  if (session.status === "cancelled" || session.status === "unfilled") {
    throw teamError("SESSION_CLOSED", 409, "場次已取消");
  }
  const existingMatches = db
    .prepare("SELECT COUNT(*) AS c FROM badminton_team_matches WHERE session_id = ? AND status='confirmed'")
    .get(sessionId).c;
  if (existingMatches > 0) throw teamError("ALREADY_STARTED", 409, "已有已確認賽果，唔可以重新配對");
  const { players, plan } = generatePairings(db, sessionId, body && body.rounds);
  const tx = db.transaction(() => savePairings(db, sessionId, plan));
  tx.immediate();
  const nameOf = {};
  for (const p of players) nameOf[p.user_id] = p.name;
  for (const p of players) {
    const lines = plan.map((round) => {
      const row = db
        .prepare(
          "SELECT * FROM badminton_team_pairings WHERE session_id = ? AND round_no = ? AND user_id = ?",
        )
        .get(sessionId, round.round, p.user_id);
      if (!row) return `第 ${round.round} 輪：候場`;
      return `第 ${round.round} 輪：拍檔 ${nameOf[row.partner_id] || "?"}，對手 ${nameOf[row.opp1_id] || "?"}／${
        nameOf[row.opp2_id] || "?"
      }（${row.slot} 號場次序）`;
    });
    notifyUser(db, p.user_id, "🏸 自動配對已出爐", lines.join("\n"), { session_id: sessionId });
  }
  return { rounds: plan.length, pairings: listPairings(db, sessionId), message: "已自動配對並通知參加者" };
}

function listPairings(db, sessionId) {
  ensureSchema(db);
  const rows = db
    .prepare(
      `SELECT pr.*, u.name AS user_name, pu.name AS partner_name, o1.name AS opp1_name, o2.name AS opp2_name
         FROM badminton_team_pairings pr
         LEFT JOIN users u ON u.id = pr.user_id
         LEFT JOIN users pu ON pu.id = pr.partner_id
         LEFT JOIN users o1 ON o1.id = pr.opp1_id
         LEFT JOIN users o2 ON o2.id = pr.opp2_id
        WHERE pr.session_id = ?
        ORDER BY pr.round_no ASC, pr.slot ASC, u.name ASC`,
    )
    .all(sessionId);
  const byRound = {};
  for (const r of rows) {
    const key = r.round_no;
    byRound[key] = byRound[key] || [];
    byRound[key].push({
      id: r.id,
      user_id: r.user_id,
      user_name: r.user_name || "球員",
      partner: { id: r.partner_id, name: r.partner_name || "球員" },
      opponents: [
        { id: r.opp1_id, name: r.opp1_name || "球員" },
        { id: r.opp2_id, name: r.opp2_name || "球員" },
      ],
      slot: r.slot,
    });
  }
  return Object.keys(byRound)
    .sort((a, b) => Number(a) - Number(b))
    .map((round) => ({ round_no: Number(round), players: byRound[round] }));
}

function myRatingOf(db, userId) {
  return (
    Number((db.prepare("SELECT rating FROM badminton_player_stats WHERE user_id = ?").get(userId) || {}).rating) ||
    1000
  );
}

/** 已有確認賽果、積分差距在 PARTNER_RATING_GAP 以內的其他球員。唔回傳電話或電郵。 */
function suggestedPartners(db, userId) {
  const myRating = myRatingOf(db, userId);
  let rows = [];
  try {
    rows = db
      .prepare(
        `SELECT u.id AS user_id, u.name, u.badminton_level, st.rating, st.matches
           FROM badminton_player_stats st
           JOIN users u ON u.id = st.user_id
          WHERE st.user_id <> ?
            AND COALESCE(u.is_active, 1) = 1
            AND st.matches > 0
            AND ABS(st.rating - ?) <= ?
          ORDER BY ABS(st.rating - ?) ASC, st.matches DESC, u.name ASC
          LIMIT ?`,
      )
      .all(userId, myRating, PARTNER_RATING_GAP, myRating, PARTNER_LIMIT);
  } catch (e) {
    return [];
  }
  return rows.map((r) => ({
    user_id: r.user_id,
    name: r.name || "球員",
    level: r.badminton_level || null,
    rating: Math.round(Number(r.rating) || 1000),
    rating_gap: Math.round(Math.abs(Number(r.rating) - myRating)),
    matches: Number(r.matches) || 0,
  }));
}

function suggestionPack(db, userId, now = new Date()) {
  ensureSchema(db);
  const me = db.prepare("SELECT badminton_level FROM users WHERE id = ?").get(userId);
  const myRating = myRatingOf(db, userId);
  const rows = db
    .prepare(
      sessionSelectSql(
        `WHERE s.status IN ('open','full') AND datetime(s.join_deadline) > datetime(?)
           AND datetime(s.start_time) > datetime(?) ORDER BY datetime(s.start_time) ASC LIMIT 100`,
      ),
    )
    .all(toSqlUtc(now), toSqlUtc(now));
  const sessions = rows
    .map((row) => {
      const shaped = shapeSession(row, { now });
      const joinedRatings = db
        .prepare(
          `SELECT COALESCE(st.rating, 1000) AS rating
             FROM badminton_team_joins j LEFT JOIN badminton_player_stats st ON st.user_id = j.user_id
            WHERE j.session_id = ? AND j.status IN ('joined','attended')`,
        )
        .all(row.id)
        .map((x) => Number(x.rating));
      const avg = joinedRatings.length
        ? joinedRatings.reduce((a, b) => a + b, 0) / joinedRatings.length
        : myRating;
      return {
        ...shaped,
        skill_match: skillOverlaps(shaped, me && me.badminton_level),
        avg_rating: Math.round(avg),
        rating_gap: Math.round(Math.abs(avg - myRating)),
      };
    })
    .filter((s) => s.skill_match)
    .sort((a, b) => a.rating_gap - b.rating_gap)
    .slice(0, 6);
  return { sessions, partners: suggestedPartners(db, userId) };
}

function suggestions(db, userId, now = new Date()) {
  return suggestionPack(db, userId, now).sessions;
}

function earningsForUser(db, userId, month) {
  ensureSchema(db);
  const params = [userId];
  let where = "WHERE e.payee_user_id = ?";
  if (/^\d{4}-\d{2}$/.test(String(month || ""))) {
    where += " AND e.month = ?";
    params.push(month);
  }
  return db
    .prepare(
      `SELECT e.*, s.court, s.start_time, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name
         FROM badminton_team_earnings e
         LEFT JOIN badminton_team_sessions s ON s.id = e.session_id
         LEFT JOIN partner_venues v ON v.id = e.venue_id
         ${where}
        ORDER BY e.month DESC, datetime(s.start_time) DESC LIMIT 200`,
    )
    .all(...params);
}

function adminEarnings(db, query) {
  ensureSchema(db);
  const params = [];
  let where = "WHERE 1=1";
  const month = String((query && query.month) || "").trim();
  if (/^\d{4}-\d{2}$/.test(month)) {
    where += " AND e.month = ?";
    params.push(month);
  }
  const status = String((query && query.status) || "").trim();
  if (["pending", "paid", "void"].includes(status)) {
    where += " AND e.status = ?";
    params.push(status);
  }
  return db
    .prepare(
      `SELECT e.*, u.name AS payee_name, u.phone AS payee_phone, u.email AS payee_email,
              s.court, s.start_time, COALESCE(NULLIF(v.name, ''), s.outside_venue_name) AS venue_name
         FROM badminton_team_earnings e
         LEFT JOIN users u ON u.id = e.payee_user_id
         LEFT JOIN badminton_team_sessions s ON s.id = e.session_id
         LEFT JOIN partner_venues v ON v.id = e.venue_id
         ${where}
        ORDER BY e.month DESC, datetime(s.start_time) DESC LIMIT 500`,
    )
    .all(...params);
}

function markEarningsPaid(db, earningId, actorId) {
  ensureSchema(db);
  const row = db.prepare("SELECT * FROM badminton_team_earnings WHERE id = ?").get(earningId);
  if (!row) throw teamError("NOT_FOUND", 404, "找不到應收紀錄");
  const claim = db
    .prepare("UPDATE badminton_team_earnings SET status='paid', paid_at=datetime('now') WHERE id=? AND status='pending'")
    .run(earningId);
  if (!claim.changes) throw teamError("ALREADY_PROCESSED", 409, "此應收已過數或已作廢");
  try {
    require("./audit").audit({
      actionType: "payout.complete",
      entityType: "badminton_team_earning",
      entityId: earningId,
      userId: actorId,
      oldValues: { status: "pending", net_hkd: row.net_hkd },
      newValues: { status: "paid" },
      description: `羽毛球組隊場主應收過數 HK$${Number(row.net_hkd).toFixed(2)}（${row.month}）`,
    });
  } catch (e) {}
  return { earnings: db.prepare("SELECT * FROM badminton_team_earnings WHERE id = ?").get(earningId) };
}

function hkWallClock(d) {
  const hk = new Date(d.getTime() + 8 * 3600 * 1000);
  const iso = hk.toISOString();
  return { date: iso.slice(0, 10), hm: iso.slice(11, 16) };
}

function deadlineMinutesBefore(session) {
  const start = parseTime(session.start_time);
  const deadline = parseTime(session.join_deadline);
  if (!start || !deadline) return DEFAULT_DEADLINE_MINUTES;
  const mins = Math.round((start.getTime() - deadline.getTime()) / 60000);
  if (!Number.isFinite(mins) || mins < 5) return DEFAULT_DEADLINE_MINUTES;
  return Math.min(1440, mins);
}

/**
 * 下一週同一星期幾、同一時間。
 * 如果 +7 日已經開始，或截止時間已經過咗，就繼續加 7 日，直到可以開局。
 */
function nextWeeklySlot(session, now = new Date()) {
  const start = parseTime(session && session.start_time);
  const end = parseTime(session && session.end_time);
  if (!start || !end || end.getTime() <= start.getTime()) {
    throw teamError("INVALID_TIME", 400, "原場次時間資料不足，未能計算下一週時段");
  }
  const duration = end.getTime() - start.getTime();
  const leadMs = deadlineMinutesBefore(session) * 60000;
  let nextStart = new Date(start.getTime() + 7 * 86400000);
  let guard = 0;
  while (guard < 60) {
    const nextDeadline = new Date(nextStart.getTime() - leadMs);
    if (nextStart.getTime() > now.getTime() && nextDeadline.getTime() > now.getTime()) break;
    nextStart = new Date(nextStart.getTime() + 7 * 86400000);
    guard += 1;
  }
  if (guard >= 60) throw teamError("INVALID_TIME", 400, "未能找到可開立的下一週時段");
  return {
    start: nextStart,
    end: new Date(nextStart.getTime() + duration),
    deadline: new Date(nextStart.getTime() - leadMs),
    weeks_ahead: Math.round((nextStart.getTime() - start.getTime()) / (7 * 86400000)),
  };
}

function coveringRentalForRepeat(db, userId, session, start, end) {
  if (!session || session.venue_source === "outside" || !session.venue_id) return null;
  const own = venueForUser(db, userId);
  if (own && own.id === session.venue_id) return null;
  return findBookingRental(db, userId, session.venue_id, start, end);
}

function repeatDraft(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  if (!isSessionHost(db, userId, session)) throw teamError("FORBIDDEN", 403, "只有場主可以再開一局");
  if (Number(session.is_demo) === 1) throw teamError("DEMO_SESSION", 409, "示範場次不能再開一局");
  const slot = nextWeeklySlot(session, now);
  const startHk = hkWallClock(slot.start);
  const endHk = hkWallClock(slot.end);
  const outside = session.venue_source === "outside" || (!session.venue_id && !!session.outside_venue_name);
  const rental = coveringRentalForRepeat(db, userId, session, slot.start, slot.end);
  const needsRental = !outside && !!session.rental_id && !(venueForUser(db, userId) && venueForUser(db, userId).id === session.venue_id);
  const payload = {
    start_time: slot.start.toISOString(),
    end_time: slot.end.toISOString(),
    join_deadline: slot.deadline.toISOString(),
    date: startHk.date,
    start: startHk.hm,
    end: endHk.hm,
    court: session.court,
    skill_min: session.skill_min || SKILL_LEVELS[0],
    skill_max: session.skill_max || SKILL_LEVELS[SKILL_LEVELS.length - 1],
    skill_level: session.skill_level,
    capacity: Number(session.capacity),
    min_players: Number(session.min_players) || 2,
    price_credits: roundCredits(session.price_credits),
    deadline_minutes_before: deadlineMinutesBefore(session),
  };
  if (outside) {
    payload.venue_name = session.outside_venue_name;
    payload.outside_venue = true;
  } else {
    payload.venue_id = session.venue_id;
  }
  return {
    source_session_id: session.id,
    weeks_ahead: slot.weeks_ahead,
    needs_rental: needsRental,
    rental_covers_next: needsRental ? !!rental : true,
    rental_id: rental ? rental.id : session.rental_id || null,
    covering_rental_id: rental ? rental.id : null,
    venue_name: outside ? session.outside_venue_name : null,
    outside_venue: outside,
    payload,
    message: needsRental && !rental
      ? "下一週此時段尚未有覆蓋的 ZenPass 租場，請先預約場地後再開局"
      : "已準備下一週同一時段的開局資料",
  };
}

function repeatSession(db, userId, sessionId, body, now = new Date()) {
  const draft = repeatDraft(db, userId, sessionId, now);
  if (draft.needs_rental && !draft.rental_covers_next) {
    throw teamError("NO_VENUE_OR_RENTAL", 403, draft.message);
  }
  const overrides = body || {};
  const payload = { ...draft.payload };
  if (overrides.start_time) payload.start_time = overrides.start_time;
  if (overrides.end_time) payload.end_time = overrides.end_time;
  if (overrides.date) payload.date = overrides.date;
  if (overrides.start) payload.start = overrides.start;
  if (overrides.end) payload.end = overrides.end;
  const session = createSession(db, userId, payload, now);
  return {
    session,
    draft,
    message: "已再開一局",
  };
}

function assertJoinWindow(session, now) {
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  if (Number(session.is_demo) === 1) {
    throw teamError("DEMO_SESSION", 409, "示範場次：唔會收費，亦唔可以加入");
  }
  const start = parseTime(session.start_time);
  const deadline = parseTime(session.join_deadline);
  if (!["open", "full"].includes(session.status) || (start && start.getTime() <= now.getTime())) {
    throw teamError("SESSION_CLOSED", 409, "此場次已截止報名或已開始");
  }
  if (deadline && now.getTime() >= deadline.getTime()) {
    throw teamError("DEADLINE_PASSED", 409, "已過報名截止時間，不能再加入");
  }
}

function existingActiveJoin(db, sessionId, userId) {
  return db
    .prepare(
      `SELECT id, status FROM badminton_team_joins WHERE session_id = ? AND user_id = ?
        AND status IN ('joined','waitlist','attended','no_show')`,
    )
    .get(sessionId, userId);
}

function requestJoin(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  if (!userId) throw teamError("AUTH", 401, "需要登入認證");
  const user = db.prepare("SELECT id, badminton_level, name FROM users WHERE id = ?").get(userId);
  if (!user) throw teamError("AUTH", 401, "用戶不存在");

  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    assertJoinWindow(session, now);
    if (skillOverlaps(session, user.badminton_level)) {
      throw teamError("SKILL_MATCH", 409, "你的程度符合此場次範圍，請直接用 Credits 加入");
    }
    if (!user.badminton_level) {
      throw teamError("LEVEL_REQUIRED", 400, "請先設定個人程度，才可以申請加入程度不符的場次");
    }
    const existing = existingActiveJoin(db, sessionId, userId);
    if (existing) {
      throw teamError(
        "ALREADY_JOINED",
        409,
        existing.status === "waitlist" ? "你已喺此場次候補名單" : "你已加入此場次",
      );
    }
    const pending = pendingJoinRequest(db, sessionId, userId);
    if (pending) throw teamError("ALREADY_REQUESTED", 409, "你已提交加入申請，請等待場主審批");
    const id = uuidv4();
    db.prepare(
      `INSERT INTO badminton_team_join_requests (id, session_id, user_id, status)
       VALUES (?, ?, ?, 'pending')`,
    ).run(id, sessionId, userId);
    return { request_id: id, session, player_name: user.name || "學員", level: user.badminton_level };
  });
  const outcome = tx.immediate();
  notifyUser(
    db,
    outcome.session.created_by,
    "🏸 程度不符的加入申請",
    `${outcome.player_name}（${outcome.level}）申請加入 ${outcome.session.court}，請審批。申請時未扣 Credits。`,
    { session_id: sessionId, request_id: outcome.request_id },
  );
  return {
    request_id: outcome.request_id,
    credits_charged: 0,
    balance: balanceOf(db, userId),
    message: "已提交加入申請，場主批准後才會扣除 Credits",
    session: loadSessionRow(db, sessionId, userId, { now }),
  };
}

function loadJoinRequest(db, sessionId, requestId) {
  return db
    .prepare("SELECT * FROM badminton_team_join_requests WHERE id = ? AND session_id = ?")
    .get(requestId, sessionId);
}

function approveJoinRequest(db, hostId, sessionId, requestId, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  if (!isSessionHost(db, hostId, session)) throw teamError("FORBIDDEN", 403, "只有場主可以審批加入申請");

  let playerId = null;
  const tx = db.transaction(() => {
    const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    assertJoinWindow(fresh, now);
    const req = loadJoinRequest(db, sessionId, requestId);
    if (!req) throw teamError("NOT_FOUND", 404, "找不到此加入申請");
    if (req.status !== "pending") throw teamError("ALREADY_PROCESSED", 409, "此申請已處理");
    playerId = req.user_id;
    const existing = existingActiveJoin(db, sessionId, req.user_id);
    if (existing) {
      db.prepare(
        `UPDATE badminton_team_join_requests
            SET status = 'approved', decided_at = datetime('now'), decided_by = ?, note = 'already_in'
          WHERE id = ? AND status = 'pending'`,
      ).run(hostId, req.id);
      return { already: true, waitlisted: existing.status === "waitlist", credits_charged: 0 };
    }
    const count = joinedCount(db, sessionId);
    if (count >= Number(fresh.capacity)) {
      const waitId = uuidv4();
      db.prepare(
        "INSERT INTO badminton_team_joins (id, session_id, user_id, credits_charged, status, note) VALUES (?, ?, ?, 0, 'waitlist', 'approved_request')",
      ).run(waitId, sessionId, req.user_id);
      db.prepare(
        `UPDATE badminton_team_join_requests
            SET status = 'approved', decided_at = datetime('now'), decided_by = ?, note = 'waitlist'
          WHERE id = ? AND status = 'pending'`,
      ).run(hostId, req.id);
      const pos = waitlistRows(db, sessionId).findIndex((r) => r.id === waitId) + 1;
      return { waitlisted: true, position: pos, credits_charged: 0, join_id: waitId };
    }
    let charged;
    try {
      charged = chargeJoin(db, fresh, req.user_id);
    } catch (e) {
      if (e.code === "INSUFFICIENT_CREDITS") {
        throw teamError(
          "INSUFFICIENT_CREDITS",
          400,
          `申請人 Credits 不足，未能加入（現有 ${roundCredits(e.current)}，需要 ${roundCredits(e.required)}）。未有扣款，亦未加入名單。`,
          { current: roundCredits(e.current), required: roundCredits(e.required) },
        );
      }
      throw e;
    }
    db.prepare(
      `UPDATE badminton_team_join_requests
          SET status = 'approved', decided_at = datetime('now'), decided_by = ?, note = 'joined'
        WHERE id = ? AND status = 'pending'`,
    ).run(hostId, req.id);
    const after = count + 1;
    if (after >= Number(fresh.capacity)) {
      db.prepare("UPDATE badminton_team_sessions SET status = 'full', updated_at = datetime('now') WHERE id = ?").run(sessionId);
    } else {
      db.prepare("UPDATE badminton_team_sessions SET updated_at = datetime('now') WHERE id = ?").run(sessionId);
    }
    return { join_id: charged.join_id, credits_charged: charged.price, waitlisted: false };
  });

  let outcome;
  try {
    outcome = tx.immediate();
  } catch (e) {
    if (e.code === "INSUFFICIENT_CREDITS" && playerId) {
      notifyUser(
        db,
        playerId,
        "🏸 加入申請未能完成",
        e.message,
        { session_id: sessionId, request_id: requestId },
      );
      notifyUser(
        db,
        hostId,
        "🏸 未能批准加入申請",
        e.message,
        { session_id: sessionId, request_id: requestId },
      );
    }
    throw e;
  }

  if (outcome.waitlisted) {
    notifyUser(
      db,
      playerId,
      "🏸 申請已批准並加入候補",
      `場次已滿，你排候補第 ${outcome.position} 位；有人退出會自動補上並扣 Credits。`,
      { session_id: sessionId },
    );
    return {
      waitlisted: true,
      position: outcome.position,
      credits_charged: 0,
      message: `已批准，申請人加入候補（第 ${outcome.position} 位），尚未扣 Credits`,
      session: loadSessionRow(db, sessionId, hostId, { participants: true, join_requests: true, now }),
    };
  }
  if (!outcome.already) {
    notifyUser(
      db,
      playerId,
      "🏸 加入申請已批准",
      `場主已批准你加入，已扣 ${Number(outcome.credits_charged).toFixed(2)} Credits；截止前可退出全退。`,
      { session_id: sessionId },
    );
  }
  return {
    join_id: outcome.join_id || null,
    credits_charged: outcome.credits_charged || 0,
    balance: playerId ? balanceOf(db, playerId) : null,
    message: outcome.already
      ? "申請人已在此場次"
      : `已批准加入，扣除 ${outcome.credits_charged} Credits`,
    session: loadSessionRow(db, sessionId, hostId, { participants: true, join_requests: true, now }),
  };
}

function rejectJoinRequest(db, hostId, sessionId, requestId, body, now = new Date()) {
  ensureSchema(db);
  const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
  if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
  if (!isSessionHost(db, hostId, session)) throw teamError("FORBIDDEN", 403, "只有場主可以審批加入申請");
  const note = String((body && (body.reason || body.note)) || "rejected").slice(0, 80);
  const tx = db.transaction(() => {
    const req = loadJoinRequest(db, sessionId, requestId);
    if (!req) throw teamError("NOT_FOUND", 404, "找不到此加入申請");
    if (req.status !== "pending") throw teamError("ALREADY_PROCESSED", 409, "此申請已處理");
    db.prepare(
      `UPDATE badminton_team_join_requests
          SET status = 'rejected', decided_at = datetime('now'), decided_by = ?, note = ?
        WHERE id = ? AND status = 'pending'`,
    ).run(hostId, note, req.id);
    return req;
  });
  const req = tx.immediate();
  notifyUser(
    db,
    req.user_id,
    "🏸 加入申請未獲批准",
    "場主未批准你加入此場次，未有扣除 Credits。",
    { session_id: sessionId, request_id: requestId },
  );
  return {
    rejected: true,
    credits_charged: 0,
    message: "已拒絕加入申請，未有扣除 Credits",
    session: loadSessionRow(db, sessionId, hostId, { participants: true, join_requests: true, now }),
  };
}

module.exports = {
  SKILL_LEVELS,
  LEGACY_SKILL_MAP,
  ACTIVE,
  ensureSchema,
  createSession,
  repeatDraft,
  repeatSession,
  nextWeeklySlot,
  listMine,
  listOpen,
  listJoined,
  joinSession,
  requestJoin,
  approveJoinRequest,
  rejectJoinRequest,
  leaveSession,
  transferSeat,
  cancelSession,
  weatherCancel,
  markAttendance,
  settleUnfilled,
  processDue,
  processSession,
  sendProgressReminders,
  reminderKindsDue,
  recordEarnings,
  getEarningsForSession,
  earningsForUser,
  adminEarnings,
  markEarningsPaid,
  recordMatch,
  listMatches,
  getMatch,
  confirmMatch,
  disputeMatch,
  leaderboard,
  profile,
  setProfileLevel,
  autoMatch,
  listPairings,
  suggestions,
  suggestionPack,
  suggestedPartners,
  courtOptions,
  venueForUser,
  isBadmintonVenue,
  skillOverlaps,
  parseTime,
  toSqlUtc,
  monthKeyHkt,
};

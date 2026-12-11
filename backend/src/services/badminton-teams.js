/**
 * 羽毛球場主組隊（場主開場，學生用自己的 Credits 加入）。
 *
 * 1 Credit = HK$10，金額保留 2 位小數。扣款同退款只經 credit-ledger.applyCredits
 * 新增流水，唔會改已經存在嘅 ledger 行，亦唔會經 FPS／PayMe 或學生現金錢包。
 *
 * 退款：
 *   - 場主取消 → 已扣 Credits 退回
 *   - 開場時仍未滿人 → 已扣 Credits 退回，場次不再佔用場地
 *   - 學生喺未滿、未開場前退出 → 即時退回（避免之後滿人但佢已經唔玩仍然被扣）
 *   - 已滿的場次學生不能自行退出；只有場主取消先退
 */

const { v4: uuidv4 } = require("uuid");
const { applyCredits } = require("./credit-ledger");
const { roundCredits } = require("../utils/credits-cost");
const { findVenueConflict } = require("./venue-availability");

const SKILL_LEVELS = ["不限", "初學", "中級", "高級"];
const MIN_CAPACITY = 2;
const MAX_CAPACITY = 16;
const MIN_MINUTES = 30;
const MAX_MINUTES = 240;
const MAX_PRICE = 999.99;
const ACTIVE = ["open", "full", "confirmed"];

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

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS badminton_team_sessions (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL,
      court TEXT NOT NULL,
      skill_level TEXT NOT NULL,
      capacity INTEGER NOT NULL,
      price_credits REAL NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','full','confirmed','cancelled','unfilled')),
      created_by TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      cancelled_at TEXT,
      settled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS badminton_team_joins (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits_charged REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'joined' CHECK(status IN ('joined','refunded')),
      joined_at TEXT DEFAULT (datetime('now')),
      refunded_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_bmt_venue_time ON badminton_team_sessions(venue_id, start_time);
    CREATE INDEX IF NOT EXISTS idx_bmt_status_start ON badminton_team_sessions(status, start_time);
    CREATE INDEX IF NOT EXISTS idx_bmt_join_session ON badminton_team_joins(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_bmt_join_user ON badminton_team_joins(user_id, status);
    CREATE UNIQUE INDEX IF NOT EXISTS ux_bmt_join_once
      ON badminton_team_joins(session_id, user_id) WHERE status = 'joined';
  `);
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

function joinedCount(db, sessionId) {
  return Number(
    db.prepare("SELECT COUNT(*) AS c FROM badminton_team_joins WHERE session_id = ? AND status = 'joined'").get(sessionId).c,
  );
}

function refundDescription(reason) {
  if (reason === "cancel") return "場主取消羽毛球組隊，退回 Credits";
  if (reason === "leave") return "退出未滿的羽毛球組隊，退回 Credits";
  return "羽毛球組隊至開場仍未滿人，退回 Credits";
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
  return n;
}

function refundJoinRow(db, join, reason) {
  const locked = db
    .prepare("UPDATE badminton_team_joins SET status = 'refunded', refunded_at = datetime('now') WHERE id = ? AND status = 'joined'")
    .run(join.id);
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
      `SELECT j.id, j.user_id, j.credits_charged, j.status, j.joined_at, u.name
         FROM badminton_team_joins j
         LEFT JOIN users u ON u.id = j.user_id
        WHERE j.session_id = ?
        ORDER BY j.joined_at ASC, j.rowid ASC`,
    )
    .all(sessionId)
    .map((p) => ({
      id: p.id,
      user_id: p.user_id,
      name: p.name || "學員",
      credits_charged: roundCredits(p.credits_charged),
      status: p.status,
      joined_at: p.joined_at,
    }));
}

function shapeSession(row, extra) {
  const joined = Number(row.joined_count != null ? row.joined_count : extra && extra.joined_count) || 0;
  const capacity = Number(row.capacity);
  const price = roundCredits(row.price_credits);
  return {
    id: row.id,
    venue_id: row.venue_id,
    venue_name: row.venue_name || (extra && extra.venue_name) || null,
    district: row.venue_district || row.district || null,
    court: row.court,
    skill_level: row.skill_level,
    capacity,
    joined_count: joined,
    spots_left: Math.max(0, capacity - joined),
    price_credits: price,
    price_hkd: creditsToHkd(price),
    start_time: toIso(row.start_time),
    end_time: toIso(row.end_time),
    status: row.status,
    joined: !!(extra && extra.joined),
  };
}

function loadSessionRow(db, sessionId, userId, opts) {
  const row = db
    .prepare(
      `SELECT s.*, v.name AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins j WHERE j.session_id = s.id AND j.status = 'joined') AS joined_count
         FROM badminton_team_sessions s
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE s.id = ?`,
    )
    .get(sessionId);
  if (!row) return null;
  let joined = false;
  if (userId) {
    joined = !!db
      .prepare("SELECT 1 AS ok FROM badminton_team_joins WHERE session_id = ? AND user_id = ? AND status = 'joined'")
      .get(sessionId, userId);
  }
  const shaped = shapeSession(row, { joined });
  if (opts && opts.participants) shaped.participants = participantsOf(db, sessionId);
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

function createSession(db, userId, body, now = new Date()) {
  ensureSchema(db);
  const venue = venueForUser(db, userId);
  if (!venue) throw teamError("NO_VENUE", 403, "你未有已開通嘅場地");

  const court = String((body && body.court) || "").trim().slice(0, 40);
  const skill = String((body && (body.skill_level || body.skill)) || "").trim();
  const capacity = Number(body && body.capacity);
  const price = roundCredits(body && body.price_credits != null ? body.price_credits : body && body.price);
  const { start, end } = resolveTimes(body);

  if (!court) throw teamError("INVALID_COURT", 400, "請填球場（例如 1號場）");
  if (!SKILL_LEVELS.includes(skill)) {
    throw teamError("INVALID_SKILL", 400, "請選擇程度：不限、初學、中級或高級");
  }
  if (!Number.isInteger(capacity) || capacity < MIN_CAPACITY || capacity > MAX_CAPACITY) {
    throw teamError("INVALID_CAPACITY", 400, `人數須為 ${MIN_CAPACITY} 至 ${MAX_CAPACITY} 的整數`);
  }
  if (!(price > 0) || price > MAX_PRICE) {
    throw teamError("INVALID_PRICE", 400, "每人 Credits 須大於 0，最多 999.99，保留兩位小數（1 Credit = HK$10）");
  }
  if (!start || !end) throw teamError("INVALID_TIME", 400, "請填日期同開始、結束時間");
  if (end <= start) throw teamError("INVALID_TIME", 400, "結束時間要遲過開始時間");
  const minutes = (end.getTime() - start.getTime()) / 60000;
  if (minutes < MIN_MINUTES || minutes > MAX_MINUTES) {
    throw teamError("INVALID_TIME", 400, "組隊時長須為 30 分鐘至 4 小時");
  }
  if (start.getTime() <= now.getTime()) throw teamError("INVALID_TIME", 400, "不可建立已開始的場次");

  const id = uuidv4();
  const tx = db.transaction(() => {
    const conflict = findVenueConflict(db, venue.id, start.toISOString(), end.toISOString(), {
      ignoreTeamSessions: true,
    });
    if (conflict) {
      const status = ["VENUE_NOT_FOUND", "INVALID_TIME", "OUTSIDE_BUSINESS_HOURS"].includes(conflict.code) ? 400 : 409;
      throw teamError(conflict.code || "SCHEDULE_CONFLICT", status, conflict.reason || "此時段與場地檔期衝突");
    }
    const courtHit = sameCourtClash(db, venue.id, court, start, end, null);
    if (courtHit) throw teamError(courtHit.code, 409, courtHit.reason);
    db.prepare(
      `INSERT INTO badminton_team_sessions
         (id, venue_id, court, skill_level, capacity, price_credits, start_time, end_time, status, created_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
    ).run(id, venue.id, court, skill, capacity, price, toSqlUtc(start), toSqlUtc(end), userId);
    return id;
  });
  tx.immediate();
  return loadSessionRow(db, id, userId, { participants: true });
}

function listMine(db, userId) {
  ensureSchema(db);
  const venue = venueForUser(db, userId);
  if (!venue) throw teamError("NO_VENUE", 403, "你未有已開通嘅場地");
  settleUnfilled(db);
  const rows = db
    .prepare(
      `SELECT s.*, v.name AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins j WHERE j.session_id = s.id AND j.status = 'joined') AS joined_count
         FROM badminton_team_sessions s
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE s.venue_id = ?
        ORDER BY datetime(s.start_time) DESC
        LIMIT 200`,
    )
    .all(venue.id);
  return rows.map((row) => {
    const shaped = shapeSession(row, {});
    shaped.participants = participantsOf(db, row.id).filter((p) => p.status === "joined" || p.status === "refunded");
    return shaped;
  });
}

function listOpen(db, userId, query) {
  ensureSchema(db);
  settleUnfilled(db);
  const nowSql = toSqlUtc(new Date());
  const params = [nowSql];
  let dateSql = "";
  const date = query && String(query.date || "").trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    dateSql = " AND date(s.start_time, '+8 hours') = ?";
    params.push(date);
  }
  const skill = query && String(query.skill_level || "").trim();
  if (skill && SKILL_LEVELS.includes(skill) && skill !== "不限") {
    dateSql += " AND (s.skill_level = ? OR s.skill_level = '不限')";
    params.push(skill);
  }
  const rows = db
    .prepare(
      `SELECT s.*, v.name AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins j WHERE j.session_id = s.id AND j.status = 'joined') AS joined_count
         FROM badminton_team_sessions s
         JOIN partner_venues v ON v.id = s.venue_id
        WHERE s.status = 'open'
          AND datetime(s.start_time) > datetime(?)
          ${dateSql}
        ORDER BY datetime(s.start_time) ASC
        LIMIT 100`,
    )
    .all(...params);
  return rows
    .filter((row) => Number(row.joined_count) < Number(row.capacity))
    .map((row) => {
      let joined = false;
      if (userId) {
        joined = !!db
          .prepare("SELECT 1 AS ok FROM badminton_team_joins WHERE session_id = ? AND user_id = ? AND status = 'joined'")
          .get(row.id, userId);
      }
      return shapeSession(row, { joined });
    });
}

function listJoined(db, userId) {
  ensureSchema(db);
  settleUnfilled(db);
  const rows = db
    .prepare(
      `SELECT j.id AS join_id, j.status AS join_status, j.credits_charged, j.joined_at, j.refunded_at,
              s.*, v.name AS venue_name, v.district AS venue_district,
              (SELECT COUNT(*) FROM badminton_team_joins jj WHERE jj.session_id = s.id AND jj.status = 'joined') AS joined_count
         FROM badminton_team_joins j
         JOIN badminton_team_sessions s ON s.id = j.session_id
         LEFT JOIN partner_venues v ON v.id = s.venue_id
        WHERE j.user_id = ?
        ORDER BY datetime(s.start_time) DESC
        LIMIT 50`,
    )
    .all(userId);
  return rows.map((row) => {
    const session = shapeSession(row, { joined: row.join_status === "joined" });
    return {
      join_id: row.join_id,
      join_status: row.join_status,
      credits_charged: roundCredits(row.credits_charged),
      joined_at: row.joined_at,
      refunded_at: row.refunded_at,
      can_leave: row.join_status === "joined" && row.status === "open" && parseTime(row.start_time) > new Date(),
      session,
    };
  });
}

function balanceOf(db, userId) {
  const u = db.prepare("SELECT credits FROM users WHERE id = ?").get(userId);
  return roundCredits(u && u.credits);
}

function joinSession(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  if (!userId) throw teamError("AUTH", 401, "需要登入認證");
  const user = db.prepare("SELECT id FROM users WHERE id = ?").get(userId);
  if (!user) throw teamError("AUTH", 401, "用戶不存在");

  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    const start = parseTime(session.start_time);
    if (session.status === "open" && start && start.getTime() <= now.getTime()) {
      refundAllJoined(db, session, "unfilled");
      db.prepare(
        `UPDATE badminton_team_sessions
            SET status = 'unfilled', settled_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'open'`,
      ).run(session.id);
      return { unfilled: true };
    }
    if (session.status === "full" || session.status === "confirmed") {
      throw teamError("SESSION_FULL", 409, `此羽毛球場次已滿（${session.capacity} 人），不再接受加入`);
    }
    if (session.status !== "open") {
      throw teamError("SESSION_CLOSED", 409, "此場次已結束或已取消，不能加入");
    }
    const existing = db
      .prepare("SELECT id FROM badminton_team_joins WHERE session_id = ? AND user_id = ? AND status = 'joined'")
      .get(sessionId, userId);
    if (existing) throw teamError("ALREADY_JOINED", 409, "你已加入此場次，不可重複扣 Credits");
    const count = joinedCount(db, sessionId);
    if (count >= Number(session.capacity)) {
      db.prepare(
        "UPDATE badminton_team_sessions SET status = 'full', updated_at = datetime('now') WHERE id = ? AND status = 'open'",
      ).run(sessionId);
      return { full: true, capacity: session.capacity };
    }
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
      ).run(joinId, sessionId, userId, price);
    } catch (e) {
      if (String(e.message || "").includes("UNIQUE")) {
        throw teamError("ALREADY_JOINED", 409, "你已加入此場次，不可重複扣 Credits");
      }
      throw e;
    }
    const after = count + 1;
    if (after >= Number(session.capacity)) {
      db.prepare("UPDATE badminton_team_sessions SET status = 'full', updated_at = datetime('now') WHERE id = ?").run(sessionId);
    } else {
      db.prepare("UPDATE badminton_team_sessions SET updated_at = datetime('now') WHERE id = ?").run(sessionId);
    }
    return { join_id: joinId, credits_charged: price, balance: balanceOf(db, userId) };
  });

  const outcome = tx.immediate();
  if (outcome.unfilled) {
    throw teamError("SESSION_UNFILLED", 409, "此場次至開場仍未滿人，已停止加入。已扣 Credits 會退回。");
  }
  if (outcome.full) {
    throw teamError("SESSION_FULL", 409, `此羽毛球場次已滿（${outcome.capacity} 人），不再接受加入`);
  }
  return {
    join_id: outcome.join_id,
    credits_charged: outcome.credits_charged,
    balance: outcome.balance,
    session: loadSessionRow(db, sessionId, userId),
  };
}

function leaveSession(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    const join = db
      .prepare("SELECT * FROM badminton_team_joins WHERE session_id = ? AND user_id = ? AND status = 'joined'")
      .get(sessionId, userId);
    if (!join) throw teamError("NOT_JOINED", 400, "你未有加入此場次");
    if (session.status === "full" || session.status === "confirmed") {
      throw teamError("SESSION_FULL", 409, "此場次已滿人，不能自行退出。如場主取消，已扣 Credits 會退回。");
    }
    if (session.status !== "open") {
      throw teamError("SESSION_CLOSED", 409, "此場次已結束或已取消");
    }
    const start = parseTime(session.start_time);
    if (start && start.getTime() <= now.getTime()) {
      refundAllJoined(db, session, "unfilled");
      db.prepare(
        `UPDATE badminton_team_sessions
            SET status = 'unfilled', settled_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'open'`,
      ).run(session.id);
      return { settled: true, balance: balanceOf(db, userId) };
    }
    refundJoinRow(db, join, "leave");
    return { left: true, balance: balanceOf(db, userId), credits_refunded: roundCredits(join.credits_charged) };
  });
  const outcome = tx.immediate();
  return {
    balance: outcome.balance,
    credits_refunded: outcome.credits_refunded || null,
    settled_unfilled: !!outcome.settled,
    message: outcome.settled
      ? "場次至開場仍未滿人，已退回 Credits"
      : "已退出，Credits 已退回",
    session: loadSessionRow(db, sessionId, userId),
  };
}

function cancelSession(db, userId, sessionId, now = new Date()) {
  ensureSchema(db);
  const venue = venueForUser(db, userId);
  if (!venue) throw teamError("NO_VENUE", 403, "你未有已開通嘅場地");
  const tx = db.transaction(() => {
    const session = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ?").get(sessionId);
    if (!session || session.venue_id !== venue.id) throw teamError("NOT_FOUND", 404, "找不到此羽毛球場次");
    if (session.status === "cancelled" || session.status === "unfilled") {
      return { already: true };
    }
    const end = parseTime(session.end_time);
    if ((session.status === "full" || session.status === "confirmed") && end && end.getTime() <= now.getTime()) {
      throw teamError("SESSION_ENDED", 400, "場次已結束，不能取消");
    }
    const n = refundAllJoined(db, session, "cancel");
    db.prepare(
      `UPDATE badminton_team_sessions
          SET status = 'cancelled', cancelled_at = datetime('now'), settled_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(session.id);
    return { already: false, refunded_joins: n };
  });
  const outcome = tx.immediate();
  return {
    already: outcome.already,
    refunded_joins: outcome.refunded_joins || 0,
    message: outcome.already ? "此場次已經取消或已退款" : "已取消場次，已扣 Credits 已退回",
    session: loadSessionRow(db, sessionId, userId, { participants: true }),
  };
}

function settleUnfilled(db, now = new Date()) {
  ensureSchema(db);
  const nowSql = toSqlUtc(now);
  const openDue = db
    .prepare(
      `SELECT * FROM badminton_team_sessions
        WHERE status = 'open' AND datetime(start_time) <= datetime(?)`,
    )
    .all(nowSql);
  let refundedJoins = 0;
  for (const session of openDue) {
    const r = db.transaction(() => {
      const fresh = db.prepare("SELECT * FROM badminton_team_sessions WHERE id = ? AND status = 'open'").get(session.id);
      if (!fresh) return 0;
      const n = refundAllJoined(db, fresh, "unfilled");
      db.prepare(
        `UPDATE badminton_team_sessions
            SET status = 'unfilled', settled_at = datetime('now'), updated_at = datetime('now')
          WHERE id = ? AND status = 'open'`,
      ).run(session.id);
      return n;
    }).immediate();
    refundedJoins += r;
  }
  const confirmed = db
    .prepare(
      `UPDATE badminton_team_sessions
          SET status = 'confirmed', settled_at = datetime('now'), updated_at = datetime('now')
        WHERE status = 'full' AND datetime(start_time) <= datetime(?)`,
    )
    .run(nowSql);
  return { unfilled: openDue.length, refunded_joins: refundedJoins, confirmed: confirmed.changes };
}

module.exports = {
  SKILL_LEVELS,
  ACTIVE,
  ensureSchema,
  createSession,
  listMine,
  listOpen,
  listJoined,
  joinSession,
  leaveSession,
  cancelSession,
  settleUnfilled,
  parseTime,
  toSqlUtc,
};

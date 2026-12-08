/**
 * Phase 4.5 — 一次性入場憑證（防截圖重放）
 *
 * token = 32 bytes 隨機 → SHA-256 入庫。raw token 只出現一次（發給該學員）。
 * 有效窗：[開課 - 2 小時, 開課 + 2 小時]；簽發時 expires_at = min(現在 + 2 小時, 開課 + 2 小時)。
 * 核銷成功先驗證、成功後才 is_used=1；再用同一 token 回 TOKEN_ALREADY_USED。
 * 開課時間用 parseDbTime：無時區字串當 UTC（同 coach-checkin parseUtc），避免再加 8 小時。
 *
 * 資料庫只存 hash。不改 checkin_access_tokens schema。
 */
const crypto = require("crypto");
const { parseDbTime } = require("../utils/tz");

const DEFAULT_TTL_HOURS = 2;
const WINDOW_MS = 2 * 3600 * 1000;

function ensureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS checkin_access_tokens (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      is_used INTEGER DEFAULT 0,
      used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS idx_token_lookup ON checkin_access_tokens(token_hash, is_used, expires_at);
  `);
}

const hash = (raw) => crypto.createHash("sha256").update(String(raw)).digest("hex");

function parseExpiry(raw) {
  return parseDbTime(raw);
}

/**
 * 由 class_schedules.start_time 計入場窗。
 * @returns {{state:'open'|'not_open'|'ended', not_before:string, window_end:string, not_before_ms:number, window_end_ms:number, start_ms:number}|null}
 */
function windowForStart(startTime, now = Date.now()) {
  const start = startTime instanceof Date ? startTime : parseDbTime(startTime);
  if (!start || Number.isNaN(start.getTime())) return null;
  const startMs = start.getTime();
  const notBeforeMs = startMs - WINDOW_MS;
  const windowEndMs = startMs + WINDOW_MS;
  let state = "open";
  if (now < notBeforeMs) state = "not_open";
  else if (now > windowEndMs) state = "ended";
  return {
    state,
    start_ms: startMs,
    not_before_ms: notBeforeMs,
    window_end_ms: windowEndMs,
    not_before: new Date(notBeforeMs).toISOString(),
    window_end: new Date(windowEndMs).toISOString(),
  };
}

function loadStartTime(db, bookingId) {
  try {
    const row = db
      .prepare(
        `SELECT s.start_time AS start_time
           FROM bookings b
           LEFT JOIN class_schedules s ON s.id = b.schedule_id
          WHERE b.id = ?`,
      )
      .get(bookingId);
    return row ? row.start_time : null;
  } catch (e) {
    return null;
  }
}

function windowForBooking(db, bookingId, now = Date.now()) {
  return windowForStart(loadStartTime(db, bookingId), now);
}

/** expires_at = min(now + 2h, 開課 + 2h)。呼叫方須已確認 now 在窗內。 */
function expiryWithinWindow(win, now = Date.now()) {
  const endMs = win && win.window_end_ms !== undefined && win.window_end_ms !== null ? win.window_end_ms : now + WINDOW_MS;
  return new Date(Math.min(now + WINDOW_MS, endMs)).toISOString();
}

function qrPayload(token) {
  return JSON.stringify({ access_token: token, v: 1 });
}

/**
 * 預約本人，或可扣堂嘅家庭群組擁有者（同 access-token 端點）。
 * 教練／管理員代睇唔算，避免簽發時作廢學員未用憑證。
 */
function canIssueFor(db, booking, userId) {
  if (!booking || !userId) return false;
  if (booking.user_id === userId) return true;
  try {
    return !!db
      .prepare(
        `SELECT 1 FROM family_members fm
           JOIN family_groups fg ON fg.id = fm.family_group_id
          WHERE fm.member_user_id = ? AND fg.owner_user_id = ?
            AND COALESCE(fm.can_consume_pass, 1) = 1
          LIMIT 1`,
      )
      .get(booking.user_id, userId);
  } catch (e) {
    return false;
  }
}

/**
 * 簽發一次性憑證。
 * @param {{ttlHours?:number, expiresAt?:string}} [opts]
 * @returns {{token:string, expires_at:string, id:string, url:string}}
 */
function issue(db, bookingId, opts = {}) {
  ensureSchema(db);
  const ttlHours = opts.ttlHours === undefined || opts.ttlHours === null ? DEFAULT_TTL_HOURS : opts.ttlHours;
  let expiresAt;
  if (opts.expiresAt) {
    const d = new Date(opts.expiresAt);
    expiresAt = Number.isNaN(d.getTime())
      ? new Date(Date.now() + Number(ttlHours) * 3600000).toISOString()
      : d.toISOString();
  } else {
    expiresAt = new Date(Date.now() + Number(ttlHours) * 3600000).toISOString();
  }
  const raw = crypto.randomBytes(32).toString("base64url");
  const id = "cat_" + crypto.randomBytes(8).toString("hex");

  // 同一預約只保留一個有效未用憑證（避免無限增生；亦會作廢舊碼）
  db.prepare(
    "UPDATE checkin_access_tokens SET is_used = 1, used_at = datetime('now') WHERE booking_id = ? AND is_used = 0",
  ).run(bookingId);
  db.prepare(
    "INSERT INTO checkin_access_tokens (id, booking_id, token_hash, expires_at, is_used) VALUES (?,?,?,?,0)",
  ).run(id, bookingId, hash(raw), expiresAt);

  return { id, token: raw, expires_at: expiresAt, url: `/pass-token.html?t=${encodeURIComponent(raw)}` };
}

function windowFailure(row, win, code) {
  return {
    ok: false,
    code,
    booking_id: row.booking_id,
    id: row.id,
    not_before: win ? win.not_before : null,
    window_end: win ? win.window_end : null,
    expires_at: row.expires_at,
  };
}

/**
 * 只驗證不消耗。除 expires_at 外，強制開課 ±2 小時窗，
 * 令部署前簽出、有效期很長嘅舊憑證都唔可以喺窗外使用。
 * @returns {{ok:true, booking_id:string, id:string}|{ok:false, code:string}}
 */
function validate(db, rawToken, now = Date.now()) {
  ensureSchema(db);
  const t = String(rawToken || "").trim();
  if (!t) return { ok: false, code: "TOKEN_REQUIRED" };
  const row = db.prepare("SELECT * FROM checkin_access_tokens WHERE token_hash = ?").get(hash(t));
  if (!row) return { ok: false, code: "TOKEN_INVALID" };
  if (Number(row.is_used) === 1) return { ok: false, code: "TOKEN_ALREADY_USED" };
  const win = windowForBooking(db, row.booking_id, now);
  if (win && win.state === "not_open") return windowFailure(row, win, "TOKEN_NOT_YET_VALID");
  if (win && win.state === "ended") return windowFailure(row, win, "TOKEN_EXPIRED");
  const exp = parseExpiry(row.expires_at);
  if (!exp || exp.getTime() < now) return windowFailure(row, win, "TOKEN_EXPIRED");
  return {
    ok: true,
    booking_id: row.booking_id,
    id: row.id,
    not_before: win ? win.not_before : null,
    window_end: win ? win.window_end : null,
    expires_at: row.expires_at,
  };
}

/** 核銷成功後標記已用（CAS：is_used=0 → 1） */
function markUsed(db, id) {
  const r = db
    .prepare("UPDATE checkin_access_tokens SET is_used = 1, used_at = datetime('now') WHERE id = ? AND is_used = 0")
    .run(id);
  return r.changes === 1;
}

/**
 * 驗證並即時消耗
 * @returns {{ok:true, booking_id:string}|{ok:false, code:string}}
 */
function consume(db, rawToken) {
  const v = validate(db, rawToken);
  if (!v.ok) return v;
  if (!markUsed(db, v.id)) return { ok: false, code: "TOKEN_ALREADY_USED" };
  return { ok: true, booking_id: v.booking_id };
}

/** 只查不改（後台排查用） */
function peek(db, rawToken) {
  ensureSchema(db);
  return db.prepare("SELECT * FROM checkin_access_tokens WHERE token_hash = ?").get(hash(rawToken)) || null;
}

/** token-info 用：未消耗，但反映窗外狀態 */
function describe(db, rawToken, now = Date.now()) {
  ensureSchema(db);
  const row = peek(db, rawToken);
  if (!row) return { ok: false, code: "TOKEN_INVALID" };
  if (Number(row.is_used) === 1) {
    return { ok: false, code: "TOKEN_ALREADY_USED", booking_id: row.booking_id, expires_at: row.expires_at };
  }
  return validate(db, rawToken, now);
}

module.exports = {
  ensureSchema,
  issue,
  validate,
  markUsed,
  consume,
  peek,
  describe,
  windowForStart,
  windowForBooking,
  expiryWithinWindow,
  qrPayload,
  canIssueFor,
  parseExpiry,
  DEFAULT_TTL_HOURS,
  WINDOW_MS,
};

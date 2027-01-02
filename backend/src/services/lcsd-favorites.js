/**
 * 康文署收藏場地空場提示
 *
 * - 收藏綁定已登入帳戶，因為瀏覽器推送訂閱屬於帳戶
 * - 每次官方開放數據成功更新後，對比上一次成功快照
 * - 只在時段由「未有空場」轉為「有空場」時通知；同一時段維持有空場不會重複通知
 * - 同一次更新有多個符合時段，合併成一則通知
 * - 未允許通知、未配置 VAPID 或推送失敗時，仍保留收藏，並在下次打開頁面顯示
 * - 唔訂場、唔扣 Credits、唔改錢包或付款規則
 */

const { v4: uuidv4 } = require("uuid");
const { getDb } = require("./database");
const lcsd = require("./lcsd-open-data");

const SMARTPLAY_URL = lcsd.SMARTPLAY_URL;
const PAGE_PATH = "/lcsd-availability.html";

let sendPushFn = null;

function sendPush() {
  if (sendPushFn) return sendPushFn;
  return require("./push").sendPushNotification;
}

function trim(value) {
  return String(value == null ? "" : value).trim();
}

function parseHour(value) {
  const m = /^(\d{1,2})(?::(\d{2}))?$/.exec(trim(value));
  if (!m) return null;
  const hour = Number(m[1]);
  if (hour < 0 || hour > 23) return null;
  return hour;
}

function minutesOf(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(trim(hhmm));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function overlapsHour(session, hour) {
  const start = minutesOf(session.start);
  const end = minutesOf(session.end);
  if (start == null || end == null) return false;
  const hourStart = hour * 60;
  const hourEnd = hourStart + 60;
  return start < hourEnd && end > hourStart;
}

function hkNow(ms = Date.now()) {
  const hk = new Date(ms + 8 * 3600 * 1000);
  return {
    date: hk.toISOString().slice(0, 10),
    time: hk.toISOString().slice(11, 16),
  };
}

function isPastSession(session, nowHk) {
  if (session.date < nowHk.date) return true;
  if (session.date > nowHk.date) return false;
  return session.start <= nowHk.time;
}

function sessionKey(session) {
  return [
    trim(session.venue_tc),
    trim(session.district_tc),
    trim(session.date),
    trim(session.start),
    trim(session.end),
    trim(session.location_tc),
    trim(session.facility_type_tc),
  ].join("|");
}

function isAvailable(session) {
  return Number(session && session.courts) > 0;
}

function ensureSchema(db = getDb()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lcsd_favorite_venues (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      sport TEXT NOT NULL,
      venue_tc TEXT NOT NULL,
      venue_en TEXT,
      district_tc TEXT NOT NULL DEFAULT '',
      district_en TEXT,
      date TEXT NOT NULL DEFAULT '',
      time TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, sport, venue_tc, district_tc, date, time)
    );
    CREATE INDEX IF NOT EXISTS idx_lcsd_fav_user ON lcsd_favorite_venues(user_id);
    CREATE INDEX IF NOT EXISTS idx_lcsd_fav_sport ON lcsd_favorite_venues(sport);

    CREATE TABLE IF NOT EXISTS lcsd_availability_alerts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      favorite_id TEXT,
      sport TEXT NOT NULL,
      venue_tc TEXT NOT NULL,
      district_tc TEXT,
      sessions_json TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      lcsd_url TEXT NOT NULL,
      smartplay_url TEXT NOT NULL,
      push_sent INTEGER NOT NULL DEFAULT 0,
      seen INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_lcsd_alert_user_seen ON lcsd_availability_alerts(user_id, seen);
  `);
}

function publicFavorite(row) {
  return {
    id: row.id,
    sport: row.sport,
    sport_label_tc: (lcsd.DATASETS[row.sport] && lcsd.DATASETS[row.sport].label_tc) || row.sport,
    venue_tc: row.venue_tc,
    venue_en: row.venue_en || "",
    district_tc: row.district_tc || "",
    district_en: row.district_en || "",
    date: row.date || "",
    time: row.time || "",
    created_at: row.created_at,
  };
}

function listFavorites(userId) {
  ensureSchema();
  return getDb()
    .prepare(
      `SELECT * FROM lcsd_favorite_venues WHERE user_id = ? ORDER BY created_at DESC`,
    )
    .all(userId)
    .map(publicFavorite);
}

function saveFavorite(userId, input = {}) {
  ensureSchema();
  const sport = trim(input.sport);
  const venueTc = trim(input.venue_tc || input.venue);
  const districtTc = trim(input.district_tc || input.district);
  const date = trim(input.date);
  const timeRaw = trim(input.time);
  const hour = timeRaw ? parseHour(timeRaw) : null;
  const time = hour == null ? "" : String(hour).padStart(2, "0") + ":00";

  if (!lcsd.DATASETS[sport]) {
    const err = new Error("請選擇運動");
    err.status = 400;
    throw err;
  }
  if (!venueTc) {
    const err = new Error("請選擇場地");
    err.status = 400;
    throw err;
  }
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const err = new Error("日期格式不正確");
    err.status = 400;
    throw err;
  }
  if (timeRaw && hour == null) {
    const err = new Error("時間格式不正確");
    err.status = 400;
    throw err;
  }

  const db = getDb();
  const existing = db
    .prepare(
      `SELECT * FROM lcsd_favorite_venues
       WHERE user_id = ? AND sport = ? AND venue_tc = ? AND district_tc = ? AND date = ? AND time = ?`,
    )
    .get(userId, sport, venueTc, districtTc, date, time);
  if (existing) return publicFavorite(existing);

  const row = {
    id: uuidv4(),
    user_id: userId,
    sport,
    venue_tc: venueTc,
    venue_en: trim(input.venue_en),
    district_tc: districtTc,
    district_en: trim(input.district_en),
    date,
    time,
  };
  db.prepare(
    `INSERT INTO lcsd_favorite_venues
      (id, user_id, sport, venue_tc, venue_en, district_tc, district_en, date, time)
     VALUES (@id, @user_id, @sport, @venue_tc, @venue_en, @district_tc, @district_en, @date, @time)`,
  ).run(row);
  return publicFavorite({ ...row, created_at: new Date().toISOString() });
}

function deleteFavorite(userId, favoriteId) {
  ensureSchema();
  const result = getDb()
    .prepare(`DELETE FROM lcsd_favorite_venues WHERE id = ? AND user_id = ?`)
    .run(favoriteId, userId);
  return result.changes > 0;
}

function favoriteMatches(favorite, session, sport) {
  if (favorite.sport !== sport) return false;
  if (trim(favorite.venue_tc) !== trim(session.venue_tc)) return false;
  if (trim(favorite.district_tc) && trim(favorite.district_tc) !== trim(session.district_tc)) return false;
  if (trim(favorite.date) && trim(favorite.date) !== trim(session.date)) return false;
  if (trim(favorite.time)) {
    const hour = parseHour(favorite.time);
    if (hour == null || !overlapsHour(session, hour)) return false;
  }
  return true;
}

function publicAlertSession(session, sport) {
  return {
    sport,
    sport_label_tc: (lcsd.DATASETS[sport] && lcsd.DATASETS[sport].label_tc) || sport,
    venue_tc: session.venue_tc,
    district_tc: session.district_tc,
    location_tc: session.location_tc || "",
    date: session.date,
    start: session.start,
    end: session.end,
    courts: session.courts,
  };
}

function pageUrl(sport, favorite) {
  const q = new URLSearchParams();
  q.set("sport", sport || "badminton");
  if (favorite && favorite.district_tc) q.set("district", favorite.district_tc);
  if (favorite && favorite.date) q.set("date", favorite.date);
  if (favorite && favorite.time) q.set("time", favorite.time);
  return PAGE_PATH + "?" + q.toString();
}

function buildMessage(sessions) {
  const first = sessions[0];
  const sportLabel = first.sport_label_tc || "康文署場地";
  const venue = first.venue_tc;
  if (sessions.length === 1) {
    return {
      title: "康文署空場提示",
      body: `${venue} ${sportLabel} ${first.date} ${first.start}–${first.end} 轉為有空場（剩餘 ${first.courts}）。請到康文署空場頁或 SmartPLAY 查閱，ZenPass 不會代訂場。`,
    };
  }
  const lines = sessions
    .slice(0, 4)
    .map((s) => `${s.venue_tc} ${s.date} ${s.start}`)
    .join("、");
  const extra = sessions.length > 4 ? ` 等 ${sessions.length} 個時段` : "";
  return {
    title: "康文署空場提示",
    body: `${sessions.length} 個收藏時段轉為有空場：${lines}${extra}。請到康文署空場頁或 SmartPLAY 查閱，ZenPass 不會代訂場。`,
  };
}

function listUnseenAlerts(userId) {
  ensureSchema();
  return getDb()
    .prepare(
      `SELECT * FROM lcsd_availability_alerts
       WHERE user_id = ? AND seen = 0
       ORDER BY created_at DESC`,
    )
    .all(userId)
    .map((row) => ({
      id: row.id,
      sport: row.sport,
      venue_tc: row.venue_tc,
      district_tc: row.district_tc || "",
      title: row.title,
      body: row.body,
      lcsd_url: row.lcsd_url,
      smartplay_url: row.smartplay_url,
      push_sent: Boolean(row.push_sent),
      sessions: JSON.parse(row.sessions_json || "[]"),
      created_at: row.created_at,
    }));
}

function markAlertsSeen(userId, ids) {
  ensureSchema();
  const db = getDb();
  if (Array.isArray(ids) && ids.length) {
    const stmt = db.prepare(
      `UPDATE lcsd_availability_alerts SET seen = 1 WHERE user_id = ? AND id = ?`,
    );
    for (const id of ids) stmt.run(userId, id);
  } else {
    db.prepare(`UPDATE lcsd_availability_alerts SET seen = 1 WHERE user_id = ? AND seen = 0`).run(userId);
  }
  return listUnseenAlerts(userId);
}

function findNewlyAvailable(previousRecords, nextRecords, nowHk) {
  const prevMap = new Map();
  for (const session of previousRecords || []) {
    prevMap.set(sessionKey(session), isAvailable(session));
  }
  const opened = [];
  for (const session of nextRecords || []) {
    if (!isAvailable(session)) continue;
    if (isPastSession(session, nowHk)) continue;
    const wasAvailable = prevMap.get(sessionKey(session)) === true;
    if (!wasAvailable) opened.push(session);
  }
  return opened;
}

async function notifyUser(userId, sport, favorite, sessions) {
  const message = buildMessage(sessions);
  const lcsdUrl = pageUrl(sport, favorite);
  const alert = {
    id: uuidv4(),
    user_id: userId,
    favorite_id: favorite && favorite.id,
    sport,
    venue_tc: (favorite && favorite.venue_tc) || sessions[0].venue_tc,
    district_tc: (favorite && favorite.district_tc) || sessions[0].district_tc || "",
    sessions_json: JSON.stringify(sessions),
    title: message.title,
    body: message.body,
    lcsd_url: lcsdUrl,
    smartplay_url: SMARTPLAY_URL,
    push_sent: 0,
  };

  let pushResult = { sent: 0 };
  try {
    pushResult = await sendPush()(userId, message.title, message.body, {
      url: lcsdUrl,
      lcsd_url: lcsdUrl,
      smartplay_url: SMARTPLAY_URL,
      type: "lcsd_availability",
    }) || { sent: 0 };
  } catch (e) {
    pushResult = { sent: 0, error: e && e.message ? e.message : "push failed" };
  }

  alert.push_sent = Number(pushResult.sent) > 0 ? 1 : 0;
  getDb()
    .prepare(
      `INSERT INTO lcsd_availability_alerts
        (id, user_id, favorite_id, sport, venue_tc, district_tc, sessions_json, title, body, lcsd_url, smartplay_url, push_sent, seen)
       VALUES (@id, @user_id, @favorite_id, @sport, @venue_tc, @district_tc, @sessions_json, @title, @body, @lcsd_url, @smartplay_url, @push_sent, 0)`,
    )
    .run(alert);

  return {
    user_id: userId,
    alert_id: alert.id,
    sent: Number(pushResult.sent) || 0,
    push_error: pushResult.error || null,
    session_count: sessions.length,
    title: message.title,
    body: message.body,
    lcsd_url: lcsdUrl,
    smartplay_url: SMARTPLAY_URL,
  };
}

async function onSuccessfulRefresh(sport, previousRecords, nextRecords, { hadPrevious = false, nowMs } = {}) {
  if (!hadPrevious) return { notified: 0, alerts: [] };
  ensureSchema();
  const opened = findNewlyAvailable(previousRecords, nextRecords, hkNow(nowMs));
  if (!opened.length) return { notified: 0, alerts: [] };

  const favorites = getDb()
    .prepare(`SELECT * FROM lcsd_favorite_venues WHERE sport = ?`)
    .all(sport);
  if (!favorites.length) return { notified: 0, alerts: [] };

  const byUser = new Map();
  for (const favorite of favorites) {
    const matched = opened.filter((session) => favoriteMatches(favorite, session, sport));
    if (!matched.length) continue;
    if (!byUser.has(favorite.user_id)) {
      byUser.set(favorite.user_id, { favorite, sessions: [] });
    }
    const bucket = byUser.get(favorite.user_id);
    for (const session of matched) {
      const key = sessionKey(session);
      if (!bucket.sessions.some((s) => sessionKey(s) === key)) {
        bucket.sessions.push(publicAlertSession(session, sport));
      }
    }
  }

  const alerts = [];
  for (const [userId, bucket] of byUser.entries()) {
    alerts.push(await notifyUser(userId, sport, bucket.favorite, bucket.sessions));
  }
  return { notified: alerts.length, alerts };
}

function resetForTests(options = {}) {
  sendPushFn = options.sendPush || null;
}

module.exports = {
  PAGE_PATH,
  SMARTPLAY_URL,
  ensureSchema,
  listFavorites,
  saveFavorite,
  deleteFavorite,
  listUnseenAlerts,
  markAlertsSeen,
  onSuccessfulRefresh,
  findNewlyAvailable,
  favoriteMatches,
  sessionKey,
  resetForTests,
};

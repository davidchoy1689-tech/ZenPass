/**
 * 場地可用性共用層（2026-12-07）
 * 租場 booking / available / 後續檔期 UI 必須用同一套規則：
 *   venue_rentals + class_schedules + venue_blackouts + business_hours
 *   + badminton_team_sessions（綁定 ZenPass 場地的組隊佔用場地檔期；場外場地唔計）
 *
 * 注意：唔改租金、佣金、退款或分賬公式；呢層只負責「呢個時段用唔用得」。
 */

// 2026-12-07 David 拍板：未設定 business_hours = 24 小時營業
const DEFAULT_OPEN = "00:00";
const DEFAULT_CLOSE = "24:00";
const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

function parseDate(value) {
  if (!value) return null;
  const raw = String(value);
  const d = new Date(raw.includes("T") ? raw : raw.replace(" ", "T") + (raw.endsWith("Z") ? "" : "Z"));
  return Number.isNaN(d.getTime()) ? null : d;
}

function hkParts(d) {
  const hk = new Date(d.getTime() + 8 * 3600 * 1000);
  return {
    day: hk.getUTCDay(),
    minutes: hk.getUTCHours() * 60 + hk.getUTCMinutes(),
    date: hk.toISOString().slice(0, 10),
    time: hk.toISOString().slice(11, 16),
  };
}

function parseClock(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || "").trim());
  if (!m) return fallback;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 24 || min < 0 || min > 59) return fallback;
  return h * 60 + min;
}

function windowFrom(obj) {
  if (!obj || typeof obj !== "object") return null;
  const open = obj.open ?? obj.from ?? obj.start;
  const close = obj.close ?? obj.to ?? obj.end;
  if (open == null || close == null) return null;
  return {
    open: parseClock(open, parseClock(DEFAULT_OPEN, 540)),
    close: parseClock(close, parseClock(DEFAULT_CLOSE, 1320)),
    closed: obj.closed === true,
  };
}

/**
 * 解析 partner_venues.business_hours。
 * 支援：
 *   { open:"09:00", close:"22:00" }
 *   { from:"09:00", to:"22:00", days:[1,2,3,4,5] }
 *   { mon:{open,close}, tue:{...}, ... }（亦接受 0–6）
 * 空／無效 → 每日 09:00–22:00（與舊 suggested_hours 一致）
 */
function businessHours(venue) {
  let raw = venue && venue.business_hours;
  if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw || "{}");
    } catch (e) {
      raw = {};
    }
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) raw = {};

  const fallback = {
    open: parseClock(DEFAULT_OPEN, 0),
    close: parseClock(DEFAULT_CLOSE, 1440),
    closed: false,
  };
  const flat = windowFrom(raw);
  const allowedDays = Array.isArray(raw.days)
    ? raw.days.map(Number).filter((d) => d >= 0 && d <= 6)
    : null;
  const perDay = {};
  for (let i = 0; i < 7; i++) {
    const key = DAY_KEYS[i];
    perDay[i] = windowFrom(raw[key] || raw[String(i)]) || (allowedDays && !allowedDays.includes(i) ? { closed: true } : flat) || fallback;
  }
  return { default: flat || fallback, days: perDay };
}

function insideBusinessHours(venue, start, end) {
  const hours = businessHours(venue);
  const s = hkParts(start);
  const e = hkParts(end);
  const startAbs = s.day * 1440 + s.minutes;
  const startDate = new Date(s.date + "T00:00:00Z");
  const endDate = new Date(e.date + "T00:00:00Z");
  const dayDiff = Math.round((endDate - startDate) / 86400000);
  const endAbs = (s.day + dayDiff) * 1440 + e.minutes;
  if (!(endAbs > startAbs)) {
    return { ok: false, reason: "租場結束時間必須遲過開始時間" };
  }

  // 建立未來兩週的營業區間（容許跨午夜；close <= open 視為通宵）
  const intervals = [];
  for (let week = 0; week < 2; week++) {
    for (let day = 0; day < 7; day++) {
      const win = hours.days[day] || hours.default;
      if (win.closed) continue;
      const base = (week * 7 + day) * 1440;
      const startAt = base + win.open;
      let endAt = base + win.close;
      if (win.close <= win.open) endAt += 1440; // 18:00–02:00 等通宵
      intervals.push({ start: startAt, end: endAt });
    }
  }
  intervals.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const it of intervals) {
    const last = merged[merged.length - 1];
    if (last && it.start <= last.end) last.end = Math.max(last.end, it.end);
    else merged.push({ ...it });
  }
  const covered = merged.some((it) => it.start <= startAbs && it.end >= endAbs);
  if (covered) return { ok: true };

  const win = hours.days[s.day] || hours.default;
  if (win.closed) return { ok: false, reason: "場地當日休息" };
  return {
    ok: false,
    reason: `場地開放時間為 ${String(Math.floor(win.open / 60)).padStart(2, "0")}:${String(win.open % 60).padStart(2, "0")}–${String(Math.floor(win.close / 60)).padStart(2, "0")}:${String(win.close % 60).padStart(2, "0")}`,
  };
}

function hasTable(db, name) {
  try {
    return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  } catch (e) {
    return false;
  }
}

/**
 * 回傳第一個衝突；冇衝突回 null。
 * @returns {{code:string,type:string,reason:string,ref?:string}|null}
 */
function findVenueConflict(db, venueId, startTime, endTime, opts = {}) {
  const start = parseDate(startTime);
  const end = parseDate(endTime);
  if (!start || !end || end <= start) {
    return { code: "INVALID_TIME", type: "invalid", reason: "時間格式錯誤" };
  }

  let venue = null;
  try {
    venue = db
      .prepare("SELECT id, name, business_hours FROM partner_venues WHERE id = ?")
      .get(venueId);
  } catch (e) {
    // business_hours 欄可能未加；退回只做其他檢查
    venue = db.prepare("SELECT id, name FROM partner_venues WHERE id = ?").get(venueId);
  }
  if (!venue) return { code: "VENUE_NOT_FOUND", type: "not_found", reason: "場地不存在或未啟用" };

  const hours = insideBusinessHours(venue, start, end);
  if (!hours.ok) {
    return { code: "OUTSIDE_BUSINESS_HOURS", type: "business_hours", reason: hours.reason };
  }

  const st = start.toISOString().slice(0, 19).replace("T", " ");
  const et = end.toISOString().slice(0, 19).replace("T", " ");

  if (hasTable(db, "venue_blackouts")) {
    const bo = db
      .prepare(
        `SELECT id, reason, start_time, end_time FROM venue_blackouts
          WHERE venue_id = ? AND datetime(start_time) < datetime(?) AND datetime(end_time) > datetime(?)
          LIMIT 1`,
      )
      .get(venueId, et, st);
    if (bo) {
      return {
        code: "VENUE_BLACKOUT",
        type: "blackout",
        reason: `場地已封鎖：${bo.reason || "場主暫停出租"}`,
        ref: bo.id,
      };
    }
  }

  const classClash = db
    .prepare(
      `SELECT s.id, s.start_time, s.end_time, c.title
         FROM class_schedules s
         JOIN classes c ON c.id = s.class_id
        WHERE c.partner_venue_id = ?
          AND COALESCE(s.status, '') <> 'cancelled'
          AND COALESCE(c.status, 'active') NOT IN ('deleted', 'inactive')
          AND datetime(s.start_time) < datetime(?) AND datetime(s.end_time) > datetime(?)
        LIMIT 1`,
    )
    .get(venueId, et, st);
  if (classClash) {
    return {
      code: "VENUE_CLASS_CONFLICT",
      type: "class",
      reason: `場地已有課堂：${classClash.title}（${classClash.start_time}）`,
      ref: classClash.id,
    };
  }

  const rentalClash = db
    .prepare(
      `SELECT id, start_time, end_time FROM venue_rentals
        WHERE venue_id = ? AND status IN ('pending','confirmed')
          AND datetime(start_time) < datetime(?) AND datetime(end_time) > datetime(?)
          AND (? IS NULL OR id <> ?)
        LIMIT 1`,
    )
    .get(venueId, et, st, opts.excludeRentalId || null, opts.excludeRentalId || null);
  if (rentalClash) {
    return {
      code: "VENUE_RENTAL_CONFLICT",
      type: "rental",
      reason: "此時段已有其他租場預約",
      ref: rentalClash.id,
    };
  }

  // 羽毛球場主組隊佔用成個場地檔期（租場／課堂唔分場號）。
  // 開另一個場號的組隊時會傳 ignoreTeamSessions，改由同場號檢查。
  if (!opts.ignoreTeamSessions) {
    const team = teamSessionsBlocking(db, venueId, startTime, endTime, opts.court);
    if (team) return team;
  }

  return null;
}

/**
 * 場地喺呢段時間有冇未取消的羽毛球組隊（任何場號）。
 * 表未建立就當冇，避免舊測試庫報錯。
 */
function outsideSessionSql(db) {
  try {
    const has = db
      .prepare("PRAGMA table_info(badminton_team_sessions)")
      .all()
      .some((c) => c.name === "venue_source");
    if (has) return " AND COALESCE(venue_source, 'partner') <> 'outside'";
  } catch (e) {}
  return "";
}

function teamSessionsBlocking(db, venueId, startTime, endTime, court) {
  if (!hasTable(db, "badminton_team_sessions")) return null;
  const start = parseDate(startTime);
  const end = parseDate(endTime);
  if (!start || !end || end <= start) return null;
  const st = start.toISOString().slice(0, 19).replace("T", " ");
  const et = end.toISOString().slice(0, 19).replace("T", " ");
  let row = null;
  try {
    row = db
      .prepare(
        `SELECT id, court, start_time FROM badminton_team_sessions
          WHERE venue_id = ?
            AND status IN ('open','full','confirmed')
            AND datetime(start_time) < datetime(?)
            AND datetime(end_time) > datetime(?)
            AND (? IS NULL OR ? = '' OR court = ?)
            ${outsideSessionSql(db)}
          LIMIT 1`,
      )
      .get(venueId, et, st, court || null, court || null, court || null);
  } catch (e) {
    return null;
  }
  if (!row) return null;
  return {
    code: "VENUE_TEAM_SESSION_CONFLICT",
    type: "team_session",
    reason: `場地已有羽毛球組隊（${row.court}，${row.start_time}）`,
    ref: row.id,
  };
}

/** 給 available 用：列出未來 blocked slots（classes／blackouts／rentals／組隊） */
function venueBlockedSlots(db, venueId, fromIso, toIso) {
  const out = { classes: [], blackouts: [], rentals: [], teamSessions: [] };
  try {
    out.rentals = db
      .prepare(
        `SELECT id, start_time, end_time, status FROM venue_rentals
          WHERE venue_id = ? AND status IN ('pending','confirmed')
            AND datetime(start_time) < datetime(?) AND datetime(end_time) > datetime(?)`,
      )
      .all(venueId, toIso, fromIso);
  } catch (e) {}
  try {
    out.classes = db
      .prepare(
        `SELECT s.id, s.start_time, s.end_time, c.title
           FROM class_schedules s JOIN classes c ON c.id = s.class_id
          WHERE c.partner_venue_id = ?
            AND COALESCE(s.status, '') <> 'cancelled'
            AND COALESCE(c.status, 'active') NOT IN ('deleted', 'inactive')
            AND datetime(s.start_time) < datetime(?) AND datetime(s.end_time) > datetime(?)`,
      )
      .all(venueId, toIso, fromIso);
  } catch (e) {}
  if (hasTable(db, "venue_blackouts")) {
    try {
      out.blackouts = db
        .prepare(
          `SELECT id, start_time, end_time, reason FROM venue_blackouts
            WHERE venue_id = ? AND datetime(start_time) < datetime(?) AND datetime(end_time) > datetime(?)`,
        )
        .all(venueId, toIso, fromIso);
    } catch (e) {}
  }
  if (hasTable(db, "badminton_team_sessions")) {
    try {
      const from = parseDate(fromIso);
      const to = parseDate(toIso);
      if (from && to) {
        const st = from.toISOString().slice(0, 19).replace("T", " ");
        const et = to.toISOString().slice(0, 19).replace("T", " ");
        out.teamSessions = db
          .prepare(
            `SELECT id, court, skill_level, start_time, end_time, status FROM badminton_team_sessions
              WHERE venue_id = ?
                AND status IN ('open','full','confirmed')
                AND datetime(start_time) < datetime(?)
                AND datetime(end_time) > datetime(?)
                ${outsideSessionSql(db)}`,
          )
          .all(venueId, et, st);
      }
    } catch (e) {}
  }
  return out;
}

module.exports = {
  DEFAULT_OPEN,
  DEFAULT_CLOSE,
  businessHours,
  insideBusinessHours,
  findVenueConflict,
  teamSessionsBlocking,
  venueBlockedSlots,
};

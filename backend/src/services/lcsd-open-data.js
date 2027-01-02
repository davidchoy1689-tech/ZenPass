/**
 * LCSD SmartPLAY 開放數據快取（唯讀）
 *
 * 官方檔案（無需 API key）：
 *   https://data.smartplay.lcsd.gov.hk/rest/cms/api/v1/publ/contents/open-data/{DATASET}/file
 *
 * 規則：
 * - 每個 dataset 最多每 5 分鐘下載一次
 * - 來源被擋、非 JSON 或失敗時保留上一次成功快取，並等到下一個 5 分鐘窗口先再試
 * - 唔會假扮瀏覽器、唔會輪換身分、唔會喺被擋之後即時重試
 * - 本層只讀公開檔案，唔訂場、唔扣 Credits、唔改錢包
 */

const fs = require("fs");
const path = require("path");

const CACHE_TTL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 45 * 1000;
const BETWEEN_DATASETS_MS = 20 * 1000;
const USER_AGENT = "ZenPass/1.0 (+https://zenpass.hk; read-only LCSD open-data cache)";
const SOURCE_BASE = "https://data.smartplay.lcsd.gov.hk/rest/cms/api/v1/publ/contents/open-data";
const SMARTPLAY_URL = "https://www.smartplay.lcsd.gov.hk/";
const DATA_GOV_HK_URL = "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-bmtcvenue";

const DATASETS = {
  badminton: {
    id: "badminton",
    label_tc: "羽毛球",
    label_en: "Badminton",
    data_gov_hk: "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-bmtcvenue",
  },
  basketball: {
    id: "basketball",
    label_tc: "籃球",
    label_en: "Basketball",
    data_gov_hk: "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-bkbcvenue",
  },
  volleyball: {
    id: "volleyball",
    label_tc: "排球",
    label_en: "Volleyball",
    data_gov_hk: "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-vbcvenue",
  },
  tennis: {
    id: "tennis",
    label_tc: "網球",
    label_en: "Tennis",
    data_gov_hk: "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-tcvenue",
  },
  "turf-soccer-pitch": {
    id: "turf-soccer-pitch",
    label_tc: "草地足球",
    label_en: "Turf soccer pitch",
    data_gov_hk: "https://data.gov.hk/en-data/dataset/hk-lcsd-facility-facility-tsp",
  },
};

const DATASET_IDS = Object.keys(DATASETS);

let cacheDir = process.env.LCSD_CACHE_DIR || path.join(__dirname, "../../data/lcsd-open-data");
let fetchImpl = (...args) => fetch(...args);
let nowFn = () => Date.now();
let sleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const memory = new Map();
let refreshTimer = null;
let refreshRunning = false;
const requested = new Set();

function trim(value) {
  return String(value == null ? "" : value).trim();
}

function toCourts(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function hkNow(ms = nowFn()) {
  const hk = new Date(ms + 8 * 3600 * 1000);
  return {
    date: hk.toISOString().slice(0, 10),
    time: hk.toISOString().slice(11, 16),
    hour: hk.getUTCHours(),
  };
}

function sourceUrl(dataset) {
  return `${SOURCE_BASE}/${dataset}/file`;
}

function cachePath(dataset) {
  return path.join(cacheDir, `${dataset}.json`);
}

function emptyState() {
  return {
    records: [],
    fetchedAt: 0,
    lastAttemptAt: 0,
    lastError: null,
    inflight: null,
  };
}

function getState(dataset) {
  if (!memory.has(dataset)) memory.set(dataset, emptyState());
  return memory.get(dataset);
}

function ensureCacheDir() {
  if (!fs.existsSync(cacheDir)) fs.mkdirSync(cacheDir, { recursive: true });
}

function loadDisk(dataset) {
  const state = getState(dataset);
  if (state.records.length || state.fetchedAt) return state;
  try {
    const raw = fs.readFileSync(cachePath(dataset), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.records) && parsed.fetchedAt) {
      state.records = parsed.records;
      state.fetchedAt = Number(parsed.fetchedAt) || 0;
      state.lastAttemptAt = Number(parsed.lastAttemptAt) || state.fetchedAt;
      state.lastError = parsed.lastError || null;
    }
  } catch (e) {
    // 未有磁碟快取就由第一次下載開始
  }
  return state;
}

function saveDisk(dataset, state) {
  try {
    ensureCacheDir();
    const payload = {
      dataset,
      fetchedAt: state.fetchedAt,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      records: state.records,
    };
    const tmp = cachePath(dataset) + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(payload));
    fs.renameSync(tmp, cachePath(dataset));
  } catch (e) {
    // 磁碟寫入失敗仍可用記憶體快取
  }
}

function normalizeRecord(row) {
  if (!row || typeof row !== "object") return null;
  const date = trim(row.Available_Date);
  const start = trim(row.Session_Start_Time);
  const end = trim(row.Session_End_Time);
  if (!date || !start || !end) return null;
  return {
    district_en: trim(row.District_Name_EN),
    district_tc: trim(row.District_Name_TC),
    venue_en: trim(row.Venue_Name_EN),
    venue_tc: trim(row.Venue_Name_TC),
    address_en: trim(row.Venue_Address_EN),
    address_tc: trim(row.Venue_Address_TC),
    phone: trim(row["Venue_Phone_No."]),
    longitude: trim(row.Venue_Longitude),
    latitude: trim(row.Venue_Latitude),
    facility_type_en: trim(row.Facility_Type_Name_EN),
    facility_type_tc: trim(row.Facility_Type_Name_TC),
    location_en: trim(row.Facility_Location_Name_EN),
    location_tc: trim(row.Facility_Location_Name_TC),
    date,
    start,
    end,
    courts: toCourts(row.Available_Courts),
  };
}

function parseOfficialJson(text) {
  const raw = String(text || "").trim();
  if (!raw.startsWith("[")) {
    const err = new Error("LCSD open data returned non-JSON");
    err.code = "NON_JSON";
    throw err;
  }
  const data = JSON.parse(raw);
  if (!Array.isArray(data)) {
    const err = new Error("LCSD open data is not a JSON array");
    err.code = "NON_JSON";
    throw err;
  }
  return data.map(normalizeRecord).filter(Boolean);
}

function snapshot(dataset, state) {
  const meta = DATASETS[dataset];
  return {
    dataset,
    sport: dataset,
    label_tc: meta.label_tc,
    label_en: meta.label_en,
    records: state.records,
    fetched_at: state.fetchedAt ? new Date(state.fetchedAt).toISOString() : null,
    last_attempt_at: state.lastAttemptAt ? new Date(state.lastAttemptAt).toISOString() : null,
    last_error: state.lastError,
    stale: Boolean(state.lastError && state.records.length),
    source_url: sourceUrl(dataset),
    data_gov_hk: meta.data_gov_hk,
  };
}

async function downloadDataset(dataset) {
  const url = sourceUrl(dataset);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "application/json",
      },
      signal: ac.signal,
      redirect: "follow",
    });
    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`LCSD open data HTTP ${res.status}`);
      err.code = res.status === 403 || res.status === 405 || res.status === 429 ? "BLOCKED" : "HTTP";
      throw err;
    }
    return parseOfficialJson(text);
  } finally {
    clearTimeout(timer);
  }
}

function canAttempt(state, now) {
  if (!state.lastAttemptAt) return true;
  return now - state.lastAttemptAt >= CACHE_TTL_MS;
}

function isFresh(state, now) {
  return Boolean(state.fetchedAt && now - state.fetchedAt < CACHE_TTL_MS && state.records.length);
}

async function refreshDataset(dataset, { force = false } = {}) {
  if (!DATASETS[dataset]) {
    const err = new Error("Unknown LCSD dataset");
    err.code = "BAD_DATASET";
    throw err;
  }
  const state = loadDisk(dataset);
  const now = nowFn();
  if (!force && isFresh(state, now)) return snapshot(dataset, state);
  if (state.inflight) return state.inflight;
  if (!force && !canAttempt(state, now)) return snapshot(dataset, state);

  state.inflight = (async () => {
    state.lastAttemptAt = nowFn();
    try {
      const previousRecords = Array.isArray(state.records) ? state.records.slice() : [];
      const hadPrevious = Boolean(state.fetchedAt);
      const records = await downloadDataset(dataset);
      state.records = records;
      state.fetchedAt = nowFn();
      state.lastError = null;
      saveDisk(dataset, state);
      try {
        const favorites = require("./lcsd-favorites");
        await favorites.onSuccessfulRefresh(dataset, previousRecords, records, {
          hadPrevious,
          nowMs: nowFn(),
        });
      } catch (notifyErr) {
        // 提示失敗都要保留已成功更新的官方快取
      }
    } catch (e) {
      state.lastError = e && e.message ? e.message : "LCSD open data fetch failed";
      saveDisk(dataset, state);
    } finally {
      state.inflight = null;
    }
    return snapshot(dataset, state);
  })();

  return state.inflight;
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

function isPastSession(session, nowHk) {
  if (session.date < nowHk.date) return true;
  if (session.date > nowHk.date) return false;
  return session.start <= nowHk.time;
}

function uniqueSorted(values) {
  return [...new Set(values.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b), "zh-HK"));
}

function defaultDate(records, requestedDate) {
  const dates = uniqueSorted(records.map((r) => r.date));
  if (requestedDate && dates.includes(requestedDate)) return requestedDate;
  const today = hkNow().date;
  if (dates.includes(today)) return today;
  return dates[0] || today;
}

function filterSessions(records, query = {}) {
  const nowHk = hkNow();
  const district = trim(query.district);
  const date = trim(query.date);
  const hour = query.time ? parseHour(query.time) : null;
  const availableOnly = query.availableOnly !== false && query.available_only !== "0" && query.available_only !== false;
  const hidePast = query.hidePast !== false;

  return records.filter((session) => {
    if (district && session.district_tc !== district && session.district_en !== district) return false;
    if (date && session.date !== date) return false;
    if (hour != null && !overlapsHour(session, hour)) return false;
    if (availableOnly && !(session.courts > 0)) return false;
    if (hidePast && isPastSession(session, nowHk)) return false;
    return true;
  });
}

function buildMatrix(records, query = {}) {
  const date = trim(query.date);
  const district = trim(query.district);
  const hourFilter = query.time ? parseHour(query.time) : null;
  const nowHk = hkNow();
  const hidePast = query.hidePast !== false;

  const scoped = records.filter((session) => {
    if (date && session.date !== date) return false;
    if (district && session.district_tc !== district && session.district_en !== district) return false;
    if (hidePast && isPastSession(session, nowHk) && session.date === nowHk.date) return false;
    return true;
  });

  const hoursSet = new Set();
  for (const session of scoped) {
    const start = minutesOf(session.start);
    const end = minutesOf(session.end);
    if (start == null || end == null) continue;
    for (let h = Math.floor(start / 60); h < Math.ceil(end / 60); h += 1) {
      if (h >= 0 && h <= 23) hoursSet.add(h);
    }
  }
  let hours = [...hoursSet].sort((a, b) => a - b);
  if (hourFilter != null) hours = hours.filter((h) => h === hourFilter);
  if (!hours.length) {
    hours = hourFilter != null ? [hourFilter] : [7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22];
  }

  const venues = new Map();
  for (const session of scoped) {
    const key = `${session.district_tc}|${session.venue_tc}`;
    if (!venues.has(key)) {
      venues.set(key, {
        venue_tc: session.venue_tc,
        venue_en: session.venue_en,
        district_tc: session.district_tc,
        district_en: session.district_en,
        facility: new Map(),
      });
    }
    const venue = venues.get(key);
    for (const hour of hours) {
      if (!overlapsHour(session, hour)) continue;
      const facilityKey = `${session.location_tc}|${session.facility_type_tc}|${hour}`;
      const prev = venue.facility.get(facilityKey);
      if (prev == null || session.courts > prev) venue.facility.set(facilityKey, session.courts);
    }
  }

  const rows = [...venues.values()]
    .map((venue) => {
      const cells = {};
      for (const hour of hours) {
        let total = 0;
        for (const [facilityKey, courts] of venue.facility.entries()) {
          if (facilityKey.endsWith(`|${hour}`)) total += courts;
        }
        cells[String(hour).padStart(2, "0")] = total;
      }
      return {
        venue_tc: venue.venue_tc,
        venue_en: venue.venue_en,
        district_tc: venue.district_tc,
        district_en: venue.district_en,
        cells,
      };
    })
    .sort((a, b) => a.district_tc.localeCompare(b.district_tc, "zh-HK") || a.venue_tc.localeCompare(b.venue_tc, "zh-HK"));

  return {
    hours: hours.map((h) => String(h).padStart(2, "0")),
    venues: rows,
  };
}

function publicSession(session) {
  return {
    district_tc: session.district_tc,
    district_en: session.district_en,
    venue_tc: session.venue_tc,
    venue_en: session.venue_en,
    address_tc: session.address_tc,
    location_tc: session.location_tc,
    facility_type_tc: session.facility_type_tc,
    date: session.date,
    start: session.start,
    end: session.end,
    courts: session.courts,
    phone: session.phone,
  };
}

function listVenues(records) {
  const venues = new Map();
  for (const session of records || []) {
    const key = `${session.district_tc}|${session.venue_tc}`;
    if (!venues.has(key)) {
      venues.set(key, {
        venue_tc: session.venue_tc,
        venue_en: session.venue_en,
        district_tc: session.district_tc,
        district_en: session.district_en,
      });
    }
  }
  return [...venues.values()].sort(
    (a, b) => a.district_tc.localeCompare(b.district_tc, "zh-HK") || a.venue_tc.localeCompare(b.venue_tc, "zh-HK"),
  );
}

async function queryAvailability(query = {}) {
  const sport = DATASETS[query.sport] ? query.sport : "badminton";
  requested.add(sport);
  const snap = await refreshDataset(sport);
  const date = defaultDate(snap.records, trim(query.date));
  const availableOnly = !(query.available_only === "0" || query.available_only === false || query.availableOnly === false);
  const sessions = filterSessions(snap.records, {
    district: query.district,
    date,
    time: query.time,
    availableOnly,
    hidePast: true,
  }).sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start) || a.venue_tc.localeCompare(b.venue_tc, "zh-HK"));

  const matrix = buildMatrix(snap.records, {
    district: query.district,
    date,
    time: query.time,
    hidePast: true,
  });

  const dates = uniqueSorted(snap.records.map((r) => r.date));
  const districts = uniqueSorted(snap.records.map((r) => r.district_tc));
  const times = uniqueSorted(snap.records.map((r) => String(parseHour(r.start)).padStart(2, "0") + ":00")).filter((t) => t !== "null:00");

  return {
    success: true,
    read_only: true,
    books_lcsd: false,
    charges_credits: false,
    sport,
    sports: DATASET_IDS.map((id) => ({ id, label_tc: DATASETS[id].label_tc, label_en: DATASETS[id].label_en })),
    district: trim(query.district),
    date,
    time: trim(query.time),
    available_only: availableOnly,
    last_updated: snap.fetched_at,
    stale: snap.stale,
    last_error: snap.last_error,
    source: {
      provider: "康樂及文化事務署 / LCSD",
      catalogue: "DATA.GOV.HK",
      dataset_url: snap.source_url,
      data_gov_hk: snap.data_gov_hk || DATA_GOV_HK_URL,
      update_frequency: "every 5 minutes",
    },
    smartplay_url: SMARTPLAY_URL,
    attribution: "資料來源：康樂及文化事務署（康文署 / LCSD），經 DATA.GOV.HK 開放數據發布。ZenPass 只顯示公開空場資料，訂場請到 SmartPLAY。",
    filters: { districts, dates, times },
    venues: listVenues(snap.records),
    sessions: sessions.map(publicSession),
    session_count: sessions.length,
    matrix,
  };
}

async function refreshRequested({ gapMs = BETWEEN_DATASETS_MS } = {}) {
  if (refreshRunning) return;
  refreshRunning = true;
  try {
    const ids = requested.size ? [...requested] : ["badminton"];
    for (let i = 0; i < ids.length; i += 1) {
      await refreshDataset(ids[i]);
      if (i < ids.length - 1 && gapMs > 0) await sleepFn(gapMs);
    }
  } finally {
    refreshRunning = false;
  }
}

function startBackgroundRefresh(intervalMs = CACHE_TTL_MS) {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    refreshRequested().catch(() => {});
  }, intervalMs);
  if (typeof refreshTimer.unref === "function") refreshTimer.unref();
}

function stopBackgroundRefresh() {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

function resetForTests(options = {}) {
  memory.clear();
  requested.clear();
  refreshRunning = false;
  stopBackgroundRefresh();
  if (options.cacheDir) cacheDir = options.cacheDir;
  if (options.fetchImpl) fetchImpl = options.fetchImpl;
  if (options.nowFn) nowFn = options.nowFn;
  if (options.sleepFn) sleepFn = options.sleepFn;
}

function getInternalsForTests() {
  return {
    CACHE_TTL_MS,
    USER_AGENT,
    DATASET_IDS,
    memory,
    cacheDir,
    sourceUrl,
    parseOfficialJson,
    filterSessions,
    buildMatrix,
    hkNow,
  };
}

module.exports = {
  CACHE_TTL_MS,
  USER_AGENT,
  DATASETS,
  DATASET_IDS,
  SMARTPLAY_URL,
  refreshDataset,
  queryAvailability,
  refreshRequested,
  startBackgroundRefresh,
  stopBackgroundRefresh,
  resetForTests,
  getInternalsForTests,
  filterSessions,
  buildMatrix,
  listVenues,
};

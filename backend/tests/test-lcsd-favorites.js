#!/usr/bin/env node
/** 康文署收藏空場提示：要登入、只在轉為有空場時通知、維持有空場不重複、合併通知、推送失敗仍保留收藏。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
const express = require("express");
const jwt = require("jsonwebtoken");
const Database = require("better-sqlite3");

const tmp = path.join(os.tmpdir(), "zenpass-lcsd-fav-" + Date.now());
fs.mkdirSync(tmp, { recursive: true });
process.env.DB_PATH = path.join(tmp, "test.db");
const cacheDir = path.join(tmp, "cache");
fs.mkdirSync(cacheDir, { recursive: true });

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const db = new Database(process.env.DB_PATH);
db.exec(`
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT,
    name TEXT,
    role TEXT DEFAULT 'user',
    token_version INTEGER DEFAULT 0,
    is_active INTEGER DEFAULT 1
  );
  CREATE TABLE push_subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    endpoint TEXT,
    subscription TEXT,
    user_agent TEXT,
    created_at TEXT,
    updated_at TEXT
  );
`);
db.prepare("INSERT INTO users (id, email, name, role) VALUES ('u1', 'member@zenpass.hk', '會員', 'user')").run();
db.close();

const lcsd = require("../src/services/lcsd-open-data");
const favorites = require("../src/services/lcsd-favorites");
favorites.ensureSchema();

function row(overrides) {
  return {
    District_Name_EN: "Kwai Tsing",
    District_Name_TC: "葵青區",
    Venue_Name_EN: "Lai King Sports Centre",
    Venue_Name_TC: "荔景體育館",
    Venue_Address_EN: "60 Lai Cho Road",
    Venue_Address_TC: "麗祖路60號",
    "Venue_Phone_No.": "2744 5678",
    Venue_Longitude: "114.12",
    Venue_Latitude: "22.34",
    Facility_Type_Name_EN: "Badminton Court (NT)",
    Facility_Type_Name_TC: "羽毛球場 (新界區)",
    Facility_Location_Name_EN: "Arena",
    Facility_Location_Name_TC: "主場",
    Available_Date: "2027-01-03",
    Session_Start_Time: "20:00",
    Session_End_Time: "21:00",
    Available_Courts: "0",
    ...overrides,
  };
}

function fixture(courts20, courts21) {
  return [
    row({ Session_Start_Time: "20:00", Session_End_Time: "21:00", Available_Courts: String(courts20) }),
    row({ Session_Start_Time: "21:00", Session_End_Time: "22:00", Available_Courts: String(courts21) }),
  ];
}

let now = Date.parse("2027-01-03T10:00:00.000Z");
let currentFixture = fixture(0, 0);
let fetchImpl = async () => ({
  ok: true,
  status: 200,
  text: async () => JSON.stringify(currentFixture),
});

lcsd.resetForTests({
  cacheDir,
  nowFn: () => now,
  fetchImpl: (...args) => fetchImpl(...args),
  sleepFn: async () => {},
});

const pushes = [];
favorites.resetForTests({
  sendPush: async (userId, title, body, data) => {
    pushes.push({ userId, title, body, data });
    return { sent: 1, total: 1 };
  },
});

const token = jwt.sign({ id: "u1", role: "user", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });

(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/public/lcsd", require("../src/routes/lcsd-availability"));
  app.use("/api/lcsd", require("../src/routes/lcsd-favorites"));
  const server = app.listen(0);
  const base = "http://127.0.0.1:" + server.address().port;

  async function call(method, url, body, auth) {
    const headers = { "content-type": "application/json" };
    if (auth) headers.Authorization = "Bearer " + token;
    const res = await fetch(base + url, {
      method,
      headers,
      body: body != null ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  console.log("🧪 1. 收藏場地要登入");
  const guest = await call("POST", "/api/lcsd/favorites", {
    sport: "badminton",
    venue_tc: "荔景體育館",
    district_tc: "葵青區",
  });
  ok(guest.status === 401, "未登入不能收藏", guest);
  const guestList = await call("GET", "/api/lcsd/favorites");
  ok(guestList.status === 401, "未登入不能讀取收藏", guestList);
  const saved = await call("POST", "/api/lcsd/favorites", {
    sport: "badminton",
    venue_tc: "荔景體育館",
    district_tc: "葵青區",
  }, true);
  ok(saved.status === 200 && saved.data.favorite && saved.data.favorite.venue_tc === "荔景體育館", "登入後可以收藏場地同運動", saved.data);
  ok(saved.data.books_lcsd === false && saved.data.charges_credits === false, "收藏不會訂場或扣 Credits", saved.data);

  console.log("🧪 2. 只在時段由未有空場轉為有空場時通知");
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03", available_only: "0" });
  ok(pushes.length === 0, "第一次成功快照不會發出提示", pushes.length);

  now += 6 * 60 * 1000;
  currentFixture = fixture(4, 0);
  await lcsd.refreshDataset("badminton", { force: true });
  ok(pushes.length === 1, "20:00 由 0 轉為有空場時通知一次", pushes);
  ok(pushes[0].userId === "u1", "通知發給收藏用戶");
  ok(String(pushes[0].data.url || "").includes("lcsd-availability.html"), "通知連到康文署空場頁", pushes[0].data);
  ok(String(pushes[0].data.smartplay_url || "").includes("smartplay.lcsd.gov.hk"), "通知包含 SmartPLAY 連結", pushes[0].data);

  console.log("🧪 3. 同一時段維持有空場不會重複通知");
  now += 6 * 60 * 1000;
  currentFixture = fixture(3, 0);
  await lcsd.refreshDataset("badminton", { force: true });
  ok(pushes.length === 1, "仍然有空場時不再通知", pushes.length);

  console.log("🧪 4. 同一次更新有多個符合時段，合併成一則通知");
  now += 6 * 60 * 1000;
  currentFixture = fixture(0, 0);
  await lcsd.refreshDataset("badminton", { force: true });
  ok(pushes.length === 1, "轉回未有空場不會通知", pushes.length);

  now += 6 * 60 * 1000;
  currentFixture = fixture(2, 5);
  await lcsd.refreshDataset("badminton", { force: true });
  ok(pushes.length === 2, "兩個時段同時轉為有空場只發一則通知", pushes.length);
  ok(/2 個收藏時段/.test(pushes[1].body), "合併通知寫明多個時段", pushes[1].body);

  console.log("🧪 5. 推送失敗時仍保留收藏，並在頁面提示資料中留下變化");
  favorites.resetForTests({
    sendPush: async () => ({ sent: 0, error: "VAPID not configured" }),
  });
  now += 6 * 60 * 1000;
  currentFixture = fixture(0, 0);
  await lcsd.refreshDataset("badminton", { force: true });
  now += 6 * 60 * 1000;
  currentFixture = fixture(1, 0);
  const beforeFail = pushes.length;
  await lcsd.refreshDataset("badminton", { force: true });
  ok(pushes.length === beforeFail, "推送失敗時不會假裝已送出", pushes.length);
  const still = await call("GET", "/api/lcsd/favorites", null, true);
  ok(still.status === 200 && still.data.favorites.length === 1, "推送失敗仍保留收藏", still.data);
  const alerts = await call("GET", "/api/lcsd/alerts", null, true);
  ok(alerts.status === 200 && alerts.data.alerts.length >= 1, "下次打開頁面可以讀到空場變化", alerts.data);
  ok(alerts.data.alerts.some((a) => a.push_sent === false && (a.sessions || []).some((s) => s.start === "20:00")), "未送出推送的提示仍包含轉為有空場的時段", alerts.data.alerts);
  ok(alerts.data.books_lcsd === false && alerts.data.charges_credits === false, "提示接口不訂場、不扣 Credits");

  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/lcsd-availability.html"), "utf8");
  ok(page.includes("login.html?next=") && page.includes("請先登入"), "未登入頁面提示登入");
  ok(page.includes("SmartPLAY") && page.includes("lcsd-availability.html"), "頁面提示連到空場頁同 SmartPLAY");
  ok(!/\/api\/bookings|wallet|credits\/spend/i.test(page), "頁面沒有訂場或扣款請求");
  const routeSrc = fs.readFileSync(path.join(__dirname, "../src/routes/lcsd-favorites.js"), "utf8");
  const svcSrc = fs.readFileSync(path.join(__dirname, "../src/services/lcsd-favorites.js"), "utf8");
  ok(!/require\(["'].*(wallet|stripe|credits|payment)/i.test(routeSrc + svcSrc), "收藏服務沒有錢包或付款呼叫");
  const termPage = fs.readFileSync(path.join(__dirname, "../../frontend-v2/coach-term.html"), "utf8");
  ok(termPage.includes("openDefaultRoll") && termPage.includes('VIEW = "roll"') && termPage.includes('id="rollView"'), "期班點名仍然直接打開直向一堂名單");

  lcsd.stopBackgroundRefresh();
  server.close();
  console.log(`\n${pass} passed, ${bad} failed`);
  process.exit(bad ? 1 : 0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

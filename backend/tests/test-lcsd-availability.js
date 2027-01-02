#!/usr/bin/env node
/** 康文署空場：5 分鐘快取、失敗保留上次成功資料、只列出有空場、唔訂場唔扣款。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
const express = require("express");

const cacheDir = path.join(os.tmpdir(), "zenpass-lcsd-" + Date.now());
fs.mkdirSync(cacheDir, { recursive: true });
process.env.DB_PATH = path.join(cacheDir, "test.db");

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const lcsd = require("../src/services/lcsd-open-data");

const fixture = [
  {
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
    Available_Courts: "4",
  },
  {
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
    Session_Start_Time: "21:00",
    Session_End_Time: "22:00",
    Available_Courts: "0",
  },
  {
    District_Name_EN: "Sha Tin",
    District_Name_TC: "沙田區",
    Venue_Name_EN: "Yuen Wo Road Sports Centre",
    Venue_Name_TC: "源禾路體育館",
    Venue_Address_EN: "Yuen Wo Road",
    Venue_Address_TC: "源禾路",
    "Venue_Phone_No.": "2604 5987",
    Venue_Longitude: "114.19",
    Venue_Latitude: "22.38",
    Facility_Type_Name_EN: "Badminton Court (NT)",
    Facility_Type_Name_TC: "羽毛球場 (新界區)",
    Facility_Location_Name_EN: "Arena",
    Facility_Location_Name_TC: "主場",
    Available_Date: "2027-01-03",
    Session_Start_Time: "20:00",
    Session_End_Time: "21:00",
    Available_Courts: "2",
  },
];

let now = Date.parse("2027-01-03T10:00:00.000Z"); // 18:00 HKT
let fetchCalls = [];
let fetchImpl = async (url, opts) => {
  fetchCalls.push({ url, headers: opts && opts.headers });
  return {
    ok: true,
    status: 200,
    text: async () => JSON.stringify(fixture),
  };
};

lcsd.resetForTests({
  cacheDir,
  nowFn: () => now,
  fetchImpl: (...args) => fetchImpl(...args),
  sleepFn: async () => {},
});

(async () => {
  console.log("🧪 1. 每個官方檔最多每 5 分鐘下載一次");
  const first = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 1, "第一次查詢會下載官方檔", fetchCalls.length);
  ok(String(fetchCalls[0].url).includes("/open-data/badminton/file"), "下載官方 badminton 開放數據", fetchCalls[0].url);
  ok(fetchCalls[0].headers["User-Agent"] === lcsd.USER_AGENT, "使用可識別的 ZenPass User-Agent");
  ok(!/Mozilla|Chrome|Safari/i.test(fetchCalls[0].headers["User-Agent"]), "User-Agent 沒有假扮瀏覽器");
  const second = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 1, "5 分鐘內再查只讀快取", fetchCalls.length);
  ok(second.last_updated === first.last_updated, "快取時間保持不變");

  now += 4 * 60 * 1000;
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 1, "未滿 5 分鐘仍不下載", fetchCalls.length);

  now += 2 * 60 * 1000;
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 2, "滿 5 分鐘後才再下載一次", fetchCalls.length);

  console.log("🧪 2. 來源失敗時保留上次成功快取，並且不會即時重試");
  const cachedUpdated = (await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" })).last_updated;
  fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, headers: opts && opts.headers });
    return { ok: false, status: 405, text: async () => "<html>blocked</html>" };
  };
  now += 6 * 60 * 1000;
  const failed = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 3, "快取過期後先再嘗試一次", fetchCalls.length);
  ok(failed.sessions.length > 0 && failed.last_updated === cachedUpdated, "失敗後仍返回上次成功資料", failed);
  ok(failed.stale === true, "標示而家用緊上次成功快取");
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 3, "失敗後 5 分鐘內不再重試", fetchCalls.length);

  fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, headers: opts && opts.headers });
    return { ok: true, status: 200, text: async () => "<html>not json</html>" };
  };
  now += 6 * 60 * 1000;
  const nonJson = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 4, "非 JSON 都只嘗試一次", fetchCalls.length);
  ok(nonJson.sessions.some((s) => s.venue_tc === "荔景體育館"), "非 JSON 仍保留上次成功場地");
  await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(fetchCalls.length === 4, "非 JSON 之後等待，不即時重試", fetchCalls.length);

  console.log("🧪 3. 預設只列出仍有空場的時段");
  fetchImpl = async (url, opts) => {
    fetchCalls.push({ url, headers: opts && opts.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify(fixture) };
  };
  now += 6 * 60 * 1000;
  const available = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03" });
  ok(available.sessions.every((s) => s.courts > 0), "列表不含剩餘 0 的時段", available.sessions);
  ok(available.sessions.some((s) => s.venue_tc === "荔景體育館" && s.courts === 4), "列出荔景剩餘 4 場");
  ok(!available.sessions.some((s) => s.start === "21:00"), "21:00 已滿場不會出現在預設列表");
  const shaTin = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03", district: "沙田區" });
  ok(shaTin.sessions.length === 1 && shaTin.sessions[0].district_tc === "沙田區", "可按地區篩選", shaTin.sessions);
  const hour = await lcsd.queryAvailability({ sport: "badminton", date: "2027-01-03", time: "20:00" });
  ok(hour.sessions.every((s) => s.start === "20:00"), "可按時間篩選", hour.sessions);
  ok(available.matrix.venues.some((v) => v.venue_tc === "荔景體育館" && v.cells["20"] === 4), "小時矩陣顯示剩餘場數", available.matrix);
  ok(available.sport === "badminton", "預設運動是羽毛球");
  const unknown = await lcsd.queryAvailability({ sport: "squash", date: "2027-01-03" });
  ok(unknown.sport === "badminton", "未知運動回到羽毛球");

  console.log("🧪 4. 只讀，不訂場、不扣 Credits、不改錢包");
  const app = express();
  app.use(express.json());
  app.use("/api/public/lcsd", require("../src/routes/lcsd-availability"));
  const server = app.listen(0);
  const base = "http://127.0.0.1:" + server.address().port;
  const getRes = await fetch(base + "/api/public/lcsd/availability?sport=badminton&date=2027-01-03");
  const getBody = await getRes.json();
  ok(getRes.status === 200 && getBody.read_only === true, "GET 只讀成功", getBody);
  ok(getBody.books_lcsd === false && getBody.charges_credits === false, "回應聲明不訂場、不扣 Credits");
  const postRes = await fetch(base + "/api/public/lcsd/availability", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ venue: "荔景體育館", credits: 10 }),
  });
  const postBody = await postRes.json();
  ok(postRes.status === 405 && postBody.books_lcsd === false, "POST 不能訂場", postBody);
  const bookRes = await fetch(base + "/api/public/lcsd/book", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  ok(bookRes.status === 404, "沒有訂場接口", bookRes.status);
  const routeSrc = fs.readFileSync(path.join(__dirname, "../src/routes/lcsd-availability.js"), "utf8");
  const svcSrc = fs.readFileSync(path.join(__dirname, "../src/services/lcsd-open-data.js"), "utf8");
  ok(!/require\(["'].*(wallet|stripe|credits|payment)/i.test(routeSrc + svcSrc), "路由同服務沒有錢包或付款呼叫");
  const page = fs.readFileSync(path.join(__dirname, "../../frontend-v2/lcsd-availability.html"), "utf8");
  ok(page.includes("SmartPLAY") && page.includes("DATA.GOV.HK") && page.includes("康文署"), "頁面有 SmartPLAY 連結同資料來源");
  ok(page.includes('value="badminton"') && page.includes("1. 運動") && page.includes("2. 地區") && page.includes("3. 日期") && page.includes("4. 時間"), "篩選次序是運動、地區、日期、時間");
  ok(page.includes("history.replaceState") && page.includes("view"), "篩選可經網址分享");
  ok(!/\/api\/bookings|wallet|credits\/spend|\/api\/public\/lcsd\/book/i.test(page), "頁面沒有訂場或扣款請求");
  ok(page.includes("收藏場地") && page.includes("請先登入"), "未登入會提示登入先可以收藏");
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

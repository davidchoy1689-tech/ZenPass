/**
 * QR 入場碼加固：一次性窗 [開課-2h, 開課+2h]、/qr 唔再出未簽名碼、
 * 三個簽到入口先驗證一次性 token、靜態碼／4 位／預約編號仍然可用。
 *
 * start_time：無時區字串當 UTC（同 parseDbTime / coach-checkin parseUtc）。
 * 若誤當成香港時間，窗會再偏 8 小時；本測試用已知 UTC instant 鎖住。
 */
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-secret-qr-hardening-32chars";
process.env.CHECKIN_TOKEN_SECRET = process.env.JWT_SECRET;

const path = require("path");
const express = require(path.join(__dirname, "..", "node_modules", "express"));
const Database = require(path.join(__dirname, "..", "node_modules", "better-sqlite3"));

const db = new Database(":memory:");
db.exec(`
  CREATE TABLE users (
    id TEXT PRIMARY KEY, name TEXT, phone TEXT, role TEXT,
    emergency_name TEXT, emergency_phone TEXT,
    last_visit TEXT, total_visits INTEGER DEFAULT 0, total_spent REAL DEFAULT 0
  );
  CREATE TABLE classes (
    id TEXT PRIMARY KEY, title TEXT, coach_id TEXT, venue_name TEXT, venue_address TEXT,
    latitude REAL, longitude REAL
  );
  CREATE TABLE class_schedules (
    id TEXT PRIMARY KEY, class_id TEXT, start_time TEXT, end_time TEXT,
    studio_id TEXT, enrolled_count INTEGER, max_participants INTEGER
  );
  CREATE TABLE bookings (
    id TEXT PRIMARY KEY, booking_reference TEXT, user_id TEXT, schedule_id TEXT, class_id TEXT,
    status TEXT, payment_status TEXT, amount REAL, checked_in_at TEXT, checkin_method TEXT,
    attendance_status TEXT, group_size INTEGER
  );
  CREATE TABLE merchant_studios (id TEXT PRIMARY KEY, latitude REAL, longitude REAL, studio_name TEXT);
  CREATE TABLE family_groups (id TEXT PRIMARY KEY, owner_user_id TEXT);
  CREATE TABLE family_members (
    id TEXT PRIMARY KEY, family_group_id TEXT, member_user_id TEXT, can_consume_pass INTEGER
  );
  CREATE TABLE audit_log (
    id TEXT PRIMARY KEY, action_type TEXT, entity_type TEXT, entity_id TEXT, user_id TEXT,
    old_values TEXT, new_values TEXT, description TEXT, ip_address TEXT, user_agent TEXT, created_at TEXT
  );
`);

const naive = (ms) => new Date(ms).toISOString().slice(0, 19).replace("T", " ");
const NOW = Date.now();

function addUser(id, role) {
  db.prepare("INSERT INTO users (id,name,phone,role) VALUES (?,?,?,?)").run(id, id, "98765432", role || "user");
}
addUser("owner", "user");
addUser("member", "user");
addUser("family", "user");
addUser("coach", "coach");
addUser("admin", "admin");
addUser("other", "user");
db.prepare("INSERT INTO classes VALUES ('c1','樂齡伸展','coach','青衣','青衣路 1 號',22.35,114.10)").run();
db.prepare("INSERT INTO family_groups VALUES ('fg1','family')").run();
db.prepare("INSERT INTO family_members VALUES ('fm1','fg1','member',1)").run();

function addSchedule(id, startMs) {
  db.prepare("INSERT INTO class_schedules (id,class_id,start_time,end_time,enrolled_count,max_participants) VALUES (?,?,?,?,0,8)")
    .run(id, "c1", naive(startMs), naive(startMs + 60 * 60000));
}
function addBooking(id, ref, userId, sch, status) {
  db.prepare(
    `INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,status,payment_status,amount,group_size)
     VALUES (?,?,?,?,?,?, 'paid', 150, 1)`,
  ).run(id, ref, userId, sch, "c1", status || "confirmed");
}

addSchedule("s-open", NOW);
addSchedule("s-early", NOW + 3 * 3600000);
addSchedule("s-late", NOW - 3 * 3600000);
addSchedule("s-end", NOW - 90 * 60000);
addSchedule("s-soon", NOW + 30 * 60000);
addSchedule("s-fam", NOW);
addSchedule("s-coach", NOW - 10 * 60000);
addSchedule("s-code", NOW + 20 * 60000);
addSchedule("s-ref", NOW + 15 * 60000);
addSchedule("s-old", NOW + 5 * 3600000);
addSchedule("s-oldlate", NOW - 5 * 3600000);
addSchedule("s-cancel", NOW);

addBooking("b-open", "ZP-OPEN", "owner", "s-open");
addBooking("b-early", "ZP-EARLY", "owner", "s-early");
addBooking("b-late", "ZP-LATE", "owner", "s-late");
addBooking("b-end", "ZP-END", "owner", "s-end");
addBooking("b-soon", "ZP-SOON", "owner", "s-soon");
addBooking("b-fam", "ZP-FAM", "member", "s-fam");
addBooking("b-coach", "ZP-COACH", "owner", "s-coach");
addBooking("b-code", "ZP-CODE", "owner", "s-code");
addBooking("b-ref", "ZP-REF", "owner", "s-ref");
addBooking("b-old", "ZP-OLD", "owner", "s-old");
addBooking("b-oldlate", "ZP-OLDLATE", "owner", "s-oldlate");
addBooking("b-cancel", "ZP-CANCEL", "owner", "s-cancel", "cancelled");
addBooking("b-static", "ZP-STATIC", "member", "s-coach");

const dbmod = require("../src/services/database");
dbmod.getDb = () => db;

const cat = require("../src/services/checkin-access-token");
const bookingQr = require("../src/services/booking-qr");
const bookingService = require("../src/services/booking-service");
const bookingsRouter = require("../src/routes/bookings");
const checkinRouter = require("../src/routes/checkin");
const coachRouter = require("../src/routes/coach-checkin");
const { sign } = require("../src/services/coach-checkin-token");

let passed = 0;
let failed = 0;
const ok = (n, c, x) => {
  if (c) { passed++; console.log("  ✅", n); }
  else { failed++; console.log("  ❌", n, x == null ? "" : (typeof x === "string" ? x : JSON.stringify(x))); }
};

function handler(router, method, routePath) {
  const layer = router.stack.find((l) => l.route && l.route.path === routePath && l.route.methods[method]);
  if (!layer) throw new Error("missing route " + method + " " + routePath);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
function call(fn, req) {
  const res = { statusCode: 200, headers: {} };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  res.set = () => res;
  res.setHeader = () => res;
  fn(req, res);
  return res;
}

const qrGet = handler(bookingsRouter, "get", "/:id/qr");
const tokenPost = handler(checkinRouter, "post", "/bookings/:id/access-token");
const verifyPost = handler(checkinRouter, "post", "/coach/verify-checkin");
const user = (id, role) => ({ id, role: role || "user" });

(async () => {
  console.log("\n🧪 0. start_time 無時區 = UTC，窗唔會再加 8 小時");
  const startUtc = new Date("2026-06-15T06:00:00.000Z");
  const stored = startUtc.toISOString().slice(0, 19).replace("T", " ");
  ok("儲存格式係 naive UTC", stored === "2026-06-15 06:00:00", stored);
  const win = cat.windowForStart(stored, startUtc.getTime());
  ok("not_before = 04:00Z（開課前 2h）", win && win.not_before === "2026-06-15T04:00:00.000Z", win && win.not_before);
  ok("window_end = 08:00Z（開課後 2h）", win && win.window_end === "2026-06-15T08:00:00.000Z", win && win.window_end);
  ok("不是 HKT 解讀（否則會落到前一天 20:00Z）", win && win.not_before !== "2026-06-14T20:00:00.000Z");

  console.log("\n🧪 1. GET /qr 欄位");
  const qr = call(qrGet, { params: { id: "b-open" }, user: user("owner") });
  ok("200", qr.statusCode === 200, qr.statusCode);
  ok("有 qr_secure", typeof qr.body.qr_secure === "string" && qr.body.qr_secure.startsWith("zenpass:checkin:b-open:"));
  ok("有 one_time", qr.body.one_time && typeof qr.body.one_time.available === "boolean");
  ok("有 fallback_notice", qr.body.fallback_notice === "此碼可截圖，建議使用一次性碼", qr.body.fallback_notice);
  ok("沒有 qr_text", !Object.prototype.hasOwnProperty.call(qr.body, "qr_text"));
  ok("沒有 qr_data_url", !Object.prototype.hasOwnProperty.call(qr.body, "qr_data_url"));
  ok("保留 checkin_code / reference / ids", !!qr.body.checkin_code && qr.body.booking_reference === "ZP-OPEN" && qr.body.booking_id === "b-open" && qr.body.schedule_id === "s-open");
  ok("窗內 one_time.available", qr.body.one_time.available === true, qr.body.one_time);
  const payload = JSON.parse(qr.body.one_time.qr_payload);
  ok("qr_payload 係 {access_token,v:1}", payload.v === 1 && payload.access_token === qr.body.one_time.token);
  const expMs = new Date(qr.body.one_time.expires_at).getTime();
  const endMs = new Date(qr.body.one_time.window_end).getTime();
  ok("expires_at 不晚於開課+2h", expMs <= endMs + 1500, qr.body.one_time.expires_at);
  ok("expires_at 不晚於簽發+2h", expMs <= Date.now() + 2 * 3600000 + 1500);

  console.log("\n🧪 2. 教練／管理員睇 /qr 唔簽發（唔作廢學員舊碼）");
  const studentTok = cat.issue(db, "b-coach", { ttlHours: 2 });
  const coachView = call(qrGet, { params: { id: "b-coach" }, user: user("coach", "coach") });
  ok("教練可睇靜態碼", coachView.statusCode === 200 && coachView.body.qr_secure.startsWith("zenpass:checkin:"));
  ok("教練 one_time 不可用", coachView.body.one_time.available === false && coachView.body.one_time.reason === "NOT_ISSUER", coachView.body.one_time);
  ok("學員未用 token 仍在", db.prepare("SELECT is_used FROM checkin_access_tokens WHERE id=?").get(studentTok.id).is_used === 0);
  const adminView = call(qrGet, { params: { id: "b-coach" }, user: user("admin", "admin") });
  ok("管理員 one_time 不可用", adminView.statusCode === 200 && adminView.body.one_time.reason === "NOT_ISSUER");
  ok("其他人 403", call(qrGet, { params: { id: "b-open" }, user: user("other") }).statusCode === 403);

  console.log("\n🧪 3. 家庭成員可取一次性碼");
  const fam = call(qrGet, { params: { id: "b-fam" }, user: user("family") });
  ok("家庭成員 200 且 available", fam.statusCode === 200 && fam.body.one_time.available === true, fam.body && fam.body.one_time);

  console.log("\n🧪 4. access-token 時間窗");
  const early = call(tokenPost, { params: { id: "b-early" }, user: user("owner") });
  ok("開課 3 小時前 → 400 CHECKIN_WINDOW_NOT_OPEN", early.statusCode === 400 && early.body.code === "CHECKIN_WINDOW_NOT_OPEN", early.body);
  const earlyQr = call(qrGet, { params: { id: "b-early" }, user: user("owner") });
  ok("/qr 窗前 available=false", earlyQr.body.one_time.available === false && earlyQr.body.one_time.reason === "CHECKIN_WINDOW_NOT_OPEN");
  const fromSkew = Math.abs(new Date(early.body.available_from).getTime() - (NOW + 3 * 3600000 - 2 * 3600000));
  ok("available_from = 開課前 2h（UTC，偏差 < 5s）", fromSkew < 5000, early.body.available_from);
  ok("窗前沒有簽出 token", db.prepare("SELECT COUNT(*) c FROM checkin_access_tokens WHERE booking_id='b-early'").get().c === 0);

  const late = call(tokenPost, { params: { id: "b-late" }, user: user("owner") });
  ok("開課 3 小時後 → 400 CLASS_ENDED", late.statusCode === 400 && late.body.code === "CLASS_ENDED", late.body);

  const soon = call(tokenPost, { params: { id: "b-soon" }, user: user("owner") });
  ok("開課前 30 分可簽發", soon.statusCode === 200 && soon.body.not_before && soon.body.window_end, soon.body);
  const soonExp = new Date(soon.body.expires_at).getTime();
  ok("窗仍長過 2h 時，expires_at ≈ 簽發+2h", Math.abs(soonExp - (Date.now() + 2 * 3600000)) < 5000, soon.body.expires_at);
  ok("回應有 not_before / window_end", !!soon.body.not_before && !!soon.body.window_end);

  const ending = call(tokenPost, { params: { id: "b-end" }, user: user("owner") });
  ok("開課後 90 分仍可簽發", ending.statusCode === 200, ending.body);
  const endExp = new Date(ending.body.expires_at).getTime();
  const endWin = new Date(ending.body.window_end).getTime();
  ok("expires_at 貼近 window_end（不是再加滿 2h）", Math.abs(endExp - endWin) < 5000, ending.body);
  ok("沒有 168h 上限：expires 在 2h 內", endExp - Date.now() < 2 * 3600000 + 5000);

  const openTok = call(tokenPost, { params: { id: "b-open" }, user: user("owner") });
  ok("當下開課可簽發", openTok.statusCode === 200, openTok.body);
  const nbSkew = Math.abs(new Date(openTok.body.not_before).getTime() - (NOW - 2 * 3600000));
  ok("not_before 對齊 UTC start-2h，不是再減 8h", nbSkew < 5000, { not_before: openTok.body.not_before, skew: nbSkew });

  console.log("\n🧪 5. 部署前長效 token 都要受窗限制");
  const oldEarly = cat.issue(db, "b-old", { expiresAt: new Date(NOW + 100 * 3600000).toISOString() });
  const vEarly = cat.validate(db, oldEarly.token);
  ok("窗前 → TOKEN_NOT_YET_VALID", vEarly.ok === false && vEarly.code === "TOKEN_NOT_YET_VALID", vEarly);
  const oldLate = cat.issue(db, "b-oldlate", { expiresAt: new Date(NOW + 100 * 3600000).toISOString() });
  const vLate = cat.validate(db, oldLate.token);
  ok("窗後即使 expires_at 未到 → TOKEN_EXPIRED", vLate.ok === false && vLate.code === "TOKEN_EXPIRED", vLate);

  console.log("\n🧪 6. POST /api/bookings/checkin");
  const unsigned = bookingService.processQRCheckin({
    body: { qr_data: "zenpass-checkin:ZP-REF:s-ref" },
    user: user("coach", "coach"),
    ip: "127.0.0.1",
    headers: {},
  });
  ok("zenpass-checkin → 400 QR_UNSIGNED_REJECTED", unsigned.status === 400 && unsigned.body.code === "QR_UNSIGNED_REJECTED", unsigned.body);

  const one = bookingService.processQRCheckin({
    body: { qr_data: cat.qrPayload(ending.body.token) },
    user: user("coach", "coach"),
    ip: "127.0.0.1",
    headers: {},
  });
  ok("一次性 JSON 簽到成功", one.status === 200 && one.body.status === "attended" && one.body.token_mode === "one_time", one.body);
  ok("成功後先標記已用", db.prepare("SELECT is_used FROM checkin_access_tokens WHERE token_hash=?").get(
    require("crypto").createHash("sha256").update(ending.body.token).digest("hex"),
  ).is_used === 1);
  const replay = bookingService.processQRCheckin({
    body: { qr_data: cat.qrPayload(ending.body.token) },
    user: user("coach", "coach"),
    ip: "127.0.0.1",
    headers: {},
  });
  ok("重用 → TOKEN_ALREADY_USED", replay.status === 403 && replay.body.code === "TOKEN_ALREADY_USED", replay.body);

  const cancelTok = cat.issue(db, "b-cancel", { ttlHours: 2 });
  const cancelTry = bookingService.processQRCheckin({
    body: { qr_data: cat.qrPayload(cancelTok.token) },
    user: user("coach", "coach"),
    ip: "",
    headers: {},
  });
  ok("未確認唔簽到", cancelTry.status === 400, cancelTry.body);
  ok("失敗唔消耗 token", db.prepare("SELECT is_used FROM checkin_access_tokens WHERE id=?").get(cancelTok.id).is_used === 0);

  const byRef = bookingService.processQRCheckin({
    body: { booking_reference: "ZP-REF" },
    user: user("coach", "coach"),
    ip: "",
    headers: {},
  });
  ok("預約編號仍可簽到", byRef.status === 200 && byRef.body.token_mode === "booking_reference", byRef.body);

  const code = bookingService.checkinCodeFor({ id: "b-code" });
  const byCode = bookingService.processQRCheckin({
    body: { code },
    user: user("coach", "coach"),
    ip: "",
    headers: {},
  });
  ok("4 位碼仍可簽到", byCode.status === 200 && byCode.body.booking_reference === "ZP-CODE" && byCode.body.token_mode === "checkin_code", byCode.body);

  console.log("\n🧪 7. 教練掃碼／verify-checkin");
  const app = express();
  app.use("/api", coachRouter);
  const server = app.listen(0);
  const port = server.address().port;
  const httpCall = async (url, body) => {
    const res = await fetch(`http://127.0.0.1:${port}${url}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  };
  const link = sign({ scheduleId: "s-coach", coachId: "coach", expiresAt: Math.floor(Date.now() / 1000) + 4 * 3600 });
  const staticRes = await httpCall("/api/coach/checkin", {
    token: link, qr: bookingQr.make("b-static"), action: "checkin",
  });
  ok("靜態 qr_secure 仍可簽到", staticRes.status === 200 && staticRes.data.token_mode === "static_qr", staticRes.data);
  ok("靜態 DB attended", db.prepare("SELECT status FROM bookings WHERE id='b-static'").get().status === "attended");

  const manual = await httpCall("/api/coach/checkin", {
    token: link, booking_id: "b-static", action: "checkin",
  });
  ok("名冊手動簽到仍 200", manual.status === 200 && manual.data.checkin_method === "coach_link", manual.data);

  const ot = cat.issue(db, "b-fam", { ttlHours: 2 });
  const linkFam = sign({ scheduleId: "s-fam", coachId: "coach", expiresAt: Math.floor(Date.now() / 1000) + 4 * 3600 });
  const otRes = await httpCall("/api/coach/checkin", {
    token: linkFam,
    qr: cat.qrPayload(ot.token),
    action: "checkin",
  });
  ok("教練掃一次性碼 token_mode=one_time", otRes.status === 200 && otRes.data.token_mode === "one_time", otRes.data);
  const otReplay = await httpCall("/api/coach/checkin", {
    token: linkFam, qr: cat.qrPayload(ot.token), action: "checkin",
  });
  ok("教練重用 → TOKEN_ALREADY_USED", otReplay.status === 400 && otReplay.data.code === "TOKEN_ALREADY_USED", otReplay.data);

  const linkOld = sign({ scheduleId: "s-old", coachId: "coach", expiresAt: Math.floor(Date.now() / 1000) + 8 * 3600 });
  const tooEarly = await httpCall("/api/coach/checkin", {
    token: linkOld, qr: cat.qrPayload(oldEarly.token), action: "checkin",
  });
  ok("教練掃窗前長效碼 → TOKEN_NOT_YET_VALID", tooEarly.data.code === "TOKEN_NOT_YET_VALID", tooEarly.data);

  const fresh = cat.issue(db, "b-soon", { ttlHours: 2 });
  const verified = call(verifyPost, {
    body: { access_token: fresh.token },
    user: user("coach", "coach"),
  });
  ok("verify-checkin 一次性成功且 token_mode", verified.statusCode === 200 && verified.body.token_mode === "one_time", verified.body);
  const verifiedReplay = call(verifyPost, {
    body: { access_token: fresh.token },
    user: user("coach", "coach"),
  });
  ok("verify 重用 → TOKEN_ALREADY_USED", verifiedReplay.statusCode === 403 && verifiedReplay.body.code === "TOKEN_ALREADY_USED", verifiedReplay.body);

  const infoEarly = call(handler(checkinRouter, "get", "/checkin/token-info"), { query: { t: oldEarly.token } });
  ok("token-info 窗前 not_yet_valid", infoEarly.statusCode === 200 && infoEarly.body.not_yet_valid === true && infoEarly.body.code === "TOKEN_NOT_YET_VALID", infoEarly.body);
  ok("token-info 帶 not_before", !!infoEarly.body.not_before);

  server.close();
  console.log(`\n${failed === 0 ? "✅" : "❌"} ${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

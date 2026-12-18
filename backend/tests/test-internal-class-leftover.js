#!/usr/bin/env node
/** 教練內部班：預設不上探索頁；只放出剩餘席位；之後自有學生會收窄平台席位。 */
process.env.JWT_SECRET = "x".repeat(64);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-internal-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };

const { getDb } = require("../src/services/database");
const jwt = require("jsonwebtoken");
const express = require("express");
const db = getDb();
const explore = require("../src/routes/public-explore");
explore.ensureExploreSchema(db);
require("../src/services/class-seats").ensureSeatSchema(db);

function addUser(id, name, phone, coach = 0) {
  db.prepare("INSERT INTO users (id,email,name,phone,role,is_coach,coach_verified) VALUES (?,?,?,?,?,?,?)")
    .run(id, id + "@t.hk", name, phone, coach ? "coach" : "user", coach, coach ? 1 : 0);
}
addUser("coachA", "蔡教練", "60005001", 1);
addUser("coachB", "黃教練", "60005002", 1);
addUser("stuP", "平台生", "60005003");
addUser("stuO", "自有生", "60005004");

const tokenA = jwt.sign({ id: "coachA", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const tokenB = jwt.sign({ id: "coachB", role: "coach", tv: 0 }, process.env.JWT_SECRET, { expiresIn: "1h" });
const app = express();
app.use(express.json());
app.use("/api/coach", require("../src/routes/coach-scheduling"));
app.use("/api/coach", require("../src/routes/coach"));
app.use("/api/coach", require("../src/routes/coach-internal"));

const fmt = (h) => new Date(Date.now() + h * 3600000).toISOString();
const listed = (sid) => explore.listExplore(db, { limit: 300 }).classes.find((c) => c.schedule_id === sid);

const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const post = (url, body, tk = tokenA) => fetch(base + url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));
  const patch = (url, body, tk = tokenA) => fetch(base + url, {
    method: "PATCH",
    headers: { "content-type": "application/json", authorization: "Bearer " + tk },
    body: JSON.stringify(body || {}),
  }).then(async (r) => ({ status: r.status, body: await r.json() }));

  console.log("🧪 1. 快速開班預設內部");
  const created = await post("/api/coach/schedules/create", {
    course_title: "辦公室肩頸內部班",
    target_audience_enum: "office_worker",
    target_audience_label: "上班族",
    venue_name: "灣仔體育館 活動室 9",
    district: "灣仔",
    start_time: fmt(48),
    end_time: fmt(49),
    capacity: 8,
    price_per_class_cents: 14000,
    total_sessions: 6,
    description: "肩頸放鬆六堂",
  });
  ok(created.status === 201 && created.body.visibility === "internal" && created.body.booking_open === 0, "快速開班回內部", created.body);
  const sid = created.body.schedule_id;
  ok(!listed(sid), "快速開班唔出現喺探索頁");
  ok(Number(db.prepare("SELECT total_sessions FROM classes WHERE id=?").get(created.body.class_id).total_sessions) === 6, "堂數係 6，唔係鎖死 4");

  console.log("🧪 2. 已公開班維持公開");
  const pubId = "cls-already-public";
  const pubSid = "sch-already-public";
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,price_hkd_cents,credits_cost,status,booking_open,venue_name,district,target_audience_enum,target_audience_label,is_demo,is_private)
    VALUES (?,?, '既有公開班','fitness',60,8,140,14000,14,'active',1,'灣仔體育館 活動室 8','灣仔','office_worker','上班族',0,0)`).run(pubId, "coachA");
  db.prepare(`INSERT INTO class_schedules (id,class_id,coach_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,district,platform_listing,own_reserved)
    VALUES (?,?,?,?,?,8,0,'available',1,'灣仔',0,0)`).run(pubSid, pubId, "coachA", fmt(60), fmt(61));
  const still = listed(pubSid);
  ok(still && still.capacity === 8 && still.remaining_seats === 8, "既有公開班仍然喺探索頁，名額未改", still && { capacity: still.capacity, remaining: still.remaining_seats });
  const keep = await post("/api/coach/schedules/" + pubSid + "/publish-leftover", {});
  ok(keep.status === 200 && keep.body.already_public === true, "公開班唔會被改成剩餘席位上架", keep.body);
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(pubId).booking_open) === 1, "公開班 booking_open 維持 1");
  ok(Number(db.prepare("SELECT platform_listing FROM class_schedules WHERE id=?").get(pubSid).platform_listing) === 0, "公開班未被標成 leftover");

  const added = await post("/api/coach/schedules/create", {
    course_title: "既有公開班",
    target_audience_enum: "office_worker",
    target_audience_label: "上班族",
    venue_name: "灣仔體育館 活動室 8",
    district: "灣仔",
    start_time: fmt(80),
    end_time: fmt(81),
    capacity: 8,
    price_per_class_cents: 14000,
  });
  ok(added.status === 201 && added.body.visibility === "public", "加堂去既有公開班維持公開", added.body);
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(pubId).booking_open) === 1, "加堂冇把公開班拉返內部");
  const addedRow = listed(added.body.schedule_id);
  ok(addedRow && addedRow.capacity === 8, "既有公開班新時段仍然以原名額公開", addedRow && addedRow.capacity);

  console.log("🧪 3. 堂數、簡介、每堂內容只限自己的班");
  const edited = await patch("/api/coach/classes/" + created.body.class_id + "/course", { total_sessions: 9, description: "改成九堂，肩頸同呼吸" });
  ok(edited.status === 200 && edited.body.total_sessions === 9 && edited.body.description === "改成九堂，肩頸同呼吸", "教練可改堂數同簡介", edited.body);
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(created.body.class_id).booking_open) === 0, "改內容冇把班變成公開");
  const badCount = await patch("/api/coach/classes/" + created.body.class_id + "/course", { total_sessions: 4.5 });
  ok(badCount.status === 400, "堂數要係整數");
  const otherEdit = await patch("/api/coach/classes/" + created.body.class_id + "/course", { total_sessions: 2 }, tokenB);
  ok(otherEdit.status === 403, "其他教練唔可以改", otherEdit.body);
  const content = await patch("/api/coach/schedules/" + sid + "/content", { session_content: "第一堂：肩胛放鬆" });
  ok(content.status === 200 && content.body.session_content === "第一堂：肩胛放鬆", "可改本堂內容", content.body);
  const otherContent = await patch("/api/coach/schedules/" + sid + "/content", { session_content: "偷改" }, tokenB);
  ok(otherContent.status === 403, "其他教練唔可以改課堂內容");

  console.log("🧪 4. 只放出剩餘席位");
  const held = await post("/api/coach/schedules/" + sid + "/own-seats", { own_reserved: 5 });
  ok(held.status === 200 && held.body.own_seats === 5 && held.body.remaining_seats === 3 && held.body.can_publish_leftover === 1, "佔 5 位，剩 3", held.body);
  ok(!listed(sid), "未撳放出之前仍然內部");
  const pub = await post("/api/coach/schedules/" + sid + "/publish-leftover", {});
  ok(pub.status === 200 && pub.body.released_seats === 3 && pub.body.platform_listing === 1, "放出 3 個剩餘席位", pub.body);
  ok(Number(db.prepare("SELECT booking_open FROM classes WHERE id=?").get(created.body.class_id).booking_open) === 0, "課程本身維持內部");
  const card = listed(sid);
  ok(card && card.capacity === 3 && card.enrolled_count === 0 && card.remaining_seats === 3, "探索頁只見到剩餘 3 位，唔係成個名額 8", card && { capacity: card.capacity, enrolled: card.enrolled_count, remaining: card.remaining_seats });

  console.log("🧪 5. 自有學生之後加入會收窄已放出席位");
  const narrower = await post("/api/coach/schedules/" + sid + "/own-seats", { own_reserved: 6 });
  ok(narrower.status === 200 && narrower.body.remaining_seats === 2, "佔位加到 6，平台剩 2", narrower.body);
  const card2 = listed(sid);
  ok(card2 && card2.capacity === 2 && card2.remaining_seats === 2, "探索頁剩餘席位收窄到 2", card2 && { capacity: card2.capacity, remaining: card2.remaining_seats });

  db.prepare(`INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,payment_type,payment_status,status,amount,group_size,created_at)
    VALUES ('bk-plat','ZP-PLAT','stuP',?,?,'single','paid','confirmed',140,1,datetime('now'))`).run(sid, created.body.class_id);
  const { incrementEnrolledCount } = require("../src/services/booking-service");
  ok(incrementEnrolledCount(db, sid, 1).changes === 1, "平台可以訂剩餘席位其中 1 個");
  const card3 = listed(sid);
  ok(card3 && card3.capacity === 2 && card3.enrolled_count === 1 && card3.remaining_seats === 1, "平台已訂 1，剩餘 1", card3 && { capacity: card3.capacity, enrolled: card3.enrolled_count, remaining: card3.remaining_seats });
  ok(incrementEnrolledCount(db, sid, 2).changes === 0, "唔可以訂超過剩餘席位");
  ok(Number(db.prepare("SELECT enrolled_count FROM class_schedules WHERE id=?").get(sid).enrolled_count) === 1, "超額訂位冇寫入");

  require("../src/services/coach-affiliate").ensureSchema(db);
  db.prepare("INSERT INTO student_coach_affiliations (student_user_id, origin_coach_id) VALUES ('stuO','coachA')").run();
  db.prepare(`INSERT INTO bookings (id,booking_reference,user_id,schedule_id,class_id,payment_type,payment_status,status,amount,group_size,created_at)
    VALUES ('bk-own','ZP-OWN','stuO',?,?,'single','paid','confirmed',140,1,datetime('now'))`).run(sid, created.body.class_id);
  ok(incrementEnrolledCount(db, sid, 1).changes === 1, "自有學生名冊佔多 1 個位");
  ok(!listed(sid), "剩餘席位用完後，預設探索頁唔再賣呢堂");
  const card4 = explore.listExplore(db, { limit: 300, include_full: "1" }).classes.find((c) => c.schedule_id === sid);
  ok(card4 && card4.remaining_seats === 0 && card4.capacity === 1 && card4.enrolled_count === 1, "自有學生加入後平台剩餘變 0", card4 && { capacity: card4.capacity, enrolled: card4.enrolled_count, remaining: card4.remaining_seats });
  const clash = await post("/api/coach/schedules/" + sid + "/own-seats", { own_reserved: 8 });
  ok(clash.status === 409 && clash.body.code === "SEATS_TAKEN", "唔可以令自有佔位同平台學生撞位", clash.body);

  console.log("🧪 6. 滿額唔放出，保持內部");
  const full = await post("/api/coach/schedules/create", {
    course_title: "已滿內部班",
    target_audience_enum: "general_fitness",
    target_audience_label: "大眾",
    venue_name: "灣仔體育館 活動室 7",
    district: "灣仔",
    start_time: fmt(90),
    end_time: fmt(91),
    capacity: 4,
    price_per_class_cents: 12000,
    total_sessions: 3,
  });
  ok(full.status === 201, "建立已滿測試班", full.body);
  const fill = await post("/api/coach/schedules/" + full.body.schedule_id + "/own-seats", { own_reserved: 4 });
  ok(fill.status === 200 && fill.body.remaining_seats === 0 && fill.body.can_publish_leftover === 0, "滿額唔顯示可放出", fill.body);
  const denied = await post("/api/coach/schedules/" + full.body.schedule_id + "/publish-leftover", {});
  ok(denied.status === 409 && denied.body.code === "FULL", "滿額拒絕放出", denied.body);
  ok(!listed(full.body.schedule_id), "滿額班維持唔喺探索頁");
  ok(Number(db.prepare("SELECT booking_open, platform_listing FROM class_schedules WHERE id=?").get(full.body.schedule_id).booking_open) === 0, "滿額班 booking_open 維持 0");

  console.log("🧪 7. 後台開班同快速開班一樣內部，而且只放出其中一堂");
  const bulk = await post("/api/coach/classes", {
    title: "控制台內部班",
    category: "身心伸展",
    duration: 60,
    max_participants: 10,
    price_hkd: 150,
    total_sessions: 8,
    description: "八堂伸展",
    venue: { name: "葵青體育館", address: "葵青" },
    schedules: [
      { start_time: fmt(100), end_time: fmt(101) },
      { start_time: fmt(110), end_time: fmt(111) },
    ],
  });
  ok(bulk.status === 201 && bulk.body.data && bulk.body.data.booking_open === 0 && bulk.body.data.visibility === "internal", "控制台開班內部", bulk.body);
  const sessions = db.prepare("SELECT id, booking_open FROM class_schedules WHERE class_id=? ORDER BY start_time").all(bulk.body.data.id);
  ok(sessions.length === 2 && sessions.every((s) => Number(s.booking_open) === 0), "兩堂都未公開", sessions);
  ok(!listed(sessions[0].id) && !listed(sessions[1].id), "兩堂都唔喺探索頁");
  const one = await post("/api/coach/schedules/" + sessions[0].id + "/publish-leftover", {});
  ok(one.status === 200 && one.body.released_seats === 10, "只放出第一堂全部剩餘席位", one.body);
  ok(!!listed(sessions[0].id) && !listed(sessions[1].id), "第二堂仍然內部");
  const seatApi = await fetch(base + "/api/coach/classes/" + bulk.body.data.id + "/sessions", { headers: { authorization: "Bearer " + tokenA } }).then((r) => r.json());
  const first = (seatApi.sessions || []).find((s) => s.id === sessions[0].id);
  const second = (seatApi.sessions || []).find((s) => s.id === sessions[1].id);
  ok(first && first.capacity === 10 && first.remaining_seats === 10 && first.platform_listing === 1 && first.can_publish_leftover === 0, "已放出嘅堂回報席位", first);
  ok(second && second.can_publish_leftover === 1 && second.platform_listing === 0, "未滿嘅內部堂可以放出", second);

  const seatsSrc = fs.readFileSync(path.join(__dirname, "../src/services/class-seats.js"), "utf8");
  ok(!/maybeIssueGraduation|min_attendance_rate|certificate-service/.test(seatsSrc), "席位邏輯冇用出席率或證書");

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

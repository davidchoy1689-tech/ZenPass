#!/usr/bin/env node
/** include_full — 公開探索回傳滿額班次、排序、地圖 pins */
process.env.JWT_SECRET = "include-full-secret-".repeat(3);
const os = require("os");
const path = require("path");
const fs = require("fs");
process.env.DB_PATH = path.join(os.tmpdir(), "zenpass-include-full-" + Date.now() + ".db");
delete process.env.NODE_ENV;
require("../src/config/init-db")();
require("../src/config/update-db")();

let pass = 0, bad = 0;
const ok = (c, m, x) => { c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))); };
const throwsCode = (fn, code) => {
  try { fn(); return null; }
  catch (e) { return e && e.code === code ? e : e; }
};

const { getDb } = require("../src/services/database");
const explore = require("../src/routes/public-explore");
const map = require("../src/routes/explore-map");
const merchant = require("../src/routes/merchant");
const db = getDb();
merchant.ensureSchema(db);
map.ensureSchema(db);
explore.ensureExploreSchema(db);

function addUser(id, name, phone, role) {
  db.prepare("INSERT INTO users (id,email,name,phone,role) VALUES (?,?,?,?,?)").run(id, id + "@t.hk", name, phone, role || "coach");
}
addUser("coach-if", "測試教練", "60009001", "coach");

function at(hours) {
  return new Date(Date.now() + hours * 3600000).toISOString().slice(0, 19).replace("T", " ");
}
function addClass(id, title, opts) {
  const o = opts || {};
  const aud = o.aud || "elderly";
  const district = o.district || "葵青";
  const open = o.open == null ? 1 : o.open;
  const ref = o.ref == null ? null : o.ref;
  const demo = o.demo ? 1 : 0;
  const priv = o.priv ? 1 : 0;
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,price_hkd,max_participants,status,target_audience_enum,target_audience_label,district,booking_open,venue_name,class_reference,is_demo,is_private)
              VALUES (?,?,?,?,60,140,8,'active',?,?,?,?,?,?,?,?)`)
    .run(id, "coach-if", title, "stretch", aud, aud === "elderly" ? "熟齡防跌" : "上班族痛症", district, open, district + "館", ref, demo, priv);
}
function addSched(id, classId, start, end, enrolled, opts) {
  const o = opts || {};
  const open = o.open == null ? 1 : o.open;
  const status = o.status || "available";
  const district = o.district || "葵青";
  const cap = o.cap == null ? 8 : o.cap;
  db.prepare(`INSERT INTO class_schedules (id,class_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,district)
              VALUES (?,?,?,?,?,?,?,?,?)`)
    .run(id, classId, start, end, cap, enrolled, status, open, district);
}

const tOpen = at(30), eOpen = at(31);
const tFull = at(32), eFull = at(33);
const tOver = at(34), eOver = at(35);
addClass("c-open", "有位防跌班");
addSched("sch-open", "c-open", tOpen, eOpen, 1);
addClass("c-full", "已滿防跌班");
addSched("sch-full", "c-full", tFull, eFull, 8);
addClass("c-over", "超額防跌班");
addSched("sch-over", "c-over", tOver, eOver, 10);

addClass("c-closed", "未開放班", { open: 0 });
addSched("sch-closed", "c-closed", at(40), at(41), 0, { open: 0 });
addClass("c-soon", "兩小時內班");
addSched("sch-soon", "c-soon", at(1), at(2), 0);
addClass("c-soon-full", "兩小時內已滿班");
addSched("sch-soon-full", "c-soon-full", at(1.5), at(2.5), 8);
addClass("c-ptest", "PRODTEST 班", { ref: null });
addSched("prodtest-sch-if", "c-ptest", at(36), at(37), 0);
addClass("c-vtest", "驗證測試班", { ref: "VERIFIED_TEST_INCLUDE" });
addSched("sch-vtest", "c-vtest", at(36), at(37), 0);
addClass("c-demo", "示範班", { demo: 1 });
addSched("sch-demo", "c-demo", at(36), at(37), 0);
addClass("demo-hidden", "示範 id 班");
addSched("sch-demo-id", "demo-hidden", at(36), at(37), 8);
addClass("c-cancel", "已取消班");
addSched("sch-cancel", "c-cancel", at(36), at(37), 0, { status: "cancelled" });
addClass("c-priv", "私人班", { priv: 1 });
addSched("sch-priv", "c-priv", at(36), at(37), 0);

const SORT_D = "排序區";
const tie = at(60);
const sortRows = [
  ["sch-full-1", "c-full-1", "滿早", 28, 8],
  ["sch-open-2", "c-open-2", "有中", 30, 1],
  ["sch-open-1", "c-open-1", "有早", 40, 2],
  ["sch-open-3", "c-open-3", "有遲", 44, 0],
  ["sch-full-2", "c-full-2", "滿遲", 50, 8],
  ["sch-tie-a", "c-tie-a", "同時 A", null, 1],
  ["sch-tie-b", "c-tie-b", "同時 B", null, 0],
  ["sch-tie-f", "c-tie-f", "同時滿", null, 8],
];
for (const [sid, cid, title, hours, enrolled] of sortRows) {
  addClass(cid, title, { aud: "general_fitness", district: SORT_D });
  const start = hours == null ? tie : at(hours);
  addSched(sid, cid, start, at((hours == null ? 60 : hours) + 1), enrolled, { district: SORT_D });
}

const LEGACY = ["schedule_id", "class_id", "course_title", "target_audience_enum", "target_audience_label", "district", "venue_name", "studio_name", "is_studio", "studio_facilities", "start_time", "end_time", "coach_name", "price_cents", "capacity", "enrolled_count", "remaining_seats", "sport_slug", "is_demo", "image_url", "can_use_pass"];
const pick = (row) => {
  const o = {};
  LEGACY.forEach((k) => { o[k] = row[k]; });
  return o;
};
const ids = (res) => res.classes.map((c) => c.schedule_id);
const qBase = { audience: "elderly", district: "kts", limit: 300 };

console.log("🧪 1. 預設排除滿額，欄位與 counts");
const def = explore.listExplore(db, qBase);
ok(def.classes.length === 1 && def.classes[0].schedule_id === "sch-open", "預設只回有位", ids(def));
ok(!def.classes.some((c) => c.is_full || c.cta !== "book" || c.waitlist_url), "預設班次 is_full=false、cta=book、無 waitlist_url");
ok(def.filters.include_full === false && def.filters.sort === "time_asc" && def.filters.audience === "elderly" && def.filters.district === "葵青", "filters 預設", def.filters);
ok(def.counts.total === 1 && def.counts.available === 1 && def.counts.full === 0, "預設 counts 不含滿額", def.counts);
ok(def.classes[0].seats_left === def.classes[0].remaining_seats && def.classes[0].remaining_seats === 7, "有位 seats_left = remaining_seats");

const off = explore.listExplore(db, Object.assign({}, qBase, { include_full: "0" }));
const offFalse = explore.listExplore(db, Object.assign({}, qBase, { include_full: "false" }));
ok(JSON.stringify(ids(off)) === JSON.stringify(ids(def)) && JSON.stringify(ids(offFalse)) === JSON.stringify(ids(def)), "include_full=0/false 與省略相同");

console.log("🧪 2. include_full=1 包含滿額");
const inc = explore.listExplore(db, Object.assign({}, qBase, { include_full: "1" }));
ok(ids(inc).slice().sort().join() === ["sch-full", "sch-open", "sch-over"].sort().join(), "include_full=1 包含滿額與超額", ids(inc));
const full = inc.classes.find((c) => c.schedule_id === "sch-full");
ok(full && full.is_full === true && full.cta === "waitlist" && full.remaining_seats === 0 && full.seats_left === 0, "滿額 is_full/cta/seats", full);
ok(full && full.waitlist_url === "detail.html?id=c-full&sid=sch-full&waitlist=1", "waitlist_url 帶 sid", full && full.waitlist_url);
ok(full && full.enrolled_count === 8 && full.capacity === 8, "滿額沿用 COALESCE 人數");
const over = inc.classes.find((c) => c.schedule_id === "sch-over");
ok(over && over.is_full === true && over.remaining_seats === -2 && over.seats_left === 0 && over.cta === "waitlist", "超額 seats_left 封底 0，remaining 維持原值", over && { remaining_seats: over.remaining_seats, seats_left: over.seats_left });
const openBoth = def.classes[0];
const openInc = inc.classes.find((c) => c.schedule_id === "sch-open");
ok(JSON.stringify(pick(openBoth)) === JSON.stringify(pick(openInc)), "有位班既有欄位不因 include_full 改變");
ok(!("waitlist_url" in openInc), "有位班沒有 waitlist_url");
const onlyFull = ids(inc).filter((id) => ids(def).indexOf(id) < 0);
ok(onlyFull.length === 2 && onlyFull.every((id) => inc.classes.find((c) => c.schedule_id === id).is_full), "0 與 1 的差集只係滿額", onlyFull);
ok(ids(def).every((id) => ids(inc).indexOf(id) >= 0), "include_full=0 是 1 的子集");
ok(inc.counts.total === 3 && inc.counts.available === 1 && inc.counts.full === 2, "counts 計入滿額", inc.counts);
ok(inc.filters.include_full === true && inc.filters.sort === "time_asc", "filters 回傳 include_full 與 sort", inc.filters);
const asTrue = explore.listExplore(db, Object.assign({}, qBase, { include_full: "TRUE", sort: " time_asc " }));
ok(asTrue.filters.include_full === true && asTrue.filters.sort === "time_asc" && ids(asTrue).join() === ids(inc).join(), "true（大小寫）與 sort 空白等同");
const limited = explore.listExplore(db, Object.assign({}, qBase, { include_full: 1, limit: 1, sort: "time_asc" }));
ok(limited.classes.length === 1 && limited.counts.total === 3 && limited.counts.full === 2 && limited.counts.available === 1, "counts 係 limit 之前的符合條件數", limited.counts);

console.log("🧪 3. 排序（時間交錯 + schedule id）");
const sortQ = { district: SORT_D, include_full: "1", limit: 50 };
const asc = ids(explore.listExplore(db, Object.assign({}, sortQ, { sort: "time_asc" })));
const desc = ids(explore.listExplore(db, Object.assign({}, sortQ, { sort: "time_desc" })));
const availFirst = ids(explore.listExplore(db, Object.assign({}, sortQ, { sort: "available_first" })));
ok(asc.join() === ["sch-full-1", "sch-open-2", "sch-open-1", "sch-open-3", "sch-full-2", "sch-tie-a", "sch-tie-b", "sch-tie-f"].join(), "time_asc", asc);
ok(desc.join() === ["sch-tie-a", "sch-tie-b", "sch-tie-f", "sch-full-2", "sch-open-3", "sch-open-1", "sch-open-2", "sch-full-1"].join(), "time_desc", desc);
ok(availFirst.join() === ["sch-open-2", "sch-open-1", "sch-open-3", "sch-tie-a", "sch-tie-b", "sch-full-1", "sch-full-2", "sch-tie-f"].join(), "available_first", availFirst);
const ascTie = asc.filter((id) => id.indexOf("sch-tie-") === 0);
ok(ascTie.join() === "sch-tie-a,sch-tie-b,sch-tie-f", "同時段以 schedule id 升冪", ascTie);

console.log("🧪 4. include_full=1 仍排除原有條件");
const allInc = explore.listExplore(db, { include_full: "1", limit: 300 });
const banned = ["sch-closed", "sch-soon", "sch-soon-full", "prodtest-sch-if", "sch-vtest", "sch-demo", "sch-demo-id", "sch-cancel", "sch-priv"];
ok(banned.every((id) => !allInc.classes.some((c) => c.schedule_id === id)), "prodtest／VERIFIED_TEST／示範／未開放／2 小時內／取消／私人仍排除", allInc.classes.map((c) => c.schedule_id).filter((id) => banned.indexOf(id) >= 0));

console.log("🧪 5. 釋出名額後不再滿額");
db.prepare("UPDATE class_schedules SET enrolled_count=7 WHERE id='sch-full'").run();
const released = explore.listExplore(db, Object.assign({}, qBase, { include_full: "1" }));
const releasedRow = released.classes.find((c) => c.schedule_id === "sch-full");
ok(releasedRow && releasedRow.is_full === false && releasedRow.cta === "book" && releasedRow.seats_left === 1 && !releasedRow.waitlist_url, "人數低於容量後 is_full=false", releasedRow && { is_full: releasedRow.is_full, seats_left: releasedRow.seats_left, cta: releasedRow.cta });
ok(explore.listExplore(db, qBase).classes.some((c) => c.schedule_id === "sch-full"), "預設列表重新出現");
db.prepare("UPDATE class_schedules SET enrolled_count=8 WHERE id='sch-full'").run();

console.log("🧪 6. 地圖 pins");
db.prepare(`INSERT INTO merchant_studios (id,owner_user_id,studio_name,district,address,contact_phone,latitude,longitude,mtr_station,status)
            VALUES ('std-if','coach-if','IF Studio','灣仔','地址','60009001',22.28235,114.1722,'灣仔站','active')`).run();
db.prepare(`INSERT INTO merchant_studios (id,owner_user_id,studio_name,district,address,contact_phone,latitude,longitude,mtr_station,status)
            VALUES ('std-if-full','coach-if','IF Full Studio','灣仔','地址','60009001',22.2800,114.1740,'灣仔站','active')`).run();
function addMapClass(id, title, studio, hours, enrolled, extra) {
  const x = extra || {};
  const start = at(hours), end = at(hours + 1);
  db.prepare(`INSERT INTO classes (id,coach_id,title,category,duration,max_participants,price_hkd,price_hkd_cents,status,booking_open,venue_name,district,target_audience_enum,target_audience_label,is_demo,class_reference,latitude,longitude)
              VALUES (?,?,?,'fitness',60,8,180,18000,'active',?,?,?,'office_worker','上班族痛症',?,?,?,?)`)
    .run(id, "coach-if", title, x.open == null ? 1 : x.open, title, "灣仔", x.demo ? 1 : 0, x.ref || null, 22.28235, 114.1722);
  db.prepare(`INSERT INTO class_schedules (id,class_id,coach_id,start_time,end_time,max_participants,enrolled_count,status,booking_open,district,studio_id,is_flash_sale_enabled,flash_price_cents)
              VALUES (?,?,?,?,?,8,?,'available',?,?,?,1,12800)`)
    .run("sch-" + id, id, "coach-if", start, end, enrolled, x.open == null ? 1 : x.open, "灣仔", studio);
}
addMapClass("c-map-open", "地圖有位", "std-if", 5, 1);
addMapClass("c-map-full", "地圖已滿", "std-if", 8, 8);
addMapClass("c-map-only", "只得滿額", "std-if-full", 6, 8);
addMapClass("c-map-test", "地圖測試", "std-if", 5, 8, { ref: "VERIFIED_TEST_MAP" });
db.prepare("UPDATE class_schedules SET id='prodtest-sch-map' WHERE id='sch-c-map-test'").run();
addMapClass("demo-map-if", "地圖示範", "std-if", 5, 0, { demo: 1 });
addMapClass("c-map-closed", "地圖未開放", "std-if", 5, 0, { open: 0 });

const pinQ = { lat: 22.2783, lng: 114.1722, radius_km: 8 };
const pins0 = map.getMapPins(db, pinQ);
const pinIds = (r) => r.studios_with_classes.flatMap((s) => s.classes.map((c) => c.schedule_id));
ok(!pinIds(pins0).includes("sch-c-map-full") && !pinIds(pins0).includes("sch-c-map-only"), "地圖預設不含滿額", pinIds(pins0));
ok(pinIds(pins0).includes("sch-c-map-open"), "地圖預設仍有有位班");
ok(!pinIds(pins0).some((id) => id.includes("prodtest") || id.includes("demo-map")), "地圖預設仍排除 prodtest／示範", pinIds(pins0));
const openPin = pins0.studios_with_classes.find((s) => s.studio_id === "std-if");
ok(openPin && openPin.classes.length === 1 && openPin.classes[0].class_id === "c-map-open" && openPin.classes[0].is_full === false && openPin.classes[0].cta === "book" && !openPin.classes[0].waitlist_url, "預設 pin 有 class_id 且未滿", openPin && openPin.classes[0]);
ok(openPin && openPin.available_count === 1 && openPin.full_count === 0 && openPin.active_classes_count === 1, "預設 pin 計數", openPin && { available_count: openPin.available_count, full_count: openPin.full_count, active_classes_count: openPin.active_classes_count });
ok(!pins0.studios_with_classes.some((s) => s.studio_id === "std-if-full"), "只得滿額的場地預設不出現");
const pinsZero = map.getMapPins(db, Object.assign({ include_full: "0" }, pinQ));
ok(pinIds(pinsZero).join() === pinIds(pins0).join(), "include_full=0 與省略的班次相同");
const pins1 = map.getMapPins(db, Object.assign({ include_full: "1" }, pinQ));
const both = pins1.studios_with_classes.find((s) => s.studio_id === "std-if");
const fullCls = both && both.classes.find((c) => c.schedule_id === "sch-c-map-full");
ok(fullCls && fullCls.class_id === "c-map-full" && fullCls.is_full === true && fullCls.cta === "waitlist" && fullCls.waitlist_url === "detail.html?id=c-map-full&sid=sch-c-map-full&waitlist=1", "include_full=1 滿額班帶 class_id／cta／waitlist_url", fullCls);
ok(both && both.available_count === 1 && both.full_count === 1, "同一 pin 分開計有位與已滿", both && { available_count: both.available_count, full_count: both.full_count });
const only = pins1.studios_with_classes.find((s) => s.studio_id === "std-if-full");
ok(only && only.available_count === 0 && only.full_count === 1 && only.classes[0].class_id === "c-map-only", "只得滿額的場地在 include_full=1 出現");
ok(!pinIds(pins1).some((id) => id.includes("prodtest") || id.includes("demo-map") || id === "sch-c-map-closed"), "地圖 include_full=1 仍排除測試／示範／未開放", pinIds(pins1));
const mapBad = throwsCode(() => map.getMapPins(db, { include_full: "yes", lat: 22.28, lng: 114.17 }), "INVALID_INCLUDE_FULL");
ok(mapBad && mapBad.code === "INVALID_INCLUDE_FULL", "地圖無效 include_full", mapBad && mapBad.code);
const expBad = throwsCode(() => explore.listExplore(db, { include_full: "yes" }), "INVALID_INCLUDE_FULL");
const sortBad = throwsCode(() => explore.listExplore(db, { sort: "foo" }), "INVALID_SORT");
ok(expBad && expBad.code === "INVALID_INCLUDE_FULL" && sortBad && sortBad.code === "INVALID_SORT", "listExplore 無效參數", [expBad && expBad.code, sortBad && sortBad.code]);

console.log("🧪 7. 前端接線");
const indexHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/index.html"), "utf8");
const exploreHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/explore.html"), "utf8");
const mapHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/explore-map.html"), "utf8");
const detailHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/detail.html"), "utf8");
ok(indexHtml.includes("/api/public/explore/classes?limit=300&include_full=1&sort=available_first"), "首頁全部課程傳 include_full 與 available_first");
const heroFetch = indexHtml.match(/fetch\("(\/api\/public\/explore\/classes\?limit=6[^"]*)"/);
ok(heroFetch && heroFetch[1] === "/api/public/explore/classes?limit=6", "下一個開班維持 limit=6 且不傳 include_full", heroFetch && heroFetch[1]);
ok(exploreHtml.includes("limit=16&include_full=1&sort=available_first") && exploreHtml.includes("個開課時段有位 · ") && exploreHtml.includes("個時段已滿"), "探索頁 limit 16、計數文案、include_full");
ok(/private-slots/.test(exploreHtml) && /data-private-book/.test(exploreHtml), "私人時段模式維持");
ok(mapHtml.includes("include_full=1") && mapHtml.includes("已滿・加入候補") && mapHtml.includes("用 Credits 預約"), "地圖傳 include_full，滿額與有位 CTA 並存");
ok(/class="full-cta"/.test(mapHtml) && !/full-cta[^>]*data-book/.test(mapHtml), "滿額卡唔用 data-book");
const auto = detailHtml.slice(detailHtml.indexOf("function autoWaitlist"));
ok(/get\("sid"\)/.test(auto) && /String\(x\.id\) === String\(sidQ\)/.test(auto), "detail 有 sid 時優先該時段");

console.log("🧪 8. HTTP 400");
const express = require("express");
const app = express();
app.use("/api/public/explore", map);
app.use("/api/public/explore", explore);
const server = app.listen(0, async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const call = async (p) => {
    const r = await fetch(base + p);
    return { status: r.status, body: await r.json() };
  };
  const badInc = await call("/api/public/explore/classes?include_full=yes");
  ok(badInc.status === 400 && badInc.body.success === false && badInc.body.code === "INVALID_INCLUDE_FULL", "include_full=yes → 400", badInc);
  const badSort = await call("/api/public/explore/classes?sort=foo");
  ok(badSort.status === 400 && badSort.body.code === "INVALID_SORT", "sort=foo → 400", badSort);
  const bothBad = await call("/api/public/explore/classes?include_full=2&sort=foo");
  ok(bothBad.status === 400 && bothBad.body.code === "INVALID_INCLUDE_FULL", "兩個都錯先回 include_full", bothBad.body);
  const okTrue = await call("/api/public/explore/classes?audience=elderly&district=kts&include_full=true&limit=50");
  ok(okTrue.status === 200 && okTrue.body.filters.include_full === true && okTrue.body.classes.some((c) => c.schedule_id === "sch-full" && c.is_full === true), "HTTP include_full=true 包含滿額");
  const okDef = await call("/api/public/explore/classes?audience=elderly&district=kts&limit=50");
  ok(okDef.status === 200 && okDef.body.filters.include_full === false && !okDef.body.classes.some((c) => c.is_full), "HTTP 省略 include_full 不含滿額", okDef.body.classes.map((c) => c.schedule_id));
  const badMap = await call("/api/public/explore/map-pins?include_full=yes&lat=22.28&lng=114.17");
  ok(badMap.status === 400 && badMap.body.code === "INVALID_INCLUDE_FULL", "地圖 include_full=yes → 400", badMap);
  const mapHttp = await call("/api/public/explore/map-pins?include_full=1&lat=22.2783&lng=114.1722&radius_km=8");
  const mapIds = ((mapHttp.body && mapHttp.body.studios_with_classes) || []).flatMap((s) => s.classes.map((c) => c.schedule_id));
  ok(mapHttp.status === 200 && mapIds.includes("sch-c-map-full") && mapIds.includes("sch-c-map-open"), "HTTP 地圖 include_full=1 包含滿額", mapIds);
  const mapDef = await call("/api/public/explore/map-pins?lat=22.2783&lng=114.1722&radius_km=8");
  const mapDefIds = ((mapDef.body && mapDef.body.studios_with_classes) || []).flatMap((s) => s.classes.map((c) => c.schedule_id));
  ok(mapDef.status === 200 && !mapDefIds.includes("sch-c-map-full") && mapDefIds.includes("sch-c-map-open"), "HTTP 地圖預設不含滿額", mapDefIds);

  console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed`);
  server.close(() => process.exit(bad === 0 ? 0 : 1));
});

#!/usr/bin/env node
/** test-reviews-p0.js — 評價 P0：單一來源 / 10 則門檻 / 7 日可見 / 待評價入口 */
const fs = require("fs");
const path = require("path");
let pass = 0, bad = 0;
const ok = (c, m) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m)));
const root = path.join(__dirname, "..");
const web = path.join(root, "..", "frontend-v2");
const coach = fs.readFileSync(path.join(root, "src/routes/coach.js"), "utf8");
const profileSvc = fs.readFileSync(path.join(root, "src/services/coach-profile.js"), "utf8");
const ratings = fs.readFileSync(path.join(root, "src/routes/ratings.js"), "utf8");
const pub = fs.readFileSync(path.join(web, "coach-public.html"), "utf8");
const my = fs.readFileSync(path.join(web, "my-bookings.html"), "utf8");
const hub = fs.readFileSync(path.join(web, "coach-hub.html"), "utf8");
const dash = fs.readFileSync(path.join(web, "coach-dashboard.html"), "utf8");

console.log("🧪 P0-1 單一來源");
ok(coach.includes("FROM mutual_reviews cr") && coach.includes("cr.target_type = 'coach'"), "列表讀 mutual_reviews");
ok(!/FROM coach_ratings/.test(coach), "列表唔再讀 coach_ratings");
ok(profileSvc.includes("FROM mutual_reviews") && !/FROM coach_ratings/.test(profileSvc), "公開專頁讀 mutual_reviews");
ok(ratings.includes("RATING_LEGACY_READONLY") && ratings.includes("410"), "舊 /ratings 停寫（410）");

console.log("\n🧪 P0-2 10 則門檻");
ok(coach.includes(">= 10 THEN COALESCE(cr.avg_rating, 0) ELSE 0"), "列表 <10 回 0");
ok(coach.includes("public_visible: publicVisible") && coach.includes("score: publicVisible ? agg.student.raw_avg : null"), "dashboard API <10 不給分數");
ok(pub.includes("ratingVisible = Number(t.rating.count || 0) >= 10"), "公開專頁 <10 不顯示數字");
ok(pub.includes("新教練 · 暫未有足夠評價"), "公開專頁新教練文案");
ok(hub.includes("Number(rating.count || 0) >= 10"), "教練首頁同一門檻");
ok(dash.includes("Number(rating.count || 0) >= 10"), "課堂管理同一門檻");

console.log("\n🧪 P0-4 7 日可見／匿名");
ok(profileSvc.includes("datetime(COALESCE(r.visible_at, r.created_at)) <= datetime('now')"), "公開留言只出 visible_at 已到");
ok(profileSvc.includes('user_label: "匿名學員"'), "公開評價匿名");
ok(profileSvc.includes("public_visible: Number(rateRow.n || 0) >= 10"), "profile 帶 public_visible");

console.log("\n🧪 P0-3 待評價入口");
ok(my.includes('value="pending_review"'), "篩選有「待評價」");
ok(my.includes('f === "pending_review" ? (b.status === "attended" && !Number(b.reviewed_student))'), "篩選只計 attended 未評");
ok(my.includes('id="reviewNudge"') && my.includes("goPendingReview"), "有待評價 banner＋去評價");
ok(my.includes("pendingReview ? \" (\" + pendingReview + \")\" : \"\""), "選項顯示待評數");

console.log(`\n${bad === 0 ? "✅" : "❌"} 評價 P0：${pass} 通過，${bad} 失敗`);
process.exit(bad ? 1 : 0);

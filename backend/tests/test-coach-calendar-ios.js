#!/usr/bin/env node
/**
 * test-coach-calendar-ios.js — 教練排班日曆（iOS Calendar 風格 v3）回歸測試
 *
 * 背景：2026-11-29 把教練排班改為 iOS 日曆式（月／週／日 + 時間格 + 左右滑動）。
 * 曾經中招：root 用 data-view 做「當前檢視」屬性，而檢視切換按鈕又用 data-view="month"，
 *           `closest("[data-view]")` 會撞到 root → 所有點擊（上／下月、今日、課堂卡）都變成「切換檢視」，
 *           完全撳唔到上一頁／下一頁。所以以下用測試鎖死屬性命名。
 */
const fs = require("fs");
const path = require("path");

let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

const root = path.join(__dirname, "../../frontend-v2");
const cal = fs.readFileSync(path.join(root, "assets/coach-calendar.js"), "utf8");
const css = fs.readFileSync(path.join(root, "assets/coach-calendar.css"), "utf8");
const dash = fs.readFileSync(path.join(root, "coach-dashboard.html"), "utf8");
const nav = fs.readFileSync(path.join(root, "assets/nav.js"), "utf8");
const backendCoach = fs.readFileSync(path.join(__dirname, "../src/routes/coach.js"), "utf8");
const sched = fs.readFileSync(path.join(root, "coach-schedule.html"), "utf8");
const hub = fs.readFileSync(path.join(root, "coach-hub.html"), "utf8");
const earn = fs.readFileSync(path.join(root, "coach-earnings.html"), "utf8");

console.log("\n🧪 1. 三種檢視（月／週／日）");
ok(/data-cal-view="month"/.test(cal), "有「月」檢視按鈕");
ok(/data-cal-view="week"/.test(cal), "有「週」檢視按鈕");
ok(/data-cal-view="day"/.test(cal), "有「日」檢視按鈕");
ok(/function renderWeek/.test(cal) && /function renderDay/.test(cal) && /function renderMonth/.test(cal), "三個 render 函式齊全");
ok(/setView:\s*function/.test(cal) && /getView:\s*function/.test(cal), "對外有 setView / getView");

console.log("\n🧪 2. 屬性命名（防 closest 撞 root 導致一切點擊失效）");
ok(/root\.setAttribute\("data-cal-mode"/.test(cal), "root 檢視屬性用 data-cal-mode（唔係 data-view）");
ok(!/root\.setAttribute\("data-view"/.test(cal), "root 冇再用 data-view");
ok(/closest\("\[data-cal-view\]"\)/.test(cal), "切換檢視用 closest('[data-cal-view]')");
ok(!/closest\("\[data-view\]"\)/.test(cal), "冇 closest('[data-view]')（會撞 root）");
ok(/data-act="prev"/.test(cal) && /data-act="next"/.test(cal) && /data-act="today"/.test(cal), "上／下一頁、今日按鈕齊");

console.log("\n🧪 3. 時間格定位");
ok(/function startMin/.test(cal) && /function endMin/.test(cal), "有開始／結束分鐘計算");
ok(/local_end_time/.test(cal), "優先採用後端 local_end_time（業務時區）");
ok(/ends_at \|\| ev\.end_time/.test(cal), "支援 ends_at / end_time");
ok(/function visibleRange/.test(cal), "自動調整顯示時段範圍");
ok(/if \(hi - lo < 8 \* 60\)/.test(cal), "最少顯示 8 小時");
ok(/function pack/.test(cal), "重疊課堂分欄（pack）");
ok(/__cols/.test(cal) && /__col/.test(cal), "每格按重疊數分欄");
ok(/tg-now/.test(cal) && /hkNowMinutes/.test(cal), "有「現在時間」紅線（HK 時區）");

console.log("\n🧪 4. 互動");
ok(/onViewChange/.test(cal), "有 onViewChange 回調（切換週／日時收起下方 agenda）");
ok(/function shift\(dir\)/.test(cal), "有期距移動（月／週／日各自處理）");
ok(/addDays\(state\.cursor, dir \* 7\)/.test(cal), "週檢視移動 7 日");
ok(/touchstart[\s\S]{0,900}shift\(dx < 0 \? 1 : -1\)/.test(cal), "左右滑動切換期距");
ok(/Math\.abs\(dx\) < 55 \|\| Math\.abs\(dy\) > 45/.test(cal), "滑動門檻（避免同垂直滾動衝突）");
ok(/tg-head\[data-day\]/.test(cal), "週檢視點日子標題可入「日」檢視");
ok(/data-open-session/.test(cal), "課堂卡可撳開管理（onOpenSession）");

console.log("\n🧪 5. 拖放改期（月檢視保留）");
ok(/cbs\.onReschedule/.test(cal) && /function bindDragHandles/.test(cal), "有拖放改期");
ok(/canDrop\(drag\.session, iso\)/.test(cal), "拖放前檢查 canDrop");
ok(/local_date: newDate/.test(cal), "改期後更新 local_date（isoOf 優先採用）");

console.log("\n🧪 6. 樣式");
ok(/\.cal-seg/.test(css) && /\.cal-seg button\.on/.test(css), "分段控制樣式");
ok(/\.tg-ev/.test(css) && /inset 3px 0 0/.test(css), "課堂區塊有左側色條");
ok(/\.tg-ev\.c-warn/.test(css) && /\.tg-ev\.c-cancel/.test(css), "報名中／已取消配色");
ok(/\.tg-line/.test(css) && /\.tg-hour/.test(css), "小時格線＋時間刻度");
ok(/overscroll-behavior:contain/.test(css), "時間格內滾動唔會連鎖滾動整頁");

console.log("\n🧪 7. 儀錶板接線");
ok(/assets\/coach-calendar\.css\?v=(?:[3-9]|[1-9]\d+)/.test(dash) && /assets\/coach-calendar\.js\?v=(?:[3-9]|[1-9]\d+)/.test(dash), "資源版本已 bump（v>=3，避免舊 cache）");
ok(/ends_at:\s*x\.end_time/.test(dash), "有傳 ends_at 給日曆");
ok(/local_end_time:\s*x\.local_end_time/.test(dash), "有傳 local_end_time 給日曆");
ok(/onViewChange:\s*\(v\)/.test(dash), "儀錶板接咗 onViewChange（週／日收起 agenda）");
ok(!/📱 左右滑動切換日期（月曆檢視）/.test(dash), "已移除舊嘅一頁一日 swipe（改由日曆內部處理）");
ok(/SEL_DAY !== _calSel/.test(dash), "只在外部改咗日子時才 select（保留使用者正在瀏覽嘅週／日）");

console.log("\n🧪 8. 後端");
ok(/local_end_time:\s*le\.time/.test(backendCoach), "/coach/sessions 回傳 local_end_time");
ok(/const de = parseDbTime\(r\.end_time\)/.test(backendCoach), "用 end_time 計業務時區結束時間");

console.log("\n🧪 9. 「我的更表」入口（coach-schedule）已改用同一日曆");
ok(/assets\/coach-calendar\.js\?v=(?:[3-9]|[1-9]\d+)/.test(sched), "coach-schedule 引入 coach-calendar v3+");
ok(/assets\/coach-calendar\.css\?v=(?:[3-9]|[1-9]\d+)/.test(sched), "coach-schedule 引入 coach-calendar.css");
ok(/CoachCalendar\.mount\("#calRoot"/.test(sched), "coach-schedule 用同一組件掛載 #calRoot");
ok(!/function renderTable\(/.test(sched), "舊週表（timetable）已移除，避免兩套更表");
ok(/locked:\s*true/.test(sched), "私人時段會以 locked 事件顯示");
ok(/onViewChange:\(v\)=>|onViewChange:\s*\(v\)/.test(sched.replace(/\s+/g, "")), "coach-schedule 週／日檢視會收起當日詳情");
ok(/qp\.get\("view"\)/.test(sched) && /qp\.get\("date"\)/.test(sched), "coach-schedule 支援 ?view/?date 深層連結");
ok(/href="coach-dashboard\.html"/.test(sched), "更表頁有返回教練後台入口");

console.log("\n🧪 10. 導航打通（統一 nav.js 注入）");
ok(/data-zp-bottomnav[\s\S]{0,80}data-role="coach"/.test(dash) && /\["coach-schedule\.html", "🗓️", "更表"\]/.test(nav), "教練底欄「更表」→ coach-schedule");
ok(/\["coach-earnings\.html", "💰", "收入"\]/.test(nav), "教練底欄「收入」→ coach-earnings");
ok(/\["coach-hub\.html", "🏠", "首頁"\]/.test(nav), "教練底欄「首頁」→ coach-hub");
ok(/href="coach-schedule\.html"[^>]*>[\s\S]{0,120}我的更表/.test(hub), "教練中心「更多」有『我的更表』入口");
ok(/CD_QP\.get\("view"\)/.test(dash) && /CD_QP\.get\("date"\)/.test(dash), "儀錶板支援 ?view/?date / #week 深層連結");
ok(/class="bottomnav"[^>]*data-zp-bottomnav data-role="coach"/.test(sched), "我的更表頁用統一教練底欄（注入）");
ok(/\["coach-dashboard\.html", "📅", "課堂"\]/.test(nav) && !/\["coach-decisions\.html", "🧭", "開班決定"\]/.test(nav), "教練底欄 4 項：課堂（開班決定已移出）");
ok(/href="coach-decisions\.html"/.test(hub) && /href="coach-decisions\.html"/.test(dash), "開班決定保留 Hub／Dashboard 入口");
ok(/"coach-schedule\.html": \["coach-schedule\.html"\]/.test(nav) && /' class="active" aria-current="page"'/.test(nav), "我的更表底欄正確高亮自己");
ok(/href="coach-schedule\.html"/.test(earn) && /href="coach-dashboard\.html"/.test(earn), "收入月結頁可返回課堂管理＋我的更表（原本冇路走）");

console.log("\n🧪 11. 私人時段（🔒）");
ok(/if \(ev\.locked\) return "c-lock"/.test(cal), "私人時段用 c-lock 樣式");
ok(/\.tg-ev\.c-lock/.test(css), "時間格有 ✓ c-lock CSS");
ok(/session\.locked\) return;/.test(cal), "私人時段唔可以拖放改期");
ok(/ev\.locked \? "" : '<span class="te-meta">/.test(cal), "私人時段唔顯示人數");

console.log("\n🧪 12. 一頁工作／一頁收入（mode）");
ok(/function moneyOf/.test(cal) && /function hkdShort/.test(cal), "有收入換算＋短格式金額");
ok(/state\.mode === "income"/.test(cal), "月檢視有收入模式");
ok(/setMode:\s*function/.test(cal) && /getMode:\s*function/.test(cal), "對外有 setMode/getMode");
ok(/root\.setAttribute\("data-mode"/.test(cal), "root 有 data-mode（work/income）");
ok(/cal-amt/.test(cal) && /cal-amt/.test(css), "月格顯示每日收入金額");
ok(/cal-sum/.test(cal) && /cal-sum\[hidden\]\{display:none\}/.test(css), "收入摘要列（hidden 可真正隱藏）");
ok(/te-money/.test(cal) && /\.te-money/.test(css), "時間格課堂顯示金額");
ok(!/學員實付 /.test(cal), "摘要唔再顯示「學員實付 × 80%」（David 2026-11-29 指示）");
ok(/moneyOf\(ev\)/.test(cal) && /ev\.locked \|\| ev\.status === "cancelled"/.test(cal), "私人時段／已取消唔計收入");
ok(/data-mode="work"/.test(dash) && /data-mode="income"/.test(dash), "儀錶板有 工作／收入 切換");
ok(/amount: \(x\.est_net != null\)[\s\S]{0,160}Number\(x\.price_hkd \|\| 0\) \* 0\.8\)/.test(dash), "儀錶板優先用後端 est_net（回落舊公式）");
ok(/data-mode="work"/.test(sched) && /data-mode="income"/.test(sched), "我的更表有 工作／收入 切換");
ok(/MODE_QP\.get\("mode"\)/.test(sched), "我的更表支援 ?mode=income");
ok(/CD_QP\.get\("mode"\)/.test(dash), "儀錶板支援 ?mode=income");

console.log("\n🧪 13. 殘缺資料唔會出 undefined／NaN");
ok(/const num = \(v\) =>/.test(sched) && /const txt = \(v, d = "—"\)/.test(sched), "我的更表有 num/txt 安全顯示");
ok(/const seats = \(b, c\) =>/.test(sched) && /const money = \(n\) =>/.test(sched), "有 seats（人數）／money（金額）格式化");
ok(/const span = \(a, b\) =>/.test(sched), "有時間範圍格式化（缺時間顯示「時間待定」）");
ok(!/\$\{s\.booked\}\/\$\{s\.max_participants\}/.test(sched), "唔再直接插值 s.booked/s.max_participants（會出 undefined）");
ok(/seats\(s\.booked, s\.max_participants\)/.test(sched), "人數一律經 seats() 輸出");
ok(/場地待定/.test(sched), "冇場地顯示「場地待定」");
ok(/num\(s\.price_hkd\) == null \? "—"/.test(sched), "冇價錢時收益顯示「—」");
ok(/ev\.title \|\| "課堂"/.test(cal), "日曆 chip 冇標題時顯示「課堂」");
ok(/hmOf\(ev\) \|\| "時間待定"/.test(cal), "當日面板冇時間顯示「時間待定」");

console.log("\n🧪 14. 執教堂數 — 冇數據顯示 0");
ok(/\$\{Number\(d\.total_sessions\) \|\| 0\}/.test(earn), "執教課堂數冇資料顯示 0（唔係 undefined）");
ok(/\$\{Number\(d\.total_hours\) \|\| 0\} 小時/.test(earn), "執教小時冇資料顯示 0");
ok(/\$\{Number\(d\.total_attended_students\) \|\| 0\}/.test(earn), "服務學員人次冇資料顯示 0");
ok(/total_sessions: N\(src\.total_sessions\)/.test(earn) && /const N = \(v\) =>/.test(earn), "收入月結載入時正規化所有數字（預設 0）");
ok(/class="cs-s">' \+ cnt \+ " 堂</.test(cal), "日曆收入摘要顯示堂數（0 堂都會顯示）");

console.log("\n🧪 16. 更表控件尺寸");
ok(/\.cal-seg button\{[^}]*min-height:44px/.test(css), "月／週／日 ≥44px");
ok(/\.cal-today-btn\{[^}]*min-height:44px/.test(css) && /\.cal-today-btn\{[^}]*font-size:13px/.test(css), "今日 ≥44px／13px");
ok(/\.cal-nav\{[^}]*width:44px;height:44px/.test(css), "前後月 44×44");
ok(/\.cal-dow\{[^}]*font-size:13px/.test(css), "星期標籤 ≥13px");
ok(/\.tg-dow\{[^}]*font-size:13px/.test(css) && /\.s-dow\{[^}]*font-size:13px/.test(sched), "週／日檢視星期標籤 ≥13px");
ok(/coach-calendar\.css\?v=10/.test(sched) && /coach-calendar\.css\?v=10/.test(dash), "日曆 CSS v9");

console.log("\n🧪 15. 開通進度 C1–C5 CTA");
ok(/\.ob-go\{[^}]*min-height:44px/.test(dash), "每步 CTA ≥44px");
ok(/\.ob-next\{[^}]*min-height:52px/.test(dash), "下一步主按鈕 ≥44px（52px）");
ok(/const next = d\.steps\.find\(\(st\) => !st\.done && st\.cta\)/.test(dash), "下一步＝第一個未完成而有 CTA 的步驟");
ok(dash.includes("下一步：") && dash.includes('class="ob-next"'), "有單一「下一步」主按鈕");
ok((dash.match(/class="ob-next"/g) || []).length === 1, "主按鈕只有一個");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed\n`);
process.exit(bad === 0 ? 0 : 1);

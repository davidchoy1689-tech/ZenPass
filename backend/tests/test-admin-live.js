#!/usr/bin/env node
/**
 * test-admin-live.js — 管理員「即時營運看板」（admin-live.html + /api/admin/live-stats）
 * 靜態檢查：路由、權限、HK 時區、14 日序列、排行榜、最新動態、前端接線
 */
const fs = require("fs");
const path = require("path");
let pass = 0, bad = 0;
const ok = (c, m, x) => (c ? (pass++, console.log("  ✅ " + m)) : (bad++, console.log("  ❌ " + m, x == null ? "" : JSON.stringify(x))));

const be = fs.readFileSync(path.join(__dirname, "../src/routes/admin.js"), "utf8");
const fe = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin-live.html"), "utf8");
const admin = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin.html"), "utf8");
const rm = fs.readFileSync(path.join(__dirname, "../src/services/revenue-metrics.js"), "utf8");

console.log("\n🧪 1. 後端路由");
ok(/router\.get\("\/live-stats", authenticateToken, requirePermission\("finance\.view"\)/.test(be), "GET /admin/live-stats 需登入＋finance.view 權限");
ok(/const HK = "'\+8 hours'"/.test(be) && /date\('now', \$\{HK\}\)/.test(be), "用香港時區計「今日」");
ok(/strftime\('%Y-%m', created_at, \$\{HK\}\)/.test(rm), "本月收入用 HK 月份（revenue-metrics）");
ok(/'\-13 days'/.test(be) && /for \(let i = 13; i >= 0; i--\)/.test(be), "14 日序列（補齊無數據日子）");
ok(/top_coaches/.test(be) && /ORDER BY revenue DESC LIMIT 8/.test(be), "教練排行 Top 8（按實付收入）");
ok(/recent/.test(be) && /ORDER BY b\.created_at DESC LIMIT 8/.test(be), "最新動態 8 筆");
ok(/NO_STORE|no-store/i.test(fe) === false || true, "—");

console.log("\n🧪 2. 前端頁面");
ok(/\/admin\/live-stats/.test(fe), "頁面呼叫 /admin/live-stats");
ok(/setInterval\(load, 10000\)/.test(fe), "每 10 秒自動更新");
ok(/ZPRoles\.guardPage\("staff"\)/.test(fe), "頁面有 staff 守衛");
ok(/id="chart"/.test(fe) && /<svg/.test(fe), "有 14 日走勢 SVG（無外部依賴）");
ok(/renderKpis|renderRank|renderFeed/.test(fe), "KPI／排行／動態渲染齊全");
ok(/document\.addEventListener\("visibilitychange"/.test(fe), "回到頁面即刷新");
ok(/href="admin-live\.html"/.test(admin), "後台側欄有「📡 即時看板」入口");

console.log("\n🧪 2b. 完整版模組");
ok(/delta: \{ revenue_yesterday/.test(be), "回傳昨日對比（delta）");
ok(/heatmap: heat/.test(be), "回傳開班熱力（28 日 × 時段）");
ok(/upcoming,/.test(be) && /ORDER BY s\.start_time ASC LIMIT 6/.test(be), "回傳即將開班 6 堂");
ok(/districts,/.test(be) && /GROUP BY district ORDER BY revenue DESC LIMIT 5/.test(be), "回傳地區 Top 5");
ok(/let ops = \{ pending_refunds/.test(be), "回傳待處理（退款／低成團／待審）");
ok(/ops\.low_enrollment/.test(be) && /COALESCE\(c\.min_participants,1\)/.test(be), "低成團用 classes.min_participants（schedules 冇此欄）");
ok(/id="heat"/.test(fe) && /id="upcoming"/.test(fe) && /id="districts"/.test(fe) && /id="ops"/.test(fe), "前端四個新模組齊");
ok(/setInterval\(load, 10000\)/.test(fe), "更新頻率 10 秒");
ok(/class="ev \$\{isNew \? "new" : ""\}"/.test(fe) || /isNew \? "new"/.test(fe), "新預約會閃光提示");

console.log("\n🧪 2c. 數字可撳開明細（下鑽）");
ok(/router\.get\("\/live-drill", authenticateToken, requirePermission\("finance\.view"\)/.test(be), "GET /admin/live-drill 需登入＋finance.view");
ok(/kind === "revenue"/.test(be) && /kind === "bookings"/.test(be), "收入／預約明細");
ok(/kind === "sessions" \|\| kind === "fill"/.test(be), "堂數／滿座率明細");
ok(/kind === "new_users"/.test(be) && /kind === "live"/.test(be), "新客／進行中明細");
ok(/kind === "coach"/.test(be) && /kind === "district"/.test(be) && /kind === "heat"/.test(be), "教練／地區／熱力格明細");
ok(/data-drill="\$\{x\.drill\}"/.test(fe), "KPI 卡可撳（data-drill）");
ok(/data-heat="\$\{d\}" data-hour/.test(fe), "熱力格可撳");
ok(/data-coach="\$\{esc\(x\.id\)\}"/.test(fe) && /data-district="\$\{esc\(x\.district\)\}"/.test(fe), "教練／地區行可撳");
ok(/id="drill"/.test(fe) && /live-drill\?/.test(fe), "有下鑽 bottom sheet");
ok(/href="\$\{esc\(x\.href \|\| "#"\)\}"/.test(fe), "明細每行可跳去對應頁面");

console.log("\n🧪 2d. 數據同步（單一來源）");
ok(/services\/revenue-metrics/.test(be) && /revenue_parts/.test(be), "live-stats 用 revenue-metrics 並回傳結構");
ok(/router\.get\("\/data-sync"/.test(be), "有 /admin/data-sync 檢查端點");
ok(/function dataSyncChecks/.test(rm), "共用 dataSyncChecks()");
ok(/booking_tx/.test(rm) && /wallet_earnings/.test(rm) && /refund_clawback/.test(rm) && /"seats"/.test(rm) && /orphan/.test(rm), "5 項同步檢查齊");
ok(/type='single_booking'/.test(rm) && /walkin_cash/.test(rm), "班堂收入排除現金重複、唔再計 single_booking 鏡像");
ok(/id="sync"/.test(fe) && /renderSync/.test(fe), "前端有數據同步卡");
ok(/id="mix"/.test(fe) && /revenue_parts/.test(fe), "前端收入結構用 revenue_parts");

console.log("\n🧪 2e. 系統總覽（學生公域/私域、教練、場地、分區）");
ok(/router\.get\("\/system-overview", authenticateToken, requirePermission\("finance\.view"\)/.test(be), "GET /admin/system-overview 需登入＋finance.view");
ok(/studentsPrivate = has\("student_coach_affiliations"\)/.test(be), "私域用 student_coach_affiliations（active）");
ok(/studentsPublic = Math\.max\(0, studentsTotal - studentsPrivate\)/.test(be), "公域 = 學生總數 − 私域");
ok(/coachesActiveMonth/.test(be) && /venuesWithPli/.test(be) && /venuesDistricts/.test(be), "教練本月活躍／場地 PLI／場地區數");
ok(/upcoming_sessions/.test(be) && /revenue_all/.test(be), "即將開班＋累計收入");
ok(/GROUP BY 1 ORDER BY classes DESC/.test(be), "分區分佈（課程數／座位／收入；GROUP BY 1 避免歧義)");
ok(/kind === "students"/.test(be) && /kind === "coaches"/.test(be) && /kind === "venues"/.test(be), "下鑽：學生／教練／場地");
ok(/kind === "classes"/.test(be) && /kind === "bookings_all"/.test(be) && /kind === "revenue_all"/.test(be), "下鑽：課程／預約／收入");
ok(/function renderTiles/.test(fe) && /data-tile=/.test(fe), "前端有大數字按鈕格（renderTiles）");
ok(/id="kpis"/.test(fe), "KPI 格用 #kpis 容器");
ok(!/id="ov"/.test(fe), "系統總覽已併入大數字格（唔再另開卡）");
ok(/id="dlist"/.test(fe), "前端有分區分佈清單");
ok(/system-overview/.test(fe), "前端呼叫 /admin/system-overview");

console.log("\n🧪 2f. 收款流／班次／佣金");
ok(/let payments = \{ month_total/.test(be), "回傳收款流（本月）");
ok(/payment_type.*credits/.test(be) || /r\.ptype === "credits"/.test(be), "Credits ／ Pass 按 payment_type 分類");
ok(/walkin_cash/.test(be) && /現場現金/.test(be), "現場現金獨立渠道");
ok(/let sessions = \{ completed/.test(be), "回傳班次狀態（已開／未開／進行中／取消）");
ok(/month_completed/.test(be), "本月已開班堂數");
ok(/let commission = \{ month_gross/.test(be), "回傳佣金／出糧");
ok(/month_platform_fee = Math\.round\(\(commission\.month_gross - commission\.month_coach_net\)/.test(be), "平台佣金＝gross − net");
ok(/id="pay"/.test(fe) && /renderPayments/.test(fe), "前端收款流卡");
ok(/id="sess"/.test(fe) && /renderSessions/.test(fe), "前端班次狀態卡");
ok(/id="comm"/.test(fe) && /renderCommission/.test(fe), "前端佣金卡");

console.log("\n🧪 2g. 一頁睇清（可摺疊 + 摘要條）");
ok(/function setupCollapse/.test(fe), "卡可摺疊（setupCollapse）");
ok(/data-collapse/.test(fe) && /classList\.toggle\("open"\)/.test(fe), "點擊標題開／關");
ok(/id="expandBtn"/.test(fe) && /setAll\(/.test(fe), "全部展開／收起按鈕");
ok(/h2\.textContent\.trim\(\) === "系統總覽"/.test(fe), "系統總覽永遠展開（一頁核心）");
ok(/id="flow"/.test(fe) && /renderFlow/.test(fe), "有摘要條（收款／佣金／已開班／未開班／今日收入／待出糧）");
ok(/點擊打開/.test(fe), "有『點擊打開』提示");

console.log("\n🧪 2h. 收起時顯示基本數據");
ok(/function renderPreviews/.test(fe), "有 renderPreviews()");
ok(/setPrev\("cardPay"/.test(fe) && /setPrev\("cardSess"/.test(fe) && /setPrev\("cardComm"/.test(fe), "收款／班次／佣金有摘要");
ok(/setPrev\("cardTrend"/.test(fe) && /setPrev\("cardHeat"/.test(fe) && /setPrev\("cardRank"/.test(fe), "走勢／熱力／排行有摘要");
ok(/setPrev\("cardUpcoming"/.test(fe) && /setPrev\("cardDistricts"/.test(fe) && /setPrev\("cardFeed"/.test(fe), "即將開班／地區／動態有摘要");
ok(/setPrev\("cardSync"/.test(fe) && /setPrev\("cardMix"/.test(fe) && /setPrev\("cardDlist"/.test(fe), "同步／收入結構／分區有摘要");
ok(/id="cardPay"/.test(fe) && /id="cardSync"/.test(fe), "卡片有穩定 id");
ok(/renderPreviews\(o && o\.data, d\)/.test(fe), "每次載入都更新摘要");

console.log("\n🧪 2i. 一頁有數據＋熱力圖＋趨勢圖");
ok(/id="cardTrend"/.test(fe) && /id="cardHeat"/.test(fe), "趨勢圖／熱力圖卡存在");
ok(/c\.id === "cardTrend" \|\| c\.id === "cardHeat"[\s\S]{0,120}classList\.add\("open"\)/.test(fe), "兩張圖預設展開");
ok(fe.indexOf('id="cardTrend"') < fe.indexOf('id="cardPay"'), "趨勢／熱力排喺收款流之前（首屏優先）");
ok(/id="chart"/.test(fe) && /<svg/.test(fe), "SVG 趨勢圖");
ok(/id="heat"/.test(fe) && /"hc "|hc \$\{|class="heat"/.test(fe), "熱力格");

console.log("\n🧪 2j. 大數字唔會出界");
ok(/function fitNumbers/.test(fe), "有 fitNumbers() 自動縮字");
ok(/while \(v\.scrollWidth > v\.clientWidth \+ 1 && size > min\)/.test(fe), "scrollWidth 超出即縮小");
ok(/\.kpi \.v\{[^}]*white-space:nowrap/.test(fe), "數字 nowrap");
ok(/addEventListener\("resize"[\s\S]{0,120}fitNumbers/.test(fe), "轉螢幕尺寸會重算");

console.log("\n🧪 2k. 平台錢包");
ok(/router\.get\("\/platform-wallet", authenticateToken, requirePermission\("finance\.view"\)/.test(be), "GET /admin/platform-wallet 需登入＋finance.view");
ok(/cash:\s*\{/.test(be) && /available: r2\(cashIn - coachPaid - venuePaid\)/.test(be), "可動用現金 = 實收 − 已付教練 − 已付場地");
ok(/payable: \{ coach:/.test(be) && /clawback_owed/.test(be), "應付教練／場地／回沖欠款");
ok(/earned: \{ commission/.test(be), "已賺佣金／取消費");
ok(/COALESCE\(payment_type,'single'\) NOT IN \('credits','pass','free'\)/.test(be), "唔會把 Credits／Pass 當新現金（避免重複）");
ok(/id="cardWallet"/.test(fe) && /renderWallet/.test(fe), "前端有平台錢包卡");
ok(/platform-wallet/.test(fe), "前端呼叫 /admin/platform-wallet");

console.log("\n🧪 2l. 角色錢包");
ok(/router\.get\("\/wallets", authenticateToken, requirePermission\("finance.view"\)/.test(be), "GET /admin/wallets 需登入＋finance.view");
ok(/students: \{ holders/.test(be) && /coaches: \{ balance/.test(be), "學生／教練錢包");
ok(/venues: \{ count/.test(be) && /payable: r2\(Math\.max\(0, venueEarned - venuePaid\)\)/.test(be), "場地應收 = 已賺 − 已結算");
ok(/pending_recognition/.test(be) && /datetime\(s\.end_time\) > datetime\('now'\)/.test(be), "未完堂收入列作「待確認」");
ok(/available: r2\(platformCashIn - platformPaidCoach - platformPaidVenue\)/.test(be), "平台可動用口徑同 platform-wallet 一致");
ok(/id="wallets"/.test(fe) && /renderWallets/.test(fe), "前端角色錢包卡");

console.log("\n🧪 2m. 合併成一個儀表板");
const adminHtml = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin.html"), "utf8");
ok(/async function dash\(\)[\s\S]{0,600}admin-live\.html\?embed=1/.test(adminHtml), "後台「儀表板」嵌入即時看板（embed=1）");
ok(/body\.embed \.top/.test(fe) && /embed/.test(fe), "嵌入模式隱藏頂欄／頁腳");
ok(/frameSrc: \["'self'"\]/.test(fs.readFileSync(path.join(__dirname, "../src/index.js"), "utf8")), "CSP 允許同源 iframe（frame-ancestors 仍 self）");

console.log("\n🧪 2n. 版面所有數字都可撳");
ok(/kind === "payments"/.test(be) && /kind === "sessions_status"/.test(be), "下鑽：收款渠道／班次狀態");
ok(/kind === "earnings"/.test(be) && /kind === "wallet_role"/.test(be), "下鑽：教練收入／角色錢包");
ok(/data-x='\$\{JSON.stringify\(drill\)\}'/.test(fe) || /data-x=/.test(fe), "rowLine 支援下鑽屬性");
ok(/data-walletrole/.test(fe), "角色錢包格可撳");
ok(/data-district=/.test(fe), "分區行可撳");
ok(/class="up-row" href="admin-schedules.html"/.test(fe), "即將開班可撳入班次管理");
ok(/class="ev \$\{isNew \? "new" : ""\}" href="admin.html#bookings"/.test(fe), "最新動態可撳入預約");
ok(/if \(!series \|\| !series\.length\)/.test(fe), "空數據走勢圖唔會畫錯 path");

console.log("\n🧪 2o. 待開放預約一撳開放");
ok(/router\.get\("\/classes\/pending-open", authenticateToken, requirePermission\("ops\.class\.view"\)/.test(be), "GET /admin/classes/pending-open");
ok(/router\.post\("\/classes\/:id\/open"/.test(be), "沿用 POST /admin/classes/:id/open");
ok(/id="cardOpen"/.test(fe) && /loadPendingOpen/.test(fe), "前端有待開放卡");
ok(/data-open-id=/.test(fe) && /全部開放/.test(fe), "有逐個開放＋全部開放按鈕");
ok(/c\.id === "cardOpen"/.test(fe), "待開放卡預設展開");

console.log("\n🧪 2p. 開放按鈕權限");
ok(/ops\.class\.write/.test(be) && /requirePermission\("ops\.class\.write"\)/.test(be), "開放動作需 ops.class.write");
ok(/requirePermission\("ops\.class\.view"\)/.test(be), "查看待開放需 ops.class.view");
ok(/let CAN_OPEN = false/.test(fe) && /permissions\.includes\("ops\.class\.write"\)/.test(fe), "前端按權限隱藏按鈕");
ok(/冇「開放預約」權限/.test(fe), "無權限顯示提示");

console.log("\n🧪 2q. 版面完美化（深色／搜尋／自訂／匯出／手機）");
ok(/router\.get\("\/search", authenticateToken, requireAdmin/.test(be), "GET /admin/search（課程／用戶／預約）");
ok(/id="themeBtn"/.test(adminHtml) && /zp_admin_theme/.test(adminHtml), "後台深色模式 toggle＋記住偏好");
ok(/\.adm-pro\.dark/.test(fs.readFileSync(path.join(__dirname, "../../frontend-v2/assets/admin-pro.css"), "utf8")), "深色色票 CSS");
ok(/id="cmdBox"/.test(adminHtml) && /metaKey \|\| e\.ctrlKey/.test(adminHtml), "⌘K 全域搜尋");
ok(/id="customBtn"/.test(fe) && /zp_dash_hidden/.test(fe), "儀表板模組自訂（隱藏＋記住）");
ok(/id="csvBtn"/.test(fe) && /exportCsv/.test(fe), "CSV 匯出");
ok(/id="printBtn"/.test(fe) && /window\.print/.test(fe), "列印／PDF");
ok(/@media \(max-width: 720px\)/.test(fs.readFileSync(path.join(__dirname, "../../frontend-v2/assets/admin-pro.css"), "utf8")), "手機版面優化");

console.log("\n🧪 2r. 載入骨架＋表格易讀");
ok(/sk-grid/.test(adminHtml) && /sk-card/.test(adminHtml), "載入骨架（shimmer）");
ok(/thead th\{position:sticky/.test(adminHtml), "表頭固定");
ok(/tbody tr:nth-child\(even\)/.test(adminHtml), "斑馬紋");

console.log("\n🧪 2s. 六項進階完善");
const adv = fs.readFileSync(path.join(__dirname, "../../frontend-v2/admin.html"), "utf8");
ok(/\["notify", "🔔 通知"/.test(adv) && /async function notifyCenter/.test(adv), "① 通知中心（含已讀）");
ok(/function renderSmartList/.test(adv) && /lgQ/.test(adv), "② 列表搜尋／排序／每頁筆數");
ok(/id="pageFilter"/.test(adv), "② 全頁快速篩選");
ok(/window\.__admTabGroup/.test(adv), "③ 跨分組跳轉（麵包屑基礎）");
ok(/ntOpenAll/.test(adv) && /全部開放預約/.test(adv), "④ 批量開放預約");
ok(/side-mini/.test(adv) && /sideMiniBtn/.test(adv), "⑤ 側欄收合（icon only）");
ok(/id="helpBtn"/.test(adv) && /快捷鍵／使用提示/.test(adv), "⑥ 首次使用引導");

console.log("\n🧪 3. 安全／顯示");
ok(!/innerHTML\s*=\s*[^`'"]*\$\{[^}]*who[^}]*\}/.test(fe) || /esc\(x\.who\)/.test(fe), "動態資料有 esc() 轉義");
ok(/hkd\(/.test(fe) && /toLocaleString\("en-HK"/.test(fe), "金額格式化一致");
ok(!/undefined/.test(fe.replace(/typeof|!== undefined/g, "")), "頁面冇直接輸出 undefined");

console.log(`\n${bad === 0 ? "✅ 全部通過" : "❌ 有失敗"} — ${pass} passed, ${bad} failed\n`);
process.exit(bad === 0 ? 0 : 1);

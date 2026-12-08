#!/usr/bin/env node
/* 「我的預約」v2 回歸測試：清晰度、可讀性、功能保留、小童年齡閘門 */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../../frontend-v2');
const file = path.join(root, 'my-bookings.html');
const src = fs.readFileSync(file, 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log('❌ ' + name); } };

// 1. 版面結構
for (const id of ['nextUp', 'bkSearch', 'bkFilter', 'loadMore', 'panels']) ok('有 #' + id, src.includes('id="' + id + '"'));
for (const cls of ['bk2-hero', 'bk2-card', 'bk2-more', 'bk2-tools', 'bk2-group', 'bk2-empty']) ok('有 .' + cls, src.includes('.' + cls));
ok('分頁有 role=tablist', /role="tablist"/.test(src));
ok('分頁有 aria-selected', /aria-selected/.test(src));

// 2. 可讀性：不得有 <13px 字級
const sizes = [...src.matchAll(/font-size:\s*([\d.]+)px/g)].map(m => parseFloat(m[1]));
ok('全部字級 ≥13px（最小 ' + Math.min(...sizes) + 'px）', Math.min(...sizes) >= 13);
ok('無原生 alert(', !/(^|[^.\w])alert\(/.test(src));
ok('無原生 confirm(', !/(^|[^.\w])confirm\(/.test(src));
ok('有 uiToast', src.includes('function uiToast'));
ok('有 uiConfirm', src.includes('function uiConfirm'));

// 3. 主要操作與功能保留
ok('入場 QR', src.includes('/qr') && src.includes('openPass'));
ok('一鍵改期（Pass）', src.includes('/bookings/') && src.includes('/reschedule'));
ok('一鍵改期（現金）', src.includes('/student/bookings/'));
ok('取消預約', src.includes('/cancel'));
ok('退款登記', src.includes('/request-refund'));
ok('同行名單', src.includes('/participants'));
ok('一次性入場碼', src.includes('/access-token'));
ok('窗內預設一次性 QR', src.includes('one_time') && src.includes('qr_payload'));
ok('開課前 2 小時提示', src.includes('開課前 2 小時'));
ok('備用靜態碼開關', src.includes('顯示備用靜態碼'));
ok('靜態碼截圖提示', src.includes('此碼可截圖，建議使用一次性碼'));
ok('離線快取經 staticTicket（唔存一次性 token）', src.includes('staticTicket(d)'));
ok('加入行事曆', src.includes('downloadIcs'));
ok('評教練', src.includes('openRateCoach'));
ok('評場地', src.includes('openRateVenue'));
ok('課後問卷', src.includes('openNps'));
ok('通行證卡包', src.includes('/passes/my'));

// 4. 搜尋、篩選、分頁
ok('搜尋課程／場地／教練', src.includes('搜尋課程／場地／教練'));
ok('篩選待核實', src.includes('value="review"'));
ok('逐頁載入（每頁 100）', src.includes('limit=100&page='));
ok('載入更多按鈕', src.includes('載入更多預約'));

// 5. 小童（<18 歲）才顯示家長同意書
ok('有 isMinorBooking()', src.includes('function isMinorBooking'));
ok('以 attendee_type=child 判斷', src.includes('=== "child"'));
ok('以 child_age < 18 判斷', src.includes('age < 18'));
ok('家長同意書連結仍在', src.includes('child-waiver.html?ref='));
ok('同意書受 minor 條件包住', /if \(minor && \(b\.status === "confirmed" \|\| b\.status === "pending_payment"\)\)/.test(src));
ok('非小童卡片不會直接顯示同意書', !/\$\{actions \? .*child-waiver/.test(src));

// 6. 無長者專用字眼（班別年齡中立）
ok('時間軸用「待學員到達」', src.includes('待學員到達'));
ok('無「待長者到達」', !src.includes('待長者到達'));

// 7. 觸控與版面
ok('主要按鈕 ≥44px', /\.bk2-actions \.btn\{[^}]*min-height:46px/.test(src));
ok('更多按鈕 ≥44px', /\.bk2-more\{[^}]*min-height:46px/.test(src));
ok('載入更多 ≥44px', /\.bk2-load\{[^}]*min-height:48px/.test(src));
ok('桌面 2 欄', /grid-template-columns:1fr 1fr/.test(src));
ok('時間一律 UTC→HKT', src.includes('window.zpParseTime') && !src.includes('+08:00'));

// 8. 底部導航與頁腳
ok('頁腳 v=11', src.includes('footer.js?v=11'));

console.log(`\n${fail === 0 ? '✅' : '❌'} 我的預約 v2：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

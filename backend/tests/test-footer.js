#!/usr/bin/env node
/* 頁腳（footer.js）回歸測試：可讀性、觸控、連結完整性、覆蓋率 */
const fs = require('fs');
const path = require('path');
const root = path.resolve(__dirname, '../../frontend-v2');
const footerPath = path.join(root, 'assets/footer.js');
const src = fs.readFileSync(footerPath, 'utf8');
let pass = 0, fail = 0;
function ok(name, cond) { if (cond) { pass++; } else { fail++; console.log('❌ ' + name); } }

// 1. 品牌與視覺
ok('無紫→橙漸變', !/linear-gradient\(135deg,#1a1a2e/.test(src));
ok('深綠實色底', /\.zp-footer\{background:#064e3b/.test(src));
ok('社交圖示用 SVG', /var icoWa = '<svg/.test(src) && !/class="wa"[^>]*>💬/.test(src));

// 2. 可讀性：footer 內不得出現 <13px 字級
const cssBlock = src.slice(src.indexOf('var css ='), src.indexOf('var icoWa'));
const fontSizes = [...cssBlock.matchAll(/font-size:([\d.]+)px/g)].map(m => parseFloat(m[1]));
ok('無 <13px 字級（' + Math.min(...fontSizes) + 'px 最小）', Math.min(...fontSizes) >= 13);

// 3. 觸控：主要連結與聯絡方式 >=44px
const linkRule = cssBlock.match(/a\.zp-link\{[^}]+\}/)[0];
ok('連結 min-height 44px', /min-height:44px/.test(linkRule));
const contactRule = cssBlock.match(/\.zp-contact a\{[^}]+\}/)[0];
ok('聯絡 min-height 44px', /min-height:44px/.test(contactRule));
const socialRule = cssBlock.match(/\.zp-footer-social a\{[^}]+\}/)[0];
ok('社交 44px', /width:44px/.test(socialRule) && /height:44px/.test(socialRule));

// 4. 連結完整性（檔案真存在）
const links = [...new Set([...src.matchAll(/href="(\/[^"]+)"/g)].map(m => m[1]))];
ok('至少 15 個內部連結', links.length >= 15);
for (const l of links) ok('連結存在 ' + l, fs.existsSync(path.join(root, l)));

// 5. 必備入口
for (const must of ['/explore.html', '/explore-map.html', '/sport.html', '/coaches.html', '/membership.html', '/faq.html', '/guides.html', '/my-bookings.html', '/family-members.html', '/partner.html', '/contact.html', '/refund.html', '/corporate.html', '/privacy.html', '/terms.html', '/weather-policy.html']) {
  ok('必備入口 ' + must, links.includes(must));
}

// 6. 聯絡可撳
ok('WhatsApp 可撳', src.includes('https://wa.me/85290335538'));
ok('電話可撳', src.includes('href="tel:+85223870724"'));
ok('公司電郵可撳', src.includes('href="mailto:info@hklfcl.com"'));
ok('客服電郵可撳', src.includes('href="mailto:support@zenpass.hk"'));
ok('網址可撳', src.includes('https://www.hklfcl.com'));
ok('完整地址', src.includes('鴻圖道 51 號 Two Sky Parc 28 樓 2806 室') && src.includes('51 Hung To Road'));
ok('英文地址顯示', src.includes('Units 2806, 28/F, Two Sky Parc'));

// 7. 覆蓋率：主要公開頁面必須載入 footer
const mustPages = ['index.html', 'explore.html', 'detail.html', 'class-detail.html', 'coaches.html', 'coach-profile.html', 'membership.html', 'partner.html', 'partner-apply.html', 'coach-apply.html', 'faq.html', 'about.html', 'privacy.html', 'terms.html', 'weather-policy.html', 'guides.html', 'school.html', 'venue-rentals.html', 'corporate.html', 'sport.html', 'explore-map.html', 'join.html', 'welcome.html', 'guest-booking.html', 'verify.html', 'family-members.html', 'adult-pass.html', 'buddy.html', 'credits.html', 'my-bookings.html', 'wallet.html', 'certificates.html', 'pass.html', 'referral.html', 'group.html', 'family.html'];
for (const p of mustPages) {
  const f = path.join(root, p);
  ok('有檔案 ' + p, fs.existsSync(f));
  if (fs.existsSync(f)) ok('已載入 footer ' + p, fs.readFileSync(f, 'utf8').includes('footer.js?v=11'));
}

// 7b. 補上頁腳嘅公開頁、運動頁同後台（唔包括即時轉跳、列印頁、dev、圖示目錄）
const covered = ['class-card-template.html', 'coach-announcements.html', 'coach-checkin.html', 'coach-decisions.html', 'coach-detail.html', 'coach-earnings.html', 'coach-handbook.html', 'coach-promo.html', 'coach-reviews.html', 'coach-roster.html', 'coach-scanner.html', 'coach-schedule.html', 'coach-students-import.html', 'coach-students.html', 'corporate-dashboard.html', 'corporate-home.html', 'inbox.html', 'login-otp.html', 'offline.html', 'org-payout.html', 'pass-token.html', 'senior-view.html', 'student-handbook.html', 'studio-portal.html', 'verify-phone.html', 's/air-storm.html', 's/cornhole.html', 's/flexi-bar.html', 's/floor-curling.html', 's/kids.html', 's/molkky.html', 's/nordic-walking.html', 's/rouliqiu.html', 's/roundnet.html', 's/stretch.html', 'admin.html', 'admin-analytics.html', 'admin-audit-report.html', 'admin-class-card.html', 'admin-coach-public.html', 'admin-coaches.html', 'admin-db.html', 'admin-launch-tracker.html', 'admin-live.html', 'admin-revenue.html', 'admin-risk-console.html', 'admin-schedules.html', 'admin-settings.html'];
for (const p of covered) {
  const f = path.join(root, p);
  ok('有檔案 ' + p, fs.existsSync(f));
  if (fs.existsSync(f)) ok('已載入 footer ' + p, fs.readFileSync(f, 'utf8').includes('footer.js?v=11'));
}

// 8. 版本一致（根目錄同運動頁）
const htmls = fs.readdirSync(root).filter(f => f.endsWith('.html'))
  .concat(fs.readdirSync(path.join(root, 's')).filter(f => f.endsWith('.html')).map(f => path.join('s', f)));
const stale = htmls.filter(f => /footer\.js\?v=(?!11)\d+/.test(fs.readFileSync(path.join(root, f), 'utf8')));
ok('所有頁面用 v=11（舊版：' + stale.join(',') + '）', stale.length === 0);

// 9. sitemap 無死檔
const sm = fs.readFileSync(path.join(root, 'sitemap.xml'), 'utf8');
ok('sitemap 指向 corporate.html', sm.includes('https://zenpass.hk/corporate.html'));
ok('sitemap 無 corporate-guide.html', !sm.includes('corporate-guide.html'));

console.log(`\n${fail === 0 ? '✅' : '❌'} footer 測試：${pass} 通過，${fail} 失敗`);
process.exit(fail ? 1 : 0);

const { chromium } = require('@playwright/test');
const path = require('path');
const OUT = path.join(__dirname, 'tmp-shots');
const STG = 'http://127.0.0.1:13101';
const CID = '07188a59-2a63-44f1-b517-a4b0790196dd';

(async () => {
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  await page.goto(`${STG}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3000);
  const low = page.locator('text=只剩 2 位').first();
  if (await low.count()) await low.scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  const info = await page.evaluate(() => {
    const el = [...document.querySelectorAll('.hot-urgent')].find(x => x.textContent.includes('只剩'));
    if (!el) return { found: false };
    const nav = document.querySelector('.bottomnav');
    const card = el.closest('.hot-card');
    const cta = card && card.querySelector('.hot-cta');
    const r1 = cta && cta.getBoundingClientRect();
    const r2 = nav && nav.getBoundingClientRect();
    return {
      found: true, text: el.textContent.trim(), color: getComputedStyle(el).color,
      cta: cta && cta.textContent.trim(), ctaBg: cta && getComputedStyle(cta).backgroundColor,
      ctaH: r1 && Math.round(r1.height), ctaBottom: r1 && Math.round(r1.bottom),
      navTop: r2 && Math.round(r2.top), overlap: !!(r1 && r2 && r1.bottom > r2.top && r1.top < r2.bottom),
    };
  });
  console.log('INDEX_LOW', JSON.stringify(info));
  await page.screenshot({ path: path.join(OUT, 'after-index-low-mobile.png'), fullPage: false });

  await page.goto(`${STG}/detail.html?id=${CID}`, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(3200);
  const dinfo = await page.evaluate(() => {
    const btn = document.getElementById('bookBtn');
    const nav = document.querySelector('.bottomnav');
    const rc = btn && btn.getBoundingClientRect();
    const rn = nav && nav.getBoundingClientRect();
    return {
      btn: btn && btn.textContent.trim(), bg: btn && getComputedStyle(btn).backgroundColor,
      h: rc && Math.round(rc.height), bottom: rc && Math.round(rc.bottom), navTop: rn && Math.round(rn.top),
      overlap: !!(rc && rn && rc.bottom > rn.top && rc.top < rn.bottom),
      seat: (document.getElementById('stickySeats') || {}).textContent,
      seatColor: document.getElementById('stickySeats') && getComputedStyle(document.getElementById('stickySeats')).color,
    };
  });
  console.log('DETAIL_LOW', JSON.stringify(dinfo));
  await page.screenshot({ path: path.join(OUT, 'after-detail-low-mobile.png'), fullPage: false });

  await browser.close();
})();

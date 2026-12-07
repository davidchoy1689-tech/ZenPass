const { chromium } = require('@playwright/test');
const path = require('path');
const OUT = path.join(__dirname, 'tmp-shots');
const STG = 'http://127.0.0.1:13101';
const CID = '07188a59-2a63-44f1-b517-a4b0790196dd';

async function shot(browser, { url, file, width = 1280, height = 900, mobile = false, wait = 3000 }) {
  const ctx = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: mobile ? 2 : 1, isMobile: mobile, hasTouch: mobile });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(wait);
    await page.screenshot({ path: path.join(OUT, file), fullPage: false });
    const txt = await page.evaluate(() => document.body.innerText.slice(0, 200));
    console.log('OK', file, JSON.stringify(txt.slice(0, 90)));
  } catch (e) { console.log('FAIL', file, e.message.split('\n')[0]); }
  await ctx.close();
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  await shot(browser, { url: `${STG}/detail.html?id=${CID}`, file: 'after-detail-full-desktop.png' });
  await shot(browser, { url: `${STG}/detail.html?id=${CID}`, file: 'after-detail-full-mobile.png', width: 390, height: 844, mobile: true });
  await shot(browser, { url: `${STG}/booking.html?id=${CID}`, file: 'after-booking-full-desktop.png', wait: 4000 });
  await browser.close();
})();

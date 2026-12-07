const { chromium } = require('@playwright/test');
const path = require('path');

const OUT = path.join(__dirname, 'tmp-shots');
const PROD = 'https://zenpass.hk';
const STG = 'http://127.0.0.1:13101';

async function shot(browser, { url, file, width = 1280, height = 900, mobile = false, scrollText = null, wait = 2800 }) {
  const ctx = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: mobile ? 2 : 1,
    isMobile: mobile,
    hasTouch: mobile,
  });
  const page = await ctx.newPage();
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(wait);
    if (scrollText) {
      const el = page.locator(`text=${scrollText}`).first();
      if (await el.count()) {
        await el.scrollIntoViewIfNeeded().catch(() => {});
        await page.waitForTimeout(500);
      }
    }
    await page.screenshot({ path: path.join(OUT, file), fullPage: false });
    console.log('OK', file);
  } catch (e) {
    console.log('FAIL', file, e.message.split('\n')[0]);
  } finally {
    await ctx.close();
  }
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  // ---- BEFORE (production, old UI) ----
  await shot(browser, { url: `${PROD}/index.html`, file: 'before-index-desktop.png', scrollText: '候補留名' });
  await shot(browser, { url: `${PROD}/index.html`, file: 'before-index-mobile.png', width: 390, height: 844, mobile: true, scrollText: '候補留名' });
  await shot(browser, { url: `${PROD}/explore.html`, file: 'before-explore-desktop.png', scrollText: '候補留名' });
  await shot(browser, { url: `${PROD}/detail.html?id=demo-004`, file: 'before-detail-desktop.png' });
  await shot(browser, { url: `${PROD}/detail.html?id=demo-004`, file: 'before-detail-mobile.png', width: 390, height: 844, mobile: true });

  // ---- AFTER (staging, new UI) ----
  await shot(browser, { url: `${STG}/index.html`, file: 'after-index-desktop.png', scrollText: '已滿・加入候補' });
  await shot(browser, { url: `${STG}/index.html`, file: 'after-index-mobile.png', width: 390, height: 844, mobile: true, scrollText: '已滿・加入候補' });
  await shot(browser, { url: `${STG}/explore.html`, file: 'after-explore-desktop.png', scrollText: '已滿・加入候補' });
  await shot(browser, { url: `${STG}/detail.html?id=07188a59-2a63-44f1-b517-a4b0790196dd`, file: 'after-detail-desktop.png' });
  await shot(browser, { url: `${STG}/detail.html?id=07188a59-2a63-44f1-b517-a4b0790196dd&waitlist=1`, file: 'after-detail-waitlist-mobile.png', width: 390, height: 844, mobile: true, wait: 3500 });

  await browser.close();
})();

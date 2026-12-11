#!/usr/bin/env node
/**
 * 完成頁結果圖示：全部失敗／部分成功／全部成功／待核實付款。
 * 跑法：node backend/tests/test-booking-done-result.js
 */
const fs = require("fs");
const path = require("path");
const src = fs.readFileSync(path.resolve(__dirname, "../../frontend-v2/booking.html"), "utf8");

let pass = 0, fail = 0;
const ok = (n, c) => { if (c) pass++; else { fail++; console.log("❌ " + n); } };

ok("全部失敗用紅圈", /\.done-check\.is-failed\s*\{[^}]*#ef4444[^}]*#b91c1c/.test(src));
ok("部分成功用琥珀／橙圈", /\.done-check\.is-partial\s*\{[^}]*#f59e0b[^}]*#ea580c/.test(src));
ok("失敗同部分成功收起彩紙", /\.done-hero\.is-quiet \.confetti\s*\{\s*display:\s*none/.test(src));
ok("完成頁 QR 卡 hidden 會真正收起", /\.done-qr\[hidden\][^{]*\{[^}]*display:\s*none/.test(src));
ok("簽到安排卡 hidden 會真正收起", /\.done-card\[hidden\][^{]*\{[^}]*display:\s*none/.test(src));
ok("批次結果分 failed／partial／success", /createdCount === 0 \? "failed" : \(failed \? "partial" : "success"\)/.test(src));
ok("全部失敗圖示係 ✕", /outcome === "failed" \? "✕"/.test(src));
ok("部分成功保留 ⚠️", /outcome === "partial" \? "⚠️"/.test(src));
ok("全部成功仍係 ✓", /outcome === "partial" \? "⚠️" : "✓"/.test(src));
ok("只有全部失敗先收起簽到卡", /const hideCheckin = outcome === "failed"/.test(src));
ok("收起嘅係完成頁 QR，唔係付款頁", /document\.querySelector\("#done \.done-qr"\)/.test(src));
ok("待核實付款仍然用 ⏳", /function payDone\(label\)\{\s*showDone\(\{\s*icon: "⏳"/.test(src));
ok("待核實付款冇標成 failed", /function payDone\(label\)\{[\s\S]{0,280}\}/.test(src) && !/function payDone\(label\)\{[\s\S]{0,280}outcome:\s*"failed"/.test(src));
ok("預設成功先先畫打勾 SVG", /!opts\.icon && outcome === "success" && window\.ZenPassMotion/.test(src));

function rgbOf(hex) {
  const n = parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}

(async () => {
  let browser;
  try {
    const { chromium } = require("playwright");
    const launchOpts = { headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] };
    const chromePath = process.env.CHROME_PATH || (fs.existsSync("/usr/bin/google-chrome") ? "/usr/bin/google-chrome" : "");
    if (chromePath) launchOpts.executablePath = chromePath;
    browser = await chromium.launch(launchOpts);
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    await page.addInitScript(() => {
      localStorage.setItem("zenpass_token", "done-result-test");
      localStorage.setItem("zenpass_user", JSON.stringify({ id: "u1", name: "測試" }));
    });
    const errors = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    const file = "file://" + path.resolve(__dirname, "../../frontend-v2/booking.html");
    await page.goto(file, { waitUntil: "domcontentloaded", timeout: 20000 });
    await page.waitForFunction(() => typeof showDone === "function", null, { timeout: 8000 });

    async function paint(opts) {
      return page.evaluate((o) => {
        showDone(o);
        const icon = document.getElementById("doneIcon");
        const hero = document.querySelector("#done .done-hero");
        const confetti = document.querySelector("#done .confetti");
        const checkin = document.getElementById("checkinWindow");
        const qr = document.querySelector("#done .done-qr");
        const payQr = document.querySelector("#pay #qrCard");
        return {
          icon: (icon.textContent || "").trim(),
          failed: icon.classList.contains("is-failed"),
          partial: icon.classList.contains("is-partial"),
          quiet: hero.classList.contains("is-quiet"),
          bg: getComputedStyle(icon).backgroundImage,
          checkinHidden: checkin.hidden,
          checkinDisplay: getComputedStyle(checkin).display,
          qrHidden: qr.hidden,
          qrDisplay: getComputedStyle(qr).display,
          confettiDisplay: getComputedStyle(confetti).display,
          payQrHidden: payQr ? payQr.hidden : null,
          title: document.getElementById("doneTitle").textContent,
          doneVisible: !document.getElementById("done").classList.contains("hide"),
        };
      }, opts);
    }

    const shotDir = "/opt/cursor/artifacts";
    try { fs.mkdirSync(shotDir, { recursive: true }); } catch (e) {}
    async function shot(name) {
      await page.waitForTimeout(700);
      const tmp = path.join("/tmp", name);
      await page.locator("#done").screenshot({ path: tmp });
      try { fs.copyFileSync(tmp, path.join(shotDir, name)); } catch (e) {}
    }

    const failed = await paint({
      outcome: "failed",
      icon: "✕",
      title: "預約未成功",
      msg: "可能已滿或重複",
      amountHkd: 0,
    });
    await shot("booking-done-failed.png");
    ok("全部失敗：完成頁可見", failed.doneVisible && failed.title === "預約未成功");
    ok("全部失敗：紅圈 ✕", failed.icon === "✕" && failed.failed && !failed.partial);
    ok("全部失敗：紅底", failed.bg.includes(rgbOf("#ef4444")) && failed.bg.includes(rgbOf("#b91c1c")));
    ok("全部失敗：冇彩紙", failed.quiet && failed.confettiDisplay === "none");
    ok("全部失敗：收起簽到卡同 QR", failed.checkinHidden && failed.checkinDisplay === "none" && failed.qrHidden && failed.qrDisplay === "none");
    ok("全部失敗：唔會打開付款頁 QR", failed.payQrHidden === true);

    const partial = await paint({
      outcome: "partial",
      icon: "⚠️",
      title: "1 / 2 堂預約成功",
      msg: "1 堂未能預約：名額已滿",
      amountHkd: 17,
    });
    await shot("booking-done-partial.png");
    ok("部分成功：保留 ⚠️", partial.icon === "⚠️" && partial.partial && !partial.failed);
    ok("部分成功：琥珀／橙底", partial.bg.includes(rgbOf("#f59e0b")) && partial.bg.includes(rgbOf("#ea580c")));
    ok("部分成功：冇彩紙", partial.quiet && partial.confettiDisplay === "none");
    ok("部分成功：簽到卡同 QR 仍然可見", !partial.checkinHidden && partial.checkinDisplay !== "none" && !partial.qrHidden && partial.qrDisplay === "flex");

    const success = await paint({
      outcome: "success",
      icon: "✓",
      title: "2 / 2 堂預約成功",
      msg: "全部預約成功，到時見！🎉",
      amountHkd: 34,
    });
    await shot("booking-done-success.png");
    ok("全部成功：綠圈 ✓", success.icon === "✓" && !success.failed && !success.partial);
    ok("全部成功：綠底", success.bg.includes(rgbOf("#10b981")) && success.bg.includes(rgbOf("#059669")));
    ok("全部成功：有彩紙", !success.quiet && success.confettiDisplay !== "none");
    ok("全部成功：簽到卡同 QR 可見", !success.checkinHidden && !success.qrHidden && success.qrDisplay === "flex");

    const pending = await paint({
      icon: "⏳",
      title: "轉數快 付款資料已提交",
      msg: "管理員核實後，預約會轉為「已確認」。",
    });
    await shot("booking-done-pending.png");
    ok("待核實：⏳ 仍用綠圈同彩紙", pending.icon === "⏳" && !pending.failed && !pending.partial && !pending.quiet && pending.confettiDisplay !== "none");
    ok("待核實：簽到卡同 QR 可見", !pending.checkinHidden && !pending.qrHidden);
    ok("待核實：仍然係綠底", pending.bg.includes(rgbOf("#10b981")));

    const iconOnlyFail = await paint({ icon: "✕", title: "預約未成功" });
    ok("只傳 ✕ 亦當全部失敗", iconOnlyFail.failed && iconOnlyFail.quiet && iconOnlyFail.checkinHidden && iconOnlyFail.qrHidden);
    const iconOnlyWarn = await paint({ icon: "⚠️", title: "1 / 2 堂預約成功" });
    ok("只傳 ⚠️ 亦當部分成功", iconOnlyWarn.partial && iconOnlyWarn.quiet && !iconOnlyWarn.checkinHidden && !iconOnlyWarn.qrHidden);

    if (errors.length) {
      ok("完成頁腳本冇炸", false);
      console.log(errors.slice(0, 3).join("\n"));
    } else ok("完成頁腳本冇炸", true);
  } catch (e) {
    fail++;
    console.log("❌ 瀏覽器驗證：" + (e && e.stack ? e.stack : e));
  } finally {
    if (browser) {
      try { await browser.close(); } catch (e) {}
    }
  }

  console.log(`\n${fail === 0 ? "✅" : "❌"} 完成頁結果：${pass} 通過，${fail} 失敗`);
  process.exit(fail ? 1 : 0);
})();

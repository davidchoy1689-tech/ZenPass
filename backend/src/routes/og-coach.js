/**
 * 教練專頁動態 OG 分享圖（P2）
 * GET /api/og/coach/:slug.png
 *
 * 用本機 Chrome headless 將 HTML 卡片截圖成 1200×630 PNG；
 * 首次請求生成後快取 24 小時，唔會每次開 Chrome。
 * 只使用公開教練資料，不含學員個人資料。
 */
const express = require("express");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { pathToFileURL } = require("url");
const { getDb } = require("../services/database");
const svc = require("../services/coach-profile");

const router = express.Router();
const CACHE_DIR = path.join(__dirname, "../../data/og-coaches");
const TTL_MS = 24 * 3600e3;
const inflight = new Map(); // slug -> Promise（同 slug 併發只開一個 Chrome）
let activeChrome = 0;
const MAX_CHROME = 2; // 全局上限，避免爬蟲同時拉起多個 Chromium

function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function chromePath() {
  const candidates = [
    process.env.OG_CHROME_PATH,
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ].filter(Boolean);
  return candidates.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } }) || "";
}

function cardHtml(p) {
  const c = p.coach || {};
  const t = p.trust || {};
  const next = (p.upcoming || [])[0];
  const area = (p.positioning && p.positioning.primary_area) || "全港";
  const badges = [];
  if (c.verified) badges.push("🛡️ 官方核證");
  if (c.starred) badges.push("⭐ 星級教練");
  const headline = c.headline || "ZenPass 認可運動教練";
  const nextText = next
    ? `下一個可報：${esc(next.hk_time_label || next.start_time || "")}`
    : "可 WhatsApp 查詢開班";
  return `<!doctype html><html lang="zh-HK"><head><meta charset="utf-8">
<style>
*{box-sizing:border-box}
html,body{margin:0;width:1200px;height:630px;overflow:hidden}
body{font-family:"WenQuanYi Micro Hei","Noto Sans CJK TC","PingFang HK","Microsoft JhengHei",sans-serif;
background:linear-gradient(135deg,#064e3b 0%,#065f46 55%,#047857 100%);color:#fff}
.wrap{width:1200px;height:630px;padding:56px 64px;display:flex;flex-direction:column;justify-content:space-between}
.brand{font-size:24px;font-weight:800;letter-spacing:.04em;opacity:.9}
.main{display:flex;align-items:center;gap:34px}
.avi{width:132px;height:132px;border-radius:50%;background:rgba(255,255,255,.16);border:3px solid rgba(255,255,255,.5);
display:flex;align-items:center;justify-content:center;font-size:54px;font-weight:900;flex:0 0 auto}
h1{margin:0;font-size:58px;line-height:1.15;font-weight:900}
.headline{margin-top:10px;font-size:26px;line-height:1.35;color:rgba(255,255,255,.86);max-width:780px}
.badges{display:flex;gap:10px;margin-top:16px;font-size:20px;font-weight:700}
.badges span{background:rgba(255,255,255,.14);border:1px solid rgba(255,255,255,.28);border-radius:999px;padding:6px 14px}
.bottom{display:flex;justify-content:space-between;align-items:flex-end;gap:20px}
.area{font-size:22px;color:rgba(255,255,255,.8)}
.next{background:#fff;color:#065f46;border-radius:16px;padding:16px 22px;font-size:26px;font-weight:900;text-align:right}
.foot{font-size:18px;color:rgba(255,255,255,.65)}
</style></head><body><div class="wrap">
<div class="brand">ZenPass 禪流 · 教練專頁</div>
<div class="main">
  <div class="avi">${esc((c.name || "教").slice(0, 1))}</div>
  <div>
    <h1>${esc(c.name || "教練")}</h1>
    <div class="headline">${esc(headline)}</div>
    <div class="badges">${badges.map((b) => `<span>${esc(b)}</span>`).join("")}</div>
  </div>
</div>
<div class="bottom">
  <div>
    <div class="area">📍 ${esc(area)} · ${esc((p.positioning && p.positioning.service_types || []).slice(0, 2).map((x) => x.label).join("、"))}</div>
    <div class="foot" style="margin-top:10px">${t.verified_teaching_hours ? esc(t.verified_teaching_hours) + " 小時認證授課 · " : ""}${t.rating && t.rating.count ? esc(t.rating.avg) + "★（" + esc(t.rating.count) + " 評價）" : "學員真實評價"}</div>
  </div>
  <div class="next">🟢 ${esc(nextText)}</div>
</div>
</div></body></html>`;
}

function runChrome(args) {
  return new Promise((resolve, reject) => {
    execFile(chromePath(), args, { timeout: 20000, maxBuffer: 1024 * 1024 }, (err) => (err ? reject(err) : resolve()));
  });
}

async function generate(slug, p, out) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const htmlPath = path.join(os.tmpdir(), "zp-og-" + slug + "-" + Date.now() + ".html");
  fs.writeFileSync(htmlPath, cardHtml(p), "utf8");
  try {
    await runChrome([
      "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
      "--hide-scrollbars", "--no-first-run", "--force-device-scale-factor=1",
      "--window-size=1200,630", "--virtual-time-budget=1200",
      "--screenshot=" + out, pathToFileURL(htmlPath).href,
    ]);
  } finally {
    try { fs.unlinkSync(htmlPath); } catch (e) {}
  }
  return fs.existsSync(out);
}

router.get("/coach/:slug.png", async (req, res) => {
  const slug = String(req.params.slug || "").replace(/\.png$/i, "");
  if (!/^[a-z0-9-]{1,64}$/i.test(slug)) return res.status(404).end();
  const out = path.join(CACHE_DIR, slug + ".png");
  try {
    if (fs.existsSync(out) && Date.now() - fs.statSync(out).mtimeMs < TTL_MS) {
      res.set("Cache-Control", "public, max-age=86400");
      return res.sendFile(out);
    }
    const p = svc.getPublicProfile(getDb(), slug);
    if (!p) return res.redirect(302, "/assets/og/zenpass-og.jpg");
    if (p.redirect) return res.redirect(302, "/api/og/coach/" + encodeURIComponent(p.redirect) + ".png");
    // 同 slug 併發：等現有生成完成，唔重複開 Chrome
    if (inflight.has(slug)) {
      await inflight.get(slug);
      if (!fs.existsSync(out)) return res.redirect(302, "/assets/og/zenpass-og.jpg");
      res.set("Cache-Control", "public, max-age=86400");
      return res.sendFile(out);
    }
    // 全局併發上限：超過就先用泛用圖，唔好拉起無限 Chromium
    if (activeChrome >= MAX_CHROME) return res.redirect(302, "/assets/og/zenpass-og.jpg");
    activeChrome += 1;
    const job = (async () => {
      try { return await generate(slug, p, out); }
      catch (e) { console.error("[OG COACH]", e.message); return false; }
      finally { activeChrome -= 1; inflight.delete(slug); }
    })();
    inflight.set(slug, job);
    const ok = await job;
    if (!ok) return res.redirect(302, "/assets/og/zenpass-og.jpg");
    res.set("Cache-Control", "public, max-age=86400");
    return res.sendFile(out);
  } catch (e) {
    console.error("[OG COACH]", e.message);
    return res.redirect(302, "/assets/og/zenpass-og.jpg");
  }
});

module.exports = router;

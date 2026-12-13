/*!
 * ZenPass 流量統計 — assets/analytics.js
 * 2026-12-13：恢復頁面瀏覽統計（2026-10-14 之後斷咗）＋ GA4 預留接口
 *
 * 原則：
 *  1) 只記錄「頁面路徑 + 來源 + 標題」，唔記錄姓名／電話／會員 id（PDPO）
 *  2) Query string 只保留推廣參數（src / utm_* / ref），其餘一律丟棄（避免 token／電話號碼外洩）
 *  3) 後台（/admin*.html）唔計，避免內部操作污染數據
 *  4) 自動化測試（navigator.webdriver）唔計
 *  5) GA4：Measurement ID 由後台「系統參數」設定（analytics.ga4_id），前端唔需要改 code
 */
(function () {
  if (window.__zpAnalyticsLoaded) return;
  window.__zpAnalyticsLoaded = true;

  // 內部／自動化流量唔計
  try {
    if (navigator.webdriver) return;
    if (/^\/admin/i.test(location.pathname)) return;
    if (/[?&]noanalytics=1/.test(location.search)) return;
  } catch (e) {}

  // 只保留推廣參數；其餘（token／phone／email／code）一律丟棄
  var KEEP = ["src", "ref", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  function clean(url, withOrigin) {
    try {
      var out = (withOrigin ? url.origin : "") + url.pathname;
      var kept = [];
      for (var i = 0; i < KEEP.length; i++) {
        var v = url.searchParams.get(KEEP[i]);
        if (v) kept.push(KEEP[i] + "=" + encodeURIComponent(String(v).slice(0, 60)));
      }
      return kept.length ? out + "?" + kept.join("&") : out;
    } catch (e) {
      return "";
    }
  }
  function safePath() {
    try { return clean(new URL(location.href), false); } catch (e) { return location.pathname || "/"; }
  }
  // 內部跳轉嘅 referrer 一樣可能帶電話／token（例如 join.html?phone=…）→ 同樣要清乾淨
  function safeReferrer() {
    try {
      if (!document.referrer) return "";
      var u = new URL(document.referrer);
      return u.origin === location.origin ? clean(u, false) : u.origin + u.pathname;
    } catch (e) {
      return "";
    }
  }

  function sendPageview() {
    try {
      var payload = JSON.stringify({
        page: safePath(),
        referrer: safeReferrer(),
        title: String(document.title || "").slice(0, 120),
      });
      if (navigator.sendBeacon) {
        navigator.sendBeacon("/api/track/pageview", new Blob([payload], { type: "application/json" }));
      } else if (window.fetch) {
        fetch("/api/track/pageview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: payload,
          keepalive: true,
        }).catch(function () {});
      }
    } catch (e) {}
  }

  function loadGa4() {
    if (!window.fetch) return;
    fetch("/api/platform/config")
      .then(function (r) { return r.json(); })
      .then(function (d) {
        var id = d && d.config && d.config.ga4_id;
        if (!id || !/^G-[A-Z0-9]{4,20}$/.test(String(id))) return;
        var s = document.createElement("script");
        s.async = true;
        s.src = "https://www.googletagmanager.com/gtag/js?id=" + encodeURIComponent(id);
        document.head.appendChild(s);
        window.dataLayer = window.dataLayer || [];
        window.gtag = function () { window.dataLayer.push(arguments); };
        window.gtag("js", new Date());
        // 匿名化：唔傳 user id、唔開廣告個人化
        window.gtag("config", id, { anonymize_ip: true, allow_google_signals: false, send_page_view: true });
      })
      .catch(function () {});
  }

  function start() {
    sendPageview();
    loadGa4();
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    setTimeout(start, 0);
  } else {
    document.addEventListener("DOMContentLoaded", start, { once: true });
  }
})();

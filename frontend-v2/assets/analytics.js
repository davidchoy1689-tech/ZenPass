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

  var KEEP = ["src", "ref", "utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term"];
  function safePath() {
    var path = location.pathname || "/";
    var out = [];
    try {
      var params = new URLSearchParams(location.search || "");
      for (var i = 0; i < KEEP.length; i++) {
        var v = params.get(KEEP[i]);
        if (v) out.push(KEEP[i] + "=" + encodeURIComponent(String(v).slice(0, 60)));
      }
    } catch (e) {}
    return out.length ? path + "?" + out.join("&") : path;
  }

  function sendPageview() {
    try {
      var payload = JSON.stringify({
        page: safePath(),
        referrer: String(document.referrer || "").slice(0, 300),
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

/* ZenPass — 全站統一「返回」按鈕（2026-12-01）
 * 規則：
 *  - 有原生返回鍵（.topbar .back / a.back / [data-back]）→ 原位換成統一按鈕，保留版面
 *  - 冇 → 左上角浮動按鈕
 *  - 行為：有同站來源就 history.back()，否則去 fallback（admin→admin.html、coach→coach-hub.html、其他→index.html）
 */
(function () {
  var CSS_ID = "zp-back-css";
  function injectCss() {
    if (document.getElementById(CSS_ID)) return;
    var st = document.createElement("style");
    st.id = CSS_ID;
    st.textContent = [
      ".zp-back{display:inline-flex;align-items:center;gap:2px;min-height:44px;padding:0 15px 0 11px;border-radius:999px;border:1px solid rgba(15,23,42,.12);background:rgba(255,255,255,.94);color:#0f172a;font:800 14px/1 -apple-system,'PingFang TC','Noto Sans TC',sans-serif;cursor:pointer;box-shadow:0 2px 10px rgba(15,23,42,.10);-webkit-tap-highlight-color:transparent;backdrop-filter:blur(8px)}",
      ".zp-back .arr{font-size:19px;line-height:1;margin-top:-1px;color:#b8421a}",
      ".zp-back:active{transform:scale(.96)}",
      ".zp-back.in-place{flex:0 0 auto}",
      ".zp-back-row{padding:10px 14px 0}",
      "@media (prefers-color-scheme: dark){.zp-back{background:rgba(255,255,255,.96);color:#0f172a}}",
    ].join("");
    document.head.appendChild(st);
  }

  function fallbackHref() {
    var b = document.body && document.body.getAttribute("data-back-fallback");
    if (b) return b;
    var p = location.pathname;
    if (/^\/(detail|booking|explore|s\/)/.test(p)) return "/explore.html";
    if (/^\/(my|wallet|profile|family|certificates|badges|my-bookings|pass|buy-credits|membership)/.test(p)) return "/my.html";
    if (/^\/coach-apply/.test(p)) return "/partner.html";
    if (/^\/admin/.test(p)) return "/admin.html";
    if (/^\/coach/.test(p)) return "/coach-hub.html";
    if (/^\/venue/.test(p)) return "/venue-dashboard.html";
    if (/^\/merchant/.test(p)) return "/merchant-centre.html";
    return "/index.html";
  }

  function goBack() {
    var prev = null;
    try { prev = sessionStorage.getItem("zp_prev"); } catch (e) {}
    try {
      var ref = document.referrer ? new URL(document.referrer) : null;
      if (history.length > 1 && ((ref && ref.origin === location.origin) || prev)) {
        history.back();
        return;
      }
    } catch (e) {}
    location.href = fallbackHref();
  }

  function build() {
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "zp-back";
    btn.setAttribute("aria-label", "返回上一頁");
    btn.innerHTML = '<span class="arr" aria-hidden="true">‹</span><span>返回</span>';
    btn.addEventListener("click", goBack);
    return btn;
  }

  function isHomepage() {
    var path = location.pathname || "/";
    var file = path.split("/").pop() || "";
    if (file === "" || file === "index.html") return true;
    return !!(document.body && document.body.classList.contains("home"));
  }

  function init() {
    // 記錄上一個同站頁面，供其他頁「返回」判斷（referrer 有時會被政策清空）
    try {
      var cur = location.pathname + location.search;
      var last = sessionStorage.getItem("zp_cur");
      if (last && last !== cur) sessionStorage.setItem("zp_prev", last);
      sessionStorage.setItem("zp_cur", cur);
    } catch (e) {}
    // 首頁本身就係起點，唔顯示「返回」。其他頁維持原行為。
    if (isHomepage()) return;
    injectCss();
    var sel = ".topbar .back, a.back, .back, [data-back], a[aria-label='返回']";
    var natives = [];
    try {
      natives = Array.prototype.filter.call(document.querySelectorAll(sel), function (el) {
        if (!el || el.classList.contains("zp-back")) return false;
        var r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.top < 260;
      });
    } catch (e) {}

    if (natives.length) {
      var native = natives[0];
      var btn = build();
      btn.classList.add("in-place");
      try {
        native.replaceWith(btn);
      } catch (e) {
        native.parentNode.insertBefore(btn, native);
        native.style.display = "none";
      }
      for (var i = 1; i < natives.length; i++) natives[i].style.display = "none";
      return;
    }
    // 有頂欄但冇返回鍵 → 直接放入頂欄左邊（sticky 頂欄最好）
    var bar = null;
    var bars = document.querySelectorAll(".topbar");
    for (var j = 0; j < bars.length; j++) {
      var br = bars[j].getBoundingClientRect();
      if (br.width > 0 && br.height > 0 && br.top < 160) { bar = bars[j]; break; }
    }
    if (bar) {
      var bb = build();
      bb.classList.add("in-place");
      bar.insertBefore(bb, bar.firstChild);
      return;
    }
    // 最後：內容頂部加一行（唔用 fixed，避免遮住標題）
    var row = document.createElement("div");
    row.className = "zp-back-row";
    var fb = build();
    fb.classList.add("in-place");
    row.appendChild(fb);
    document.body.insertBefore(row, document.body.firstChild);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();

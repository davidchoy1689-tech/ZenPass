/* ZenPass 統一 Header / Bottom Nav 注入 — 2026-12-05 v1
 * 只處理有 data-zp-topbar / data-zp-bottomnav 的頁面；角色分流、active、44px 觸控。 */
(function () {
  var doc = document;
  function pageName() {
    var p = location.pathname.split("/").pop() || "index.html";
    return p === "" ? "index.html" : p;
  }
  function isActive(link, page) {
    var href = (link.getAttribute("href") || "").split("?")[0].split("#")[0];
    if (!href) return false;
    var target = href.split("/").pop();
    if (target === page) return true;
    var groups = {
      "index.html": ["index.html"],
      "explore.html": ["explore.html","detail.html","coaches.html","coach-profile.html","class-detail.html","sport.html","explore-map.html"],
      "booking.html": ["booking.html","guest-booking.html"],
      "my.html": ["my.html","my-bookings.html","wallet.html","profile.html","family.html","family-members.html","points.html","referral.html","notifications.html","badges.html","certificates.html","wishlist.html","membership.html","pass.html","buy-credits.html","topup-auto.html","checkin.html","consultations.html","waiver.html","faq.html","terms.html","privacy.html","weather-policy.html","credits.html","my-portfolio.html"],
      "coach-dashboard.html": ["coach-dashboard.html","coach-attendance.html","coach-students-v2.html","coach-console.html","coach-decisions.html"],
      "coach-schedule.html": ["coach-schedule.html"],
      "coach-earnings.html": ["coach-earnings.html"],
      "coach-hub.html": ["coach-hub.html","coach.html"]
    };
    var list = groups[target] || [];
    return list.indexOf(page) !== -1;
  }
  function renderTopbar(el) {
    var back = el.getAttribute("data-zp-back") || "";
    var title = el.getAttribute("data-title") || "";
    var titleId = el.getAttribute("data-title-id") || "";
    var backId = el.getAttribute("data-back-id") || "";
    var existingBack = el.querySelector(".zp-back, .back");
    var titleEl = doc.createElement("div");
    titleEl.className = "title";
    if (titleId) titleEl.id = titleId;
    titleEl.textContent = title;
    if (existingBack) {
      // zp-back.js 已注入統一返回鍵，保留其事件與 history fallback
      el.innerHTML = "";
      el.appendChild(existingBack);
      el.appendChild(titleEl);
      return;
    }
    el.innerHTML = "";
    if (back) {
      var a = doc.createElement("a");
      a.className = "back";
      if (backId) a.id = backId;
      a.href = back;
      a.setAttribute("aria-label", "返回");
      a.textContent = "‹";
      el.appendChild(a);
    }
    el.appendChild(titleEl);
  }
  function renderBottom(el) {
    var role = el.getAttribute("data-role") === "coach" ? "coach" : "student";
    var items = role === "coach" ? [
      ["coach-dashboard.html", "📅", "課堂管理"],
      ["coach-schedule.html", "🗓️", "我的更表"],
      ["coach-decisions.html", "🧭", "開班決定"],
      ["coach-earnings.html", "💰", "帳目"],
      ["coach-hub.html", "👤", "中心"]
    ] : [
      ["index.html", "🏠", "主頁"],
      ["explore.html", "🔍", "探索"],
      ["booking.html", "📅", "預約"],
      ["my.html", "🎫", "我的"]
    ];
    var page = pageName();
    el.setAttribute("aria-label", "主導航");
    el.innerHTML = items.map(function (it) {
      var active = isActive({ getAttribute: function () { return it[0]; } }, page);
      return '<a href="' + it[0] + '"' + (active ? ' class="active" aria-current="page"' : "") + '><span class="ic">' + it[1] + '</span>' + it[2] + '</a>';
    }).join("");
  }
  function escapeHTML(s) { return String(s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function escapeAttr(s) { return escapeHTML(s); }
  function boot() {
    var t = doc.querySelector("[data-zp-topbar]"); if (t) renderTopbar(t);
    var b = doc.querySelector("[data-zp-bottomnav]"); if (b) renderBottom(b);
  }
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();

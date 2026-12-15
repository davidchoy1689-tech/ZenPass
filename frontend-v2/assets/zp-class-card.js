/* ZenPass 課程卡範本 v1 — 2026-12-03
 * 可重用組件：ZPClassCard.html(item, opts) / ZPClassCard.mount(el, items)
 * 資料格式（同 /api/classes 一致）：
 * { id,title,price_hkd,district,venue_name,duration,coach_name,coach_slug,
 *   enrolled_count,min_participants,max_participants,booking_open,is_expired,
 *   avg_rating,review_count,next_start,seats_left,audience_badge,image_url,photos_gallery,coach_starred }
 */
(function (global) {
  var esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  function feeOf(item) {
    if (global.ZenPassCredits) return global.ZenPassCredits.classFeeCredits(item);
    var price = Number(item.price_hkd) || 0;
    return Math.round((price / 10) * 100) / 100;
  }
  function fmtCr(n) {
    if (global.ZenPassCredits) return global.ZenPassCredits.formatCredits(n);
    var v = Math.round(Number(n) * 100) / 100;
    return String(parseFloat(v.toFixed(2)));
  }
  function promoOf(item) {
    var promoHkd = Number(item.promo_price_hkd) || 0;
    var price = Number(item.price_hkd) || 0;
    if (!(promoHkd > 0) || !(promoHkd < price)) return 0;
    if (global.ZenPassCredits) return global.ZenPassCredits.promoFeeCredits(promoHkd);
    return Math.round((promoHkd / 10) * 100) / 100;
  }
  var SPORT_DIR = "assets/img/sports/";
  var FALLBACK_IMG = "assets/img/sports/stretch.svg";
  var SPORT_SLUGS = ["molkky","floor-curling","cornhole","air-storm","roundnet","rouliqiu","flexi-bar","nordic-walking","badminton","tennis"];

  function cover(item) {
    if (item.image_url) return item.image_url;
    try {
      var g = typeof item.photos_gallery === "string" ? JSON.parse(item.photos_gallery) : item.photos_gallery;
      if (Array.isArray(g) && g.length) return g[0];
    } catch (e) {}
    var slug = String(item.sport_slug || "").replace(/_/g, "-");
    if (slug && SPORT_SLUGS.indexOf(slug) >= 0) return SPORT_DIR + slug + ".svg";
    return FALLBACK_IMG;
  }

  // 已知大圖的 WebP 響應式版本（400/800w）；其他圖沿用原檔
  var RESP = {
    "assets/img/photos/molkky.jpg": ["assets/img/photos/molkky-400.webp", "assets/img/photos/molkky-800.webp"],
    "assets/img/photos/floor-curling.jpg": ["assets/img/photos/floor-curling-400.webp", "assets/img/photos/floor-curling-800.webp"],
    "assets/img/covers/stretch.jpg": ["assets/img/covers/stretch-400.webp", "assets/img/covers/stretch-800.webp"],
  };
  function coverHtml(url, title) {
    var base = String(url || "").split("?")[0];
    var r = RESP[base];
    if (!r) return '<img src="' + esc(url) + '" alt="' + esc(title || "") + '" loading="lazy" decoding="async" onerror="this.style.visibility=\'hidden\'">';
    return '<picture><source type="image/webp" srcset="' + r[0] + ' 400w, ' + r[1] + ' 800w" sizes="(max-width:860px) 45vw, 300px">' +
      '<img src="' + esc(url) + '" alt="' + esc(title || "") + '" loading="lazy" decoding="async" onerror="this.style.visibility=\'hidden\'"></picture>';
  }

  function initials(name) {
    var s = String(name || "").trim();
    if (!s) return "?";
    return s.slice(0, 1).toUpperCase();
  }

  function fmtWhenParts(item) {
    var raw = item.next_start || item.next_start_time || item.start_time || "";
    if (!raw) return null;
    var d = new Date(raw);
    if (isNaN(d)) return { date: String(raw).slice(0, 16), time: "" };
    var hk = new Date(d.getTime() + 8 * 3600e3);
    var wd = ["日", "一", "二", "三", "四", "五", "六"][hk.getUTCDay()];
    var hh = String(hk.getUTCHours()).padStart(2, "0");
    var mm = String(hk.getUTCMinutes()).padStart(2, "0");
    return {
      date: (hk.getUTCMonth() + 1) + "/" + hk.getUTCDate() + "（週" + wd + "）",
      time: hh + ":" + mm,
    };
  }

  function seats(item) {
    if (item.seats_left != null) return Number(item.seats_left);
    var max = Number(item.max_participants || 0);
    var en = Number(item.enrolled_count || 0);
    return max > 0 ? Math.max(0, max - en) : null;
  }

  function html(item, opts) {
    opts = opts || {};
    var expired = Number(item.is_expired) === 1 || item.is_expired === true;
    var closed = item.booking_open === 0 || item.booking_open === false || item.booking_open === null || item.booking_open === undefined;
    var left = seats(item);
    var full = !expired && !closed && left === 0;
    var isPreview = Number(item.is_demo) === 1 || item.is_demo === true || /^demo-/.test(String(item.id || ""));
    // 待成團（未夠最低人數）→ 主要引導留名，唔直接去付款
    var minNeeded = Math.max(1, Number(item.min_participants) || 1);
    var enrolledN = Number(item.enrolled_count || 0);
    // 後端 booking_mode 係唯一來源；冇就 fallback 舊判斷
    var modeWait = item.booking_mode
      ? String(item.booking_mode) === "wait"
      : (isPreview || closed || (minNeeded > 1 && enrolledN < minNeeded));
    var unconfirmed = modeWait && !isPreview && !closed;
    var payMode = !modeWait && !expired;
    var minP = Math.max(1, Number(item.min_participants) || 1);
    var confirmed = Number(item.enrolled_count || 0) >= minP;
    var price = feeOf(item);
    var promo = promoOf(item);
    var whenParts = fmtWhenParts(item);
    var where = item.district || item.venue_name || "";
    var dur = Number(item.duration) || 0;

    var stateChip = expired
      ? '<span class="zc-chip tl muted">已完結</span>'
      : (full && !modeWait)
        ? '<span class="zc-chip tl full">已滿 · <span class="zc-chip-keep">可候補</span></span>'
        : modeWait
          ? '<span class="zc-chip tl hot">招生中 · <span class="zc-chip-keep">留名等開班</span></span>'
          : '<span class="zc-chip tl ok">確認開班</span>';

    var rating = Number(item.avg_rating || item.rating || 0);
    var starChip = rating > 0 ? '<span class="zc-chip tr muted">' + rating.toFixed(1) + "</span>" : "";
    var seatChip = !isPreview && !expired && !closed && !full && left != null && left <= 5 ? '<span class="zc-seats">剩 ' + left + " 位</span>" : "";

    var metaParts = [];
    if (where) metaParts.push(esc(where));
    if (dur) metaParts.push(dur + " 分鐘");
    var meta = metaParts.join('<span class="dot">·</span>');

    var coach = item.coach_name
      ? '<span class="zc-coach"><span class="zc-avatar">' + esc(initials(item.coach_name)) + "</span>" + esc(item.coach_name) + "</span>"
      : "";

    var ctaText = expired ? "已完結" : (full && !modeWait) ? "候補" : modeWait ? "留名" : "預約";
    // 預覽卡（示範）唔顯示價錢同假剩位；底欄冇內容就唔渲染，避免空嘅深色條
    var priceHtml = isPreview
      ? ""
      : promo && promo < price
        ? '<span class="zc-price"><s>' + fmtCr(price) + "</s><b>" + fmtCr(promo) + '</b><small>Credits</small></span>'
        : '<span class="zc-price"><b>' + fmtCr(price) + '</b><small>Credits</small></span>';
    var onCover = priceHtml || seatChip ? '<div class="zc-oncover">' + priceHtml + seatChip + "</div>" : "";

    var href = modeWait
      ? "booking.html?id=" + encodeURIComponent(item.id || "") + "&wait=1"
      : opts.href || ("detail.html?id=" + encodeURIComponent(item.id || ""));
    return (
      '<a class="zc-card' + (expired ? " is-expired" : "") + ((full && !modeWait) ? " is-full" : "") +
      '" href="' + esc(href) + '">' +
      '<div class="zc-cover">' +
      coverHtml(cover(item), item.title) +
      stateChip + starChip +
      onCover +
      "</div>" +
      '<div class="zc-body">' +
      '<h3 class="zc-title">' + esc(item.title || "未命名課程") + "</h3>" +
      (meta ? '<p class="zc-meta">' + meta + "</p>" : "") +
      (whenParts ? '<p class="zc-when"><span class="zc-when-date">' + esc(whenParts.date) + '</span>' + (whenParts.time ? '<span class="zc-when-time">' + esc(whenParts.time) + "</span>" : "") + "</p>" : "") +
      coach +
      '<div class="zc-foot">' +
      '<span class="zc-cta">' + ctaText + "</span>" +
      "</div></div></a>"
    );
  }

  function mount(el, items, opts) {
    if (!el) return;
    el.innerHTML = (items || []).map(function (x) {
      return html(x, opts);
    }).join("");
    el.querySelectorAll(".zc-card[data-href]").forEach(function (card) {
      var go = function () {
        location.href = card.getAttribute("data-href");
      };
      card.addEventListener("click", function (e) {
        if (e.target.closest("a,button")) return;
        go();
      });
      card.addEventListener("keydown", function (e) {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          go();
        }
      });
    });
  }

  // 全域委派：任何用 html() 直接插入嘅卡片都撳得
  if (!global.__zcDelegated) {
    global.__zcDelegated = true;
    global.document.addEventListener("click", function (e) {
      var card = e.target.closest && e.target.closest(".zc-card[data-href]");
      if (!card) return;
      if (e.target.closest("a,button")) return;
      global.location.href = card.getAttribute("data-href");
    });
    global.document.addEventListener("keydown", function (e) {
      if (e.key !== "Enter" && e.key !== " ") return;
      var card = e.target.closest && e.target.closest(".zc-card[data-href]");
      if (!card) return;
      e.preventDefault();
      global.location.href = card.getAttribute("data-href");
    });
  }

  global.ZPClassCard = { html: html, mount: mount, cover: cover };
})(window);

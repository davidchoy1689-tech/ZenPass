/**
 * coach-calendar.js — 教練排班日曆（iOS Calendar 風格，2026-11-29 v3）
 *
 * 用法（API 與 v2 相容）：
 *   const cal = CoachCalendar.mount("#calRoot", {
 *     events: [{ id, starts_at|start_time, ends_at|end_time, title, booked, capacity,
 *                venue_name, status, local_date, local_time, local_end_time }],
 *     year, month, selected,
 *     onSelectDate(iso), onAdd(iso), onOpenSession(ev),
 *     onReschedule(session, iso)  // 傳入即有拖放改期
 *     canDrop(session, iso)
 *   });
 *   cal.setEvents(list); cal.select(iso); cal.goto(y, m); cal.setView("month"|"week"|"day");
 *
 * 檢視：
 *   month — 6 週 42 格，有班日子顯示圓點／課堂 chip（桌面），下方當日時段面板；可拖卡去其他日子改期
 *   week  — 7 欄時間格（每欄一日），課堂以彩色區塊按時間定位；左右滑動切換週；tap 日子標題入「日」檢視
 *   day   — 單欄時間格，課堂卡較大；左右滑動切換日
 *   day/week 皆自動調整顯示時段範圍（最早開班前 1 小時 → 最夜收班後 1 小時，最少 8 小時）
 */
(function (global) {
  "use strict";

  var DOW = ["日", "一", "二", "三", "四", "五", "六"];

  function pad(n) { return String(n).padStart(2, "0"); }
  function toISO(y, mIdx, d) { return y + "-" + pad(mIdx + 1) + "-" + pad(d); }
  function parseISO(iso) {
    var p = String(iso || "").split("-").map(Number);
    return { y: p[0] || 1970, m: (p[1] || 1) - 1, d: p[2] || 1 };
  }
  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }
  /** 無 HkTime 時嘅安全 fallback：無時區字串當 UTC，再用 HK 顯示 */
  function hkParts(v) {
    var raw = String(v == null ? "" : v).trim();
    if (!raw) return { date: "", time: "" };
    var d = /[zZ]$|[+-]\d\d:?\d\d$/.test(raw) ? new Date(raw) : new Date(raw.replace(" ", "T") + "Z");
    if (isNaN(d)) return { date: "", time: "" };
    var f = new Date(d.getTime() + 8 * 3600000); // HK 固定 +08:00
    return { date: toISO(f.getUTCFullYear(), f.getUTCMonth(), f.getUTCDate()), time: pad(f.getUTCHours()) + ":" + pad(f.getUTCMinutes()) };
  }
  function isoOf(ev) {
    if (!ev) return "";
    if (ev.local_date && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.local_date))) return String(ev.local_date);
    if (ev.date && /^\d{4}-\d{2}-\d{2}$/.test(String(ev.date))) return String(ev.date);
    if (window.HkTime) return HkTime.dateOf(ev.starts_at || ev.start_time);
    return hkParts(ev.starts_at || ev.start_time).date;
  }
  function hmOf(ev) {
    if (ev && ev.local_time) return String(ev.local_time).slice(0, 5);
    if (ev && ev.time) return String(ev.time).slice(0, 5);
    if (window.HkTime) {
      var lp = HkTime.parts(ev && (ev.starts_at || ev.start_time));
      return lp.time || "";
    }
    return hkParts(ev && (ev.starts_at || ev.start_time)).time;
  }
  /** 完結時間（HH:MM）；無資料回 "" */
  function hmEnd(ev) {
    if (!ev) return "";
    if (ev.local_end_time) return String(ev.local_end_time).slice(0, 5);
    var raw = ev.ends_at || ev.end_time;
    if (!raw) return "";
    if (window.HkTime) {
      var lp = HkTime.parts(raw);
      return lp.time || "";
    }
    return hkParts(raw).time;
  }
  function toMin(hm) {
    var m = /^(\d{1,2}):(\d{2})/.exec(String(hm || ""));
    if (!m) return null;
    return Number(m[1]) * 60 + Number(m[2]);
  }
  function startMin(ev) {
    var v = toMin(hmOf(ev));
    return v == null ? 9 * 60 : v;
  }
  function endMin(ev) {
    var e = toMin(hmEnd(ev));
    var s = startMin(ev);
    if (e == null || e <= s) return s + 60;
    return e;
  }
  /** 補零時／分 → "9:00" 定 "09:00"？用 24 小時制 HH:MM */
  function hhmm(min) {
    var m = ((min % 1440) + 1440) % 1440;
    return pad(Math.floor(m / 60)) + ":" + pad(m % 60);
  }
  /** 由 UTC 毫秒取 HK 當刻嘅分鐘數 */
  function hkNowMinutes() {
    var d = new Date();
    d = new Date(d.getTime() + 8 * 3600000);
    return d.getUTCHours() * 60 + d.getUTCMinutes();
  }
  function hkTodayISO() {
    var d = new Date(Date.now() + 8 * 3600000);
    return toISO(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  }
  function addDays(iso, n) {
    var p = parseISO(iso);
    var d = new Date(p.y, p.m, p.d + n);
    return toISO(d.getFullYear(), d.getMonth(), d.getDate());
  }
  function dayOfWeek(iso) { var p = parseISO(iso); return new Date(p.y, p.m, p.d).getDay(); }
  function startOfWeek(iso) { return addDays(iso, -dayOfWeek(iso)); }
  function isSameMonth(iso, y, m) { var p = parseISO(iso); return p.y === y && p.m === m; }

  /** 該堂預估教練收入（HK$）；cancelled／私人時段唔計 */
  function moneyOf(ev) {
    if (!ev || ev.locked || ev.status === "cancelled") return 0;
    if (ev.amount != null && isFinite(Number(ev.amount))) return Math.round(Number(ev.amount));
    var b = Number(ev.booked || 0), p = Number(ev.price_hkd || 0);
    return Math.round(b * p * 0.8);
  }
  function hkdShort(n) {
    n = Math.round(Number(n) || 0);
    if (n >= 10000) return "$" + (n / 10000).toFixed(n % 10000 === 0 ? 0 : 1) + "萬";
    return "$" + n.toLocaleString("en-HK");
  }

  function isFull(ev) {
    var b = Number(ev.booked || 0), c = Number(ev.capacity || ev.max_participants || 0);
    return c > 0 && b >= c;
  }
  function evClass(ev) {
    if (ev.locked) return "c-lock";
    if (ev.status === "cancelled") return "c-cancel";
    if (isFull(ev)) return "c-full";
    var b = Number(ev.booked || 0), min = Number(ev.min_participants || 1);
    if (b >= min) return "c-ok";
    return "c-warn";
  }

  function mount(rootSel, options) {
    options = options || {};
    var root = typeof rootSel === "string" ? document.querySelector(rootSel) : rootSel;
    if (!root) throw new Error("CoachCalendar: root not found");

    var now = new Date();
    var startISO = options.selected && /^\d{4}-\d{2}-\d{2}$/.test(options.selected)
      ? options.selected
      : toISO(now.getFullYear(), now.getMonth(), now.getDate());

    var state = {
      view: options.view || "month", // month | week | day
      year: options.year || now.getFullYear(),
      month: options.month != null ? Number(options.month) : now.getMonth(),
      cursor: startISO,
      selected: startISO,
      mode: options.mode === "income" ? "income" : "work",
      events: options.events || [],
    };
    var cbs = {
      onSelectDate: options.onSelectDate || function () {},
      onAdd: options.onAdd || function () {},
      onOpenSession: options.onOpenSession || function () {},
      onReschedule: options.onReschedule || null,
      canDrop: options.canDrop || function () { return true; },
      onViewChange: options.onViewChange || function () {},
    };

    root.classList.add("cal-app");
    root.setAttribute("data-mode", state.mode);
    root.innerHTML =
      '<div class="cal-top">' +
        '<div class="cal-seg" role="tablist">' +
          '<button data-cal-view="month" type="button">月</button>' +
          '<button data-cal-view="week" type="button">週</button>' +
          '<button data-cal-view="day" type="button">日</button>' +
        "</div>" +
        '<button class="cal-today-btn" data-act="today" type="button">今日</button>' +
      "</div>" +
      '<div class="cal-header">' +
        '<button class="cal-nav" data-act="prev" type="button" aria-label="上一頁">‹</button>' +
        '<div class="cal-title" data-el="title">—</div>' +
        '<button class="cal-nav" data-act="next" type="button" aria-label="下一頁">›</button>' +
      "</div>" +
      '<div class="cal-sum" data-el="sum" hidden></div>' +
      '<div class="cal-body" data-el="body"></div>';

    var q = function (name) { return root.querySelector('[data-el="' + name + '"]'); };
    var bodyEl = q("body");

    /* ── 事件分組 ─────────────────────────────────── */
    function eventsOn(iso) {
      return state.events
        .filter(function (ev) { return isoOf(ev) === iso; })
        .sort(function (a, b) { return startMin(a) - startMin(b); });
    }
    /* ── 月檢視 ───────────────────────────────────── */
    function renderMonth() {
      var y = state.year, m = state.month;
      var first = new Date(y, m, 1);
      var start = new Date(y, m, 1 - first.getDay());
      var todayISO = hkTodayISO();
      var html = '<div class="cal-dows">' + DOW.map(function (d, i) {
        return '<div class="cal-dow' + (i === 0 ? " sun" : i === 6 ? " sat" : "") + '">' + d + "</div>";
      }).join("") + "</div>" + '<div class="cal-grid">';

      for (var i = 0; i < 42; i++) {
        var dt = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
        var yy = dt.getFullYear(), mm = dt.getMonth(), dd = dt.getDate();
        var iso = toISO(yy, mm, dd);
        var out = mm !== m;
        var dow = dt.getDay();
        var list = eventsOn(iso);
        var cls = ["cal-cell"];
        if (out) cls.push("out");
        if (iso === todayISO) cls.push("today");
        if (iso === state.selected) cls.push("selected");
        if (list.length) cls.push("has");
        if (dow === 0) cls.push("sun");
        if (dow === 6) cls.push("sat");

        var dayMoney = 0;
        list.forEach(function (ev) { dayMoney += moneyOf(ev); });

        if (state.mode === "income") {
          if (dayMoney > 0) cls.push("has-income");
          html += '<div class="' + cls.join(" ") + '" data-iso="' + iso + '" data-out="' + (out ? "1" : "0") + '">' +
            '<div class="cal-daynum">' + dd + "</div>" +
            (dayMoney > 0 ? '<div class="cal-amt">' + hkdShort(dayMoney) + "</div>" : "") +
            (list.length ? '<div class="cal-cnt">' + list.length + " 堂</div>" : "") +
            "</div>";
          continue;
        }

        var dots = list.slice(0, 3).map(function (ev) {
          return '<i class="cal-dot ' + evClass(ev) + '"></i>';
        }).join("");

        var chips = list.slice(0, 2).map(function (ev) {
          var _t = hmOf(ev);
          return '<span class="cal-chip ' + evClass(ev) + '">' + esc((_t ? _t + " " : "") + (ev.title || "課堂")) + "</span>";
        }).join("");

        html += '<div class="' + cls.join(" ") + '" data-iso="' + iso + '" data-out="' + (out ? "1" : "0") + '">' +
          '<div class="cal-daynum">' + dd + "</div>" +
          (dots ? '<div class="cal-dots">' + dots + "</div>" : "") +
          chips +
          "</div>";
      }
      html += "</div>";

      // 當日面板
      var sp = parseISO(state.selected);
      var wd = DOW[dayOfWeek(state.selected)];
      var dayList = eventsOn(state.selected);
      html += '<div class="cal-day-panel">' +
        '<div class="cal-day-head">' +
          "<div><h3>" + (sp.m + 1) + " 月 " + sp.d + " 日（" + wd + "）</h3>" +
          '<div class="cal-sub">' + (dayList.length ? dayList.length + " 個時段" : "未有課堂") + "</div></div>" +
          '<button class="cal-add" data-act="add" type="button">＋ 開班</button>' +
        "</div>";

      if (!dayList.length) {
        html += '<div class="cal-empty-day">呢日未開班<br>撳右上「＋ 開班」加時段</div>';
      } else {
        if (cbs.onReschedule) html += '<div class="cal-dnd-hint">↕️ 按住課堂卡拖去其他日子即可改期</div>';
        html += dayList.map(function (ev) {
          var cancelled = ev.status === "cancelled";
          var b = Number(ev.booked || 0), c = Number(ev.capacity || ev.max_participants || 0);
          return '<div class="cal-session" data-session-id="' + esc(ev.id || "") + '">' +
            '<div class="cal-session-main">' +
              '<div class="t">' + esc(ev.title || "課堂") + (cancelled ? "（已取消）" : "") + "</div>" +
              '<div class="m">🕒 ' + esc(hmOf(ev) || "時間待定") + (hmEnd(ev) ? "–" + esc(hmEnd(ev)) : "") +
                " · 👥 " + b + "/" + (c || "—") +
                (moneyOf(ev) ? ' · <b style="color:#047857">' + hkdShort(moneyOf(ev)) + "</b>" : "") +
                (ev.venue_name ? "<br>📍 " + esc(ev.venue_name) : "") + "</div>" +
              (cbs.onReschedule ? '<div class="grab-hint">⠿ 拖去其他日子改期</div>' : "") +
            "</div>" +
            '<div class="cal-session-actions">' +
              '<button class="primary" data-open-session="' + esc(ev.id || "") + '" type="button">管理</button>' +
            "</div>" +
          "</div>";
        }).join("");
      }
      html += "</div>";
      return html;
    }

    /* ── 週／日 時間格 ─────────────────────────────── */
    function visibleRange(days) {
      var lo = 24 * 60, hi = 0, any = false;
      days.forEach(function (iso) {
        eventsOn(iso).forEach(function (ev) {
          any = true;
          lo = Math.min(lo, startMin(ev));
          hi = Math.max(hi, endMin(ev));
        });
      });
      if (!any) { lo = 7 * 60; hi = 22 * 60; }
      lo = Math.floor(lo / 60) * 60 - 60; // 前留一小時
      hi = Math.ceil(hi / 60) * 60 + 60;
      lo = Math.max(0, lo);
      hi = Math.min(24 * 60, hi);
      if (hi - lo < 8 * 60) {
        hi = Math.min(24 * 60, lo + 8 * 60);
        if (hi - lo < 8 * 60) lo = Math.max(0, hi - 8 * 60);
      }
      return { from: lo, to: hi };
    }

    /** 同一日重疊節數分欄 */
    function pack(evs) {
      var sorted = evs.slice().sort(function (a, b) { return startMin(a) - startMin(b); });
      var groups = [], cur = [], curEnd = -1;
      sorted.forEach(function (ev) {
        var s = startMin(ev), e = endMin(ev);
        if (cur.length && s < curEnd) { cur.push(ev); curEnd = Math.max(curEnd, e); }
        else { if (cur.length) groups.push(cur); cur = [ev]; curEnd = e; }
      });
      if (cur.length) groups.push(cur);
      groups.forEach(function (g) {
        g.forEach(function (ev, i) { ev.__col = i; ev.__cols = g.length; });
      });
      return sorted;
    }

    function timeGrid(days, opts) {
      opts = opts || {};
      var range = visibleRange(days);
      var pxPerMin = opts.pxPerMin || 1.0;  // 每分鐘像素
      var hourH = 60 * pxPerMin;
      var totalH = (range.to - range.from) * pxPerMin;
      var todayISO = hkTodayISO();
      var nowMin = hkNowMinutes();

      var heads = days.map(function (iso, i) {
        var p = parseISO(iso);
        var active = iso === state.selected;
        var isToday = iso === todayISO;
        return '<button class="tg-head' + (active ? " active" : "") + (isToday ? " today" : "") +
          (dayOfWeek(iso) === 0 ? " sun" : dayOfWeek(iso) === 6 ? " sat" : "") +
          '" data-day="' + iso + '" type="button">' +
          '<span class="tg-dow">' + DOW[dayOfWeek(iso)] + "</span>" +
          '<span class="tg-date">' + (p.m + 1) + "/" + p.d + "</span>" +
        "</button>";
      }).join("");

      var gutter = "";
      for (var h = range.from / 60; h <= range.to / 60; h++) {
        if (h === 24) break;
        gutter += '<div class="tg-hour" style="height:' + hourH + 'px"><span>' + pad(h) + ":00</span></div>";
      }
      var lines = "";
      for (var h2 = range.from / 60; h2 < range.to / 60; h2++) {
        lines += '<div class="tg-line" style="top:' + ((h2 * 60 - range.from) * pxPerMin) + 'px"></div>';
      }

      var cols = days.map(function (iso) {
        var evs = pack(eventsOn(iso));
        var blocks = evs.map(function (ev) {
          var s = startMin(ev), e = endMin(ev);
          var top = (s - range.from) * pxPerMin;
          var hgt = Math.max(24, (e - s) * pxPerMin - 2);
          var colsN = ev.__cols || 1, colI = ev.__col || 0;
          var wPct = 100 / colsN;
          var b = Number(ev.booked || 0), c = Number(ev.capacity || ev.max_participants || 0);
          var compact = hgt < 42;
          return '<button class="tg-ev ' + evClass(ev) + (compact ? " compact" : "") + '"' +
            ' style="top:' + top + "px;height:" + hgt + "px;left:calc(" + (colI * wPct) + "% + 2px);width:calc(" + wPct + "% - 4px)\"" +
            ' data-open-session="' + esc(ev.id || "") + '" type="button">' +
            (hmOf(ev) ? '<span class="te-time">' + esc(hmOf(ev)) + "</span>" : "") +
            '<span class="te-title">' + esc(ev.title || "課堂") + "</span>" +
            (compact ? "" :
              (state.mode === "income"
                ? (moneyOf(ev) ? '<span class="te-money">' + hkdShort(moneyOf(ev)) + "</span>" : "")
                : (ev.locked ? "" : '<span class="te-meta">👥 ' + b + "/" + (c || "—") + (ev.venue_name ? " · 📍" + esc(ev.venue_name) : "") + "</span>")
              )
            ) +
          "</button>";
        }).join("");

        var nowLine = (iso === todayISO) ? '<div class="tg-now" style="top:' + ((nowMin - range.from) * pxPerMin) + 'px"><i></i></div>' : "";
        return '<div class="tg-col' + (iso === todayISO ? " today" : "") + '" data-day="' + iso + '">' +
          lines + blocks + nowLine + "</div>";
      }).join("");

      return '<div class="tg-wrap' + (opts.single ? " single" : "") + '">' +
        '<div class="tg-heads" style="' + (opts.single ? "" : "") + '">' +
          '<div class="tg-head-gap"></div>' + heads + "</div>" +
        '<div class="tg-scroll"><div class="tg-gutter">' + gutter + "</div>" +
          '<div class="tg-cols" style="height:' + totalH + 'px">' + cols + "</div></div>" +
      "</div>";
    }

    function renderWeek() {
      var mon = startOfWeek(state.cursor);
      var days = [];
      for (var i = 0; i < 7; i++) days.push(addDays(mon, i));
      return timeGrid(days, { pxPerMin: 0.9 });
    }
    function renderDay() {
      return timeGrid([state.cursor], { pxPerMin: 1.25, single: true }) +
        '<div style="padding:0 14px 14px"><button class="cal-add cal-add-full" data-act="add" type="button">＋ 喺呢日開班</button></div>';
    }

    /* ── 標題 ─────────────────────────────────────── */
    function titleText() {
      var p = parseISO(state.cursor);
      if (state.view === "month") return state.year + " 年 " + (state.month + 1) + " 月";
      if (state.view === "week") {
        var mon = startOfWeek(state.cursor), sun = addDays(mon, 6);
        var a = parseISO(mon), b = parseISO(sun);
        if (a.m === b.m) return (a.m + 1) + " 月 " + a.d + " – " + b.d + " 日";
        return (a.m + 1) + "/" + a.d + " – " + (b.m + 1) + "/" + b.d;
      }
      var d = parseISO(state.cursor);
      return (d.m + 1) + " 月 " + d.d + " 日（" + DOW[dayOfWeek(state.cursor)] + "）";
    }

    /** 收入模式：顯示期內預估收入總額 */
    function updateSummary() {
      var el = q("sum");
      if (!el) return;
      if (state.mode !== "income") { el.hidden = true; el.innerHTML = ""; return; }
      var days = [], label = "";
      if (state.view === "month") {
        var n = new Date(state.year, state.month + 1, 0).getDate();
        for (var i = 1; i <= n; i++) days.push(toISO(state.year, state.month, i));
        label = "本月";
      } else if (state.view === "week") {
        var mon = startOfWeek(state.cursor);
        for (var k = 0; k < 7; k++) days.push(addDays(mon, k));
        label = "本週";
      } else {
        days = [state.cursor];
        label = "當日";
      }
      var total = 0, cnt = 0;
      days.forEach(function (d) {
        eventsOn(d).forEach(function (ev) {
          var m = moneyOf(ev);
          if (m > 0) { total += m; cnt++; }
        });
      });
      el.hidden = false;
      el.innerHTML = '<span class="cs-l">' + label + '收入</span><b>' + hkdShort(total) + "</b>" +
        '<span class="cs-s">' + cnt + " 堂</span>";
    }

    function render() {
      q("title").textContent = titleText();
      Array.prototype.forEach.call(root.querySelectorAll(".cal-seg button"), function (b) {
        b.classList.toggle("on", b.getAttribute("data-cal-view") === state.view);
      });
      root.setAttribute("data-cal-mode", state.view);
      if (state._lastView !== state.view) {
        state._lastView = state.view;
        try { cbs.onViewChange(state.view); } catch (e) {}
      }
      var html = state.view === "month" ? renderMonth() : state.view === "week" ? renderWeek() : renderDay();
      // 保留時間格垂直滾動位置
      var prevScroll = (root.querySelector(".tg-scroll") || {}).scrollTop || 0;
      bodyEl.innerHTML = html;
      var sc = root.querySelector(".tg-scroll");
      if (sc) {
        if (state._firstGrid === undefined) state._firstGrid = true;
        sc.scrollTop = prevScroll || state._lastScroll || 0;
        // 首次進入時間格：捲到最早課堂前
        if (!prevScroll && state.view !== "month") {
          var range = visibleRange(state.view === "day" ? [state.cursor] : (function () {
            var mon = startOfWeek(state.cursor), arr = [];
            for (var i = 0; i < 7; i++) arr.push(addDays(mon, i));
            return arr;
          })());
          var dayEvs = state.view === "day" ? eventsOn(state.cursor) : [];
          var firstMin = dayEvs.length ? Math.min.apply(null, dayEvs.map(startMin)) : range.from;
          var px = state.view === "day" ? 1.25 : 0.9;
          sc.scrollTop = Math.max(0, (firstMin - range.from) * px - 12);
        }
        sc.addEventListener("scroll", function () { state._lastScroll = sc.scrollTop; }, { passive: true });
      }
      updateSummary();
      if (state.view === "month" && cbs.onReschedule) bindDragHandles(bodyEl);
    }

    /* ── 期距移動 ─────────────────────────────────── */
    function shift(dir) {
      if (state.view === "month") {
        var m = state.month + dir, y = state.year;
        while (m < 0) { m += 12; y--; }
        while (m > 11) { m -= 12; y++; }
        state.month = m; state.year = y;
      } else if (state.view === "week") {
        state.cursor = addDays(state.cursor, dir * 7);
        var p = parseISO(state.cursor); state.year = p.y; state.month = p.m;
      } else {
        state.cursor = addDays(state.cursor, dir);
        var p2 = parseISO(state.cursor); state.year = p2.y; state.month = p2.m;
        state.selected = state.cursor;
      }
      render();
    }

    /* ── 拖放改期（月檢視）────────────────────────── */
    var drag = null, busy = false;
    function clearDropTargets() {
      Array.prototype.forEach.call(root.querySelectorAll(".cal-cell.drop-target,.cal-cell.drop-invalid"), function (c) {
        c.classList.remove("drop-target", "drop-invalid");
      });
    }
    function cellFromPoint(x, y) {
      var node = document.elementFromPoint(x, y);
      return node && node.closest ? node.closest(".cal-cell[data-iso]") : null;
    }
    function endDrag(commit) {
      if (!drag) return;
      var d = drag;
      drag = null;
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("pointercancel", onUp);
      clearDropTargets();
      if (d.ghost && d.ghost.parentNode) d.ghost.parentNode.removeChild(d.ghost);
      if (d.el) d.el.classList.remove("dragging");
      if (!commit || !d.dropIso || d.dropIso === d.fromIso) return;
      if (!cbs.canDrop(d.session, d.dropIso)) { alert("呢日唔可以改期（已過或不可用）。"); return; }
      var label = String(d.session.title || "課堂");
      var t = hmOf(d.session) || "";
      if (!d.session.series_id) {
        if (!window.confirm("將「" + label + "」改去 " + d.dropIso + (t ? "（時間維持 " + t + "）" : "") + "？")) return;
      }
      doReschedule(d.session, d.dropIso);
    }
    function doReschedule(session, newDate) {
      if (busy) return;
      busy = true;
      Promise.resolve()
        .then(function () { return cbs.onReschedule(session, newDate); })
        .then(function () {
          state.events = state.events.map(function (ev) {
            return String(ev.id) === String(session.id) ? Object.assign({}, ev, { date: newDate, local_date: newDate }) : ev;
          });
          state.selected = newDate;
          var p = parseISO(newDate);
          state.year = p.y; state.month = p.m; state.cursor = newDate;
          render();
        })
        .catch(function (e) { alert((e && e.message) || "改期失敗"); render(); })
        .then(function () { busy = false; });
    }
    function onMove(e) {
      if (!drag) return;
      if (!drag.active) {
        if (Math.abs(e.clientX - drag.x) < 8 && Math.abs(e.clientY - drag.y) < 8) return;
        drag.active = true;
        if (drag.el) drag.el.classList.add("dragging");
        var g = document.createElement("div");
        g.className = "cal-drag-ghost";
        g.textContent = (hmOf(drag.session) ? hmOf(drag.session) + " " : "") + (drag.session.title || "課堂");
        document.body.appendChild(g);
        drag.ghost = g;
      }
      if (drag.ghost) { drag.ghost.style.left = e.clientX + "px"; drag.ghost.style.top = e.clientY + "px"; }
      clearDropTargets();
      var cell = cellFromPoint(e.clientX, e.clientY);
      if (!cell) { drag.dropIso = null; return; }
      var iso = cell.getAttribute("data-iso");
      drag.dropIso = iso;
      var ok = iso !== drag.fromIso && cbs.canDrop(drag.session, iso);
      cell.classList.add(ok ? "drop-target" : "drop-invalid");
    }
    function onUp() { endDrag(true); }

    function beginDrag(node, session, e) {
      if (!cbs.onReschedule) return;
      if (e.button != null && e.button !== 0) return;
      var fromIso = isoOf(session) || state.selected;
      drag = { session: session, el: node, fromIso: fromIso, dropIso: null, x: e.clientX, y: e.clientY, active: false, ghost: null };
      document.addEventListener("pointermove", onMove);
      document.addEventListener("pointerup", onUp);
      document.addEventListener("pointercancel", onUp);
    }

    function bindDragHandles(scope) {
      if (!cbs.onReschedule) return;
      Array.prototype.forEach.call(scope.querySelectorAll(".cal-session[data-session-id]"), function (node) {
        var id = node.getAttribute("data-session-id");
        var session = null;
        for (var i = 0; i < state.events.length; i++) if (String(state.events[i].id) === String(id)) { session = state.events[i]; break; }
        if (!session || session.locked) return;
        node.addEventListener("pointerdown", function (e) {
          if (e.target.closest("[data-open-session]")) return;
          beginDrag(node, session, e);
        });
      });
    }

    /** 外部（例如儀錶板「當日時段」清單）都可以做拖放改期來源 */
    function attachDragSource(node, session) {
      if (!node || !session || session.locked || !cbs.onReschedule) return;
      node.style.touchAction = "none";
      node.classList.add("cal-external-drag");
      node.addEventListener("pointerdown", function (e) {
        if (e.target.closest("button,a,input,select,textarea,[data-open-session]")) return;
        beginDrag(node, session, e);
      });
    }

    /* ── 左右滑動切換期距 ─────────────────────────── */
    (function swipe() {
      var x0 = null, y0 = null, t0 = 0;
      bodyEl.addEventListener("touchstart", function (e) {
        if (e.touches.length !== 1) { x0 = null; return; }
        x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; t0 = Date.now();
      }, { passive: true });
      bodyEl.addEventListener("touchend", function (e) {
        if (x0 == null) return;
        var t = e.changedTouches[0];
        var dx = t.clientX - x0, dy = t.clientY - y0;
        x0 = null;
        if (Math.abs(dx) < 55 || Math.abs(dy) > 45 || Date.now() - t0 > 700) return;
        shift(dx < 0 ? 1 : -1);
      }, { passive: true });
    })();

    /* ── 點擊 ─────────────────────────────────────── */
    root.addEventListener("click", function (e) {
      if (drag) return;
      var t = e.target;

      var seg = t.closest("[data-cal-view]");
      if (seg) {
        state.view = seg.getAttribute("data-cal-view");
        if (state.view !== "month") state.cursor = state.selected;
        state._lastScroll = 0;
        render();
        return;
      }

      var act = t.closest("[data-act]");
      if (act) {
        var a = act.getAttribute("data-act");
        if (a === "prev") shift(-1);
        else if (a === "next") shift(1);
        else if (a === "today") {
          var today = hkTodayISO();
          state.cursor = today; state.selected = today;
          var p = parseISO(today); state.year = p.y; state.month = p.m;
          render();
          cbs.onSelectDate(today);
        } else if (a === "add") {
          cbs.onAdd(state.view === "month" ? state.selected : state.cursor);
        }
        return;
      }

      var open = t.closest("[data-open-session]");
      if (open) {
        var id = open.getAttribute("data-open-session");
        var ev = state.events.filter(function (x) { return String(x.id) === String(id); })[0];
        if (ev) cbs.onOpenSession(ev);
        return;
      }

      // 週檢視：tap 日子標題 → 入「日」檢視
      var head = t.closest(".tg-head[data-day]");
      if (head) {
        state.cursor = head.getAttribute("data-day");
        state.selected = state.cursor;
        state.view = "day";
        state._lastScroll = 0;
        render();
        cbs.onSelectDate(state.selected);
        return;
      }

      var cell = t.closest(".cal-cell[data-iso]");
      if (cell) {
        state.selected = cell.getAttribute("data-iso");
        if (cell.getAttribute("data-out") === "1") {
          var pp = parseISO(state.selected);
          state.year = pp.y; state.month = pp.m;
        }
        state.cursor = state.selected;
        render();
        cbs.onSelectDate(state.selected);
        return;
      }
    });

    render();
    return {
      setEvents: function (list) { state.events = list || []; render(); },
      goto: function (y, m) { state.year = y; state.month = m; render(); },
      select: function (iso) {
        if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return;
        state.selected = iso;
        state.cursor = iso;
        var p = parseISO(iso); state.year = p.y; state.month = p.m;
        render();
      },
      attachDragSource: attachDragSource,
      setView: function (v) { if (["month", "week", "day"].indexOf(v) >= 0) { state.view = v; state._lastScroll = 0; render(); } },
      getView: function () { return state.view; },
      setMode: function (m) {
        state.mode = m === "income" ? "income" : "work";
        root.setAttribute("data-mode", state.mode);
        render();
      },
      getMode: function () { return state.mode; },
      getSelected: function () { return state.selected; },
      refresh: render,
      root: root,
    };
  }

  global.CoachCalendar = { mount: mount, toISO: toISO, isoOf: isoOf };
})(window);

/* ZenPass v2 — API client
 * - same-origin /api, JWT (cookie + Bearer), CSRF double-submit, Idempotency-Key
 * - responses are {success:true, ...originalKeys} (see backend response-normalizer)
 */
(function () {
  const API_BASE = "/api";
  let _csrf = null;

  function getToken() { return localStorage.getItem("zenpass_token") || ""; }
  let _sessCache; // undefined = 未載入；null = 未登入；object = 已登入
  function setToken(t) { if (t) { localStorage.setItem("zenpass_token", t); _sessCache = undefined; } }
  function getUser() { try { return JSON.parse(localStorage.getItem("zenpass_user") || "null"); } catch (e) { return null; } }
  function setUser(u) { if (u) localStorage.setItem("zenpass_user", JSON.stringify(u)); }
  async function logout() {
    // 先叫後端清除 HTTP-only cookie，否則下頁會自動復原登入
    try { await req("POST", "/auth/logout", {}); } catch (e) {}
    localStorage.removeItem("zenpass_token");
    localStorage.removeItem("zenpass_user");
    _sessCache = undefined;
    // 教練／場地示範身分亦要清，避免登出後仍帶著舊角色
    localStorage.removeItem("zenpass_coach_id");
    localStorage.removeItem("zenpass_coach_name");
    localStorage.removeItem("imp_mode");
    sessionStorage.clear();
    location.href = "index.html";
  }
  function uuid() { return (crypto && crypto.randomUUID) ? crypto.randomUUID() : ("id-" + Date.now() + "-" + Math.random().toString(16).slice(2)); }

  async function csrf() {
    if (_csrf) return _csrf;
    try {
      const r = await fetch(API_BASE + "/csrf-token", { credentials: "include" });
      const j = await r.json();
      _csrf = j.token || "";
    } catch (e) { _csrf = ""; }
    return _csrf;
  }

  // ---- 重試（指數退避 + full jitter）----
  function zpJitter(attempt, baseMs, maxMs) {
    const cap = Math.min(maxMs, baseMs * Math.pow(2, attempt));
    return Math.floor(Math.random() * (cap + 1));
  }
  function zpRetryableStatus(s) { return s === 408 || s === 429 || s === 502 || s === 503 || s === 504; }
  function zpSleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  async function req(method, path, body, opts) {
    // opts.idempotencyKey：同一次付款嘗試重試時要重用同一個 key（防重複落單）
    const idem = method !== "GET" ? ((opts && opts.idempotencyKey) || uuid()) : null;
    const csrfToken = method !== "GET" ? await csrf() : null;
    async function attempt(useToken) {
      const headers = {};
      if (useToken) {
        const t = getToken();
        if (t) headers["Authorization"] = "Bearer " + t;
      }
      if (method !== "GET") {
        headers["Content-Type"] = "application/json";
        headers["Idempotency-Key"] = idem;
        headers["x-csrf-token"] = csrfToken;
      }
      // 逾時：opts.timeoutMs（0 = 不限）。用 AbortController 真正中斷請求。
      const timeoutMs = opts && opts.timeoutMs != null ? Number(opts.timeoutMs) : 0;
      let timer = null;
      let ctrl = null;
      if (timeoutMs > 0 && typeof AbortController !== "undefined") {
        ctrl = new AbortController();
        timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
      }
      try {
        const res = await fetch(API_BASE + path, {
          method, headers, credentials: "include",
          body: body != null ? JSON.stringify(body) : undefined,
          signal: ctrl ? ctrl.signal : undefined,
        });
        const data = await res.json().catch(() => null);
        return { res, data };
      } catch (e) {
        if (e && e.name === "AbortError") {
          return { res: { ok: false, status: 0, _timeout: true }, data: { error: "連線逾時", code: "TIMEOUT" } };
        }
        return { res: { ok: false, status: 0 }, data: { error: "網絡錯誤，請重試", code: "NETWORK" } };
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    // 重試設定：opts.retry = { maxAttempts, baseMs, maxMs }
    // 安全規則：寫入類（非 GET）冇 Idempotency-Key 就唔自動重試，避免重複落單
    const rc = (opts && opts.retry) || null;
    const idemSafe = method === "GET" || !!idem;
    const maxAttempts = rc && idemSafe ? Math.max(1, Math.min(5, Number(rc.maxAttempts) || 1)) : 1;
    const baseMs = (rc && Number(rc.baseMs)) || 500;
    const maxMs = (rc && Number(rc.maxMs)) || 8000;

    let out = null;
    for (let i = 0; i < 5; i++) {
      out = await attempt(true);
      const retryable = !out.res.ok && (out.res.status === 0 || zpRetryableStatus(out.res.status));
      const inFlight = !out.res.ok && out.res.status === 409 && (out.data && out.data.code) === "IDEMPOTENCY_IN_FLIGHT";
      if (out.res.ok) break;
      // 同一 key 嘅第一個 request 仲處理緊：安全地短暫重試（最多 3 次）
      if (inFlight && i < 2) {
        if (opts && typeof opts.onRetry === "function") {
          try { opts.onRetry({ attempt: i + 2, maxAttempts: 3, waitMs: 600, reason: "idempotency-in-flight" }); } catch (e) {}
        }
        await zpSleep(600);
        continue;
      }
      if (!retryable || i >= maxAttempts - 1) break;
      // 429：優先尊重伺服器 Retry-After / retry_after_sec
      let wait = zpJitter(i, baseMs, maxMs);
      if (out.res.status === 429) {
        const ra = Number((out.data && out.data.retry_after_sec) || (out.res.headers && out.res.headers.get && out.res.headers.get("Retry-After")) || 0);
        if (ra > 0) wait = Math.min(ra * 1000, 15000);
      }
      if (opts && typeof opts.onRetry === "function") {
        try { opts.onRetry({ attempt: i + 2, maxAttempts: maxAttempts, waitMs: wait }); } catch (e) {}
      }
      await zpSleep(wait);
    }
    // 舊／失效 localStorage token：清走，改用 HTTP-only cookie 重試一次（同一 Idempotency-Key）
    const authErr = out.data && (out.data.error === "認證無效或已過期" || out.data.error === "需要登入認證");
    if (authErr && getToken()) {
      try { localStorage.removeItem("zenpass_token"); localStorage.removeItem("zenpass_user"); } catch (e) {}
      out = await attempt(false);
    }
    return { ok: out.res.ok, status: out.res.status, data: out.data };
  }

  // 公開 session 探測：GET /api/session 未登入回 200 { user:null }
  // 好處：匿名訪客唔會喺 console 見到一堆 401，header 仍然識得顯示「登入」
  async function session(force) {
    if (_sessCache !== undefined && !force) return _sessCache;
    const r = await req("GET", "/session");
    const u = (r.ok && r.data && r.data.user) || null;
    _sessCache = u;
    // 只喺伺服器明確回 200 + user:null（token 已失效／被撤銷）才清 token；
    // 網絡錯誤／5xx 唔可以清，否則短暫斷線＝用戶被登出。
    if (r.ok && !u) {
      try { localStorage.removeItem("zenpass_token"); localStorage.removeItem("zenpass_user"); } catch (e) {}
    }
    return u;
  }

  const api = {
    get: (p, o) => req("GET", p, undefined, o),
    post: (p, b, o) => req("POST", p, b, o),
    put: (p, b, o) => req("PUT", p, b, o),
    patch: (p, b, o) => req("PATCH", p, b, o),
    del: (p, b) => req("DELETE", p, b),
    session,
    me: async () => {
      const u = await session();
      return u
        ? { ok: true, status: 200, data: u }
        : { ok: false, status: 401, data: { error: "需要登入認證" } };
    },
    /**
     * 上載檔案（multipart）。回傳 { ok, data }，data.files = [{ url, ... }]
     * 用於教練頭像／證書／場地相片；自動帶 JWT + CSRF。
     */
    upload: async (files) => {
      const list = Array.isArray(files) ? files : [files];
      const fd = new FormData();
      for (const f of list) fd.append("files", f);
      const token = getToken();
      const headers = {};
      if (token) headers.Authorization = "Bearer " + token;
      headers["x-csrf-token"] = await csrf();
      try {
        const res = await fetch(API_BASE + "/upload", {
          method: "POST",
          headers,
          credentials: "include",
          body: fd,
        });
        let data = null;
        try { data = await res.json(); } catch (e) {}
        return { ok: res.ok, status: res.status, data: data || {} };
      } catch (e) {
        return { ok: false, status: 0, data: { error: "網絡錯誤，請重試" } };
      }
    },
    login: async (email, password) => {
      const r = await req("POST", "/auth/login", { email, password });
      // login 係 public path，唔需要 CSRF；但 req() 會照攞，無害
      if (r.ok && r.data) {
        if (r.data.token) setToken(r.data.token);
        if (r.data.user) setUser(r.data.user);
      }
      return r;
    },
    logout,
    newOpKey: uuid,
    getToken, setToken, getUser, setUser,
    isLoggedIn: () => !!getToken(),
    // 需要登入先做 -> 未登入跳去 login
    requireLogin: (next) => {
      if (!api.isLoggedIn()) { location.href = "login.html?next=" + encodeURIComponent(next || "my.html"); return false; }
      return true;
    },
  };

  // helpers
  window.api = api;
  window.esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  // price_hkd → credits。最多 2 位小數，唔強制尾零（$145→14.5，$72.5→7.25，$140→14）。
  window.cr = (hkd) => {
    if (hkd == null || hkd === "") return "";
    const v = Math.round((Number(hkd) / 10) * 100) / 100;
    if (!Number.isFinite(v)) return "";
    return String(parseFloat(v.toFixed(2)));
  };
  window.hkd = (n) => (n == null ? "" : "HK$" + Number(n).toLocaleString());
  // ── 時間正規化（2026-11-13 統一）────────────────────────────────
  // DB 內有兩種格式：帶 Z（UTC）同無時區（舊資料）。無時區一律當 UTC，
  // 再用 Asia/Hong_Kong 輸出，避免「10:30 顯示成 02:30」。
  window.zpParseTime = (s) => {
    if (s == null || s === "") return null;
    let t = String(s).trim();
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(t)) t = t.replace(" ", "T");
    if (!/Z|[+-]\d{2}:?\d{2}$/.test(t)) t += "Z";
    const d = new Date(t);
    return isNaN(d) ? null : d;
  };
  const _zpMD = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Hong_Kong", month: "2-digit", day: "2-digit" });
  const _zpHM = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", minute: "2-digit", hour12: false });
  window.zpTime = (s, e) => {
    const d = window.zpParseTime(s);
    if (!d) return s == null ? "" : String(s);
    const p = {};
    for (const x of _zpMD.formatToParts(d)) p[x.type] = x.value;
    let out = `${p.month}/${p.day} ${_zpHM.format(d)}`;
    const d2 = window.zpParseTime(e);
    if (d2) out += `–${_zpHM.format(d2)}`;
    return out;
  };
  // 短格式（週X M/D HH:MM–HH:MM），有 end 就自動顯示完堂時間
  const _zpWD = ["日","一","二","三","四","五","六"];
  const _zpParts = (d) => {
    const o = {};
    for (const x of new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Hong_Kong", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hour12: false, weekday: "short",
    }).formatToParts(d)) o[x.type] = x.value;
    return o;
  };
  window.fmtTime = (s, e) => {
    if (!s) return "";
    const d = window.zpParseTime(s);          // 一律 UTC → HKT，唔再受時區偏移影響
    if (!d) return String(s);
    const a = _zpParts(d);
    let out = `週${a.weekday === "Sun" ? "日" : _zpWD[new Date(d.getTime() + 8 * 3600e3).getUTCDay()]} ${Number(a.month)}/${Number(a.day)} ${a.hour}:${a.minute}`;
    const d2 = e ? window.zpParseTime(e) : null;
    if (d2) { const b = _zpParts(d2); out += `–${b.hour}:${b.minute}`; }
    return out;
  };
  // 完整日期（年月日）+ 時間，例：2026年10月20日（週二）19:00–20:00
  window.fmtDateTime = (s, e) => {
    if (!s) return "";
    const d = window.zpParseTime(s);          // 同樣一律 UTC → HKT
    if (!d) return String(s);
    const a = _zpParts(d);
    const wd = _zpWD[new Date(d.getTime() + 8 * 3600e3).getUTCDay()];
    let out = `${a.year}年${Number(a.month)}月${Number(a.day)}日（週${wd}） ${a.hour}:${a.minute}`;
    const d2 = e ? window.zpParseTime(e) : null;
    if (d2) { const b = _zpParts(d2); out += `–${b.hour}:${b.minute}`; }
    return out;
  };
})();

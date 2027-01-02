/**
 * ZenPass 禪流 - 主伺服器入口
 */

require("dotenv").config({ path: __dirname + "/../.env" });

const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const morgan = require("morgan");
const path = require("path");
const helmet = require("helmet");
const compression = require("compression");
const cookieParser = require("cookie-parser");
const {
  generateToken,
  doubleCsrfProtection,
  initCsrf,
} = require("./middleware/csrf");
const logger = require("./services/logger");

// OpenTelemetry（可選）：冇 OTEL_EXPORTER_OTLP_ENDPOINT 就完全關閉，零額外負擔
const tracing = require("./tracing");
tracing.init();
const { sendNotification } = require("./services/notification");
const { processCorporateResets } = require("./services/corporate-reset");
const coachPublicRoutes = require("./routes/coach-public");

// 初始化數據庫
const initDatabase = require("./config/init-db");
initDatabase();

// 必須早過 badminton-teams.ensureSchema()：舊雙引號 RAISE trigger 會令 ALTER TABLE RENAME 失敗。
try {
  const { getDb } = require("./services/database");
  require("./services/financial-protection").repairLegacyQuotedTriggers(getDb());
} catch (e) {
  logger.warn("[PROTECT] legacy trigger repair 失敗: " + e.message);
}

// Phase 4.2 — 確保核銷／防刷 schema 於啟動時就緒（唔等第一個請求）
try {
  const { getDb } = require("./services/database");
  require("./routes/checkin").ensureSchema(getDb());
  require("./services/b2b-corporate").ensureSchema(getDb());
  require("./routes/fps-clearing").ensureSchema(getDb());
  require("./services/marketplace").ensureSchema(getDb());
  require("./services/phone-gate").ensureSchema(getDb());
  require("./services/fulfillment-queue").ensureSchema(getDb());
  require("./routes/roster-offline").ensureSchema(getDb());
  require("./services/quorum-worker").ensureSchema(getDb());
  require("./services/pass-deduction").ensureSchema(getDb());
  require("./services/checkin-access-token").ensureSchema(getDb());
  require("./services/badminton-teams").ensureSchema(getDb());
  require("./services/coach-term").ensureSchema(getDb());
  require("./services/roster-claim").ensureSchema(getDb());
  require("./services/term-booking-link").ensureSchema(getDb());
  require("./services/session-completion").ensureSchema(getDb());
  require("./services/lcsd-favorites").ensureSchema(getDb());
} catch (e) {
  logger.warn("[CHECKIN] schema 初始化失敗: " + e.message);
}

const app = express();
const PORT = process.env.PORT || 3001;

// ===== 信任代理 — Nginx 將 X-Forwarded-For header 傳入，
// Express 必須設定 trust proxy 否則 express-rate-limit 會不斷炒
app.set("trust proxy", "loopback");

// ===== 中介軟體 =====

// Request ID + W3C trace 追蹤（2026-11-14）
// 入站沿用 traceparent；冇就生成。回應帶 X-Request-ID / X-Trace-Id，方便客服引用。
const { randomUUID, randomBytes } = require("crypto");
const { traceMiddleware } = require("./middleware/trace");
app.use((req, res, next) => {
  // 沿用 nginx / 上游嘅 X-Request-ID，令 edge → app 對得返同一條線
  const inbound = req.headers["x-request-id"];
  req.requestId = inbound && String(inbound).length <= 80 ? String(inbound) : randomUUID();
  res.setHeader("X-Request-ID", req.requestId);
  next();
});
app.use(traceMiddleware(logger));
// 業務事件 context（AsyncLocalStorage）：之後 event-log.info() 自動帶 request_id/trace_id
app.use(require("./services/event-log").middleware);
app.use(tracing.syncMiddleware); // OTel 有開時，把 span 的 trace_id/span_id 寫入 log context

// HTTP 請求日誌 (morgan → winston)
app.use(
  morgan(":method :url :status :response-time ms", {
    stream: logger.morganStream,
  }),
);

// CORS 設定 - 支援跨域請求（GitHub Pages → localhost）
app.use(
  cors({
    origin: function (origin, callback) {
      const allowed = [
        "https://zenpass.hk",
        "https://www.zenpass.hk",
        "https://davidchoy1689-tech.github.io",
        "https://davidchoy1689-tech.github.io/ZenPass",
        "http://localhost:8080",
        "http://localhost:9090",
        "http://localhost:8888",
        "http://localhost:3001",
        "http://localhost:3000",
        undefined, // Allow same-origin
      ];

      // 生產環境透過 CORS_ORIGIN env 動態加 domain
      const envOrigin = process.env.CORS_ORIGIN;
      if (envOrigin && allowed.indexOf(envOrigin) === -1) {
        allowed.push(envOrigin);
      }
      if (allowed.indexOf(origin) !== -1 || !origin) {
        callback(null, true);
      } else {
        // Deny: not setting CORS headers → browser blocks the request
        callback(null, false);
      }
    },
    credentials: true,
  }),
);

// Security headers (Helmet) — CSP hardened: no unsafe-eval, nonce for scripts
app.use(
  helmet({
    hsts: false,
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: [
          "'self'",
          "'unsafe-inline'",
          "https://www.googletagmanager.com",
          "https://js.stripe.com",
          "https://accounts.google.com",
          "https://appleid.cdn-apple.com",
          "https://static.hotjar.com",
          "https://cdn.tailwindcss.com",
        ],
        scriptSrcAttr: ["'unsafe-inline'"],
        styleSrc: [
          "'self'",
          // TODO: remove unsafe-inline once all inline styles use nonces
          "'unsafe-inline'",
          "https://cdn.jsdelivr.net",
          "https://fonts.googleapis.com",
          "https://cdn.tailwindcss.com",
        ],
        imgSrc: ["'self'", "https://images.pexels.com", "https://*.googleusercontent.com", "data:", "blob:", "https://picsum.photos"],
        fontSrc: ["'self'", "https://fonts.gstatic.com", "https://cdn.jsdelivr.net"],
        imgSrc: ["'self'", "data:", "blob:", "https:"],
        connectSrc: ["'self'", "https://api.stripe.com", "https://www.google-analytics.com", "https://google-analytics.com"],
        // 🧭 2026-11-29：後台儀表板以同源 iframe 嵌入即時看板（frame-ancestors 仍限制 'self'）
        frameSrc: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: [],
      },
    },
    crossOriginEmbedderPolicy: false,
  }),
);

// Cookie parser — required for CSRF token cookie extraction
app.use(cookieParser());

// Compression middleware (gzip/brotli) — before static file serving
app.use(compression({ threshold: 256, level: 6 }));

// 未登入唔可以攞到後台 HTML（robots.txt 擋唔到直接開網址）
const { adminFromToken } = require("./middleware/auth");
app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  const p = req.path || "";
  const adminPage = p === "/admin" || p === "/admin.html" || /^\/admin-[a-z0-9-]+\.html$/i.test(p);
  if (!adminPage) return next();
  const who = adminFromToken(req.cookies && req.cookies.token);
  if (!who) {
    const nextUrl = encodeURIComponent(p === "/admin" ? "/admin.html" : p);
    return res.redirect(302, "/login.html?next=" + nextUrl);
  }
  // 已登入但唔係管理員：以前回 404「Not found」→ 用戶以為頁面唔存在（2026-12-13 David 中招）
  if (who.forbidden) {
    const nextUrl = encodeURIComponent(p === "/admin" ? "/admin.html" : p);
    return res.redirect(302, "/login.html?next=" + nextUrl + "&forbidden=1");
  }
  if (p === "/admin") return res.redirect(302, "/admin.html");
  next();
});

// 👤 教練公開專頁 /c/:slug — 必須喺靜態檔之前（動態注入 SEO meta）
app.use("/c", coachPublicRoutes.pageRouter);
// 教練專頁動態 OG 圖（Chrome headless 生成，24h 快取）
app.use("/api/og", require("./routes/og-coach"));

// 靜態檔案服務 - 直接 serve ZenPass 前台和管理後台
// ⚠️ 2026-10-23：production web root 係 frontend-v2/，所以一定要優先 serve frontend-v2，
// 否則本機 dev server（直接跑 backend）會 serve 專案根目錄嘅舊版 v1 頁面，
// 造成「改咗但睇唔到」嘅錯覺。只喺 frontend-v2 冇該檔案時才 fallback 去 root。
app.use(express.static(path.join(__dirname, "../../frontend-v2")));
// 2026-12-05：舊版 frontend/ 已移至 _legacy_archive/frontend-v1，不再 serve。
// /admin 由上面的登入閘處理；唔再無條件 301 去 admin.html。
app.use(
  "/uploads",
  express.static(path.join(__dirname, "../uploads"), {
    // 🔒 2026-10-19：唔准瀏覽器猜測 MIME（防上傳內容被當 HTML 執行）
    setHeaders: (res) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Content-Security-Policy", "default-src 'none'; img-src 'self' data:; object-src 'none'");
    },
  }),
);

// ===== 反炒場中介軟體（放在 rate limiter 之後）=====
const { antiScalping, scalpGuard, getSuspensionRoutes } = require("./middleware/anti-scalping");

// 針對 booking 相關 endpoint 啟用反炒場
app.use("/api/bookings", antiScalping);

// 反炒場管理 API（只限 admin）
const { authenticateToken, requireAdmin } = require("./middleware/auth");
app.use("/api/anti-scalping", authenticateToken, requireAdmin, getSuspensionRoutes());

// ===== 細緻 Rate Limiting =====
// 分層限流：Auth > Admin > General API
const windowMinutes = process.env.NODE_ENV === "test" ? 0.1 : 1; // 1 min in dev/prod, 6s in test

// 共享限流 store：有 REDIS_URL + ioredis → Redis（多進程／多機共用）；否則回落記憶體
const { createExpressStore: makeRateStore } = require("./middleware/rate-store");
// 限流上限由後台「⚙️ 系統參數」控制（啟動時讀取 → 改完需重啟 API）
function bootLimit(key, fallback) {
  try {
    const settingsSvc = require("./services/settings-service");
    const { getDb } = require("./services/database");
    const n = settingsSvc.num(getDb(), key, fallback);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  } catch (e) {
    return fallback;
  }
}

// 每個 endpoint 各自獨立限流（Store per-route, not per-path, because we mount at /api/... prefixes）
const authLimiter = rateLimit({
  windowMs: windowMinutes * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 1000 : bootLimit("security.rate_limit_auth_per_min", 10),
  message: { success: false, error: "登入嘗試次數過多，請 1 分鐘後再試" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || req.connection?.remoteAddress || "unknown",
  store: makeRateStore("auth") || undefined,
});

const adminLimiter = rateLimit({
  windowMs: windowMinutes * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 1000 : bootLimit("security.rate_limit_admin_per_min", 180),
  message: { success: false, error: "管理操作請求過多，請稍後再試" },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.ip || req.connection?.remoteAddress || "unknown",
  store: makeRateStore("admin") || undefined,
});

const generalLimiter = rateLimit({
  // 2026-11-16：100/min 對同一個 NAT（家用／辦公室）多部裝置太緊，
  // 會令正常用戶見到 429（我的預約載入失敗）。放寬至 600/min；
  // 真正防濫用交由 auth / admin / 反炒飛 limiter。
  windowMs: windowMinutes * 60 * 1000,
  max: process.env.NODE_ENV === "test" ? 5000 : bootLimit("security.rate_limit_general_per_min", 600),
  message: { success: false, error: "太多請求，請稍後再試" },
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => req.path === "/api/health" || req.path === "/health",
  keyGenerator: (req) => req.ip || req.connection?.remoteAddress || "unknown",
  store: makeRateStore("general") || undefined,
});

// Apply specific limiters before general one
// Auth endpoints: strict rate limit (10/min) to prevent brute force
app.use("/api/auth/", authLimiter);
// Admin endpoints: moderate limit (30/min)
app.use("/api/admin/", adminLimiter);
// Everything else under /api/: standard limit (100/min)
app.use("/api/", generalLimiter);

// Stripe webhook must receive raw body — register BEFORE express.json()
const paymentsRouter = require("./routes/payments");
function mountStripeWebhook(pathname) {
  app.post(
    pathname,
    express.raw({ type: "application/json" }),
    (req, res, next) => {
      req.url = "/stripe/webhook";
      paymentsRouter(req, res, next);
    },
  );
}
mountStripeWebhook("/api/payments/stripe/webhook");
// Phase 2.1-PROD canonical alias（規格路徑）
mountStripeWebhook("/api/webhooks/stripe");

// Everything else uses JSON body parser
// 📩 WhatsApp Cloud API webhook — 必須喺 express.json() 之前（要 raw body 驗簽）
try {
  app.use("/api/webhook/whatsapp", require("./routes/whatsapp-webhook").createWhatsAppRouter());
} catch (e) {
  console.error("[WA] webhook mount failed:", e.message);
}

app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

// ===== API 回應格式統一中介軟體 =====
const responseNormalizer = require("./middleware/response-normalizer");
app.use("/api", responseNormalizer);

// ===== CSRF Protection =====
// GET /api/session — 公開 session 探測（未登入回 200 user:null，唔會出 401）
// 用途：首頁／探索頁／預約頁判斷「有冇登入」，避免 anonymous 訪客 console 刷 401
app.get("/api/session", require("./middleware/auth").optionalAuth, (req, res) => {
  if (!req.user || !req.user.id) return res.json({ success: true, user: null });
  try {
    const { getDb } = require("./services/database");
    const user = getDb()
      .prepare(
        `SELECT id, email, email_verified, name, phone, avatar_url, credits, membership_type,
                membership_expires_at, is_coach, coach_verified, created_at, role, user_reference,
                points, points_tier, checkin_streak, total_visits, total_spent,
                birth_year, gender, emergency_name, emergency_phone,
                COALESCE(health_declared,0) AS health_declared
         FROM users WHERE id = ?`,
      )
      .get(req.user.id);
    if (!user) return res.json({ success: true, user: null });
    const { permissionsFor } = require("./config/permissions");
    res.json({ success: true, user: { ...user, permissions: permissionsFor(user.role) } });
  } catch (e) {
    res.json({ success: true, user: null });
  }
});

// GET /api/csrf-token — frontend grabs the CSRF token cookie
app.get("/api/csrf-token", (req, res) => {
  generateToken(req, res); // sets cookie + responds with JSON
});

// CSRF protection for state-changing requests on /api routes
// Stripe webhook and public endpoints are exempt
app.use("/api", (req, res, next) => {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") {
    return next();
  }
  // Exempt Stripe webhook endpoint (external callback with built-in signature verification)
  if (req.path === "/payments/stripe/webhook" || req.path === "/webhooks/stripe") {
    return next();
  }
  // Exempt internal server-to-server calls (scheduler / cron).
  // CSRF defends against cross-site *browser* requests. An internal call is a
  // direct loopback connection that carries NO X-Forwarded-For header. External
  // traffic always reaches node through nginx (127.0.0.1 proxy) and therefore
  // always has XFF set, so it is still fully CSRF-protected. A remote attacker
  // hitting the app directly never has a loopback peer address.
  const rawPeer = (req.socket && req.socket.remoteAddress) || "";
  const isLoopback =
    rawPeer === "127.0.0.1" || rawPeer === "::1" || rawPeer === "::ffff:127.0.0.1";
  const viaProxy = Boolean(req.headers["x-forwarded-for"]);
  if (isLoopback && !viaProxy) {
    return next();
  }
  doubleCsrfProtection(req, res, next);
});

// ===== 路由 =====
app.use("/api/auth", require("./routes/auth"));
app.use("/api/auth", require("./routes/auth-otp"));
app.use("/api/users", require("./routes/users"));
// 👥 團隊預訂（hold 住，有需要時 uncomment）
// app.use("/api/me/teammates", require("./routes/teammates"));
app.use("/api/classes", require("./routes/classes"));
app.use("/api", require("./routes/private-slots"));
app.use("/api", require("./routes/buddy"));
app.use("/api", require("./routes/merchant"));
app.use("/api", require("./routes/checkin"));
app.use("/api", require("./routes/b2b"));
app.use("/api", require("./routes/fps-clearing"));
app.use("/api", require("./routes/marketplace"));
app.use("/api", require("./routes/phase21-prod"));
app.use("/api", require("./routes/roster-offline"));
app.use("/api/public/explore", require("./routes/explore-map"));
app.use("/api/public/explore", require("./routes/public-explore"));
app.use("/api/public/lcsd", require("./routes/lcsd-availability"));
app.use("/api/lcsd", require("./routes/lcsd-favorites"));
// 🔁 對外相容 alias：GET /api/schedules → 同 /api/classes 同一套邏輯（外部自動化／B2B 串接慣用 RESTful 命名）
app.use("/api/schedules", require("./routes/classes"));
app.use("/api/bookings", require("./routes/bookings"));
app.use("/api", require("./routes/participants"));
app.use("/api/guest", require("./routes/guest"));
app.use("/api/public", require("./routes/public"));
app.use("/api/calendar", require("./routes/calendar"));
app.use("/api", require("./routes/handbook-p1"));
app.use("/api", require("./routes/coach-announcements"));
// Phase 6.3：示範名單要公開，必須掛喺其他 /api/coach 之前（佢哋全部都 require 登入）
app.use("/api/coach", require("./routes/coach-checkin-walkin"));
app.use("/api", require("./routes/coach-requests"));
app.use("/api", require("./routes/org-funds"));
app.use("/api", require("./routes/inbox")); // token 版現場補錄（要早過全局 auth routers）
app.use("/api", require("./routes/analytics-events")); // 前端匿名事件（無 auth，只收白名單 event）
app.use("/api/coach/ops", require("./routes/coach-ops")); // Phase 6.3 教練作業閉環
app.use("/api/coach/lifecycle", require("./routes/coach-lifecycle")); // Phase 6.6 開通檢核
// 公開教練路由（/list、/apply-public）必須早過下面掛 `router.use(authenticateToken)` 嘅 router，
// 否則未登入申請會收到 401「需要登入認證」，永遠到唔到 coach.js。
app.use("/api/coach", require("./routes/coach"));
app.use("/api/coach", require("./routes/coach-portal"));
app.use("/api/coach", require("./routes/coach-roster"));
app.use("/api/coach", require("./routes/coach-schedule"));
app.use("/api/coach", require("./routes/coach-sandbox"));
app.use("/api/coach", require("./routes/coach-walkin"));
app.use("/api/coach", require("./routes/coach-scheduling"));
app.use("/api/coach", require("./routes/coach-internal"));
app.use("/api/coach", require("./routes/coach-term"));
app.use("/api/student", require("./routes/student-term-leave"));
app.use("/api/coach", require("./routes/coach-roster-admin"));
app.use("/api/coach/session-decisions", require("./routes/coach-session-decision")); // 教練開班決定（照開／取消 100% 退款）
app.use("/api/coaches", coachPublicRoutes.apiRouter);
app.use("/api/memberships", require("./routes/memberships"));
app.use("/api/payments", express.json(), paymentsRouter);
app.use("/api", require("./routes/coach-checkin"));
app.use("/api/coach", require("./routes/coach-earnings"));
app.use("/api/admin/settings", require("./routes/admin-settings"));
app.use("/api/admin", require("./routes/admin-reviews"));
app.use("/api/admin", require("./routes/admin"));
app.use("/api/admin/ops", require("./routes/admin-ops"));
app.use("/api/admin/coach-profiles", require("./routes/admin-coach-profile"));
app.use("/api/admin/coach-registry", require("./routes/admin-coach-registry"));
app.use("/api/guardians", require("./routes/guardians"));
app.use("/api", require("./routes/coach-credentials"));
app.use("/api", require("./routes/agreements"));
app.use("/api", require("./routes/qr"));
app.use("/api", require("./routes/coach-jobs"));
app.use("/api/push", require("./routes/push-public"));
app.use("/api/notifications", require("./routes/notifications"));
app.use("/api/upload", require("./routes/upload"));
app.use("/api/backup", require("./routes/backup"));
app.use("/api/course-contents", require("./routes/course-contents"));
app.use("/api/migrate", require("./routes/migrate"));
app.use("/api/points", require("./routes/points"));
app.use("/api/consultations", require("./routes/consultations"));
app.use("/api/badges", require("./routes/badges"));
app.use("/api/certificates", require("./routes/certificates"));
app.use("/api", require("./routes/two-factor"));
app.use("/api/crm", require("./routes/crm"));
app.use("/api/locations", require("./routes/pos"));
app.use("/api/pos", require("./routes/pos"));
app.use("/api/waitlist", require("./routes/waitlist"));
app.use("/api/passes", require("./routes/passes"));
app.use("/api/payments", require("./routes/pending-ops"));
app.use("/api/activity", require("./routes/activity"));
app.use("/api/ai", require("./routes/ai"));
app.use("/api/ai-class", require("./routes/ai-class"));
app.use("/api/marketing", require("./routes/marketing"));
app.use("/api/promo", require("./routes/promo"));
app.use("/api/ab", require("./routes/ab-test"));
app.use("/api/reporting", require("./routes/reporting"));
app.use("/api/referral", require("./routes/referral"));
app.use("/api/loyalty", require("./routes/loyalty"));
app.use("/api/partner", require("./routes/partner"));
app.use("/api/crawler", require("./routes/crawler"));
app.use("/api/recommendations", require("./routes/recommendations"));
app.use("/api/track", require("./routes/recommendations"));
app.use("/api/pricing", require("./routes/pricing"));
app.use("/api/pricing", require("./routes/pricing-engine"));
app.use("/api/venue-rentals", require("./routes/venue-rentals"));
app.use("/api/badminton-teams", require("./routes/badminton-teams"));
app.use("/api/wallet", require("./routes/wallet"));
app.use("/api/admin", require("./routes/deploy"));
app.use("/api/reviews", require("./routes/verified-reviews"));
app.use("/api/reviews", require("./routes/reviews"));
app.use("/api/mutual-reviews", require("./routes/mutual-reviews"));
app.use("/api/credits", require("./routes/credits"));
app.use("/api/membership-orders", require("./routes/membership-orders"));
app.use("/api/audit", require("./routes/audit").router);
app.use("/api/penalty", require("./routes/penalty"));
app.use("/api/corporate", require("./routes/corporate"));
app.use("/api/school", require("./routes/school"));
app.use("/api/ratings", require("./routes/ratings"));
app.use("/api/wishlist", require("./routes/wishlist"));
app.use("/api/topup", require("./routes/topup"));
app.use("/api/nps", require("./routes/nps"));
app.use("/api/platform", require("./routes/platform"));
app.use("/api/student", require("./routes/student-bookings"));
app.use("/api", require("./routes/student-import"));
app.use("/api", require("./routes/coach-students"));
app.use("/api", require("./routes/roster-claim"));
app.use("/api", require("./routes/referral-rewards"));
app.use("/api/admin", require("./routes/admin-crm"));
app.use("/api/admin", require("./routes/admin-roles"));
app.use("/api/admin", require("./routes/admin-analytics"));
app.use("/api/admin", require("./routes/admin-substitutes"));
app.use("/api/admin", require("./routes/admin-launch-tracker"));
app.use("/api/admin", require("./routes/admin-payouts"));
app.use("/api/admin", require("./routes/admin-risk"));
app.use("/api/admin", require("./routes/admin-emergency"));
app.use("/api/family", require("./routes/family"));
app.use("/api/analytics", require("./routes/pricing-analytics")); // Phase 6.1 定價遙測
app.use("/api/analytics", require("./routes/breakage-analytics")); // Phase 6.2 breakage（唯讀）

// 🚨 極端天氣監察：每 10 分鐘讀天文台，狀態轉變即通知管理員（唔會自動取消課堂）
try {
  require("./services/weather-watch").start(10 * 60 * 1000);
} catch (e) {
  console.error("weather-watch start failed:", e.message);
}

// ===== 健康檢查 =====
const { ok } = require("./services/response");
const os = require("os");

// 2026-12-12：前端診斷用 1px（只寫 log，唔收資料）
app.get("/api/px", (req, res) => {
  try {
    console.log(`[px] page=${String(req.query.p || "").slice(0, 40)} tag=${String(req.query.tag || "").slice(0, 40)} ua=${String(req.get("user-agent") || "").slice(0, 120)}`);
  } catch (e) {}
  res.status(204).end();
});

app.get("/api/health", (req, res) => {
  const dbStatus = { connected: false, error: null };
  let uptime = process.uptime();

  try {
    const Database = require("better-sqlite3");
    const db = new Database(DB_PATH);
    db.pragma("foreign_keys = ON");
    db.prepare("SELECT 1").get();

    // Get DB stats
    const tableCount = db
      .prepare("SELECT COUNT(*) as cnt FROM sqlite_master WHERE type='table'")
      .get().cnt;
    const bookingCount = db
      .prepare("SELECT COUNT(*) as cnt FROM bookings")
      .get().cnt;
    const userCount = db.prepare("SELECT COUNT(*) as cnt FROM users").get().cnt;

    dbStatus.connected = true;
    dbStatus.tables = tableCount;
    dbStatus.bookings = bookingCount;
    dbStatus.users = userCount;
    db.close();
  } catch (err) {
    dbStatus.connected = false;
    dbStatus.error = err.message;
  }

  ok(res, {
    status: dbStatus.connected ? "ok" : "degraded",
    version: "1.0.0",
    name: "ZenPass 禪流 API",
    time: new Date().toISOString(),
    uptime: Math.floor(uptime),
    uptime_human: formatDuration(uptime),
    database: dbStatus,
    memory: {
      free: Math.round(os.freemem() / 1024 / 1024) + " MB",
      total: Math.round(os.totalmem() / 1024 / 1024) + " MB",
      usage:
        Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 100) / 100 +
        " MB",
    },
    platform: {
      node: process.version,
      arch: process.arch,
      hostname: os.hostname(),
    },
    // TODO: Integrate Sentry for production error tracking
    // sentry: process.env.SENTRY_DSN ? { dsn: process.env.SENTRY_DSN, enabled: true } : { enabled: false },
  });
});

function formatDuration(seconds) {
  const d = Math.floor(seconds / 86400);
  const h = Math.floor((seconds % 86400) / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  const parts = [];
  if (d > 0) parts.push(d + "d");
  if (h > 0) parts.push(h + "h");
  if (m > 0) parts.push(m + "m");
  parts.push(s + "s");
  return parts.join(" ");
}

// ===== 404 Catch-all — Serve custom 404.html for unmatched routes =====
app.use((req, res) => {
  if (req.path.startsWith("/api/")) {
    return res
      .status(404)
      .json({ success: false, error: "API endpoint not found" });
  }
  res.status(404).sendFile(path.join(__dirname, "../../frontend-v2/404.html"));
});

// ===== 錯誤處理（集中式） =====
const { errorHandler, AppError } = require("./middleware/error-handler");
app.use(errorHandler);

const DB_PATH =
  process.env.DB_PATH || path.resolve(__dirname, "../data/zenpass.db");

// ===== 定期清理過期嘅 pending_payment（30分鐘未付款就釋放名額）=====
function cleanupExpiredBookings() {
  const Database = require("better-sqlite3");
  const db = new Database(DB_PATH);
  db.pragma("foreign_keys = ON");

  // 統一用 releaseExpiredHolds：會尊重 hold_until／已申報鎖位（60 分鐘）／group_size，
  // 以前自己寫 SQL 固定 15 分鐘＋固定減 1 位，會誤殺已延長／已申報嘅單同漏放同行座位。
  const { releaseExpiredHolds } = require("./services/booking-service");
  const schedules = db
    .prepare("SELECT DISTINCT schedule_id FROM bookings WHERE status = 'pending_payment'")
    .all()
    .map((r) => r.schedule_id)
    .filter(Boolean);
  let released = 0;
  const freed = [];
  for (const sid of schedules) {
    try {
      const r = releaseExpiredHolds(db, sid);
      released += r.changes || 0;
      if (r.seats > 0) freed.push({ sid, seats: r.seats });
    } catch (e) {
      console.error("🧹 releaseExpiredHolds failed:", sid, e.message);
    }
  }

  if (released > 0) {
    console.log("🧹 清理了 " + released + " 個過期未付款預約");
    // 座位已釋放：通知候補（以前過期釋放完全唔通知，候補永遠唔知有位）
    try {
      const { autoNotifyOnCancel } = require("./routes/waitlist");
      for (const f of freed) autoNotifyOnCancel(f.sid, f.seats);
    } catch (e) {
      console.error("🧹 waitlist notify failed:", e.message);
    }
  }
  // ⚠️ 已提交 FPS／PayMe 證明嘅單一律唔自動取消：客人可能已入數，
  // 要等 Admin 核實（後台「待核收款」有提醒）。
  db.close();
}

// 每 5 分鐘清理一次
setInterval(cleanupExpiredBookings, 5 * 60 * 1000);

// 🧹 Idempotency 過期 key（24h）每 6 小時清理一次，防止表無限增長
try {
  const { cleanupExpiredKeys, ensureSchema: ensureIdemSchema } = require("./middleware/idempotency");
  ensureIdemSchema();
  setInterval(cleanupExpiredKeys, 6 * 60 * 60 * 1000);
  setTimeout(cleanupExpiredKeys, 60 * 1000);
} catch (e) { console.error("[IDEMPOTENCY] cleanup schedule failed:", e.message); }
// 啟動時先清理一次
cleanupExpiredBookings();

// ===== 課前 1 小時提醒 =====
function sendClassReminders() {
  const Database = require("better-sqlite3");
  const db = new Database(DB_PATH);
  db.pragma("foreign_keys = ON");

  try {
    // 搵出 1 小時後上堂、狀態 confirmed、仲未提醒過嘅 booking
    const due = db
      .prepare(
        `
      SELECT b.id, b.user_id, b.class_id, b.schedule_id, b.id as booking_id,
             c.title as class_title, c.venue_name,
             cs.start_time, cs.end_time,
             u.name as user_name, u.email as user_email
      FROM bookings b
      JOIN classes c ON b.class_id = c.id
      JOIN class_schedules cs ON b.schedule_id = cs.id
      JOIN users u ON b.user_id = u.id
      WHERE b.status = 'confirmed'
        AND (b.reminder_sent_1h IS NULL OR b.reminder_sent_1h = 0)
        AND datetime(cs.start_time) > datetime('now', '+55 minutes')
        AND datetime(cs.start_time) < datetime('now', '+65 minutes')
    `,
      )
      .all();

    for (const booking of due) {
      try {
        sendNotification("booking.reminder_1h", {
          recipient: booking.user_id,
          data: {
            class_title: booking.class_title,
            date: booking.start_time.split("T")[0],
            time: booking.start_time.split("T")[1]?.slice(0, 5),
            venue: booking.venue_name || "—",
          },
        });
        console.log(
          `⏰ 已發送提醒: ${booking.user_name} → ${booking.class_title}`,
        );

        // Mark as reminded (用 booking_id 防重複發送)
        db.prepare(`UPDATE bookings SET reminder_sent_1h = 1 WHERE id = ?`).run(
          booking.id,
        );
      } catch (e) {
        console.error(`⚠️ 提醒發送失敗 (booking=${booking.id}):`, e.message);
      }
    }

    if (due.length > 0) {
      console.log(`⏰ 發送了 ${due.length} 個課前提醒`);
    }
  } catch (err) {
    console.error("⚠️ 課前提醒排程錯誤:", err.message);
  } finally {
    db.close();
  }
}

// 🔁 2026-10-19：1 小時提醒統一由 scripts/scheduler.js（booking-reminder.js）負責，
// 避免兩個 process 同時查到未標記 booking → 重複發送通知。
// setInterval(sendClassReminders, 5 * 60 * 1000);
// setTimeout(sendClassReminders, 5000);

// ===== 行銷自動化 Cron =====
const marketing = require("./services/marketing");
marketing.startMarketingCron();

// ===== CRM 自動分群 Cron（每小時） =====
const { autoSegmentUsers } = require("./routes/crm");
setInterval(autoSegmentUsers, 60 * 60 * 1000);
autoSegmentUsers();

// ===== 自動通知有大量空位嘅課程 =====
function autoNotifyLargeVacancies() {
  try {
    const { notifyLargeVacancies } = require("./services/vacancy-notify");
    const r = notifyLargeVacancies();
    if (r.classes) {
      console.log(`📢 空位通知：${r.classes} 個課程，${r.notified} 位用戶`);
    }
  } catch (err) {
    console.error("📢 空位通知錯誤:", err.message);
  }
}

// 每 6 小時 check 一次
setInterval(autoNotifyLargeVacancies, 6 * 60 * 60 * 1000);
// 啟動時等 60 秒 check 一次
setTimeout(autoNotifyLargeVacancies, 60 * 1000);

// ===== Corporate Credit 月度重置（每 15 分鐘檢查）=====
setInterval(processCorporateResets, 15 * 60 * 1000);
processCorporateResets();

// ===== 家庭 Pass 到期 sweep（每小時；HKT 日尾後標記 expired）=====
try {
  const passesService = require("./services/passes");
  const runPassExpiry = () => {
    try {
      const db = require("./services/database").getDb();
      const n = passesService.expireDuePasses(db);
      if (n > 0) console.log(`🎫 [PASS EXPIRY] ${n} 張 Pass 已到期`);
    } catch (e) {
      console.error("[PASS EXPIRY] error:", e.message);
    }
  };
  setInterval(runPassExpiry, 60 * 60 * 1000);
  setTimeout(runPassExpiry, 90 * 1000);
} catch (e) {
  console.error("[PASS EXPIRY] mount failed:", e.message);
}

// ===== 完堂自動入帳（上完堂才出糧；每 10 分鐘掃一次）=====
try {
  const { settleDue } = require("./services/coach-settle-due");
  setInterval(() => { if (!global.__zpSettleBusy) { global.__zpSettleBusy = true; try { settleDue(); } catch (e) {} finally { global.__zpSettleBusy = false; } } }, 10 * 60 * 1000);
  setTimeout(() => { try { settleDue(); } catch (e) {} }, 60 * 1000);
} catch (e) {
  console.error("[SETTLE-DUE] mount failed:", e.message);
}

// ===== Phase 4.4 開課門檻仲裁（T-12h）＋ 履約提醒（T-24h / T-2h）=====
try {
  const quorumWorker = require("./services/quorum-worker");
  const notifyWorker = require("./services/notification-worker");
  const qdb = require("./services/database").getDb();
  quorumWorker.ensureSchema(qdb);
  quorumWorker.start(10 * 60 * 1000);
  notifyWorker.start(10 * 60 * 1000);
  setTimeout(() => {
    quorumWorker.runOnce().catch((e) => console.error("[QUORUM] boot:", e.message));
    notifyWorker.runOnce().catch((e) => console.error("[NOTIFY WORKER] boot:", e.message));
  }, 45 * 1000);
} catch (e) {
  console.error("[QUORUM] scheduler mount failed:", e.message);
}

// 羽毛球組隊：開場仍未滿人就退回 Credits（每 5 分鐘；列表／加入亦會掃一次）
try {
  const badmintonTeams = require("./services/badminton-teams");
  const bdb = require("./services/database").getDb();
  badmintonTeams.ensureSchema(bdb);
  setInterval(() => {
    try { badmintonTeams.settleUnfilled(bdb); } catch (e) { console.error("[BADMINTON]", e.message); }
  }, 5 * 60 * 1000);
  setTimeout(() => {
    try { badmintonTeams.settleUnfilled(bdb); } catch (e) { console.error("[BADMINTON] boot:", e.message); }
  }, 50 * 1000);
} catch (e) {
  console.error("[BADMINTON] scheduler mount failed:", e.message);
}

// Phase 2.1-RECON — 掉單補償 Worker（每 5 分鐘，指數退避）＋每日對帳
try {
  const worker = require("./services/fulfillment-worker");
  const recon = require("./services/daily-reconciliation");
  recon.ensureSchema(require("./services/database").getDb());
  worker.start(5 * 60 * 1000);
  // 每小時檢查一次，只喺 HKT 00 時段跑前一日對帳（UNIQUE date 保證 idempotent）
  setInterval(async () => {
    try {
      const hktHour = Number(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Hong_Kong", hour: "2-digit", hour12: false }).format(new Date()));
      if (hktHour !== 0) return;
      await recon.runForDate();
    } catch (e) { console.error("[RECON] daily cron:", e.message); }
  }, 60 * 60 * 1000);
} catch (e) {
  console.error("[FULFILL] scheduler mount failed:", e.message);
}

// Phase 6.0 — 每日財務平帳巡檢（HKT 03:00 跑前一日；寫入 daily_reconciliation_logs）
try {
  const reconWorker = require("./services/reconciliation-worker");
  reconWorker.startHourlyCheck(60 * 60 * 1000);
  console.log("[RECON-6.0] 每日平帳巡檢已排程（HKT 03:00）");
} catch (e) {
  console.error("[RECON-6.0] 排程掛載失敗:", e.message);
}

// ===== Pause 自動恢復排程（每 15 分鐘檢查）=====
function autoResumePausedMemberships() {
  try {
    const { resumeDueMemberships } = require("./services/membership-pause");
    const n = resumeDueMemberships();
    if (n > 0) console.log(`[PAUSE RESUME] 已恢復 ${n} 個暫停會籍`);
  } catch (err) {
    console.error("[PAUSE RESUME] Error:", err.message);
  }
}

setInterval(autoResumePausedMemberships, 15 * 60 * 1000);
autoResumePausedMemberships();

// ===== Loyalty Tier 每月計算排程（每 30 分鐘檢查月份變化）=====
let lastLoyaltyCheckMonth = null;
function checkAndUpdateLoyaltyTiers() {
  try {
    const now = new Date();
    // 用香港時間判斷「1 號」
    const hk = new Date(now.getTime() + 8 * 3600 * 1000);
    const currentMonth = hk.getUTCFullYear() + "-" + (hk.getUTCMonth() + 1);
    if (lastLoyaltyCheckMonth === currentMonth) return;
    if (hk.getUTCDate() !== 1) {
      lastLoyaltyCheckMonth = currentMonth;
      return;
    }
    lastLoyaltyCheckMonth = currentMonth;

    const { refreshMonthlyTiers } = require("./services/loyalty");
    const out = refreshMonthlyTiers(now);
    console.log(
      `[LOYALTY] 每月結算完成（${out.period}）：掃描 ${out.scanned} 人，${out.changed} 人等級有變`,
    );
  } catch (err) {
    console.error("[LOYALTY] Error:", err.message);
  }
}

// Check every 30 minutes (will only run on 1st of month)
setInterval(checkAndUpdateLoyaltyTiers, 30 * 60 * 1000);
setTimeout(checkAndUpdateLoyaltyTiers, 15000);

// ===== Credit 到期預警通知（每小時檢查，28-31 號發送）=====
const { startCreditScheduler } = require("./services/credit-scheduler");
startCreditScheduler();

// 完結時間已過的課堂：自動記錄已完成（不改出席／堂數／付款）
function syncPastClassCompletions() {
  try {
    const { getDb } = require("./services/database");
    const stats = require("./services/session-completion").safeSync(getDb());
    if (stats.sessions_completed || stats.sessions_reopened || stats.classes_completed || stats.classes_reopened) {
      console.log(
        `[COMPLETION] sessions=${stats.sessions_completed} reopened=${stats.sessions_reopened} classes=${stats.classes_completed} class_reopened=${stats.classes_reopened}`,
      );
    }
  } catch (e) {
    console.error("[COMPLETION] sync error:", e.message);
  }
}
setInterval(syncPastClassCompletions, 5 * 60 * 1000);
setTimeout(syncPastClassCompletions, 8000);

// ===== Membership EEGC
function checkExpiringMemberships() {
  try {
    const { checkExpiringMemberships: run } = require("./services/membership-expiry");
    const r = run();
    if (r.notified > 0) console.log(`[MEMBERSHIP CHECK] 已通知 ${r.notified} 位會員即將到期`);
    if (r.expired > 0) console.log(`[MEMBERSHIP CHECK] ${r.expired} 個會籍已過期`);
  } catch (err) {
    console.error("[MEMBERSHIP CHECK] Error:", err.message);
  }
}

setInterval(checkExpiringMemberships, 60 * 60 * 1000);
setTimeout(checkExpiringMemberships, 10000);

// ===== 場地月結單：每月 1 號（HKT）自動電郵上月結算 =====
function sendMonthlyVenueStatements() {
  try {
    const HK = new Date(Date.now() + 8 * 3600 * 1000);
    if (HK.getUTCDate() !== 1) return; // 只喺每月 1 號
    if (HK.getUTCHours() < 9) return; // 早上 9 點後
    const { getDb } = require("./services/database");
    const { emailStatement, prevMonthKey } = require("./services/venue-statement");
    const db = getDb();
    const month = prevMonthKey();
    const marker = "venue.statement.last_sent";
    db.prepare("CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))").run();
    const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(marker);
    if (row && row.value === month) return; // 本月已發
    const venues = db.prepare("SELECT id, name FROM partner_venues WHERE status = 'active' AND email IS NOT NULL AND email != ''").all();
    (async () => {
      let sent = 0;
      for (const v of venues) {
        try {
          const r = await emailStatement(v.id, month);
          if (r && r.sent) sent++;
        } catch (e) {
          console.error("[VENUE-STMT] " + v.id + ":", e.message);
        }
      }
      const exists = db.prepare("SELECT key FROM platform_settings WHERE key = ?").get(marker);
      if (exists) db.prepare("UPDATE platform_settings SET value=?, updated_at=datetime('now') WHERE key=?").run(month, marker);
      else db.prepare("INSERT INTO platform_settings (key,value,description) VALUES (?,?,?)").run(marker, month, "場地月結單最後發送月份");
      console.log(`[VENUE-STMT] ${month} 已發送 ${sent}/${venues.length} 份月結單`);
    })();
  } catch (err) {
    console.error("[VENUE-STMT] Error:", err.message);
  }
}
setInterval(sendMonthlyVenueStatements, 6 * 60 * 60 * 1000);

// ===== 空置時段每日提示（HKT 09:00 後，每場地每日一次）=====
function sendVacancyDigest() {
  try {
    const HK = new Date(Date.now() + 8 * 3600 * 1000);
    if (HK.getUTCHours() < 9) return;
    const today = HK.toISOString().slice(0, 10);
    const { getDb } = require("./services/database");
    const vacancy = require("./services/vacancy");
    const db = getDb();
    db.prepare("CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))").run();
    for (const { venue } of vacancy.listEnabledVenues()) {
      try {
        const marker = `venue.${venue.id}.vacancy_last_digest`;
        const row = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(marker);
        if (row && row.value === today) continue;
        if (row) db.prepare("UPDATE platform_settings SET value=?, updated_at=datetime('now') WHERE key=?").run(today, marker);
        else db.prepare("INSERT INTO platform_settings (key,value,description) VALUES (?,?,?)").run(marker, today, "空置提示最後發送日");
        const data = vacancy.listVacantSchedules({ venueId: venue.id, venueName: venue.name });
        if (!data.slots.length) continue;
        const recipient = venue.owner_id || venue.user_id;
        if (!recipient) continue;
        Promise.resolve(
          sendNotification("venue.vacancy", {
            recipient,
            data: {
              venue_name: venue.name,
              count: data.slots.length,
              url: "/merchant-centre.html",
              slots: data.slots.slice(0, 5).map((s) => ({ title: s.title, start_time: s.start_time, discount_pct: s.discount_pct })),
            },
          }),
        ).catch(() => {});
      } catch (e) {
        console.error("[VACANCY-DIGEST] " + venue.id + ":", e.message);
      }
    }
  } catch (err) {
    console.error("[VACANCY-DIGEST] Error:", err.message);
  }
}
setInterval(sendVacancyDigest, 6 * 60 * 60 * 1000);

// ===== 過期課程自動歸檔（完結超過 7 日）=====
function archiveExpiredClasses() {
  try {
    const { getDb } = require("./services/database");
    const db = getDb();
    const r = db
      .prepare(
        `UPDATE classes
            SET status = 'inactive', updated_at = datetime('now')
          WHERE status = 'active'
            AND COALESCE(booking_open,0) = 1
            AND EXISTS (SELECT 1 FROM class_schedules cs WHERE cs.class_id = classes.id)
            AND (SELECT MAX(cs.end_time) FROM class_schedules cs WHERE cs.class_id = classes.id) < datetime('now','-7 days')`,
      )
      .run();
    if (r.changes) console.log(`[ARCHIVE] 已歸檔 ${r.changes} 個過期課程（保留 7 日後）`);
  } catch (e) {
    console.error("[ARCHIVE] Error:", e.message);
  }
}
setInterval(archiveExpiredClasses, 6 * 60 * 60 * 1000);
setTimeout(archiveExpiredClasses, 20000);

// ===== 積分到期（連續 12 個月無使用）=====
function expireStalePoints() {
  try {
    const { expireInactivePoints } = require("./services/points-expiry");
    const r = expireInactivePoints();
    if (r.results.length) console.log(`[POINTS-EXPIRY] 已處理 ${r.results.length} 位用戶積分到期`);
  } catch (e) {
    console.error("[POINTS-EXPIRY] Error:", e.message);
  }
}
setInterval(expireStalePoints, 6 * 60 * 60 * 1000);
setTimeout(expireStalePoints, 45000);

// ===== 積分到期前 30 日提醒（每 12 小時）=====
function notifyPointsExpiringSoon() {
  try {
    const { notifyExpiringSoon } = require("./services/points-expiry");
    const r = notifyExpiringSoon();
    if (r.notified) console.log(`[POINTS-EXPIRY] 已提醒 ${r.notified} 位用戶積分即將到期`);
  } catch (e) {
    console.error("[POINTS-EXPIRY] notify error:", e.message);
  }
}
setInterval(notifyPointsExpiringSoon, 12 * 60 * 60 * 1000);
setTimeout(notifyPointsExpiringSoon, 60000);

// ===== 錢包對帳巡邏（每 6 小時，每日最多通知一次）=====
function runWalletReconcile() {
  try {
    const { auditWalletBalances } = require("./services/wallet-reconcile");
    const r = auditWalletBalances();
    if (r.mismatches) {
      console.log(`[WALLET] 對帳：${r.checked} 用戶，${r.mismatches} 個不一致`);
    }
  } catch (e) {
    console.error("[WALLET] reconcile error:", e.message);
  }
}
setInterval(runWalletReconcile, 6 * 60 * 60 * 1000);
setTimeout(runWalletReconcile, 90000);

// ===== 通知清理（每日；財務類永久保留）=====
function runNotificationCleanup() {
  try {
    const { cleanupNotifications } = require("./services/notification-cleanup");
    const r = cleanupNotifications();
    if (r.read_deleted || r.unread_deleted) {
      console.log(`[NOTIFY-CLEANUP] 已讀 ${r.read_deleted} / 未讀 ${r.unread_deleted} 條`);
    }
  } catch (e) {
    console.error("[NOTIFY-CLEANUP] error:", e.message);
  }
}
setInterval(runNotificationCleanup, 24 * 60 * 60 * 1000);
setTimeout(runNotificationCleanup, 5 * 60 * 1000);

// ===== 租場完成自動標記（end_time 過去 + 已付款）=====
function completeVenueRentals() {
  try {
    const { getDb } = require("./services/database");
    const db = getDb();
    const r = db
      .prepare(
        `UPDATE venue_rentals SET status='completed'
          WHERE status='confirmed' AND COALESCE(payment_status,'paid')='paid'
            AND datetime(end_time) < datetime('now')`,
      )
      .run();
    if (r.changes) console.log(`[VENUE] 自動完成 ${r.changes} 個租場（可結算）`);
  } catch (e) {
    console.error("[VENUE] complete error:", e.message);
  }
}
setInterval(completeVenueRentals, 60 * 60 * 1000);
setTimeout(completeVenueRentals, 25000);
// ===== Startup Health Check =====
function startupHealthCheck() {
  const checks = {
    database: false,
    stripe_key: false,
    port: false,
  };

  // Check DB
  try {
    const Database = require("better-sqlite3");
    const db = new Database(DB_PATH);
    db.pragma("foreign_keys = ON");
    db.prepare("SELECT 1").get();
    checks.database = true;
    db.close();
  } catch (err) {
    console.error("❌ Startup Check — DB 連線失敗:", err.message);
  }

  // Check Stripe key
  if (
    process.env.STRIPE_SECRET_KEY &&
    process.env.STRIPE_SECRET_KEY !== "sk_test_xxxxxxxxxxxxxxxxxxxx"
  ) {
    checks.stripe_key = true;
  } else {
    console.warn(
      "⚠️ Startup Check — Stripe key 未設定或使用預設值，信用卡付款將使用 dev fallback",
    );
  }

  // Check port (will be checked when listen succeeds)
  checks.port = true;

  const allPassed = Object.values(checks).every((v) => v === true);
  if (allPassed) {
    console.log("✅ 啟動健康檢查：全部通過");
  } else {
    console.warn("⚠️ 啟動健康檢查：部分檢查未通過", JSON.stringify(checks));
  }

  return checks;
}

// ===== 錯誤處理 =====

// Global uncaught exceptions
process.on("uncaughtException", (err) => {
  logger.error("未捕獲異常 (uncaughtException)", {
    error: err.message,
    stack: err.stack,
  });
  // 給 logger 時間寫入，然後優雅重啟
  setTimeout(() => process.exit(1), 1000);
});

process.on("unhandledRejection", (reason) => {
  logger.error("未處理的 Promise 拒絕 (unhandledRejection)", {
    error: reason?.message || reason,
    stack: reason?.stack,
  });
});

// Graceful shutdown
process.on("SIGTERM", () => {
  logger.info("收到 SIGTERM 信號，正在關閉伺服器...");
  server.close(() => process.exit(0));
});

process.on("SIGINT", () => {
  logger.info("收到 SIGINT 信號，正在關閉伺服器...");
  server.close(() => process.exit(0));
});

// ===== 自動備份（啟動時檢查，>24h 無備份就創建）=====
const {
  autoBackupOnStartup,
  scheduleDailyBackup,
} = require("./services/backup");
// 延後 60 秒，確保 API 先開始服務；大 DB 嘅 integrity check 唔應該阻塞開機
setTimeout(() => {
  autoBackupOnStartup().catch((err) =>
    console.error("[BACKUP] autoBackupOnStartup failed:", err.message),
  );
}, 60 * 1000);
// 每日凌晨 3 點自動備份排程
scheduleDailyBackup();

// ===== Schema migrations（additive only） =====
try {
  require("./services/migrate-schema").runMigrations();
} catch (e) {
  console.error("⚠️ Schema migration failed:", e.message);
}

// ===== 安裝金融記錄保護觸發器 =====
try {
  const { installDeleteTriggers } = require("./services/financial-protection");
  installDeleteTriggers();

  // 初始化 blockchain 寫入 hash table
  try {
    const { ensureBlockchainTable } = require("./services/blockchain-audit");
    ensureBlockchainTable();
  } catch (bcErr) {
    console.error("⚠️ Blockchain table init failed:", bcErr.message);
  }
} catch (protectErr) {
  console.error("⚠️ 金融保護 trigger 安裝失敗:", protectErr.message);
}

// ===== 啟動 =====
console.log("🛡️ CSRF protection enabled (Double Submit Cookie)");

// HOST 可設定為 127.0.0.1，令 Node 只聽本機（由 nginx 反向代理），避免直接對公網開放
const HOST = process.env.HOST || "0.0.0.0";

const server = app.listen(PORT, HOST, () => {
  logger.info(`ZenPass 伺服器已啟動`, {
    port: PORT,
    host: HOST,
    env: process.env.NODE_ENV || "development",
    cors: process.env.CORS_ORIGIN || "http://localhost:8080",
  });
  console.log(`
╔═══════════════════════════════════════════╗
║     ZenPass 禪流 API 伺服器已啟動         ║
║     Port: ${PORT}                           ║
║     環境: ${process.env.NODE_ENV || "development"}                    ║
║     前端: ${process.env.CORS_ORIGIN || "http://localhost:8080"}   ║
╚═══════════════════════════════════════════╝
  `);
});

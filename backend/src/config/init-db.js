/**
 * ZenPass 禪流 - 數據庫初始化
 * 建立所有資料表
 */

const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");

const DB_PATH = process.env.DB_PATH || "./data/zenpass.db";

function initDatabase() {
  // Ensure data directory exists
  const dataDir = path.dirname(DB_PATH);
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true });
  }

  const db = new Database(DB_PATH);

  // Enable WAL mode for better performance
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // 舊 trigger 若用雙引號 RAISE 字串，後續 ALTER TABLE RENAME 會失敗。
  try {
    require("../services/financial-protection").repairLegacyQuotedTriggers(db);
  } catch (e) {
    console.error("legacy trigger repair 失敗:", e.message);
  }

  // ===== 用戶表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  description TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      user_reference TEXT,
      email TEXT UNIQUE,
      password_hash TEXT,
      name TEXT NOT NULL,
      phone TEXT,
      avatar_url TEXT,
      auth_provider TEXT DEFAULT 'email' CHECK(auth_provider IN ('email','apple','google')),
      auth_provider_id TEXT,
      credits INTEGER DEFAULT 0,
      membership_type TEXT DEFAULT 'none',
      membership_expires_at TEXT,
      is_coach INTEGER DEFAULT 0,
      coach_verified INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      penalty_consent INTEGER DEFAULT 0,
      agree_terms INTEGER DEFAULT 0
    );
  `);

  // 遷移：users.membership_type CHECK 過時（只准 none/trial/standard/unlimited）→ 重建 users（放寬）
  try {
    const u = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'")
      .get();
    if (u && u.sql && u.sql.includes("membership_type IN ('none','trial','standard','unlimited')")) {
      const objs = db
        .prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='users' AND sql IS NOT NULL AND name<>'users'")
        .all();
      const colList = db
        .prepare("PRAGMA table_info('users')")
        .all()
        .map((c) => '"' + c.name + '"')
        .join(",");
      const newSql = u.sql
        .replace(/CHECK\s*\(\s*membership_type IN \('none','trial','standard','unlimited'\)\s*\)/, "")
        .replace(/^CREATE TABLE users/, "CREATE TABLE users__new");
      const nOld = db.prepare("SELECT COUNT(*) c FROM users").get().c;
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec(newSql);
      db.exec(`INSERT INTO users__new (${colList}) SELECT ${colList} FROM users`);
      db.exec("DROP TABLE users");
      db.exec("ALTER TABLE users__new RENAME TO users");
      for (const o of objs) {
        try {
          db.exec(o.sql);
        } catch (e) {
          /* index/trigger 可能已存在 */
        }
      }
      db.exec("PRAGMA foreign_keys=ON");
      const nNew = db.prepare("SELECT COUNT(*) c FROM users").get().c;
      console.log(`✅ 遷移：重建 users（放寬 membership_type CHECK）；rows ${nOld} → ${nNew}`);
    }
  } catch (e) {
    console.error("users 遷移失敗:", e.message);
  }

  // 遷移：教練公開資料（開班後自動顯示於課程詳情頁）
  // Session 撤銷版本（改密碼／強制登出會 +1）
  try { db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0"); } catch (e) { /* exists */ }
  // 註冊時帶入嘅推薦碼（驗證電郵後自動兌換）
  try { db.exec("ALTER TABLE users ADD COLUMN pending_referral_code TEXT"); } catch (e) { /* exists */ }

  // 🛡️ TOTP 雙因素認證（2026-10-28）
  try { db.exec("ALTER TABLE users ADD COLUMN totp_secret TEXT"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE users ADD COLUMN totp_enabled INTEGER DEFAULT 0"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE users ADD COLUMN totp_backup_codes TEXT"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE users ADD COLUMN totp_enrolled_at TEXT"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE users ADD COLUMN totp_last_used_step INTEGER DEFAULT 0"); } catch (e) { /* exists */ }


  for (const [col, type] of [
    ["coach_headline", "TEXT"],
    ["coach_bio", "TEXT"],
    ["coach_tags", "TEXT"],
    ["coach_languages", "TEXT"],
    ["coach_years", "INTEGER"],
  ]) {
    try { db.exec(`ALTER TABLE users ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  // ===== 教練申請表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_applications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT NOT NULL,
      email TEXT NOT NULL,
      years_experience TEXT,
      specialties TEXT,
      certificates TEXT,
      bio TEXT,
      venue_name TEXT,
      venue_address TEXT,
      venue_photos TEXT,
      facilities TEXT,
      application_reference TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);

  // ===== 兼容升級：coach_applications.application_reference =====
  try { db.exec("ALTER TABLE coach_applications ADD COLUMN application_reference TEXT"); } catch (e) { /* unused */ }

  for (const [col, type] of [
    ["headline", "TEXT"],
    ["languages", "TEXT"],
    ["avatar_url", "TEXT"],
    ["id_doc_url", "TEXT"],
    ["cert_doc_url", "TEXT"],
    ["doc_verified", "INTEGER DEFAULT 0"],
    ["insurance_declared", "INTEGER DEFAULT 0"],
    ["insurance_doc_url", "TEXT"],
    ["insurance_expiry", "TEXT"],
  ]) {
    try { db.exec(`ALTER TABLE coach_applications ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  // 一次性 backfill：已批核教練嘅申請資料 → users 公開 profile
  try {
    const marker = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get("migration.coach_public_profile_v1");
    if (!marker) {
      const rows = db
        .prepare(
          `SELECT a.* FROM coach_applications a
           WHERE a.status = 'approved' AND a.id IN (
             SELECT id FROM coach_applications b WHERE b.user_id = a.user_id
             ORDER BY b.created_at DESC LIMIT 1
           )`,
        )
        .all();
      const upd = db.prepare(
        `UPDATE users SET
           coach_headline = COALESCE(coach_headline, ?),
           coach_bio = COALESCE(coach_bio, ?),
           coach_tags = COALESCE(coach_tags, ?),
           coach_languages = COALESCE(coach_languages, ?),
           coach_years = COALESCE(coach_years, ?)
         WHERE id = ?`,
      );
      let n = 0;
      for (const a of rows) {
        const tags = [a.specialties, a.certificates]
          .filter(Boolean)
          .join(",")
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
          .filter((t, i, arr) => arr.indexOf(t) === i)
          .join(",");
        const years = a.years_experience ? parseInt(a.years_experience, 10) || null : null;
        upd.run(a.headline || null, a.bio || null, tags || null, a.languages || null, years, a.user_id);
        n++;
      }
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        "migration.coach_public_profile_v1",
        new Date().toISOString(),
      );
      if (n) console.log(`✅ 教練公開資料 backfill：${n} 位`);
    }
  } catch (e) {
    console.error("coach_public_profile backfill 失敗:", e.message);
  }

  // ===== 課程表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS classes (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      title TEXT NOT NULL,
      title_en TEXT,
      description TEXT,
      description_en TEXT,
      category TEXT NOT NULL,
      sport_slug TEXT,
      difficulty TEXT DEFAULT 'beginner' CHECK(difficulty IN ('beginner','intermediate','advanced')),
      duration INTEGER NOT NULL,
      max_participants INTEGER DEFAULT 15,
      price_hkd REAL NOT NULL,
      credits_cost INTEGER DEFAULT 0,
      venue_name TEXT,
      venue_address TEXT,
      target_audience TEXT,
      latitude REAL,
      longitude REAL,
      image_url TEXT,
      booking_open INTEGER DEFAULT 1,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','inactive','deleted')),
      is_demo INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
  `);

  // ===== 兼容升級：classes.target_audience（課程對象）=====
  try { db.exec("ALTER TABLE classes ADD COLUMN target_audience TEXT"); } catch (e) { /* exists */ }
  // VIP 優先預約（新課開放頭 N 小時只限 VIP）
  try { db.exec("ALTER TABLE classes ADD COLUMN vip_priority_hours INTEGER DEFAULT 0"); } catch (e) { /* exists */ }
  // ===== 兼容升級：classes.equipment（裝備安排）=====
  try { db.exec("ALTER TABLE classes ADD COLUMN equipment TEXT"); } catch (e) { /* exists */ }

  // ===== 兼容升級：venue_rentals 收款狀態（escrow）=====
  try { db.exec("ALTER TABLE venue_rentals ADD COLUMN payment_status TEXT DEFAULT 'unpaid'"); } catch (e) {}
  try { db.exec("ALTER TABLE venue_rentals ADD COLUMN paid_at TEXT"); } catch (e) {}
  try { db.exec("ALTER TABLE venue_rentals ADD COLUMN payment_method TEXT"); } catch (e) {}

  // ===== 兼容升級：partner_venues 每小時租金（由商戶後台設定）=====
  try { db.exec("ALTER TABLE partner_venues ADD COLUMN rental_price_per_hour REAL DEFAULT 300"); } catch (e) { /* exists */ }
  // 超出標準範圍而獲批嘅租金（admin 審批後寫入）
  try { db.exec("ALTER TABLE partner_venues ADD COLUMN rental_price_exception REAL"); } catch (e) { /* exists */ }

  // ===== 兼容升級：classes.booking_open（是否開放預約）=====
  try { db.exec("ALTER TABLE classes ADD COLUMN booking_open INTEGER DEFAULT 0"); } catch (e) { /* exists */ }
  try {
    // 首階段：只有「身心伸展」相關課程資料係真實 → 開放預約；其餘顯示但唔收預約
    // 只做一次（用 marker），避免日后手動關閉嘅課程被 restart 重新打開
    db.prepare("CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))").run();
    const mk = "migration.booking_open_v1";
    const _cnt = db.prepare("SELECT COUNT(*) AS c FROM classes").get().c;
    if (_cnt > 0 && !db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(mk)) {
      const r = db
        .prepare(
          "UPDATE classes SET booking_open = CASE WHEN (category LIKE '%身心%' OR category LIKE '%伸展%' OR title LIKE '%伸展%') THEN 1 ELSE 0 END",
        )
        .run();
      db.prepare("INSERT OR REPLACE INTO platform_settings (key,value,description) VALUES (?,?,?)").run(mk, "1", "booking_open 初始分配：只開放身心伸展");
      if (r.changes) console.log(`✅ booking_open 初始分配: ${r.changes} 條`);
    }
  } catch (e) { /* 非致命 */ }

  // ===== 兼容升級：classes.district（按課程地區自動分區）=====
  try { db.exec("ALTER TABLE classes ADD COLUMN district TEXT"); } catch (e) { /* exists */ }

  // ==== 多堂期制課程（2026-10-27）====
  try { db.exec("ALTER TABLE classes ADD COLUMN course_type TEXT DEFAULT 'single'"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE classes ADD COLUMN total_sessions INTEGER DEFAULT 1"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE classes ADD COLUMN min_attendance_rate REAL DEFAULT 0.8"); } catch (e) { /* exists */ }
  // 教練可發證項目（JSON array，例如 ["molkky","floor-curling"]）
  try { db.exec("ALTER TABLE coach_credentials ADD COLUMN qualified_sports TEXT DEFAULT NULL"); } catch (e) { /* exists */ }

  // ===== 一次性修復：還原被 7 日歸檔規則誤隱藏嘅「未開放預約」課程 =====
  try {
    db.prepare("CREATE TABLE IF NOT EXISTS platform_settings (key TEXT PRIMARY KEY, value TEXT, description TEXT, created_at TEXT DEFAULT (datetime('now')), updated_at TEXT DEFAULT (datetime('now')))").run();
    const marker = "migration.restore_unopened_classes_20261017";
    const done = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(marker);
    if (!done) {
      const r = db
        .prepare(
          "UPDATE classes SET status='active' WHERE status='inactive' AND COALESCE(booking_open,0)=0 AND updated_at >= datetime('now','-2 days')",
        )
        .run();
      db.prepare("INSERT OR REPLACE INTO platform_settings (key,value,description) VALUES (?,?,?)").run(marker, "1", "還原誤歸檔嘅未開放課程");
      if (r.changes) console.log(`✅ 還原未開放課程: ${r.changes} 條`);
    }
  } catch (e) { /* 非致命 */ }
  try {
    const { resolveDistrict, DISTRICTS } = require("../services/district");
    const _names = new Set(DISTRICTS.map((d) => d.name));
    const _rows = db.prepare("SELECT id, venue_address, venue_name, partner_venue_id, district FROM classes").all();
    const _upd = db.prepare("UPDATE classes SET district = ? WHERE id = ?");
    const _pv = db.prepare("SELECT district FROM partner_venues WHERE id = ?");
    let _n = 0;
    for (const r of _rows) {
      let pvDist = "";
      if (r.partner_venue_id) { try { const p = _pv.get(r.partner_venue_id); if (p && p.district) pvDist = p.district; } catch (e) {} }
      let dist = resolveDistrict(pvDist);
      if (!dist) dist = resolveDistrict([r.venue_address, r.venue_name].filter(Boolean).join(" "));
      if (!dist && r.district && _names.has(r.district)) dist = r.district;
      if (dist && dist !== r.district) { _upd.run(dist, r.id); _n++; }
    }
    if (_n) console.log(`✅ classes.district 標準化: ${_n} 條`);
  } catch (e) { /* 非致命 */ }

  // ===== 課程時間表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS class_schedules (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      recurring TEXT DEFAULT 'none' CHECK(recurring IN ('none','daily','weekly','biweekly')),
      max_participants INTEGER,
      enrolled_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'available' CHECK(status IN ('available','full','cancelled')),
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
  `);

  // ===== 預約表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS bookings (
      id TEXT PRIMARY KEY,
      booking_reference TEXT,
      user_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      payment_type TEXT CHECK(payment_type IN ('single','credits','membership_trial','membership_standard','membership_unlimited','corporate','free','pass')),
      payment_status TEXT DEFAULT 'pending' CHECK(payment_status IN ('pending','paid','refunded','partial_refund','cancelled')),
      amount REAL,
      stripe_payment_intent_id TEXT,
      fps_reference TEXT,
      payme_reference TEXT,
      status TEXT DEFAULT 'pending_payment' CHECK(status IN ('pending_payment','confirmed','attended','cancelled','no_show')),
      reminder_sent_1h INTEGER DEFAULT 0,
      cancel_reason TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (schedule_id) REFERENCES class_schedules(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
  `);

  // 附加欄位（相容升級）
  try {
    const cols = db.prepare("PRAGMA table_info('bookings')").all();
    if (!cols.find((c) => c.name === "reminder_sent_1h")) {
      db.exec(
        "ALTER TABLE bookings ADD COLUMN reminder_sent_1h INTEGER DEFAULT 0",
      );
    }
    // 1 日前提醒（scheduler/booking-reminder.js 需要）
    if (!cols.find((c) => c.name === "reminder_sent_1d")) {
      db.exec(
        "ALTER TABLE bookings ADD COLUMN reminder_sent_1d INTEGER DEFAULT 0",
      );
    }
    // 三人同行／組隊（2026-10-20）
    if (!cols.find((c) => c.name === "group_size")) {
      db.exec("ALTER TABLE bookings ADD COLUMN group_size INTEGER DEFAULT 1");
    }
    if (!cols.find((c) => c.name === "group_invite_code")) {
      db.exec("ALTER TABLE bookings ADD COLUMN group_invite_code TEXT");
    }
    // 手動付款（FPS／PayMe）已提交時間（2026-10-26）
    // 用途：區分「未付款」與「已提交待核實」。payment_status 維持 pending（有 CHECK 約束），
    // 以 payment_reported_at + fps_reference/payme_reference 表達「已提交」。
    if (!cols.find((c) => c.name === "payment_reported_at")) {
      db.exec("ALTER TABLE bookings ADD COLUMN payment_reported_at TEXT DEFAULT NULL");
    }
    // 多堂期制課程（2026-10-27）：出席堂數／是否完成全期
    if (!cols.find((c) => c.name === "sessions_attended")) {
      db.exec("ALTER TABLE bookings ADD COLUMN sessions_attended INTEGER DEFAULT 0");
    }
    if (!cols.find((c) => c.name === "term_completed")) {
      db.exec("ALTER TABLE bookings ADD COLUMN term_completed INTEGER DEFAULT 0");
    }
  } catch (e) {
    // ignore if table already exists
  }

  // 附加欄位：team_booking_id（相容升級）
  try {
    const cols = db.prepare("PRAGMA table_info('bookings')").all();
    if (!cols.find((c) => c.name === "team_booking_id")) {
      db.exec("ALTER TABLE bookings ADD COLUMN team_booking_id TEXT DEFAULT NULL");
    }
  } catch (e) {/* unused /*/}

  // 附加欄位：cancel_reason（相容升級）
  try {
    const cols = db.prepare("PRAGMA table_info('bookings')").all();
    if (!cols.find((c) => c.name === "cancel_reason")) {
      db.exec("ALTER TABLE bookings ADD COLUMN cancel_reason TEXT DEFAULT NULL");
    }
  } catch (e) {/* unused /*/}

  // ===== 用戶同伴列表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_teammates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_teammates_user ON user_teammates(user_id)");
  } catch (e) {/* unused /*/}

  // ===== 預約同伴（Team Booking 關聯）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS booking_teammates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id TEXT NOT NULL,
      teammate_id INTEGER,
      name TEXT NOT NULL,
      phone TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','confirmed','attended','cancelled','no_show')),
      checked_in_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (booking_id) REFERENCES bookings(id) ON DELETE CASCADE,
      FOREIGN KEY (teammate_id) REFERENCES user_teammates(id)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_booking_teammates_booking ON booking_teammates(booking_id)");
  } catch (e) {/* unused /*/}

  // ===== 會籍表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS memberships (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL,
      price_hkd REAL NOT NULL,
      credits_granted INTEGER DEFAULT 0,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','expired','cancelled')),
      stripe_subscription_id TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);

  // 遷移：memberships.type CHECK 過時（只准 trial/standard/unlimited）→ 重建表（放寬）
  try {
    const t = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memberships'")
      .get();
    if (t && t.sql && t.sql.includes("trial','standard','unlimited")) {
      db.exec("PRAGMA foreign_keys=OFF");
      db.exec("ALTER TABLE memberships RENAME TO memberships__old");
      db.exec(`
        CREATE TABLE memberships (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          type TEXT NOT NULL,
          price_hkd REAL NOT NULL,
          credits_granted INTEGER DEFAULT 0,
          start_date TEXT NOT NULL,
          end_date TEXT NOT NULL,
          status TEXT DEFAULT 'active' CHECK(status IN ('active','expired','cancelled')),
          stripe_subscription_id TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          plan_id TEXT,
          paused_until TEXT,
          pause_count INTEGER DEFAULT 0,
          max_pause_days INTEGER DEFAULT 30,
          pause_reason TEXT,
          updated_at TEXT,
          price_hkd_cents INTEGER,
          FOREIGN KEY (user_id) REFERENCES users(id)
        )
      `);
      db.exec(`
        INSERT INTO memberships (id,user_id,type,price_hkd,credits_granted,start_date,end_date,status,stripe_subscription_id,created_at,plan_id,paused_until,pause_count,max_pause_days,pause_reason,updated_at,price_hkd_cents)
        SELECT id,user_id,type,price_hkd,credits_granted,start_date,end_date,status,stripe_subscription_id,created_at,plan_id,paused_until,pause_count,max_pause_days,pause_reason,updated_at,price_hkd_cents FROM memberships__old
      `);
      db.exec("DROP TABLE memberships__old");
      db.exec("CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id)");
      db.exec(`CREATE TRIGGER IF NOT EXISTS trg_memberships_price_hkd_cents_ai AFTER INSERT ON memberships FOR EACH ROW WHEN NEW.price_hkd IS NOT NULL
        BEGIN UPDATE memberships SET price_hkd_cents = CAST(ROUND(NEW.price_hkd*100) AS INTEGER) WHERE id = NEW.id AND (price_hkd_cents IS NULL OR price_hkd_cents != CAST(ROUND(NEW.price_hkd*100) AS INTEGER)); END`);
      db.exec(`CREATE TRIGGER IF NOT EXISTS trg_memberships_price_hkd_cents_au AFTER UPDATE OF price_hkd ON memberships FOR EACH ROW WHEN NEW.price_hkd IS NOT NULL
        BEGIN UPDATE memberships SET price_hkd_cents = CAST(ROUND(NEW.price_hkd*100) AS INTEGER) WHERE id = NEW.id AND (price_hkd_cents IS NULL OR price_hkd_cents != CAST(ROUND(NEW.price_hkd*100) AS INTEGER)); END`);
      db.exec("PRAGMA foreign_keys=ON");
      console.log("✅ 遷移：重建 memberships（放寬 type CHECK）");
    }
  } catch (e) {
    console.error("memberships 遷移失敗:", e.message);
  }

  // ===== 課金交易紀錄 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('membership','credits_topup','single_booking','refund')),
      amount REAL NOT NULL,
      currency TEXT DEFAULT 'HKD',
      payment_method TEXT CHECK(payment_method IN ('stripe','fps','payme','credits','free')),
      stripe_payment_intent_id TEXT,
      fps_reference TEXT,
      payme_reference TEXT,
      status TEXT DEFAULT 'completed' CHECK(status IN ('pending','completed','failed','refunded')),
      description TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);

  // ===== 索引 =====
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id);
    CREATE INDEX IF NOT EXISTS idx_bookings_schedule ON bookings(schedule_id);
    CREATE INDEX IF NOT EXISTS idx_classes_coach ON classes(coach_id);
    CREATE INDEX IF NOT EXISTS idx_classes_category ON classes(category);
    CREATE INDEX IF NOT EXISTS idx_schedules_class ON class_schedules(class_id);
    CREATE INDEX IF NOT EXISTS idx_schedules_time ON class_schedules(start_time);
    CREATE INDEX IF NOT EXISTS idx_memberships_user ON memberships(user_id);
    CREATE INDEX IF NOT EXISTS idx_transactions_user ON transactions(user_id);
  `);

  // ===== 教練收入表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_earnings (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      schedule_id TEXT,
      class_id TEXT,
      class_title TEXT,
      date TEXT NOT NULL,
      enrolled_count INTEGER DEFAULT 0,
      unit_price REAL DEFAULT 0,
      gross_amount REAL DEFAULT 0,
      commission_rate REAL DEFAULT 0.8,
      net_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','paid','cancelled')),
      payout_id TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id),
      FOREIGN KEY (schedule_id) REFERENCES class_schedules(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
  `);

  // ===== 教練提現表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_payouts (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      amount REAL NOT NULL,
      fee REAL DEFAULT 0,
      net_amount REAL NOT NULL,
      payment_method TEXT DEFAULT 'bank' CHECK(payment_method IN ('bank','fps','payme')),
      bank_name TEXT,
      bank_account TEXT,
      bank_code TEXT,
      fps_phone TEXT,
      payme_phone TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','processing','paid','rejected','cancelled')),
      notes TEXT,
      processed_by TEXT,
      processed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
  `);

  // ===== 教練課前提醒（#6）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_class_reminders (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('1d','1h')),
      scheduled_for TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'sending' CHECK(status IN ('sending','sent','failed','skipped')),
      attempts INTEGER DEFAULT 1,
      sent_at TEXT,
      channels TEXT,
      booking_count INTEGER DEFAULT 0,
      last_error TEXT,
      claimed_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE (schedule_id, coach_id, kind)
    );
    CREATE INDEX IF NOT EXISTS idx_coach_reminders_status
      ON coach_class_reminders(status, scheduled_for);

    CREATE TABLE IF NOT EXISTS coach_reminder_prefs (
      coach_id TEXT PRIMARY KEY,
      push_enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // ===== 派 Job（管理員派工作畀所有教練）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_jobs (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      job_date TEXT,
      venue TEXT,
      pay_hkd REAL,
      slots INTEGER DEFAULT 1,
      link TEXT,
      status TEXT DEFAULT 'open' CHECK(status IN ('open','closed','cancelled')),
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS coach_job_responses (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      response TEXT NOT NULL CHECK(response IN ('accepted','declined')),
      note TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(job_id, coach_id),
      FOREIGN KEY (job_id) REFERENCES coach_jobs(id),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
  `);
  // ===== v2.1：Ledger Hold（兩階段轉帳 hold 位）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_holds (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      asset TEXT DEFAULT 'credits',
      state TEXT DEFAULT 'pending' CHECK(state IN ('pending','committed','voided','expired')),
      expires_at TEXT,
      committed_at TEXT,
      voided_at TEXT,
      reason TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_ledger_holds_state ON ledger_holds(state)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_ledger_holds_booking ON ledger_holds(booking_id)");
  } catch (e) { /* indexes optional */ }

  // ===== v2.1：PaymentIntent（統一支付編排）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS payment_intents (
      id TEXT PRIMARY KEY,
      booking_id TEXT UNIQUE,
      user_id TEXT,
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT DEFAULT 'HKD',
      method TEXT,
      psp TEXT,
      psp_ref TEXT,
      state TEXT DEFAULT 'requires_payment' CHECK(state IN ('requires_payment','processing','succeeded','failed','cancelled')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_payment_intents_state ON payment_intents(state)");
  } catch (e) { /* optional */ }

  // ===== v2.1：Booking Events（append-only 狀態 timeline）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS booking_events (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      event TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor TEXT,
      meta TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_booking_events_bid ON booking_events(booking_id)");
  } catch (e) { /* optional */ }

  // ===== v2.1：會籍 Catalog（計劃版本化）+ Entitlements =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS plan_versions (
      id TEXT PRIMARY KEY,
      plan_key TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      price_hkd REAL,
      credits_granted INTEGER,
      features_json TEXT,
      effective_from TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(plan_key, version)
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS entitlements (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value INTEGER DEFAULT 1,
      source TEXT,
      valid_until TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, key)
    );

    -- AI 開班：OCR 自學字典（每次人手修正 → 下次自動套用）
    CREATE TABLE IF NOT EXISTS ocr_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      field TEXT NOT NULL,
      from_text TEXT NOT NULL,
      to_text TEXT NOT NULL,
      hits INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(field, from_text)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_entitlements_user ON entitlements(user_id)");
  } catch (e) { /* optional */ }

  // ===== v2.1：Outbox（可靠事件流 / 非同步消費者）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS outbox_events (
      id TEXT PRIMARY KEY,
      topic TEXT NOT NULL,
      ref_type TEXT,
      ref_id TEXT,
      payload_json TEXT,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','dispatched','failed')),
      attempts INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      dispatched_at TEXT
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_events(status)");
  } catch (e) { /* optional */ }

  // ===== 索引 =====
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_coach_jobs_status ON coach_jobs(status)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_coach_job_resp_job ON coach_job_responses(job_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_coach_job_resp_coach ON coach_job_responses(coach_id)");
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_earnings_coach ON coach_earnings(coach_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_earnings_date ON coach_earnings(date)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_earnings_status ON coach_earnings(status)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_payouts_coach ON coach_payouts(coach_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_payouts_status ON coach_payouts(status)",
    );

    // ===== 教練提現 Reference（相容升級）=====
    try { db.exec("ALTER TABLE coach_payouts ADD COLUMN payout_reference TEXT"); } catch (e) {/* unused /*/}
    try { db.exec("ALTER TABLE coach_payouts ADD COLUMN updated_at TEXT DEFAULT (datetime('now'))"); } catch (e) {/* unused /*/}

    // ===== 教練私人收入表 =====
    db.exec(`
      CREATE TABLE IF NOT EXISTS private_income (
        id TEXT PRIMARY KEY,
        coach_id TEXT NOT NULL,
        date TEXT NOT NULL,
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        category TEXT DEFAULT '其他',
        client_name TEXT,
        client_phone TEXT,
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (coach_id) REFERENCES users(id)
      );
    `);
    try {
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_private_income_coach ON private_income(coach_id)",
      );
    } catch (e) {/* unused /*/}
  } catch (e) {/* unused /*/}

  // ===== 通知記錄表 (in-app 推送) =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS notification_logs (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      event TEXT NOT NULL,
      title TEXT NOT NULL,
      message TEXT,
      data TEXT,
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_notif_user ON notification_logs(user_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_notif_user_read ON notification_logs(user_id, is_read)",
    );
  } catch (e) {/* unused /*/}

  // ===== 站內通知表 (對外的 notification API) =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'general',
      title TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      data TEXT,
      is_read INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_notifications_user ON notifications(user_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_notifications_user_read ON notifications(user_id, is_read)",
    );
  } catch (e) {/* unused /*/}

  // ===== 瀏覽器推送訂閱表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      subscription TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id)",
    );
  } catch (e) {/* unused /*/}

  // ===== 康文署收藏場地同空場提示 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS lcsd_favorite_venues (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      sport TEXT NOT NULL,
      venue_tc TEXT NOT NULL,
      venue_en TEXT,
      district_tc TEXT NOT NULL DEFAULT '',
      district_en TEXT,
      date TEXT NOT NULL DEFAULT '',
      time TEXT NOT NULL DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, sport, venue_tc, district_tc, date, time)
    );
    CREATE INDEX IF NOT EXISTS idx_lcsd_fav_user ON lcsd_favorite_venues(user_id);
    CREATE TABLE IF NOT EXISTS lcsd_availability_alerts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      favorite_id TEXT,
      sport TEXT NOT NULL,
      venue_tc TEXT NOT NULL,
      district_tc TEXT,
      sessions_json TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      lcsd_url TEXT NOT NULL,
      smartplay_url TEXT NOT NULL,
      push_sent INTEGER NOT NULL DEFAULT 0,
      seen INTEGER NOT NULL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_lcsd_alert_user_seen ON lcsd_availability_alerts(user_id, seen);
  `);

  // ===== 課程內容表 (course_contents) =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS course_contents (
      id TEXT PRIMARY KEY,
      course_id TEXT NOT NULL,
      course_number TEXT UNIQUE,
      title TEXT,
      description TEXT,
      rich_content TEXT,
      video_url TEXT,
      images TEXT,
      materials TEXT,
      level TEXT DEFAULT 'beginner'
        CHECK(level IN ('beginner','intermediate','advanced','all_levels')),
      benefits TEXT,
      faqs TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (course_id) REFERENCES classes(id)
    );
  `);

  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_course_contents_course ON course_contents(course_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_course_contents_number ON course_contents(course_number)",
    );
  } catch (e) {/* unused /*/}

  // ===== 積分系統 (Points/Loyalty) - 相容升級 =====
  try {
    db.exec("ALTER TABLE users ADD COLUMN points INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN points_tier TEXT DEFAULT 'bronze'");
  } catch (e) {/* unused /*/}
  try {
    db.exec(
      "ALTER TABLE users ADD COLUMN points_tier_label TEXT DEFAULT '🥉 銅牌'",
    );
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN last_checkin TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN checkin_streak INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN role TEXT DEFAULT 'user'");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN stripe_customer_id TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN stripe_subscription_id TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN auto_renew INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  // 🚨 2026-10-24 已移除：原本 `UPDATE users SET role='admin' WHERE email LIKE '%admin%'`
  // 會令任何註冊 admin@gmail.com 嘅人在下次啟動自動取得後台權限（嚴重提權漏洞）。
  // 角色只可以由 super_admin 經 POST /api/admin/users/:id/role 修改（有 audit）。

  // ===== Subscription Pause - memberships columns =====
  try {
    db.exec("ALTER TABLE memberships ADD COLUMN paused_until TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE memberships ADD COLUMN pause_count INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE memberships ADD COLUMN max_pause_days INTEGER DEFAULT 30");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE memberships ADD COLUMN pause_reason TEXT");
    // updated_at 用 SQLite trigger 自動管理
    try {
      db.exec("ALTER TABLE memberships ADD COLUMN updated_at TEXT");
    } catch (e) { /* already exists */ }
  } catch (e) {/* unused /*/}

  // ===== Loyalty Tier - users column =====
  try {
    db.exec("ALTER TABLE users ADD COLUMN loyalty_tier TEXT DEFAULT 'bronze'");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN monthly_bookings INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  // corporate_members.status（舊 DB 可能冇；查詢依賴 status='active'）
  try {
    db.exec("ALTER TABLE corporate_members ADD COLUMN status TEXT DEFAULT 'active'");
  } catch (e) {/* exists */}

  // 手動等級覆寫（1 = 管理員設定，每月自動計算會跳過）
  try {
    db.exec("ALTER TABLE users ADD COLUMN loyalty_tier_manual INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  // 🔐 帳號啟用狀態（2026-10-24）：主要管理員可停用／刪除後台人員帳號
  try {
    db.exec("ALTER TABLE users ADD COLUMN is_active INTEGER DEFAULT 1");
  } catch (e) {/* exists */}
  // 🧾 學生註冊資料（2026-10-24）：電話必填；以下為選填
  for (const sql of [
    "ALTER TABLE users ADD COLUMN birth_year INTEGER",
    "ALTER TABLE users ADD COLUMN gender TEXT",
    "ALTER TABLE users ADD COLUMN emergency_name TEXT",
    "ALTER TABLE users ADD COLUMN emergency_phone TEXT",
    "ALTER TABLE users ADD COLUMN health_declared INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN health_declared_at TEXT",
    "ALTER TABLE users ADD COLUMN health_75_mode TEXT",
    "ALTER TABLE users ADD COLUMN health_75_note TEXT",
    "ALTER TABLE users ADD COLUMN health_parq_json TEXT",
    "ALTER TABLE users ADD COLUMN health_parq_any_yes INTEGER DEFAULT 0",
    "ALTER TABLE users ADD COLUMN terms_accepted_at TEXT",
  ]) {
    try {
      db.exec(sql);
    } catch (e) {/* exists */}
  }
  // bookings 付款方式／收據（舊 DB 缺欄，FPS/PayMe 提交會 500）
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN payment_method TEXT");
  } catch (e) {/* exists */}
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN receipt_image TEXT");
  } catch (e) {/* exists */}

  // 電郵驗證碼（6 位數字，10 分鐘有效）
  try {
    db.exec("ALTER TABLE users ADD COLUMN verification_code TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN verification_code_expires TEXT");
  } catch (e) {/* unused /*/}

  // ===== CRM 學生管理 =====
  try {
    db.exec("ALTER TABLE users ADD COLUMN tags TEXT DEFAULT ''");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN notes TEXT DEFAULT ''");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN last_visit TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN total_visits INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN total_spent REAL DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN rating REAL DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN lead_source TEXT DEFAULT ''");
  } catch (e) {/* unused /*/}

  // Student notes table (per-coach notes)
  db.exec(`
    CREATE TABLE IF NOT EXISTS student_notes (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (student_id) REFERENCES users(id),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    )
  `);

  // ===== 多場地管理 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      is_primary INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    )
  `);
  try {
    db.exec(
      "ALTER TABLE class_schedules ADD COLUMN location_id TEXT REFERENCES locations(id)",
    );
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE class_schedules ADD COLUMN notes TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE class_schedules ADD COLUMN coach_override_id TEXT");
  } catch (e) {/* unused /*/}
  // 內部班：自有佔位、剩餘席位上架、每堂內容。預設 0，唔改現有公開班的 booking_open。
  try { db.exec("ALTER TABLE class_schedules ADD COLUMN own_reserved INTEGER NOT NULL DEFAULT 0"); } catch (e) {/* unused /*/}
  try { db.exec("ALTER TABLE class_schedules ADD COLUMN platform_listing INTEGER NOT NULL DEFAULT 0"); } catch (e) {/* unused /*/}
  try { db.exec("ALTER TABLE class_schedules ADD COLUMN session_content TEXT"); } catch (e) {/* unused /*/}
  // 工單七：推廣來源追蹤（UTM）
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN utm_source TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN utm_campaign TEXT");
  } catch (e) {/* unused /*/}
  // 工單七：沙盒場地標記（演練豁免 PLI 硬擋）
  try {
    db.exec("ALTER TABLE partner_venues ADD COLUMN is_sandbox INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE partner_venues ADD COLUMN photos_gallery TEXT");
  } catch (e) {/* unused /*/}

  // ===== POS / 銷售記錄 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS sales (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      location_id TEXT,
      type TEXT NOT NULL CHECK(type IN ('class','package','retail','other')),
      item_name TEXT NOT NULL,
      quantity INTEGER DEFAULT 1,
      unit_price REAL NOT NULL,
      total_amount REAL NOT NULL,
      payment_method TEXT,
      customer_name TEXT,
      customer_phone TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id),
      FOREIGN KEY (location_id) REFERENCES locations(id)
    )
  `);

  // ===== 推薦計劃 =====
  try {
    db.exec("ALTER TABLE users ADD COLUMN referral_code TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE users ADD COLUMN referred_by TEXT");
  } catch (e) {/* unused /*/}
  try {
    db.exec(
      "ALTER TABLE users ADD COLUMN referral_credits_earned INTEGER DEFAULT 0",
    );
  } catch (e) {/* unused /*/}

  db.exec(`
    CREATE TABLE IF NOT EXISTS referral_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS referral_redemptions (
      id TEXT PRIMARY KEY,
      referrer_id TEXT NOT NULL,
      referred_user_id TEXT,
      code_used TEXT NOT NULL,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
      reward_given INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (referrer_id) REFERENCES users(id)
    )
  `);

  // ===== 積分交易紀錄 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS points_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('earn','spend')),
      points INTEGER NOT NULL,
      balance_after INTEGER NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('booking','checkin','review','referral','streak_bonus','weekly_bonus','redeem','admin','signup_bonus','other')),
      reference_id TEXT,
      description TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_points_user ON points_transactions(user_id)",
    );
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_points_user_time ON points_transactions(user_id, created_at DESC)",
    );
  } catch (e) {/* unused /*/}

  // ===== 積分獎勵目錄 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS points_rewards (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      points_cost INTEGER NOT NULL,
      reward_type TEXT NOT NULL CHECK(reward_type IN ('discount','credit','free_class','merchandise','other')),
      reward_value TEXT,
      icon TEXT DEFAULT '🎁',
      stock INTEGER DEFAULT -1,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // ===== 積分兌換記錄 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS points_redemptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      reward_id TEXT NOT NULL,
      reward_name TEXT NOT NULL,
      points_spent INTEGER NOT NULL,
      reward_value TEXT,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','used','expired')),
      fulfilled_at TEXT,
      fulfilled_by TEXT,
      expires_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (reward_id) REFERENCES points_rewards(id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_redemptions_user ON points_redemptions(user_id)",
    );
  } catch (e) {/* unused /*/}

  // ===== 預設獎勵種子數據 =====
  const existingRewards = db
    .prepare("SELECT COUNT(*) as count FROM points_rewards")
    .get();
  if (existingRewards.count === 0) {
    const insertReward = db.prepare(`
      INSERT INTO points_rewards (id, name, description, points_cost, reward_type, reward_value, icon)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const rewards = [
      [
        "rwd_01",
        "\$10 折扣碼",
        "下次預約即減 \$10",
        200,
        "discount",
        "10",
        "🎫",
      ],
      [
        "rwd_02",
        "\$25 折扣碼",
        "下次預約即減 \$25",
        450,
        "discount",
        "25",
        "🎫",
      ],
      [
        "rwd_03",
        "5 點 Credits",
        "即時獲得 5 點 Credits",
        800,
        "credit",
        "5",
        "⭐",
      ],
      [
        "rwd_04",
        "10 點 Credits",
        "即時獲得 10 點 Credits",
        1500,
        "credit",
        "10",
        "⭐",
      ],
      [
        "rwd_05",
        "免費堂數 1 堂",
        "免費參加一堂常規課程（任何類別）",
        2000,
        "free_class",
        "1",
        "🏅",
      ],
      [
        "rwd_06",
        "ZenPass 環保袋",
        "限量版 ZenPass 環保購物袋",
        500,
        "merchandise",
        "bag",
        "🛍️",
      ],
      [
        "rwd_07",
        "私人教練體驗 1 節",
        "一對一私人教練體驗課 60 分鐘",
        3500,
        "free_class",
        "pt_session",
        "💪",
      ],
    ];
    const insertMany = db.transaction((rewards) => {
      for (const r of rewards) insertReward.run(...r);
    });
    insertMany(rewards);
    console.log("✅ 已初始化 7 個積分獎勵");
  }

  // ===== 勳章定義表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS badges (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      icon TEXT DEFAULT '🏅',
      category TEXT NOT NULL CHECK(category IN ('attendance','explorer','streak','social','special','district')),
      condition_type TEXT NOT NULL,
      condition_value TEXT NOT NULL,
      sort_order INTEGER DEFAULT 0,
      is_hidden INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // ===== 用戶勳章表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS user_badges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      badge_id TEXT NOT NULL,
      earned_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (badge_id) REFERENCES badges(id),
      UNIQUE(user_id, badge_id)
    );
  `);
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_user_badges_user ON user_badges(user_id)",
    );
  } catch (e) {/* unused /*/}

  // ===== 評價系統 (雙方互評: 學生↔教練) =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS reviews (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      from_user_id TEXT NOT NULL,
      to_user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('student','coach')),
      rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
      comment TEXT DEFAULT '',
      is_anonymous INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (from_user_id) REFERENCES users(id),
      FOREIGN KEY (to_user_id) REFERENCES users(id)
    );
  `);
  // Add reviewed column to bookings if not exist
  try {
    db.exec(
      "ALTER TABLE bookings ADD COLUMN reviewed_student INTEGER DEFAULT 0",
    );
  } catch (e) {/* unused /*/}
  try {
    db.exec("ALTER TABLE bookings ADD COLUMN reviewed_coach INTEGER DEFAULT 0");
  } catch (e) {/* unused /*/}

  // ===== 預設勳章種子數據 =====
  const existingBadges = db
    .prepare("SELECT COUNT(*) as count FROM badges")
    .get();
  if (existingBadges.count === 0) {
    const insertBadge = db.prepare(`
      INSERT INTO badges (id, name, description, icon, category, condition_type, condition_value, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const badges = [
      // 出席類
      [
        "bdg_att_01",
        "初出茅廬",
        "首次完成課程預約",
        "🌱",
        "attendance",
        "total_bookings",
        "1",
        1,
      ],
      [
        "bdg_att_02",
        "運動初心者",
        "完成 10 堂課程",
        "🏃",
        "attendance",
        "total_bookings",
        "10",
        2,
      ],
      [
        "bdg_att_03",
        "運動愛好者",
        "完成 25 堂課程",
        "💪",
        "attendance",
        "total_bookings",
        "25",
        3,
      ],
      [
        "bdg_att_04",
        "運動達人",
        "完成 50 堂課程",
        "🏆",
        "attendance",
        "total_bookings",
        "50",
        4,
      ],
      [
        "bdg_att_05",
        "傳奇運動員",
        "完成 100 堂課程",
        "👑",
        "attendance",
        "total_bookings",
        "100",
        5,
      ],

      // 類別探索類
      [
        "bdg_exp_01",
        "好奇寶寶",
        "嘗試 2 種不同類別課程",
        "🔍",
        "explorer",
        "categories_count",
        "2",
        10,
      ],
      [
        "bdg_exp_02",
        "探索者",
        "嘗試 4 種不同類別課程",
        "🎯",
        "explorer",
        "categories_count",
        "4",
        11,
      ],
      [
        "bdg_exp_03",
        "全能運動員",
        "嘗試全部類別課程",
        "🌟",
        "explorer",
        "categories_count",
        "5",
        12,
      ],

      // 連續挑戰類
      [
        "bdg_str_01",
        "持續努力",
        "連續簽到 3 天",
        "🔥",
        "streak",
        "checkin_streak",
        "3",
        20,
      ],
      [
        "bdg_str_02",
        "一週達人",
        "連續簽到 7 天",
        "🔥",
        "streak",
        "checkin_streak",
        "7",
        21,
      ],
      [
        "bdg_str_03",
        "半個月挑戰",
        "連續簽到 15 天",
        "🌟",
        "streak",
        "checkin_streak",
        "15",
        22,
      ],
      [
        "bdg_str_04",
        "鐵人認證",
        "連續簽到 30 天",
        "💎",
        "streak",
        "checkin_streak",
        "30",
        23,
      ],

      // 社交貢獻類
      [
        "bdg_soc_01",
        "評論家",
        "撰寫 5 個課後評價",
        "⭐",
        "social",
        "reviews_count",
        "5",
        30,
      ],
      [
        "bdg_soc_02",
        "專業評論",
        "撰寫 15 個課後評價",
        "📝",
        "social",
        "reviews_count",
        "15",
        31,
      ],
      [
        "bdg_soc_03",
        "社交蝴蝶",
        "推薦 1 位朋友",
        "👥",
        "social",
        "referrals_count",
        "1",
        32,
      ],
      [
        "bdg_soc_04",
        "人氣王",
        "推薦 3 位朋友",
        "🤝",
        "social",
        "referrals_count",
        "3",
        33,
      ],

      // 特別成就類
      [
        "bdg_spc_01",
        "星光會員",
        "達到銀牌等級",
        "🥈",
        "special",
        "points_tier",
        "silver",
        40,
      ],
      [
        "bdg_spc_02",
        "金牌貴賓",
        "達到金牌等級",
        "🥇",
        "special",
        "points_tier",
        "gold",
        41,
      ],
      [
        "bdg_spc_03",
        "鑽石尊享",
        "達到鑽石等級",
        "💎",
        "special",
        "points_tier",
        "diamond",
        42,
      ],
      [
        "bdg_spc_04",
        "成就大師",
        "獲得 10 個勳章",
        "🥇",
        "special",
        "total_badges",
        "10",
        43,
      ],
      [
        "bdg_spc_05",
        "完美收集",
        "獲得 20 個勳章",
        "🏅",
        "special",
        "total_badges",
        "20",
        44,
      ],

      // 地區打卡類 - 香港18區
      [
        "bdg_dst_01",
        "🌊 中西區",
        "在中西區上過課",
        "🌊",
        "district",
        "district_checkin",
        "中西區",
        60,
      ],
      [
        "bdg_dst_02",
        "🏔️ 東區",
        "在東區上過課",
        "🏔️",
        "district",
        "district_checkin",
        "東區",
        61,
      ],
      [
        "bdg_dst_03",
        "🌳 南區",
        "在南區上過課",
        "🌳",
        "district",
        "district_checkin",
        "南區",
        62,
      ],
      [
        "bdg_dst_04",
        "🏛️ 灣仔區",
        "在灣仔區上過課",
        "🏛️",
        "district",
        "district_checkin",
        "灣仔區",
        63,
      ],
      [
        "bdg_dst_05",
        "🏯 九龍城區",
        "在九龍城區上過課",
        "🏯",
        "district",
        "district_checkin",
        "九龍城區",
        64,
      ],
      [
        "bdg_dst_06",
        "🏭 觀塘區",
        "在觀塘區上過課",
        "🏭",
        "district",
        "district_checkin",
        "觀塘區",
        65,
      ],
      [
        "bdg_dst_07",
        "🛍️ 深水埗區",
        "在深水埗區上過課",
        "🛍️",
        "district",
        "district_checkin",
        "深水埗區",
        66,
      ],
      [
        "bdg_dst_08",
        "🙏 黃大仙區",
        "在黃大仙區上過課",
        "🙏",
        "district",
        "district_checkin",
        "黃大仙區",
        67,
      ],
      [
        "bdg_dst_09",
        "🌆 油尖旺區",
        "在油尖旺區上過課",
        "🌆",
        "district",
        "district_checkin",
        "油尖旺區",
        68,
      ],
      [
        "bdg_dst_10",
        "🏝️ 離島區",
        "在離島區上過課",
        "🏝️",
        "district",
        "district_checkin",
        "離島區",
        69,
      ],
      [
        "bdg_dst_11",
        "🌿 葵青區",
        "在葵青區上過課",
        "🌿",
        "district",
        "district_checkin",
        "葵青區",
        70,
      ],
      [
        "bdg_dst_12",
        "⛰️ 北區",
        "在北區上過課",
        "⛰️",
        "district",
        "district_checkin",
        "北區",
        71,
      ],
      [
        "bdg_dst_13",
        "🌊 西貢區",
        "在西貢區上過課",
        "🌊",
        "district",
        "district_checkin",
        "西貢區",
        72,
      ],
      [
        "bdg_dst_14",
        "🏘️ 沙田區",
        "在沙田區上過課",
        "🏘️",
        "district",
        "district_checkin",
        "沙田區",
        73,
      ],
      [
        "bdg_dst_15",
        "🌸 大埔區",
        "在大埔區上過課",
        "🌸",
        "district",
        "district_checkin",
        "大埔區",
        74,
      ],
      [
        "bdg_dst_16",
        "♨️ 荃灣區",
        "在荃灣區上過課",
        "♨️",
        "district",
        "district_checkin",
        "荃灣區",
        75,
      ],
      [
        "bdg_dst_17",
        "🏖️ 屯門區",
        "在屯門區上過課",
        "🏖️",
        "district",
        "district_checkin",
        "屯門區",
        76,
      ],
      [
        "bdg_dst_18",
        "🌾 元朗區",
        "在元朗區上過課",
        "🌾",
        "district",
        "district_checkin",
        "元朗區",
        77,
      ],
    ];
    const insertMany = db.transaction((badges) => {
      for (const b of badges) insertBadge.run(...b);
    });
    insertMany(badges);
    console.log("✅ 已初始化 " + badges.length + " 個 ZenPass 勳章");
  }

  // ===== Coach Ratings 表（獨立於 reviews，聚焦教練評分）=====
  db.exec(`
    CREATE TABLE IF NOT EXISTS membership_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_key TEXT NOT NULL,
      price_hkd REAL NOT NULL,
      credits_granted INTEGER NOT NULL DEFAULT 0,
      duration_days INTEGER NOT NULL DEFAULT 30,
      method TEXT NOT NULL DEFAULT 'fps',
      reference TEXT,
      receipt_image TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','rejected')),
      note TEXT,
      admin_id TEXT,
      confirmed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_membership_orders_status ON membership_orders(status);

    CREATE TABLE IF NOT EXISTS credit_topup_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount_hkd REAL NOT NULL,
      original_amount_hkd REAL,
      discount_percent REAL DEFAULT 0,
      credits INTEGER NOT NULL DEFAULT 0,
      bonus_credits INTEGER NOT NULL DEFAULT 0,
      method TEXT NOT NULL DEFAULT 'fps',
      reference TEXT,
      receipt_image TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','rejected')),
      note TEXT,
      admin_id TEXT,
      confirmed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_topup_orders_status ON credit_topup_orders(status);

    -- 租場租金超出標準範圍 → 商戶申請，admin 審批（2026-10-19）
    CREATE TABLE IF NOT EXISTS rental_price_requests (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      requested_price REAL NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','cancelled')),
      admin_id TEXT,
      admin_note TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      reviewed_at TEXT,
      FOREIGN KEY (venue_id) REFERENCES partner_venues(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_rental_price_req_status ON rental_price_requests(status);
    CREATE INDEX IF NOT EXISTS idx_rental_price_req_venue ON rental_price_requests(venue_id);

    CREATE TABLE IF NOT EXISTS mutual_reviews (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL CHECK(target_type IN ('venue','coach')),
      target_id TEXT NOT NULL,
      rater_role TEXT NOT NULL CHECK(rater_role IN ('student','coach','venue')),
      rater_id TEXT NOT NULL,
      context_type TEXT NOT NULL CHECK(context_type IN ('booking','rental')),
      context_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
      tags TEXT DEFAULT '',
      reasons TEXT DEFAULT '',
      comment TEXT DEFAULT '',
      visible_at TEXT DEFAULT (datetime('now','+7 days')),
      created_at TEXT DEFAULT (datetime('now')),
      coach_reply TEXT DEFAULT '',
      coach_replied_at TEXT,
      moderation_status TEXT DEFAULT 'visible',
      hidden_reason TEXT,
      hidden_by TEXT,
      hidden_at TEXT
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mutual_unique
      ON mutual_reviews(target_type, target_id, rater_id, context_id);
    CREATE INDEX IF NOT EXISTS idx_mutual_target ON mutual_reviews(target_type, target_id);

    CREATE TABLE IF NOT EXISTS coach_ratings (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      booking_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating >= 1 AND rating <= 5),
      comment TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id),
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_coach_ratings_coach ON coach_ratings(coach_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_coach_ratings_user ON coach_ratings(user_id)");
  } catch (e) {/* unused /*/}

  // ===== Anti-Scalping 反炒場系統表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS vacancy_notices (
      schedule_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      sent_date TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (schedule_id, user_id, sent_date)
    );

    CREATE TABLE IF NOT EXISTS membership_expiry_notices (
      membership_id TEXT NOT NULL,
      end_date TEXT NOT NULL,
      stage TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (membership_id, end_date, stage)
    );

    CREATE TABLE IF NOT EXISTS points_expiry_notices (
      user_id TEXT NOT NULL,
      period TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, period)
    );

    CREATE TABLE IF NOT EXISTS consultations (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('member','vip_guest')),
      period TEXT NOT NULL,
      guest_name TEXT,
      guest_phone TEXT,
      preferred_time TEXT,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','scheduled','completed','cancelled')),
      scheduled_at TEXT,
      admin_id TEXT,
      admin_note TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_consult_user ON consultations(user_id, period);
    CREATE INDEX IF NOT EXISTS idx_consult_status ON consultations(status, created_at);

    CREATE TABLE IF NOT EXISTS suspicious_activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      ip_address TEXT,
      action_type TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 1,
      reason TEXT,
      details TEXT DEFAULT '{}',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  // 會員等級增值折扣欄位（2026-10-18）
  try { db.exec("ALTER TABLE credit_topup_orders ADD COLUMN original_amount_hkd REAL"); } catch (e) {}
  try { db.exec("ALTER TABLE credit_topup_orders ADD COLUMN discount_percent REAL DEFAULT 0"); } catch (e) {}
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_suspicious_user ON suspicious_activity(user_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_suspicious_ip ON suspicious_activity(ip_address)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_suspicious_created ON suspicious_activity(created_at)");
  } catch (e) {/* unused /*/}

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_suspensions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'expired', 'lifted')),
      reason TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_suspensions_user ON user_suspensions(user_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_suspensions_status ON user_suspensions(status)");
  } catch (e) {/* unused /*/}

  db.exec(`
    CREATE TABLE IF NOT EXISTS request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      ip_address TEXT,
      path TEXT,
      method TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_request_log_user ON request_log(user_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_request_log_ip ON request_log(ip_address)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_request_log_created ON request_log(created_at)");
  } catch (e) {/* unused /*/}

  // IPO audit log migration
  try {
    const { migrate: migrateAudit } = require("./migrate-audit");
    migrateAudit();
  } catch (migErr) {
    console.error("⚠️ Audit migration failed:", migErr.message);
  }

  // IPO double-entry ledger migration
  try {
    const { migrate: migrateLedger } = require("./migrate-ledger");
    migrateLedger();
  } catch (migErr) {
    console.error("⚠️ Ledger migration failed:", migErr.message);
  }

  // IPO idempotency + refund migration
  try {
    const {
      migrate: migrateIdemRefund,
    } = require("./migrate-idempotency-refund");
    migrateIdemRefund();
  } catch (migErr) {
    console.error("⚠️ Idempotency/Refund migration failed:", migErr.message);
  }

  // Phase 2: Aggregation platform — partner_venue_id link
  try {
    const { migrate: migrateAgg } = require("./migrate-aggregation");
    migrateAgg();
  } catch (migErr) {
    console.error("⚠️ Aggregation migration failed:", migErr.message);
  }

  // Wallet v2 — source tracking + auto-credit support
  try {
    const { migrate: migrateWallet } = require("./migrate-wallet");
    migrateWallet();
  } catch (migErr) {
    console.error("⚠️ Wallet migration failed:", migErr.message);
  }

  // RBAC v2 — Full role-based access control (10 roles)
  try {
    const { migrate: migrateRbac } = require("./migrate-rbac");
    migrateRbac();
  } catch (migErr) {
    console.error("⚠️ RBAC migration failed:", migErr.message);
  }

  // Corporate Credit System (企業月費制)
  db.exec(`
    CREATE TABLE IF NOT EXISTS corporate_companies (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      contact_email TEXT,
      contact_phone TEXT,
      credit_pool INTEGER DEFAULT 0,
      credit_used INTEGER DEFAULT 0,
      monthly_allocation INTEGER DEFAULT 0,
      employee_count INTEGER DEFAULT 0,
      billing_cycle TEXT DEFAULT 'monthly',
      status TEXT DEFAULT 'active',
      next_reset_at TEXT,
      last_reset_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS corporate_members (
      id TEXT PRIMARY KEY,
      company_id TEXT REFERENCES corporate_companies(id),
      user_id TEXT REFERENCES users(id),
      monthly_credit_used INTEGER DEFAULT 0,
      monthly_limit INTEGER DEFAULT 0,
      monthly_reset_at TEXT,
      role TEXT DEFAULT 'member',
      status TEXT DEFAULT 'active',
      joined_at TEXT DEFAULT (datetime('now'))
    );
  `);
  try { db.exec("ALTER TABLE corporate_members ADD COLUMN status TEXT DEFAULT 'active'"); } catch (e) {/* exists */}
  try { db.exec("ALTER TABLE corporate_companies ADD COLUMN contact_name TEXT"); } catch (e) {/* exists */}
  try { db.exec("ALTER TABLE corporate_members ADD COLUMN updated_at TEXT"); } catch (e) {/* exists */}

  db.exec(`
    CREATE TABLE IF NOT EXISTS booking_payments (
      id TEXT PRIMARY KEY,
      booking_id TEXT,
      amount REAL NOT NULL,
      credits_used INTEGER DEFAULT 0,
      payment_method TEXT,
      status TEXT DEFAULT 'completed',
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 相容升級：email_verified, verification_token
  try { db.exec("ALTER TABLE users ADD COLUMN email_verified INTEGER DEFAULT 0"); } catch (e) {/* unused /*/}
  try { db.exec("ALTER TABLE users ADD COLUMN verification_token TEXT"); } catch (e) {/* unused /*/}
  try { db.exec("ALTER TABLE users ADD COLUMN verification_token_expires TEXT"); } catch (e) {/* unused /*/}

  // 相容升級：plan_id on memberships
  try { db.exec("ALTER TABLE memberships ADD COLUMN plan_id TEXT"); } catch (e) {/* unused /*/}

  // ===== Wishlist 收藏課程表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS wishlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      UNIQUE(user_id, class_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    )
  `);
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_wishlist_user ON wishlist(user_id)");
    db.exec("CREATE INDEX IF NOT EXISTS idx_wishlist_user_class ON wishlist(user_id, class_id)");
  } catch (e) {/* unused /*/}

  // 相容升級：partner_reference on partner_venues（區塊鏈追溯用）
  try { db.exec("ALTER TABLE partner_venues ADD COLUMN partner_reference TEXT"); } catch (e) {/* unused /*/}
  try { db.exec("CREATE INDEX IF NOT EXISTS idx_partner_reference ON partner_venues(partner_reference)"); } catch (e) {/* unused /*/}

  // ===== NPS 課後問卷表 =====
  db.exec(`
    CREATE TABLE IF NOT EXISTS nps_surveys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      rating INTEGER CHECK(rating >= 1 AND rating <= 10),
      comment TEXT DEFAULT '',
      would_recommend INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    )
  `);

  // 迎新優惠：每個註冊帳戶只可用一次 → 強制 per_user_limit = 1
  // 優惠碼門檻：最少同行人數 / 最低消費（2026-11-04 新增，SILVER2 起用）
  for (const [col, type] of [
    ["min_participants", "INTEGER DEFAULT 0"],
    ["min_spend", "REAL DEFAULT 0"],
  ]) {
    try { db.exec(`ALTER TABLE promo_codes ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  try {
    const r = db
      .prepare(
        "UPDATE promo_codes SET per_user_limit = 1 WHERE UPPER(code) LIKE 'WELCOME%' AND (per_user_limit IS NULL OR per_user_limit > 1)",
      )
      .run();
    if (r.changes) console.log(`✅ 迎新碼限制每帳戶一次: ${r.changes} 條`);
  } catch (e) {
    /* promo_codes 可能未建立 */
  }

  // partner_venues：保險聲明（平台只提供配對，保險由場地自行負責）
  for (const [col, type] of [
    ["insurance_declared", "INTEGER DEFAULT 0"],
    ["insurance_doc_url", "TEXT"],
    ["insurance_expiry", "TEXT"],
  ]) {
    try { db.exec(`ALTER TABLE partner_venues ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  // partner_venues：申請時電子簽署（免登入客人一併寫入，待管理員批核）
  for (const [col, type] of [
    ["agreement_signed_name", "TEXT"],
    ["agreement_signer_title", "TEXT"],
    ["agreement_terms_version", "TEXT"],
    ["agreement_agreed_at", "TEXT"],
  ]) {
    try { db.exec(`ALTER TABLE partner_venues ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  // points_redemptions：履行追蹤欄位
  for (const [col, type] of [
    ["fulfilled_at", "TEXT"],
    ["fulfilled_by", "TEXT"],
  ]) {
    try { db.exec(`ALTER TABLE points_redemptions ADD COLUMN ${col} ${type}`); } catch (e) { /* exists */ }
  }

  // 積分到期：points_expiry_months（預設 12 個月無使用即失效）
  try {
    const has = db.prepare("SELECT value FROM platform_settings WHERE key = 'points.expiry_months'").get();
    if (!has) {
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES ('points.expiry_months', '12')").run();
    }
  } catch (e) {
    /* platform_settings 未建立 */
  }

  // 一次性 backfill：舊評分（reviews / coach_ratings）→ mutual_reviews（單一來源）
  try {
    const done = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get("migration.mutual_reviews_v1");
    if (!done) {
      let n = 0;
      const ins = db.prepare(
        `INSERT OR IGNORE INTO mutual_reviews
          (id, target_type, target_id, rater_role, rater_id, context_type, context_id, rating, comment, visible_at)
         VALUES (?, 'coach', ?, 'student', ?, 'booking', ?, ?, ?, datetime('now'))`,
      );
      // 由 reviews（學生評教練）
      try {
        const rows = db
          .prepare(
            `SELECT booking_id, from_user_id, to_user_id, rating, comment FROM reviews
             WHERE role = 'student' AND booking_id IS NOT NULL AND to_user_id IS NOT NULL`,
          )
          .all();
        for (const r of rows) {
          ins.run(require("uuid").v4(), r.to_user_id, r.from_user_id, r.booking_id, r.rating, r.comment || "");
          n++;
        }
      } catch (e) {
        /* reviews 表可能不存在 */
      }
      // 由 coach_ratings
      try {
        const rows = db
          .prepare("SELECT id, coach_id, user_id, booking_id, rating, comment FROM coach_ratings")
          .all();
        for (const r of rows) {
          ins.run(require("uuid").v4(), r.coach_id, r.user_id, r.booking_id, r.rating, r.comment || "");
          n++;
        }
      } catch (e) {
        /* coach_ratings 表可能不存在 */
      }
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        "migration.mutual_reviews_v1",
        new Date().toISOString(),
      );
      if (n) console.log(`✅ 評分統一：舊資料搬入 mutual_reviews ${n} 筆`);
    }
  } catch (e) {
    console.error("mutual_reviews backfill 失敗:", e.message);
  }

  // ===== 錢包／出糧帳合併（2026-10-19）=====
  // 原則：wallet_balance = 可提款餘額（單一來源），pending_payout 只作鏡像
  // 可提款 = 未出糧收入 + 非課堂收入（admin 調整等）
  try {
    const key = "migration.wallet_merge_20261019";
    const done = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
    if (!done) {
      const rows = db
        .prepare("SELECT id, wallet_balance, pending_payout FROM users")
        .all();
      const sumStmt = db.prepare(
        "SELECT COALESCE(SUM(net_amount), 0) AS total FROM coach_earnings WHERE coach_id = ? AND status != 'cancelled'",
      );
      const upd = db.prepare(
        "UPDATE users SET wallet_balance = ?, pending_payout = ? WHERE id = ?",
      );
      let changed = 0;
      let beforeSum = 0;
      let afterSum = 0;
      const run = db.transaction(() => {
        for (const u of rows) {
          const wallet = Number(u.wallet_balance) || 0;
          const pending = Number(u.pending_payout) || 0;
          const total = Number(sumStmt.get(u.id).total) || 0;
          const extras = Math.max(0, Math.round((wallet - total) * 100) / 100);
          const avail = Math.max(0, Math.round((pending + extras) * 100) / 100);
          beforeSum += wallet;
          afterSum += avail;
          if (Math.abs(wallet - avail) > 0.001 || Math.abs(pending - avail) > 0.001) {
            upd.run(avail, avail, u.id);
            changed++;
          }
        }
      });
      run();
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        key,
        new Date().toISOString(),
      );
      try {
        db.prepare(
          `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, description, new_values, created_at)
           VALUES (?, 'wallet.merge', 'system', 'wallet_payout', 'system', ?, ?, datetime('now'))`,
        ).run(
          require("uuid").v4(),
          `錢包／出糧帳合併：調整 ${changed} 位用戶`,
          JSON.stringify({
            changed,
            wallet_total_before: Math.round(beforeSum * 100) / 100,
            wallet_total_after: Math.round(afterSum * 100) / 100,
          }),
        );
      } catch (e) {
        /* audit_log 可能未建立 */
      }
      if (changed) console.log(`✅ 錢包帳合併：調整 ${changed} 位用戶（wallet_balance = 可提款餘額）`);
    }
  } catch (e) {
    console.error("錢包帳合併失敗:", e.message);
  }

  // ===== 會籍文案同步（2026-10-18 政策）=====
  // 優先預約只限 VIP；「私人教練」改為一對一健康諮詢／身體評估；VIP 加免費邀請朋友
  try {
    const key = "migration.plan_features_20261018";
    const done = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key);
    if (!done) {
      const replaceConsult = (x) =>
        x === "每月 1 堂私人教練" ? "每月 1 次一對一健康諮詢／身體評估"
        : x === "每月 2 堂私人教練" ? "每月 2 次一對一健康諮詢／身體評估"
        : x;
      const planTypes = ["lite", "standard", "silver", "gold"];
      let changed = 0;
      for (const type of planTypes) {
        const row = db
          .prepare("SELECT value FROM pricing_config WHERE key = ?")
          .get("plan_" + type + "_features");
        if (!row) continue;
        let arr;
        try { arr = JSON.parse(row.value); } catch (e) { continue; }
        if (!Array.isArray(arr)) continue;
        let out = arr.map(replaceConsult).filter(
          (x) => x !== "優先預約權" && x !== "VIP 優先預約" && x !== "白金優先預約",
        );
        if (type === "gold") {
          if (!out.some((x) => String(x).includes("VIP 優先預約"))) {
            out.unshift("VIP 優先預約（新課 24 小時）");
          }
          if (!out.some((x) => String(x).includes("免費邀請朋友"))) {
            out.push("每月 1 次免費邀請朋友（健康諮詢／身體評估）");
          }
        }
        if (JSON.stringify(out) !== JSON.stringify(arr)) {
          db.prepare("UPDATE pricing_config SET value = ?, updated_at = datetime('now') WHERE key = ?")
            .run(JSON.stringify(out), "plan_" + type + "_features");
          changed++;
        }
      }
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        key,
        new Date().toISOString(),
      );
      if (changed) console.log(`✅ 會籍文案同步：更新 ${changed} 個計劃`);
    }

    // v2（2026-10-18 15:43）：VIP 健康諮詢由 2 次改為 1 次（另加 1 次邀請朋友）
    const key2 = "migration.plan_features_20261018b";
    const done2 = db.prepare("SELECT value FROM platform_settings WHERE key = ?").get(key2);
    if (!done2) {
      const row = db
        .prepare("SELECT value FROM pricing_config WHERE key = ?")
        .get("plan_gold_features");
      if (row) {
        let arr = [];
        try { arr = JSON.parse(row.value); } catch (e) { arr = []; }
        if (Array.isArray(arr)) {
          const out = arr.map((x) =>
            x === "每月 2 次一對一健康諮詢／身體評估"
              ? "每月 1 次一對一健康諮詢／身體評估"
              : x,
          );
          if (!out.some((x) => String(x).includes("免費邀請朋友"))) {
            out.push("每月 1 次免費邀請朋友（健康諮詢／身體評估）");
          }
          if (JSON.stringify(out) !== JSON.stringify(arr)) {
            db.prepare("UPDATE pricing_config SET value = ?, updated_at = datetime('now') WHERE key = ?")
              .run(JSON.stringify(out), "plan_gold_features");
            console.log("✅ VIP 健康諮詢名額更新為 1 次（+1 次邀請朋友）");
          }
        }
      }
      db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
        key2,
        new Date().toISOString(),
      );
    }
  } catch (e) {
    console.error("會籍文案同步失敗:", e.message);
  }

  // ===== 商戶分潤結算標記（auto-settlement 用）=====
  try { db.exec("ALTER TABLE bookings ADD COLUMN partner_settled_at TEXT"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE bookings ADD COLUMN partner_payout_id TEXT"); } catch (e) { /* exists */ }
  // 2026-10-24：舊 DB 可能冇簽到欄（教練學生名單會 SELECT checked_in_at）
  try { db.exec("ALTER TABLE bookings ADD COLUMN checked_in_at TEXT"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE bookings ADD COLUMN checkin_method TEXT"); } catch (e) { /* exists */ }
  // 三人同行（2026-10-20）：放喺 bookings 表建立之後，確保舊 DB 都加到
  try { db.exec("ALTER TABLE bookings ADD COLUMN group_size INTEGER DEFAULT 1"); } catch (e) { /* exists */ }
  try { db.exec("ALTER TABLE bookings ADD COLUMN group_invite_code TEXT"); } catch (e) { /* exists */ }

  // ===== Credits 完整流水賬（2026-10-19）=====
  try {
    // 退款人手轉賬流程（2026-10-19）
    try { db.exec("ALTER TABLE refund_logs ADD COLUMN completed_at TEXT"); } catch (e) {}
    try { db.exec("ALTER TABLE refund_logs ADD COLUMN completed_by TEXT"); } catch (e) {}
    try { db.exec("ALTER TABLE refund_logs ADD COLUMN transfer_reference TEXT"); } catch (e) {}
    try { db.exec("ALTER TABLE transactions ADD COLUMN refund_id TEXT"); } catch (e) {}

    db.exec(`
      CREATE TABLE IF NOT EXISTS credit_transactions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('earn','spend','refund','adjust')),
        credits REAL NOT NULL,
        balance_after REAL NOT NULL,
        source TEXT,
        reference_id TEXT,
        description TEXT,
        actor_id TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        FOREIGN KEY (user_id) REFERENCES users(id)
      );
      CREATE INDEX IF NOT EXISTS idx_credit_tx_user ON credit_transactions(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_credit_tx_source ON credit_transactions(source, reference_id);
    `);

    // 一次性：為現有用戶建立「期初結餘」，令舊數據都有起點可對賬
    const marker = db
      .prepare("SELECT value FROM platform_settings WHERE key = ?")
      .get("migration.credit_ledger_opening");
    if (!marker) {
      const users = db.prepare("SELECT id, credits FROM users WHERE COALESCE(credits,0) <> 0").all();
      const ins = db.prepare(
        `INSERT INTO credit_transactions (id, user_id, type, credits, balance_after, source, description)
         VALUES (?, ?, 'adjust', ?, ?, 'opening', '期初結餘')`,
      );
      const tx = db.transaction(() => {
        for (const u of users) {
          ins.run(require("uuid").v4(), u.id, Number(u.credits) || 0, Number(u.credits) || 0);
        }
        db.prepare("INSERT OR REPLACE INTO platform_settings (key, value) VALUES (?, ?)").run(
          "migration.credit_ledger_opening",
          new Date().toISOString(),
        );
      });
      tx();
      if (users.length) console.log(`✅ Credits 流水：已建立 ${users.length} 個期初結餘`);
    }
  } catch (e) {
    console.error("Credits 流水 migration 失敗:", e.message);
  }

  // 🧾 教練月度結算表（2026-10-24）：coach-earnings.js 一直 SELECT／INSERT 呢張表，
  // 但從來冇任何 migration 建立過 → /api/coach/settlements 一直 500。
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS platform_settlements (
        id TEXT PRIMARY KEY,
        coach_id TEXT NOT NULL,
        coach_name TEXT,
        period_year INTEGER NOT NULL,
        period_month INTEGER NOT NULL,
        total_revenue REAL DEFAULT 0,
        zenpass_commission REAL DEFAULT 0,
        coach_payout REAL DEFAULT 0,
        class_count INTEGER DEFAULT 0,
        student_count INTEGER DEFAULT 0,
        status TEXT DEFAULT 'pending',
        paid_at TEXT,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now')),
        UNIQUE (coach_id, period_year, period_month)
      );
      CREATE INDEX IF NOT EXISTS idx_platform_settlements_period
        ON platform_settlements (period_year, period_month, status);
    `);
  } catch (e) {
    console.error("platform_settlements migration 失敗:", e.message);
  }

  try {
    require("../services/passes").ensureSchema(db);
    console.log("✅ user_passes / pass_redemptions ready");
  } catch (e) {
    console.error("user_passes migration 失敗:", e.message);
  }

  console.log("✅ 數據庫初始化完成:", DB_PATH);
  db.close();
}

// 如果直接執行此檔案
if (require.main === module) {
  require("dotenv").config({ path: __dirname + "/../../.env" });
  initDatabase();
}

module.exports = initDatabase;

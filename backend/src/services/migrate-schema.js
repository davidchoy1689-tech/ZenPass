/**
 * 輕量 schema migration（idempotent）
 * 只做 additive 變更（ADD COLUMN / CREATE TABLE IF NOT EXISTS），
 * 唔會重建任何金融表，避免影響 audit trail。
 */
const { getDb } = require("./database");

function hasColumn(db, table, col) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  } catch (e) {
    return false;
  }
}

function addColumnIfMissing(db, table, col, ddl) {
  try {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
    if (!exists) return; // 精簡測試 DB 可能冇呢張表
    if (!hasColumn(db, table, col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      console.log(`[migrate] ${table}.${col} added`);
    }
  } catch (e) {
    console.warn(`[migrate] ${table}.${col} skipped: ${e.message}`);
  }
}

function runMigrations() {
  const db = getDb();

  // 2026-11-18：優惠碼同行門檻（舊 DB／精簡測試 DB 可能缺）
  addColumnIfMissing(db, "promo_codes", "min_participants", "INTEGER DEFAULT 0");
  addColumnIfMissing(db, "promo_codes", "min_spend", "REAL DEFAULT 0");

  // 2026-10-23：退款狀態（唔改 payment_status 嘅 CHECK constraint，避免重建 bookings 表）
  // NULL = 無退款；pending = 待人手轉賬；completed = 已退款
  addColumnIfMissing(db, "bookings", "refund_state", "TEXT DEFAULT NULL");
  addColumnIfMissing(db, "bookings", "refund_requested_at", "TEXT DEFAULT NULL");

  // 訪客 session
  db.exec(`
    CREATE TABLE IF NOT EXISTS guest_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_guest_sessions_user ON guest_sessions(user_id);
  `);

  // 2026-10-24：補回缺少 user_reference 嘅用戶（audit 需要每人有編號）
  try {
    const missing = db
      .prepare("SELECT id FROM users WHERE COALESCE(user_reference,'') = '' ORDER BY created_at ASC")
      .all();
    if (missing.length) {
      let maxRef = db
        .prepare("SELECT MAX(CAST(SUBSTR(user_reference, 4) AS INTEGER)) AS m FROM users WHERE user_reference GLOB 'US-[0-9]*'")
        .get().m || 0;
      const upd = db.prepare("UPDATE users SET user_reference = ? WHERE id = ?");
      for (const u of missing) {
        maxRef += 1;
        upd.run("US-" + String(maxRef).padStart(4, "0"), u.id);
      }
      console.log(`[migrate] backfilled ${missing.length} user_reference`);
    }
  } catch (e) {
    console.error("[migrate] user_reference backfill failed:", e.message);
  }

  // ===== 2026-11-04：教練公開專頁（/c/:slug）=====
  addColumnIfMissing(db, "users", "coach_slug", "TEXT");
  addColumnIfMissing(db, "users", "public_bio", "TEXT");
  addColumnIfMissing(db, "users", "public_contact_phone", "TEXT");
  addColumnIfMissing(db, "users", "public_contact_hidden", "INTEGER DEFAULT 0");
  addColumnIfMissing(db, "users", "service_types", "TEXT");
  addColumnIfMissing(db, "users", "target_audiences", "TEXT");
  addColumnIfMissing(db, "users", "service_districts", "TEXT");
  addColumnIfMissing(db, "users", "service_types_pending", "TEXT");
  addColumnIfMissing(db, "class_schedules", "intensity_level", "TEXT DEFAULT 'moderate'");
  addColumnIfMissing(db, "partner_venues", "exemption_reason", "TEXT");

  // ===== 2026-11-17：時段自訂顯示名稱 + 系列／時區欄（唔再靠 route lazy 建）=====
  addColumnIfMissing(db, "class_schedules", "title", "TEXT");
  addColumnIfMissing(db, "class_schedules", "series_id", "TEXT");
  addColumnIfMissing(db, "class_schedules", "detached_from_series", "INTEGER DEFAULT 0");
  addColumnIfMissing(db, "class_schedules", "timezone", "TEXT DEFAULT 'Asia/Hong_Kong'");

  // 2026-11-17：多導師開班查詢索引（課程列表／教練撞期／公開即將開班）
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_class_schedules_class_start ON class_schedules(class_id, start_time);
    CREATE INDEX IF NOT EXISTS idx_class_schedules_start_status ON class_schedules(start_time, status);
    CREATE INDEX IF NOT EXISTS idx_classes_coach_status ON classes(coach_id, status);
  `);

  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_users_coach_slug
      ON users(coach_slug) WHERE coach_slug IS NOT NULL;
    CREATE TABLE IF NOT EXISTS coach_slug_redirects (
      from_slug TEXT PRIMARY KEY,
      to_slug TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // 為未有 slug 嘅教練補上（idempotent）
  try {
    const { ensureSlugs } = require("./coach-profile");
    const n = ensureSlugs(db);
    if (n) console.log(`[migrate] coach_slug backfilled: ${n}`);
  } catch (e) {
    console.error("[migrate] coach_slug backfill failed:", e.message);
  }

  // 訪客帳號合併紀錄（audit）
  db.exec(`
    CREATE TABLE IF NOT EXISTS account_merges (
      id TEXT PRIMARY KEY,
      guest_user_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      moved_bookings INTEGER DEFAULT 0,
      merged_by TEXT,
      note TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
  `);

  // Phase 6.3：教練作業閉環（狀態機、自租場地指引、對賬爭議）
  // 注意：class_schedules 已有 min_threshold / quorum_status（成團），唔重複加 min_participants
  addColumnIfMissing(db, "class_schedules", "session_state", "TEXT DEFAULT 'scheduled'");
  addColumnIfMissing(db, "class_schedules", "custom_venue_address", "TEXT");
  addColumnIfMissing(db, "class_schedules", "custom_transit_guide", "TEXT");
  addColumnIfMissing(db, "class_schedules", "started_at", "TEXT");
  addColumnIfMissing(db, "class_schedules", "reconciled_at", "TEXT");
  // 2026-11-17：班次生命週期自動收尾（session_state: scheduled → in_progress → completed）
  addColumnIfMissing(db, "class_schedules", "completed_at", "TEXT");
  addColumnIfMissing(db, "bookings", "completed_at", "TEXT");
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS coach_reconciliation_disputes (
        id TEXT PRIMARY KEY,
        schedule_id TEXT NOT NULL,
        booking_id TEXT NOT NULL,
        coach_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT DEFAULT 'open',
        reviewer_id TEXT,
        reviewed_at TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_disputes_status ON coach_reconciliation_disputes(status, created_at);
    `);
  } catch (e) {
    console.warn("[migrate] coach_reconciliation_disputes skipped:", e.message);
  }

  // Phase 6.1：定價曝光／轉換遙測（只讀分析用，不影響任何交易表）
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pricing_conversion_events (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        class_id TEXT,
        schedule_id TEXT,
        session_price_hkd INTEGER NOT NULL,
        pass4_price_hkd INTEGER DEFAULT 520,
        shown_saving_hkd INTEGER NOT NULL DEFAULT 0,
        selected_sku TEXT,
        revenue_cents INTEGER DEFAULT 0,
        created_at TEXT DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_pricing_events_price
        ON pricing_conversion_events(session_price_hkd, event_type);
      CREATE INDEX IF NOT EXISTS idx_pricing_events_created
        ON pricing_conversion_events(created_at);
    `);
  } catch (e) {
    console.warn("[migrate] pricing_conversion_events skipped:", e.message);
  }

  // 2026-11-23：自訂場地容量／設施（教練開班表單用；唔影響 partner_venues）
  addColumnIfMissing(db, "classes", "venue_capacity", "INTEGER");
  addColumnIfMissing(db, "classes", "venue_facilities", "TEXT");
  addColumnIfMissing(db, "partner_venues", "capacity", "INTEGER");

  // 2026-11-23：Idempotency 審計欄位（user 範圍／路徑／完成時間）
  addColumnIfMissing(db, "idempotency_keys", "body_hash", "TEXT");
  addColumnIfMissing(db, "idempotency_keys", "status", "TEXT DEFAULT 'pending'");
  addColumnIfMissing(db, "idempotency_keys", "user_id", "TEXT");
  addColumnIfMissing(db, "idempotency_keys", "method", "TEXT");
  addColumnIfMissing(db, "idempotency_keys", "path", "TEXT");
  addColumnIfMissing(db, "idempotency_keys", "completed_at", "TEXT");

  // 2026-11-24：教練申請拒絕狀態（保留歷史，不刪除）
  addColumnIfMissing(db, "users", "coach_rejected_at", "TEXT");
  addColumnIfMissing(db, "users", "coach_reject_reason", "TEXT");

  // 2026-11-25：示範課程標記（上線前一鍵清除；真實課程 = 0）
  // 只用 id 前綴 demo- 唔夠，加 is_demo 方便查詢／統計／封鎖付款
  addColumnIfMissing(db, "classes", "is_demo", "INTEGER DEFAULT 0");

  // 2026-11-24：跨裝置付款意圖（pending_ops）
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_ops (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      expires_at TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_pending_ops_unique
      ON pending_ops(user_id, scope, payload_hash) WHERE status='pending';
    CREATE INDEX IF NOT EXISTS idx_pending_ops_expiry ON pending_ops(expires_at);
  `);

  // 同一個 Stripe session 只可以入賬一次（webhook 同前端回跳並發）
  try {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_credit_topup_stripe_ref ON credit_topup_orders(reference) WHERE method='stripe'",
    );
  } catch (e) {
    console.error("[MIGRATE] ux_credit_topup_stripe_ref skipped:", e.message);
  }

  // 2026-11-29：舊測試收入作廢標記（唔刪紀錄，只排除出報表）
  addColumnIfMissing(db, "coach_earnings", "voided_at", "TEXT");
  addColumnIfMissing(db, "coach_earnings", "void_reason", "TEXT");

  // 2026-11-29：attendances 表（舊 DB 冇會令教練收入月結 500）
  db.exec(`
    CREATE TABLE IF NOT EXISTS attendances (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      student_name TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('present','absent_notified','absent_unexcused','late')),
      checkin_time TEXT,
      notes TEXT,
      updated_by TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX IF NOT EXISTS ux_attendances_booking ON attendances(booking_id);
    CREATE INDEX IF NOT EXISTS idx_attendances_session ON attendances(session_id);
  `);

  // 2026-11-29：Credits 取消時被沒收嘅堂數（cancellation_fee 只計現金）
  addColumnIfMissing(db, "bookings", "credits_forfeited", "REAL DEFAULT 0");

  // 2026-11-29：佣金率一定要有平台設定（新 DB 冇呢行會靜靜雞回落 75%）
  try {
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('coach_commission_rate', '0.8')",
    ).run();
  } catch (e) {
    console.error("[MIGRATE] coach_commission_rate seed skipped:", e.message);
  }

  // 同一筆 coach_earning 只可以入賬一次（並發結算防雙倍出糧）
  try {
    db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS ux_wallet_earning_once ON wallet_transactions(coach_earning_id) WHERE coach_earning_id IS NOT NULL AND coach_earning_id <> '' AND type='class_income'",
    );
  } catch (e) {
    console.error("[MIGRATE] ux_wallet_earning_once skipped:", e.message);
  }

  // 2026-12-05：評價 P1 — 教練回覆／管理員隱藏（只加 metadata，不改評分）
  addColumnIfMissing(db, "mutual_reviews", "coach_reply", "TEXT DEFAULT ''");
  addColumnIfMissing(db, "mutual_reviews", "coach_replied_at", "TEXT");
  addColumnIfMissing(db, "mutual_reviews", "moderation_status", "TEXT DEFAULT 'visible'");
  addColumnIfMissing(db, "mutual_reviews", "hidden_reason", "TEXT");
  addColumnIfMissing(db, "mutual_reviews", "hidden_by", "TEXT");
  addColumnIfMissing(db, "mutual_reviews", "hidden_at", "TEXT");
  try {
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_mutual_moderation ON mutual_reviews(target_type, target_id, moderation_status)",
    );
  } catch (e) {
    console.warn("[migrate] idx_mutual_moderation skipped:", e.message);
  }

  // 代課流程 v2（schema 由 service 統一管理，舊 DB 會補欄）
  try {
    require("./substitution").ensureSchema(db);
  } catch (e) {
    console.error("[migrate] substitution schema:", e.message);
  }

  // ===== 2026-12-06：#6 教練課前提醒 =====
  addColumnIfMissing(db, "classes", "is_demo", "INTEGER DEFAULT 0");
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

  // 教練提醒 kill switch（管理員可改 0 停用）
  try {
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('coach.reminder_1d_enabled', '1')",
    ).run();
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('coach.reminder_1h_enabled', '1')",
    ).run();
    db.prepare(
      "INSERT OR IGNORE INTO platform_settings (key, value) VALUES ('partner.auto_approve', '0')",
    ).run();
  } catch (e) {
    console.error("[migrate] coach reminder settings seed skipped:", e.message);
  }

  // 場地申請電子簽署（客人免登入都會寫入申請，唔會把 partner.auto_approve 改成 1）
  addColumnIfMissing(db, "partner_venues", "agreement_signed_name", "TEXT");
  addColumnIfMissing(db, "partner_venues", "agreement_signer_title", "TEXT");
  addColumnIfMissing(db, "partner_venues", "agreement_terms_version", "TEXT");
  addColumnIfMissing(db, "partner_venues", "agreement_agreed_at", "TEXT");

  // 2026-12-12：羽毛球組隊 — 場地實際球場名單（JSON 陣列）＋租場可指定場號
  addColumnIfMissing(db, "partner_venues", "courts", "TEXT");
  addColumnIfMissing(db, "venue_rentals", "court", "TEXT");

  // 2027-01-02：康文署收藏場地空場提示（只提示，不訂場、不扣 Credits）
  try {
    require("./lcsd-favorites").ensureSchema(db);
  } catch (e) {
    console.warn("[migrate] lcsd favorites schema skipped:", e.message);
  }
}

module.exports = { runMigrations };

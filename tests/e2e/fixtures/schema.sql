CREATE TABLE coach_applications (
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
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      reviewed_by TEXT,
      reviewed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')), application_reference TEXT, headline TEXT, languages TEXT, avatar_url TEXT, id_doc_url TEXT, cert_doc_url TEXT, doc_verified INTEGER DEFAULT 0, insurance_declared INTEGER DEFAULT 0, insurance_doc_url TEXT, insurance_expiry TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE classes (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      title TEXT NOT NULL,
      title_en TEXT,
      description TEXT,
      description_en TEXT,
      category TEXT NOT NULL,
      difficulty TEXT DEFAULT 'beginner' CHECK(difficulty IN ('beginner','intermediate','advanced')),
      duration INTEGER NOT NULL,
      max_participants INTEGER DEFAULT 15,
      price_hkd REAL NOT NULL,
      credits_cost INTEGER DEFAULT 0,
      venue_name TEXT,
      venue_address TEXT,
      latitude REAL,
      longitude REAL,
      image_url TEXT,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','inactive','deleted')),
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')), partner_venue_id TEXT REFERENCES partner_venues(id), partner_id TEXT REFERENCES partner_venues(id), target_audience TEXT, vip_priority_hours INTEGER DEFAULT 0, equipment TEXT, booking_open INTEGER DEFAULT 0, district TEXT, "class_reference" TEXT, "price_hkd_cents" INTEGER, "sport_slug" TEXT, min_participants INTEGER DEFAULT 1, course_type TEXT DEFAULT 'single', total_sessions INTEGER DEFAULT 1, min_attendance_rate REAL DEFAULT 0.8, target_audience_enum TEXT DEFAULT 'general_fitness' CHECK(target_audience_enum IN ('elderly','office_worker','postnatal','active_50plus','general_fitness')), target_audience_label TEXT, is_private INTEGER DEFAULT 0, venue_capacity INTEGER, venue_facilities TEXT, is_demo INTEGER DEFAULT 0,
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
CREATE TABLE class_schedules (
      id TEXT PRIMARY KEY,
      class_id TEXT NOT NULL,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      recurring TEXT DEFAULT 'none' CHECK(recurring IN ('none','daily','weekly','biweekly')),
      max_participants INTEGER,
      enrolled_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'available' CHECK(status IN ('available','full','cancelled')),
      created_at TEXT DEFAULT (datetime('now')), location_id TEXT REFERENCES locations(id), notes TEXT, coach_override_id TEXT, intensity_level TEXT DEFAULT 'moderate', min_quorum INTEGER DEFAULT 2, quorum_checked_at TEXT, quorum_status TEXT DEFAULT 'pending', roster_sync_version INTEGER DEFAULT 1, session_state TEXT DEFAULT 'scheduled', custom_venue_address TEXT, custom_transit_guide TEXT, started_at TEXT, reconciled_at TEXT, studio_id TEXT, is_dropin_enabled INTEGER DEFAULT 0, coach_id TEXT, created_by_coach_id TEXT, district TEXT, booking_open INTEGER, title TEXT, series_id TEXT, detached_from_series INTEGER DEFAULT 0, timezone TEXT DEFAULT 'Asia/Hong_Kong', completed_at TEXT, settled_at TEXT, settle_summary TEXT, is_flash_sale_enabled INTEGER DEFAULT 1, flash_price_cents INTEGER,
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
CREATE TABLE IF NOT EXISTS "memberships__old" (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('trial','standard','unlimited')),
      price_hkd REAL NOT NULL,
      credits_granted INTEGER DEFAULT 0,
      start_date TEXT NOT NULL,
      end_date TEXT NOT NULL,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','expired','cancelled')),
      stripe_subscription_id TEXT,
      created_at TEXT DEFAULT (datetime('now')), plan_id TEXT, paused_until TEXT, pause_count INTEGER DEFAULT 0, max_pause_days INTEGER DEFAULT 30, pause_reason TEXT, updated_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE transactions (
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
      created_at TEXT DEFAULT (datetime('now')), refund_id TEXT, "amount_cents" INTEGER,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_classes_coach ON classes(coach_id);
CREATE INDEX idx_classes_category ON classes(category);
CREATE INDEX idx_schedules_class ON class_schedules(class_id);
CREATE INDEX idx_schedules_time ON class_schedules(start_time);
CREATE INDEX idx_memberships_user ON "memberships__old"(user_id);
CREATE INDEX idx_transactions_user ON transactions(user_id);
CREATE TABLE coach_earnings (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      schedule_id TEXT,
      class_id TEXT,
      class_title TEXT,
      date TEXT NOT NULL,
      enrolled_count INTEGER DEFAULT 0,
      unit_price REAL DEFAULT 0,
      gross_amount REAL DEFAULT 0,
      commission_rate REAL DEFAULT 0.75,
      net_amount REAL DEFAULT 0,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','approved','paid','cancelled')),
      payout_id TEXT,
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')), "unit_price_cents" INTEGER, "gross_amount_cents" INTEGER, "net_amount_cents" INTEGER, clearing_batch_id TEXT, bank_tx_id TEXT, clearing_status TEXT DEFAULT 'pending', held_reason TEXT, earning_type TEXT DEFAULT 'class_teaching', payout_month TEXT, product_order_id TEXT, voided_at TEXT, void_reason TEXT,
      FOREIGN KEY (coach_id) REFERENCES users(id),
      FOREIGN KEY (schedule_id) REFERENCES class_schedules(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
CREATE TABLE coach_payouts (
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
      created_at TEXT DEFAULT (datetime('now')), payout_reference TEXT, updated_at TEXT DEFAULT (datetime('now')), "amount_cents" INTEGER, "fee_cents" INTEGER, "net_amount_cents" INTEGER,
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
CREATE INDEX idx_earnings_coach ON coach_earnings(coach_id);
CREATE INDEX idx_earnings_date ON coach_earnings(date);
CREATE INDEX idx_earnings_status ON coach_earnings(status);
CREATE INDEX idx_payouts_coach ON coach_payouts(coach_id);
CREATE INDEX idx_payouts_status ON coach_payouts(status);
CREATE TABLE private_income (
        id TEXT PRIMARY KEY,
        coach_id TEXT NOT NULL,
        date TEXT NOT NULL,
        description TEXT NOT NULL,
        amount REAL NOT NULL,
        category TEXT DEFAULT '其他',
        client_name TEXT,
        client_phone TEXT,
        notes TEXT,
        created_at TEXT DEFAULT (datetime('now')), "amount_cents" INTEGER,
        FOREIGN KEY (coach_id) REFERENCES users(id)
      );
CREATE INDEX idx_private_income_coach ON private_income(coach_id);
CREATE TABLE notification_logs (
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
CREATE INDEX idx_notif_user ON notification_logs(user_id);
CREATE INDEX idx_notif_user_read ON notification_logs(user_id, is_read);
CREATE TABLE notifications (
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
CREATE INDEX idx_notifications_user ON notifications(user_id);
CREATE INDEX idx_notifications_user_read ON notifications(user_id, is_read);
CREATE TABLE push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      subscription TEXT NOT NULL,
      user_agent TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')), "endpoint" TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_push_user ON push_subscriptions(user_id);
CREATE TABLE course_contents (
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
CREATE INDEX idx_course_contents_course ON course_contents(course_id);
CREATE INDEX idx_course_contents_number ON course_contents(course_number);
CREATE TABLE student_notes (
      id TEXT PRIMARY KEY,
      student_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (student_id) REFERENCES users(id),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
CREATE TABLE locations (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      name TEXT NOT NULL,
      address TEXT,
      phone TEXT,
      is_primary INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (coach_id) REFERENCES users(id)
    );
CREATE TABLE sales (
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
      created_at TEXT DEFAULT (datetime('now')), "unit_price_cents" INTEGER, "total_amount_cents" INTEGER,
      FOREIGN KEY (coach_id) REFERENCES users(id),
      FOREIGN KEY (location_id) REFERENCES locations(id)
    );
CREATE TABLE referral_codes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      code TEXT UNIQUE NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE referral_redemptions (
      id TEXT PRIMARY KEY,
      referrer_id TEXT NOT NULL,
      referred_user_id TEXT,
      code_used TEXT NOT NULL,
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','completed','cancelled')),
      reward_given INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (referrer_id) REFERENCES users(id)
    );
CREATE TABLE points_transactions (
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
CREATE INDEX idx_points_user ON points_transactions(user_id);
CREATE INDEX idx_points_user_time ON points_transactions(user_id, created_at DESC);
CREATE TABLE points_rewards (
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
CREATE TABLE points_redemptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      reward_id TEXT NOT NULL,
      reward_name TEXT NOT NULL,
      points_spent INTEGER NOT NULL,
      reward_value TEXT,
      status TEXT DEFAULT 'active' CHECK(status IN ('active','used','expired')),
      expires_at TEXT,
      created_at TEXT DEFAULT (datetime('now')), fulfilled_at TEXT, fulfilled_by TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (reward_id) REFERENCES points_rewards(id)
    );
CREATE INDEX idx_redemptions_user ON points_redemptions(user_id);
CREATE TABLE badges (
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
CREATE TABLE user_badges (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      badge_id TEXT NOT NULL,
      earned_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (badge_id) REFERENCES badges(id),
      UNIQUE(user_id, badge_id)
    );
CREATE INDEX idx_user_badges_user ON user_badges(user_id);
CREATE TABLE reviews (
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
CREATE TABLE coach_ratings (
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
CREATE INDEX idx_coach_ratings_coach ON coach_ratings(coach_id);
CREATE INDEX idx_coach_ratings_user ON coach_ratings(user_id);
CREATE TABLE suspicious_activity (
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
CREATE INDEX idx_suspicious_user ON suspicious_activity(user_id);
CREATE INDEX idx_suspicious_ip ON suspicious_activity(ip_address);
CREATE INDEX idx_suspicious_created ON suspicious_activity(created_at);
CREATE TABLE user_suspensions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'expired', 'lifted')),
      reason TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_suspensions_user ON user_suspensions(user_id);
CREATE INDEX idx_suspensions_status ON user_suspensions(status);
CREATE TABLE request_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT,
      ip_address TEXT,
      path TEXT,
      method TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_request_log_user ON request_log(user_id);
CREATE INDEX idx_request_log_ip ON request_log(ip_address);
CREATE INDEX idx_request_log_created ON request_log(created_at);
CREATE TABLE audit_log (
      id TEXT PRIMARY KEY,
      action_type TEXT NOT NULL,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      user_id TEXT,
      old_values TEXT,
      new_values TEXT,
      description TEXT DEFAULT '',
      ip_address TEXT DEFAULT '',
      user_agent TEXT DEFAULT '',
      request_id TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE INDEX idx_audit_action_type ON audit_log(action_type);
CREATE INDEX idx_audit_entity ON audit_log(entity_type, entity_id);
CREATE INDEX idx_audit_user ON audit_log(user_id);
CREATE INDEX idx_audit_created ON audit_log(created_at);
CREATE INDEX idx_audit_entity_type ON audit_log(entity_type, created_at DESC);
CREATE TABLE ledger (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      reference TEXT NOT NULL,
      debit REAL DEFAULT 0,
      credit REAL DEFAULT 0,
      account_code TEXT NOT NULL,
      account_name TEXT NOT NULL,
      transaction_type TEXT NOT NULL CHECK(transaction_type IN ('payment','refund','commission','payout')),
      payment_method TEXT DEFAULT 'stripe',
      description TEXT DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    , "debit_cents" INTEGER, "credit_cents" INTEGER);
CREATE INDEX idx_ledger_booking ON ledger(booking_id);
CREATE INDEX idx_ledger_account ON ledger(account_code);
CREATE INDEX idx_ledger_type ON ledger(transaction_type);
CREATE INDEX idx_ledger_created ON ledger(created_at);
CREATE INDEX idx_ledger_reference ON ledger(reference);
CREATE TABLE idempotency_keys (
      id TEXT PRIMARY KEY,
      response_data TEXT DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    , body_hash TEXT, status TEXT DEFAULT 'pending', user_id TEXT, method TEXT, path TEXT, completed_at TEXT);
CREATE INDEX idx_idempotency_created ON idempotency_keys(created_at);
CREATE TABLE refund_logs (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount REAL NOT NULL,
      currency TEXT DEFAULT 'HKD',
      payment_method TEXT DEFAULT 'fps',
      reason TEXT NOT NULL,
      initiated_by TEXT NOT NULL,
      approved_by TEXT,
      status TEXT DEFAULT 'completed' CHECK(status IN ('pending','completed','failed','cancelled')),
      created_at TEXT NOT NULL DEFAULT (datetime('now')), completed_at TEXT, completed_by TEXT, transfer_reference TEXT, "amount_cents" INTEGER,
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_refund_booking ON refund_logs(booking_id);
CREATE INDEX idx_refund_status ON refund_logs(status);
CREATE INDEX idx_refund_created ON refund_logs(created_at);
CREATE INDEX idx_classes_partner ON classes(partner_venue_id);
CREATE TABLE wallet_transactions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('class_income','rental_payment','withdrawal','refund','partner_income','adjustment')),
      amount REAL NOT NULL,
      balance_before REAL NOT NULL,
      balance_after REAL NOT NULL,
      source_type TEXT DEFAULT '',
      source_id TEXT DEFAULT '',
      coach_earning_id TEXT DEFAULT '',
      description TEXT DEFAULT '',
      reference TEXT DEFAULT '',
      fee REAL DEFAULT 0,
      status TEXT DEFAULT 'completed' CHECK(status IN ('pending','completed','failed')),
      created_at TEXT DEFAULT (datetime('now')), "amount_cents" INTEGER, "balance_before_cents" INTEGER, "balance_after_cents" INTEGER, "fee_cents" INTEGER,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_wallet_user ON wallet_transactions(user_id);
CREATE INDEX idx_wallet_type ON wallet_transactions(type);
CREATE INDEX idx_wallet_source ON wallet_transactions(source_type, source_id);
CREATE INDEX idx_wallet_created ON wallet_transactions(created_at DESC);
CREATE INDEX idx_wallet_earning ON wallet_transactions(coach_earning_id);
CREATE TABLE user_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK(action IN ('view_class','book_class','search','favorite')),
        category TEXT,
        class_id TEXT,
        data TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
CREATE INDEX idx_user_actions_user 
      ON user_actions(user_id, created_at DESC);
CREATE INDEX idx_user_actions_category 
      ON user_actions(category, created_at DESC);
CREATE TRIGGER protect_wallet_transactions_delete
          BEFORE DELETE ON wallet_transactions
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 wallet_transactions 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_coach_earnings_delete
          BEFORE DELETE ON coach_earnings
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 coach_earnings 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_coach_payouts_delete
          BEFORE DELETE ON coach_payouts
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 coach_payouts 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_audit_log_delete
          BEFORE DELETE ON audit_log
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 audit_log 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_transactions_delete
          BEFORE DELETE ON transactions
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 transactions 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_private_income_delete
          BEFORE DELETE ON private_income
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 private_income 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_refund_logs_delete
          BEFORE DELETE ON refund_logs
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 refund_logs 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_idempotency_keys_delete
          BEFORE DELETE ON idempotency_keys
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 idempotency_keys 記錄 — 只准 UPDATE status');
          END;
CREATE TABLE blockchain_blocks (
      id TEXT PRIMARY KEY,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      previous_hash TEXT DEFAULT '',
      hash TEXT NOT NULL,
      data TEXT NOT NULL,
      block_height INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
CREATE INDEX idx_blockchain_entity ON blockchain_blocks(entity_type, entity_id);
CREATE INDEX idx_blockchain_height ON blockchain_blocks(block_height);
CREATE INDEX idx_blockchain_created ON blockchain_blocks(created_at);
CREATE TABLE user_teammates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      name TEXT NOT NULL,
      phone TEXT,
      email TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_teammates_user ON user_teammates(user_id);
CREATE TABLE booking_teammates (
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
CREATE INDEX idx_booking_teammates_booking ON booking_teammates(booking_id);
CREATE TABLE pageviews (id INTEGER PRIMARY KEY AUTOINCREMENT, page TEXT NOT NULL, referrer TEXT DEFAULT '', title TEXT DEFAULT '', ip_hash TEXT DEFAULT '', user_agent TEXT DEFAULT '', viewed_at TEXT DEFAULT (datetime('now')));
CREATE TABLE crawled_venues (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    category TEXT,
    type TEXT DEFAULT 'js',
    has_mindbody INTEGER DEFAULT 0,
    has_html_table INTEGER DEFAULT 0,
    has_timetable_images INTEGER DEFAULT 0,
    has_login_wall INTEGER DEFAULT 0,
    status TEXT DEFAULT 'discovered',
    claimed_by TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  );
CREATE TABLE partner_venues (
    id TEXT PRIMARY KEY,
    partner_type TEXT DEFAULT 'full',
    name TEXT NOT NULL,
    description TEXT,
    address TEXT,
    phone TEXT,
    email TEXT,
    contact_person TEXT,
    category TEXT,
    district TEXT,
    logo_url TEXT,
    website TEXT,
    facilities TEXT,
    owner_id TEXT,
    user_id TEXT,
    commission_plan TEXT DEFAULT 'free',
    commission_rate REAL DEFAULT 0,
    status TEXT DEFAULT 'unclaimed',
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now'))
  , partner_reference TEXT, rental_price_per_hour REAL DEFAULT 300, rental_price_exception REAL, insurance_declared INTEGER DEFAULT 0, insurance_doc_url TEXT, insurance_expiry TEXT, "cover_url" TEXT, "social_media" TEXT, "payout_method" TEXT, "payout_details" TEXT, "total_bookings" INTEGER, "total_revenue" REAL, "rating" REAL, "total_revenue_cents" INTEGER, is_sandbox INTEGER DEFAULT 0, exemption_reason TEXT, photos_gallery TEXT, capacity INTEGER, business_reg_no TEXT, pli_policy_no TEXT, pli_expiry TEXT, pli_status TEXT DEFAULT 'unverified', venue_terms_ack_at TEXT, agreement_signed_name TEXT, agreement_signer_title TEXT, agreement_terms_version TEXT, agreement_agreed_at TEXT, courts TEXT);
CREATE INDEX idx_classes_partner_id ON classes(partner_id);
CREATE TABLE partner_members (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      partner_id TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'coach',
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')), commission_rate REAL DEFAULT 0.75, updated_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (partner_id) REFERENCES partner_venues(id)
    );
CREATE INDEX idx_partner_members_user ON partner_members(user_id);
CREATE INDEX idx_partner_members_partner ON partner_members(partner_id);
CREATE TABLE corporate_companies (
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
, contact_name TEXT);
CREATE TABLE corporate_members (
  id TEXT PRIMARY KEY,
  company_id TEXT REFERENCES corporate_companies(id),
  user_id TEXT REFERENCES users(id),
  monthly_credit_used INTEGER DEFAULT 0,
  monthly_limit INTEGER DEFAULT 0,
  monthly_reset_at TEXT,
  role TEXT DEFAULT 'member',
  joined_at TEXT DEFAULT (datetime('now'))
, status TEXT DEFAULT 'active', updated_at TEXT, "created_at" TEXT, "monthly_credit_limit" INTEGER);
CREATE TABLE booking_payments (
  id TEXT PRIMARY KEY,
  booking_id TEXT,
  amount REAL NOT NULL,
  credits_used INTEGER DEFAULT 0,
  payment_method TEXT,
  status TEXT DEFAULT 'completed',
  created_at TEXT DEFAULT (datetime('now'))
, "amount_cents" INTEGER);
CREATE TRIGGER prevent_delete_wallet_transactions
        BEFORE DELETE ON wallet_transactions
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: wallet_transactions');
        END;
CREATE TRIGGER prevent_delete_coach_earnings
        BEFORE DELETE ON coach_earnings
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: coach_earnings');
        END;
CREATE TRIGGER prevent_delete_coach_payouts
        BEFORE DELETE ON coach_payouts
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: coach_payouts');
        END;
CREATE TRIGGER prevent_delete_audit_log
        BEFORE DELETE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: audit_log');
        END;
CREATE TRIGGER prevent_delete_refund_logs
        BEFORE DELETE ON refund_logs
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: refund_logs');
        END;
CREATE TRIGGER prevent_delete_idempotency_keys
        BEFORE DELETE ON idempotency_keys
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: idempotency_keys');
        END;
CREATE TRIGGER prevent_delete_booking_payments
        BEFORE DELETE ON booking_payments
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: booking_payments');
        END;
CREATE TRIGGER prevent_delete_memberships
        BEFORE DELETE ON "memberships__old"
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: memberships');
        END;
CREATE TRIGGER prevent_delete_corporate_companies
        BEFORE DELETE ON corporate_companies
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: corporate_companies');
        END;
CREATE TRIGGER prevent_delete_corporate_members
        BEFORE DELETE ON corporate_members
        BEGIN
          SELECT RAISE(ABORT, 'DELETE blocked on financial table: corporate_members');
        END;
CREATE INDEX idx_partner_reference ON partner_venues(partner_reference);
CREATE TABLE wishlist (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      class_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      UNIQUE(user_id, class_id),
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
CREATE INDEX idx_wishlist_user ON wishlist(user_id);
CREATE INDEX idx_wishlist_user_class ON wishlist(user_id, class_id);
CREATE TABLE school_inquiries (
  id TEXT PRIMARY KEY,
  school_name TEXT NOT NULL,
  contact_name TEXT NOT NULL,
  contact_email TEXT NOT NULL,
  contact_phone TEXT DEFAULT '',
  sports_of_interest TEXT DEFAULT '',
  message TEXT DEFAULT '',
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending','contacted','converted','closed')),
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE auto_topup_config (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL UNIQUE,
      enabled INTEGER DEFAULT 0,
      threshold INTEGER DEFAULT 10,
      bundle_type TEXT DEFAULT 'standard',
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      updated_at TEXT DEFAULT (datetime('now', '+8 hours')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE auto_topup_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      bundle_type TEXT NOT NULL,
      credits_added INTEGER NOT NULL,
      amount_paid REAL NOT NULL,
      status TEXT DEFAULT 'completed' CHECK(status IN ('completed','failed','pending')),
      trigger TEXT DEFAULT 'auto' CHECK(trigger IN ('auto','manual')),
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE ab_experiments (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT DEFAULT '',
    variants TEXT NOT NULL, created_at TEXT DEFAULT (datetime('now')), status TEXT DEFAULT 'active'
  );
CREATE TABLE ab_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, experiment_id TEXT NOT NULL,
    variant TEXT NOT NULL, event_type TEXT NOT NULL,
    session_id TEXT, user_id TEXT, page TEXT, created_at TEXT DEFAULT (datetime('now'))
  );
CREATE TABLE nps_surveys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      booking_id INTEGER NOT NULL UNIQUE,
      user_id INTEGER NOT NULL,
      rating INTEGER CHECK(rating >= 1 AND rating <= 10),
      comment TEXT DEFAULT '',
      would_recommend INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now', '+8 hours')),
      FOREIGN KEY (booking_id) REFERENCES bookings(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE TABLE pricing_config (key TEXT PRIMARY KEY, value TEXT NOT NULL, label TEXT, category TEXT DEFAULT 'general', updated_at TEXT DEFAULT (datetime('now')));
CREATE TABLE waitlist (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      status TEXT DEFAULT 'waiting',
      notified_at TEXT,
      created_at TEXT DEFAULT (datetime('now')), name TEXT, phone TEXT, guests INTEGER DEFAULT 1, note TEXT,
      FOREIGN KEY (schedule_id) REFERENCES class_schedules(id),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
CREATE INDEX idx_waitlist_schedule ON waitlist(schedule_id);
CREATE INDEX idx_waitlist_user ON waitlist(user_id);
CREATE TABLE IF NOT EXISTS "users" (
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
      membership_type TEXT DEFAULT 'none' ,
      membership_expires_at TEXT,
      is_coach INTEGER DEFAULT 0,
      coach_verified INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      penalty_consent INTEGER DEFAULT 0,
      agree_terms INTEGER DEFAULT 0
    , points INTEGER DEFAULT 0, points_tier TEXT DEFAULT 'bronze', points_tier_label TEXT DEFAULT '🥉 銅牌', last_checkin TEXT, checkin_streak INTEGER DEFAULT 0, role TEXT DEFAULT 'user', stripe_customer_id TEXT, stripe_subscription_id TEXT, auto_renew INTEGER DEFAULT 0, tags TEXT DEFAULT '', notes TEXT DEFAULT '', last_visit TEXT, total_visits INTEGER DEFAULT 0, total_spent REAL DEFAULT 0, rating REAL DEFAULT 0, lead_source TEXT DEFAULT '', referral_code TEXT, referred_by TEXT, referral_credits_earned INTEGER DEFAULT 0, partner_id TEXT REFERENCES partner_venues(id), email_verified INTEGER DEFAULT 0, verification_token TEXT, verification_token_expires TEXT, loyalty_tier TEXT DEFAULT 'bronze', monthly_bookings INTEGER DEFAULT 0, reset_token TEXT, reset_token_expires TEXT, token_version INTEGER DEFAULT 0, pending_referral_code TEXT, coach_headline TEXT, coach_bio TEXT, coach_tags TEXT, coach_languages TEXT, coach_years INTEGER, loyalty_tier_manual INTEGER DEFAULT 0, verification_code TEXT, verification_code_expires TEXT, commission_rate REAL DEFAULT 0.75, total_earnings REAL DEFAULT 0, pending_payout REAL DEFAULT 0, wallet_balance REAL DEFAULT 0, bank_name TEXT, bank_account TEXT, bank_code TEXT, plan_id TEXT, "total_spent_cents" INTEGER, "total_earnings_cents" INTEGER, "pending_payout_cents" INTEGER, "wallet_balance_cents" INTEGER, is_active INTEGER DEFAULT 1, birth_year INTEGER, gender TEXT, emergency_name TEXT, emergency_phone TEXT, health_declared INTEGER DEFAULT 0, health_declared_at TEXT, terms_accepted_at TEXT, totp_secret TEXT, totp_enabled INTEGER DEFAULT 0, totp_backup_codes TEXT, totp_enrolled_at TEXT, totp_last_used_step INTEGER DEFAULT 0, coach_slug TEXT, public_bio TEXT, public_contact_phone TEXT, public_contact_hidden INTEGER DEFAULT 0, service_types TEXT, target_audiences TEXT, service_districts TEXT, service_types_pending TEXT, phone_verified_at TEXT, payout_status TEXT DEFAULT 'active', admin_pin_hash TEXT, admin_pin_set_at DATETIME, name_en TEXT, coach_rejected_at TEXT, coach_reject_reason TEXT, health_75_mode TEXT, health_75_note TEXT, health_parq_json TEXT, health_parq_any_yes INTEGER DEFAULT 0, badminton_level TEXT);
CREATE INDEX idx_users_partner ON users(partner_id);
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
        );
CREATE TABLE coach_jobs (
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
CREATE TABLE coach_job_responses (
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
CREATE INDEX idx_coach_jobs_status ON coach_jobs(status);
CREATE INDEX idx_coach_job_resp_job ON coach_job_responses(job_id);
CREATE INDEX idx_coach_job_resp_coach ON coach_job_responses(coach_id);
CREATE TABLE partner_payouts (
  id TEXT PRIMARY KEY, venue_id TEXT NOT NULL, amount REAL NOT NULL, fee REAL DEFAULT 0,
  net_amount REAL NOT NULL, period_start TEXT, period_end TEXT,
  status TEXT DEFAULT 'pending', notes TEXT, paid_at TEXT,
  created_at TEXT DEFAULT (datetime('now')), amount_cents INTEGER, fee_cents INTEGER, net_amount_cents INTEGER
);
CREATE TRIGGER protect_partner_payouts_delete
          BEFORE DELETE ON partner_payouts
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 partner_payouts 記錄 — 只准 UPDATE status');
          END;
CREATE TABLE corporate_inquiries (
      id TEXT PRIMARY KEY,
      company_name TEXT NOT NULL,
      contact_name TEXT NOT NULL,
      contact_email TEXT NOT NULL,
      contact_phone TEXT DEFAULT '',
      activities TEXT DEFAULT '',
      message TEXT DEFAULT '',
      status TEXT DEFAULT 'pending' CHECK(status IN ('pending','contacted','converted','closed')),
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE TABLE ledger_holds (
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
CREATE INDEX idx_ledger_holds_state ON ledger_holds(state);
CREATE INDEX idx_ledger_holds_booking ON ledger_holds(booking_id);
CREATE TABLE payment_intents (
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
CREATE INDEX idx_payment_intents_state ON payment_intents(state);
CREATE TABLE booking_events (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      event TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor TEXT,
      meta TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_booking_events_bid ON booking_events(booking_id);
CREATE TABLE plan_versions (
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
CREATE TABLE entitlements (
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
CREATE INDEX idx_entitlements_user ON entitlements(user_id);
CREATE TABLE outbox_events (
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
CREATE INDEX idx_outbox_status ON outbox_events(status);
CREATE TRIGGER protect_ledger_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, '❌ 禁止刪除 ledger 記錄 — double-entry 不可刪改'); END;
CREATE TRIGGER prevent_delete_ledger BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT, 'DELETE blocked on financial table: ledger'); END;
CREATE TABLE platform_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  description TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);
CREATE TABLE ocr_corrections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      field TEXT NOT NULL,
      from_text TEXT NOT NULL,
      to_text TEXT NOT NULL,
      hits INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(field, from_text)
    );
CREATE TABLE membership_orders (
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
CREATE INDEX idx_membership_orders_status ON membership_orders(status);
CREATE TABLE credit_topup_orders (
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
CREATE INDEX idx_topup_orders_status ON credit_topup_orders(status);
CREATE TABLE rental_price_requests (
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
CREATE INDEX idx_rental_price_req_status ON rental_price_requests(status);
CREATE INDEX idx_rental_price_req_venue ON rental_price_requests(venue_id);
CREATE TABLE mutual_reviews (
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
      created_at TEXT DEFAULT (datetime('now'))
    , coach_reply TEXT DEFAULT '', coach_replied_at TEXT, moderation_status TEXT DEFAULT 'visible', hidden_reason TEXT, hidden_by TEXT, hidden_at TEXT);
CREATE UNIQUE INDEX idx_mutual_unique
      ON mutual_reviews(target_type, target_id, rater_id, context_id);
CREATE INDEX idx_mutual_target ON mutual_reviews(target_type, target_id);
CREATE TABLE vacancy_notices (
      schedule_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      sent_date TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (schedule_id, user_id, sent_date)
    );
CREATE TABLE membership_expiry_notices (
      membership_id TEXT NOT NULL,
      end_date TEXT NOT NULL,
      stage TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (membership_id, end_date, stage)
    );
CREATE TABLE points_expiry_notices (
      user_id TEXT NOT NULL,
      period TEXT NOT NULL,
      sent_at TEXT DEFAULT (datetime('now')),
      PRIMARY KEY (user_id, period)
    );
CREATE TABLE consultations (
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
CREATE INDEX idx_consult_user ON consultations(user_id, period);
CREATE INDEX idx_consult_status ON consultations(status, created_at);
CREATE TABLE credit_transactions (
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
CREATE INDEX idx_credit_tx_user ON credit_transactions(user_id, created_at);
CREATE INDEX idx_credit_tx_source ON credit_transactions(source, reference_id);
CREATE TRIGGER protect_credit_transactions_delete
          BEFORE DELETE ON credit_transactions
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 credit_transactions 記錄 — 只准 UPDATE status');
          END;
CREATE TRIGGER protect_credit_transactions_update
        BEFORE UPDATE ON credit_transactions
        BEGIN
          SELECT RAISE(ABORT, '❌ 禁止修改 credit_transactions 記錄 — 流水不可改');
        END;
CREATE TABLE guest_sessions (
      token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT NOT NULL,
      last_seen_at TEXT
    );
CREATE INDEX idx_guest_sessions_user ON guest_sessions(user_id);
CREATE TABLE account_merges (
      id TEXT PRIMARY KEY,
      guest_user_id TEXT NOT NULL,
      target_user_id TEXT NOT NULL,
      moved_bookings INTEGER DEFAULT 0,
      merged_by TEXT,
      note TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_partner_venues_status ON partner_venues(status);
CREATE INDEX idx_partner_venues_category ON partner_venues(category);
CREATE INDEX idx_partner_venues_user ON partner_venues(user_id);
CREATE INDEX idx_partner_payouts_venue ON partner_payouts(venue_id);
CREATE INDEX idx_partner_payouts_status ON partner_payouts(status);
CREATE TABLE venue_settlements (id TEXT PRIMARY KEY, venue_id TEXT, month TEXT, gross_hkd REAL DEFAULT 0, commission_hkd REAL DEFAULT 0, penalties_hkd REAL DEFAULT 0, net_hkd REAL DEFAULT 0, status TEXT DEFAULT 'pending', payout_date TEXT, paid_at TEXT, note TEXT, created_at TEXT DEFAULT (datetime('now')), UNIQUE(venue_id, month));
CREATE TABLE app_waitlist (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, source TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE feedback (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT DEFAULT '', email TEXT DEFAULT '', rating INTEGER DEFAULT 0, comment TEXT NOT NULL, page TEXT DEFAULT '', created_at TEXT DEFAULT (datetime('now')));
CREATE TABLE newsletter_subscribers (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE NOT NULL, interests TEXT DEFAULT '[]', source TEXT DEFAULT 'web', subscribed_at TEXT DEFAULT (datetime('now')), is_active INTEGER DEFAULT 1, unsubscribed_at TEXT);
CREATE TABLE penalty_logs (
  id TEXT PRIMARY KEY,
  booking_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('late_cancel', 'no_show')),
  class_cost INT DEFAULT 0,
  penalty_credits INT DEFAULT 0,
  status TEXT DEFAULT 'applied' CHECK(status IN ('applied', 'waived')),
  reason TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (booking_id) REFERENCES bookings(id),
  FOREIGN KEY (user_id) REFERENCES users(id)
);
CREATE TABLE venue_rentals (
  id TEXT PRIMARY KEY,
  venue_id TEXT NOT NULL,
  coach_id TEXT NOT NULL,
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  price_hkd REAL NOT NULL,
  status TEXT DEFAULT 'pending' CHECK(status IN ('pending','confirmed','cancelled','completed')),
  created_at TEXT DEFAULT (datetime('now')), commission_rate REAL DEFAULT 0.15, commission_amount REAL DEFAULT 0, venue_earned REAL DEFAULT 0, "price_hkd_cents" INTEGER, "commission_amount_cents" INTEGER, "payment_status" TEXT DEFAULT 'unpaid', "paid_at" TEXT, "payment_method" TEXT, court TEXT,
  FOREIGN KEY (venue_id) REFERENCES partner_venues(id),
  FOREIGN KEY (coach_id) REFERENCES users(id)
);
CREATE TABLE venue_penalties (
  id TEXT PRIMARY KEY,
  rental_id TEXT,
  venue_id TEXT,
  coach_id TEXT,
  type TEXT,
  amount_hkd REAL DEFAULT 0,
  status TEXT DEFAULT 'pending_charge',
  note TEXT,
  created_at TEXT DEFAULT (datetime('now'))
);
CREATE INDEX idx_partner_venues_owner ON partner_venues(owner_id);
CREATE TABLE promo_codes (
        id TEXT PRIMARY KEY,
        code TEXT UNIQUE NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('fixed_price','fixed_discount','percent')),
        value REAL NOT NULL,
        class_id TEXT,
        max_uses INTEGER,
        used_count INTEGER DEFAULT 0,
        per_user_limit INTEGER DEFAULT 1,
        valid_from TEXT,
        valid_to TEXT,
        active INTEGER DEFAULT 1,
        description TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      , min_participants INTEGER DEFAULT 0, min_spend REAL DEFAULT 0);
CREATE TABLE promo_redemptions (
        id TEXT PRIMARY KEY,
        code_id TEXT NOT NULL,
        user_id TEXT,
        booking_id TEXT,
        amount REAL,
        created_at TEXT DEFAULT (datetime('now'))
      );
CREATE INDEX idx_promo_redemptions_code ON promo_redemptions(code_id);
CREATE TRIGGER protect_venue_rentals_delete
          BEFORE DELETE ON venue_rentals
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 venue_rentals 記錄 — 只准 UPDATE status');
          END;
CREATE TABLE platform_settlements (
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
CREATE INDEX idx_platform_settlements_period
        ON platform_settlements (period_year, period_month, status);
CREATE TABLE coach_credentials (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    license_type TEXT,
    license_no TEXT,
    license_expiry TEXT,
    first_aid_type TEXT,
    first_aid_expiry TEXT,
    doc_url TEXT,
    certificate_url TEXT,
    insurance_policy_url TEXT,
    insurance_expiry_date TEXT,
    is_starred INTEGER DEFAULT 0,
    status TEXT DEFAULT 'pending',
    reviewer_id TEXT,
    review_note TEXT,
    reviewed_at TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    updated_at TEXT DEFAULT (datetime('now')), qualified_sports TEXT DEFAULT NULL, agreement_version TEXT, agreement_ack_at TEXT,
    UNIQUE(user_id)
  );
CREATE TABLE certificates (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      booking_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      class_id TEXT,
      schedule_id TEXT,
      student_name TEXT,
      class_title TEXT,
      sport TEXT,
      level INTEGER DEFAULT 1,
      level_label TEXT,
      hours REAL DEFAULT 0,
      coach_id TEXT,
      coach_name TEXT,
      coach_starred INTEGER DEFAULT 0,
      issued_at TEXT DEFAULT (datetime('now')),
      revoked INTEGER DEFAULT 0,
      revoked_reason TEXT
    );
CREATE INDEX idx_certificates_user ON certificates(user_id);
CREATE INDEX idx_certificates_code ON certificates(code);
CREATE TABLE user_passes (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      user_phone TEXT NOT NULL,
      student_name TEXT NOT NULL,
      total_credits INTEGER NOT NULL DEFAULT 4,
      remaining_credits INTEGER NOT NULL DEFAULT 4,
      price_paid REAL NOT NULL DEFAULT 480,
      status TEXT NOT NULL DEFAULT 'active',
      expires_at TEXT NOT NULL,
      notes TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    , owner_user_id TEXT, family_group_id TEXT, payment_intent_id TEXT, pass_type TEXT, corporate_id TEXT);
CREATE TABLE pass_redemptions (
      id TEXT PRIMARY KEY,
      pass_id TEXT NOT NULL,
      booking_id TEXT,
      user_id TEXT,
      credits INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'used',
      created_at TEXT DEFAULT (datetime('now')),
      refunded_at TEXT
    );
CREATE INDEX idx_user_passes_phone ON user_passes(user_phone, status);
CREATE INDEX idx_user_passes_user ON user_passes(user_id, status);
CREATE INDEX idx_pass_redemptions_pass ON pass_redemptions(pass_id, status);
CREATE INDEX idx_pass_redemptions_booking ON pass_redemptions(booking_id);
CREATE TABLE IF NOT EXISTS "bookings" (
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
      created_at TEXT DEFAULT (datetime('now')), reviewed_student INTEGER DEFAULT 0, reviewed_coach INTEGER DEFAULT 0, team_booking_id TEXT DEFAULT NULL, cancel_reason TEXT DEFAULT NULL, checked_in_at TEXT, checkin_method TEXT, venue_partner_id TEXT, venue_earned_amount REAL, platform_earned_amount REAL, platform_commission_rate REAL, reminder_sent_1d INTEGER DEFAULT 0, group_size INTEGER DEFAULT 1, group_invite_code TEXT, payment_method TEXT, receipt_image TEXT, partner_settled_at TEXT, partner_payout_id TEXT, refund_state TEXT DEFAULT NULL, refund_requested_at TEXT DEFAULT NULL, "amount_cents" INTEGER, "venue_earned_amount_cents" INTEGER, "platform_earned_amount_cents" INTEGER, payment_reported_at TEXT DEFAULT NULL, sessions_attended INTEGER DEFAULT 0, term_completed INTEGER DEFAULT 0, utm_source TEXT, utm_campaign TEXT, pass_id TEXT, updated_at TEXT, payment_claimed INTEGER DEFAULT 0, payment_claimed_at TEXT, hold_until TEXT, checkin_lat REAL, checkin_lng REAL, checkin_device_hash TEXT, fraud_audit_status TEXT DEFAULT 'clean', attendance_status TEXT, corporate_id TEXT, corporate_employee_id TEXT, offline_synced_at TEXT, fallback_verified_by TEXT, fallback_note TEXT, secondary_pass_id TEXT, secondary_units_consumed INTEGER DEFAULT 0, attendee_type TEXT, completed_at TEXT, refund_status TEXT DEFAULT 'none', refund_channel TEXT DEFAULT 'fps', refund_fps_id TEXT, refund_fps_name TEXT, refund_reason TEXT, refund_reported_at TEXT, refunded_at TEXT, cancelled_at TEXT, cancelled_by_user_id TEXT, cancellation_fee REAL DEFAULT 0, parent_name TEXT, parent_phone TEXT, notify_sponsor_on_checkin INTEGER DEFAULT 0, child_name TEXT, child_age INTEGER, emergency_phone TEXT, medical_notes TEXT, guardian_name TEXT, guardian_hkid4 TEXT, waiver_at TEXT, terms_version TEXT, ip_address TEXT, user_agent TEXT, risk_version TEXT, risk_ack_at TEXT, credits_forfeited REAL DEFAULT 0,
      FOREIGN KEY (user_id) REFERENCES users(id),
      FOREIGN KEY (schedule_id) REFERENCES class_schedules(id),
      FOREIGN KEY (class_id) REFERENCES classes(id)
    );
CREATE INDEX idx_bookings_user ON bookings(user_id);
CREATE INDEX idx_bookings_schedule ON bookings(schedule_id);
CREATE INDEX idx_bookings_venue_partner ON bookings(venue_partner_id);
CREATE INDEX idx_bookings_pass ON bookings(pass_id);
CREATE TRIGGER protect_bookings_delete BEFORE DELETE ON bookings BEGIN SELECT RAISE(ABORT, '❌ 禁止刪除 bookings 記錄 — 只准 UPDATE status'); END;
CREATE TRIGGER prevent_delete_bookings BEFORE DELETE ON bookings BEGIN SELECT RAISE(ABORT, 'DELETE blocked on financial table: bookings'); END;
CREATE UNIQUE INDEX idx_users_coach_slug
      ON users(coach_slug) WHERE coach_slug IS NOT NULL;
CREATE TABLE coach_slug_redirects (
      from_slug TEXT PRIMARY KEY,
      to_slug TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE TRIGGER protect_audit_log_update
        BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, '❌ 禁止修改 audit_log 記錄 — 審計日誌只增不減');
        END;
CREATE TABLE ops_alerts (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      severity TEXT DEFAULT 'urgent',
      title TEXT,
      message TEXT,
      data TEXT,
      status TEXT DEFAULT 'open',
      decision TEXT,
      note TEXT,
      handled_by TEXT,
      handled_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_ops_alerts_status ON ops_alerts(status, created_at);
CREATE TABLE scheduled_notifications_log (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      booking_id TEXT,
      recipient_user_id TEXT NOT NULL,
      recipient_phone TEXT NOT NULL,
      notification_type TEXT NOT NULL,
      channel TEXT DEFAULT 'whatsapp',
      status TEXT DEFAULT 'pending',
      provider_message_id TEXT,
      sent_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP, attempts INTEGER DEFAULT 0, last_error TEXT, payload TEXT,
      UNIQUE(schedule_id, recipient_user_id, notification_type)
    );
CREATE INDEX idx_notify_schedule_user ON scheduled_notifications_log(schedule_id, recipient_user_id);
CREATE INDEX idx_notify_status ON scheduled_notifications_log(status);
CREATE TABLE pass_purchase_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      plan_id TEXT NOT NULL,
      family_group_id TEXT,
      amount_cents INTEGER NOT NULL,
      method TEXT NOT NULL DEFAULT 'fps',
      reference TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      confirmed_by TEXT,
      confirmed_at TEXT,
      payment_ref TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_pass_orders_status ON pass_purchase_orders(status, created_at);
CREATE UNIQUE INDEX idx_user_passes_pi ON user_passes(payment_intent_id) WHERE payment_intent_id IS NOT NULL;
CREATE INDEX idx_user_passes_family ON user_passes(family_group_id);
CREATE TABLE studio_access_configs (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      access_type TEXT DEFAULT 'qr_scanner',
      totp_secret TEXT NOT NULL,
      geo_fence_radius_meters INTEGER DEFAULT 150,
      lock_webhook_url TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE UNIQUE INDEX idx_access_studio ON studio_access_configs(studio_id);
CREATE TABLE checkin_audit_incidents (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      student_user_id TEXT NOT NULL,
      incident_type TEXT NOT NULL,
      details TEXT NOT NULL,
      is_resolved INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_checkin_incident_booking ON checkin_audit_incidents(booking_id);
CREATE INDEX idx_bookings_audit ON bookings(fraud_audit_status,attendance_status);
CREATE TABLE corporate_clients (
      id TEXT PRIMARY KEY,
      company_name TEXT NOT NULL,
      business_reg_no TEXT DEFAULT '',
      allowed_email_domains TEXT NOT NULL DEFAULT '[]',
      billing_contact_name TEXT DEFAULT '',
      billing_email TEXT DEFAULT '',
      contract_tier TEXT DEFAULT 'gold_discount_10',
      discount_percent INTEGER DEFAULT 10,
      monthly_quota_units INTEGER DEFAULT 4,
      credit_pool_cents INTEGER DEFAULT 0,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
CREATE TABLE corporate_employees (
      id TEXT PRIMARY KEY,
      corporate_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      work_email TEXT UNIQUE NOT NULL,
      monthly_quota_units INTEGER DEFAULT 4,
      consumed_units_this_month INTEGER DEFAULT 0,
      quota_month TEXT,
      status TEXT DEFAULT 'verified',
      role TEXT DEFAULT 'member',
      verified_at TEXT DEFAULT (datetime('now')),
      created_at TEXT DEFAULT (datetime('now')), disabled_at TEXT, disabled_by TEXT, disabled_reason TEXT, reenabled_at TEXT, reenabled_by TEXT,
      UNIQUE(corporate_id, user_id)
    );
CREATE INDEX idx_corp_emp_user ON corporate_employees(user_id);
CREATE TABLE corporate_email_otps (
      id TEXT PRIMARY KEY,
      work_email TEXT NOT NULL,
      corporate_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      attempts INTEGER DEFAULT 0,
      consumed INTEGER DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_corp_otp_email ON corporate_email_otps(work_email, consumed);
CREATE TABLE fps_clearing_batches (
      id TEXT PRIMARY KEY,
      payout_cycle_code TEXT NOT NULL,
      total_recipients INTEGER NOT NULL DEFAULT 0,
      total_payout_cents INTEGER NOT NULL DEFAULT 0,
      status TEXT DEFAULT 'draft',
      bank_batch_reference TEXT,
      bank_mode TEXT DEFAULT 'simulated',
      initiated_by_user_id TEXT NOT NULL,
      completed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      details_json TEXT
    );
CREATE UNIQUE INDEX idx_fps_batch_cycle ON fps_clearing_batches(payout_cycle_code);
CREATE TABLE fps_clearing_items (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      coach_name TEXT,
      amount_cents INTEGER NOT NULL,
      fps_id_masked TEXT,
      status TEXT DEFAULT 'processing',
      bank_tx_id TEXT,
      error_code TEXT,
      earning_ids TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
CREATE INDEX idx_fps_item_batch ON fps_clearing_items(batch_id);
CREATE INDEX idx_fps_item_tx ON fps_clearing_items(bank_tx_id);
CREATE INDEX idx_earnings_clearing ON coach_earnings(clearing_status, payout_id);
CREATE INDEX idx_bookings_corp ON bookings(corporate_id, created_at);
CREATE TABLE verified_reviews (
      id TEXT PRIMARY KEY,
      booking_id TEXT UNIQUE NOT NULL,
      schedule_id TEXT,
      coach_id TEXT NOT NULL,
      student_user_id TEXT NOT NULL,
      rating_score INTEGER NOT NULL,
      pain_relief_score INTEGER,
      content TEXT,
      coach_reply TEXT,
      coach_replied_at TEXT,
      is_anonymous INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_reviews_coach ON verified_reviews(coach_id, created_at);
CREATE INDEX idx_reviews_schedule ON verified_reviews(schedule_id);
CREATE TABLE marketplace_products (
      id TEXT PRIMARY KEY,
      supplier_name TEXT NOT NULL,
      sku TEXT UNIQUE NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL,
      recommended_audiences TEXT,
      cost_price_cents INTEGER NOT NULL,
      retail_price_cents INTEGER NOT NULL,
      coach_commission_cents INTEGER NOT NULL,
      platform_margin_cents INTEGER NOT NULL,
      image_url TEXT,
      stock_quantity INTEGER DEFAULT 999,
      is_active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_products_category ON marketplace_products(category, is_active);
CREATE TABLE marketplace_orders (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      coach_id TEXT,
      product_id TEXT NOT NULL,
      quantity INTEGER DEFAULT 1,
      unit_price_cents INTEGER NOT NULL,
      total_paid_cents INTEGER NOT NULL,
      commission_cents INTEGER DEFAULT 0,
      shipping_name TEXT NOT NULL,
      shipping_phone TEXT NOT NULL,
      shipping_address TEXT NOT NULL,
      shipping_district TEXT NOT NULL,
      sf_tracking_no TEXT,
      supplier_order_ref TEXT,
      order_status TEXT DEFAULT 'pending_payment',
      payment_intent_id TEXT,
      paid_at TEXT,
      dispatched_at TEXT,
      delivered_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT
    );
CREATE UNIQUE INDEX idx_orders_pi ON marketplace_orders(payment_intent_id);
CREATE INDEX idx_orders_user ON marketplace_orders(user_id, created_at);
CREATE INDEX idx_orders_coach ON marketplace_orders(coach_id, created_at);
CREATE INDEX idx_earnings_type ON coach_earnings(earning_type, payout_month);
CREATE INDEX idx_users_phone_verified ON users(phone, phone_verified_at);
CREATE TABLE payment_fulfillments_queue (
      id TEXT PRIMARY KEY,
      payment_intent_id TEXT UNIQUE NOT NULL,
      amount_cents INTEGER NOT NULL,
      currency TEXT NOT NULL DEFAULT 'hkd',
      customer_email TEXT,
      metadata_payload TEXT NOT NULL,
      retry_count INTEGER DEFAULT 0,
      status TEXT DEFAULT 'pending',
      error_message TEXT,
      last_retry_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    , next_retry_at TEXT);
CREATE INDEX idx_fulfill_queue_status
      ON payment_fulfillments_queue(status, retry_count);
CREATE TABLE checkin_sync_conflicts (
      id TEXT PRIMARY KEY,
      schedule_id TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      conflict_type TEXT NOT NULL,
      resolved_status TEXT DEFAULT 'auto_resolved_presence_won',
      details TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_sync_conflicts_schedule ON checkin_sync_conflicts(schedule_id, created_at);
CREATE TABLE checkin_access_tokens (
      id TEXT PRIMARY KEY,
      booking_id TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      expires_at DATETIME NOT NULL,
      is_used INTEGER DEFAULT 0,
      used_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_token_lookup ON checkin_access_tokens(token_hash, is_used, expires_at);
CREATE UNIQUE INDEX uq_coach_earnings_split
      ON coach_earnings (schedule_id, coach_id, earning_type)
    ;
CREATE TABLE daily_reconciliation_reports (
      id TEXT PRIMARY KEY,
      reconciliation_date TEXT UNIQUE NOT NULL,
      stripe_total_cents INTEGER NOT NULL,
      db_passes_total_cents INTEGER NOT NULL,
      discrepancy_cents INTEGER NOT NULL,
      total_orders_count INTEGER NOT NULL,
      unresolved_queue_count INTEGER NOT NULL,
      status TEXT DEFAULT 'balanced',
      details TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_recon_date ON daily_reconciliation_reports(reconciliation_date);
CREATE TABLE coach_reconciliation_disputes (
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
CREATE INDEX idx_disputes_status ON coach_reconciliation_disputes(status, created_at);
CREATE TABLE pricing_conversion_events (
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
CREATE INDEX idx_pricing_events_price
        ON pricing_conversion_events(session_price_hkd, event_type);
CREATE INDEX idx_pricing_events_created
        ON pricing_conversion_events(created_at);
CREATE TABLE risk_audit_tickets (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      trigger_reason TEXT NOT NULL,
      ip_address TEXT,
      user_agent TEXT,
      risk_level TEXT NOT NULL DEFAULT 'medium' CHECK(risk_level IN ('low','medium','high','critical')),
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','under_investigation','resolved','rejected')),
      resolution_notes TEXT,
      reviewed_by_admin_id TEXT,
      resolved_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    , meta_json TEXT, payout_month TEXT, amount_at_stake_cents INTEGER DEFAULT 0, requires_secondary INTEGER DEFAULT 0, primary_approved_by TEXT, primary_approved_at DATETIME, secondary_challenge_hash TEXT, secondary_challenge_expires DATETIME, secondary_approved_by TEXT, secondary_approved_at DATETIME, settings_verified_at DATETIME, disbursement_id TEXT, lockdown_state TEXT, locked_at DATETIME, locked_by TEXT, recovery_reset_at DATETIME, recovered_at DATETIME);
CREATE INDEX idx_risk_coach ON risk_audit_tickets(coach_id, status);
CREATE INDEX idx_risk_status ON risk_audit_tickets(status, created_at);
CREATE TABLE coach_payout_settings_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coach_id TEXT NOT NULL,
      fps_type TEXT,
      fps_proxy_value TEXT,
      bank_code TEXT,
      account_holder_name TEXT,
      is_verified INTEGER DEFAULT 1,
      event TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    , bank_account_no TEXT);
CREATE INDEX idx_psh_coach ON coach_payout_settings_history(coach_id, id DESC);
CREATE TABLE fraud_blacklists (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL CHECK(kind IN ('fps','bank','ip','device')),
      value TEXT NOT NULL,
      reason TEXT,
      coach_id TEXT,
      ticket_id TEXT,
      created_by TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE UNIQUE INDEX idx_fraud_kind_value ON fraud_blacklists(kind, value);
CREATE TABLE family_groups (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      group_name TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE TABLE family_members (
      id TEXT PRIMARY KEY,
      family_group_id TEXT NOT NULL,
      member_user_id TEXT NOT NULL,
      relation_title TEXT NOT NULL,
      can_consume_pass INTEGER DEFAULT 1,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(family_group_id, member_user_id)
    );
CREATE INDEX idx_family_members_user ON family_members(member_user_id);
CREATE TABLE merchant_studios (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT NOT NULL,
      studio_name TEXT NOT NULL,
      business_reg_no TEXT,
      district TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      contact_phone TEXT NOT NULL DEFAULT '',
      category_tags TEXT NOT NULL DEFAULT '[]',
      facilities TEXT NOT NULL DEFAULT '[]',
      payout_fps_id TEXT NOT NULL DEFAULT '',
      payout_bank_account TEXT,
      platform_commission_rate REAL DEFAULT 0.15,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now'))
    , latitude REAL DEFAULT 22.2800, longitude REAL DEFAULT 114.1700, mtr_station TEXT);
CREATE TABLE studio_coaches (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      coach_user_id TEXT NOT NULL,
      role_title TEXT DEFAULT 'Instructor',
      coach_payout_rate REAL DEFAULT 0.50,
      status TEXT DEFAULT 'active',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(studio_id, coach_user_id)
    );
CREATE INDEX idx_merchant_district ON merchant_studios(district,status);
CREATE INDEX idx_schedules_studio ON class_schedules(studio_id,is_dropin_enabled,start_time);
CREATE TABLE venue_templates (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      district TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      default_capacity INTEGER DEFAULT 8,
      created_at TEXT DEFAULT (datetime('now'))
    , latitude REAL DEFAULT 22.3500, longitude REAL DEFAULT 114.1000, mtr_station TEXT);
CREATE TABLE course_templates (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      title TEXT NOT NULL,
      target_audience_enum TEXT NOT NULL DEFAULT 'general_fitness',
      target_audience_label TEXT,
      default_price_cents INTEGER DEFAULT 14000,
      default_duration_minutes INTEGER DEFAULT 60,
      description TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_course_templates_coach ON course_templates(coach_id);
CREATE INDEX idx_schedules_coach_time ON class_schedules(coach_id,start_time,end_time,status);
CREATE TABLE studio_earnings_ledger (
      id TEXT PRIMARY KEY,
      studio_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      coach_id TEXT,
      gross_cents INTEGER NOT NULL DEFAULT 0,
      platform_fee_cents INTEGER NOT NULL DEFAULT 0,
      coach_payout_cents INTEGER NOT NULL DEFAULT 0,
      studio_payout_cents INTEGER NOT NULL DEFAULT 0,
      payout_month TEXT NOT NULL,
      status TEXT DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE UNIQUE INDEX idx_studio_ledger_booking ON studio_earnings_ledger(booking_id);
CREATE INDEX idx_studio_ledger_month ON studio_earnings_ledger(studio_id,payout_month);
CREATE INDEX idx_schedules_explore ON class_schedules(booking_open, start_time);
CREATE INDEX idx_schedules_district_time ON class_schedules(district, start_time);
CREATE INDEX idx_classes_audience_district ON classes(target_audience_enum, district, booking_open);
CREATE TABLE coach_payout_settings (
      coach_id TEXT PRIMARY KEY,
      fps_type TEXT NOT NULL CHECK(fps_type IN ('mobile','fps_id','email')),
      fps_proxy_value TEXT NOT NULL,
      bank_code TEXT NOT NULL,
      bank_account_no TEXT,
      account_holder_name TEXT NOT NULL,
      is_verified INTEGER DEFAULT 0,
      verified_by TEXT,
      verified_at DATETIME NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE TABLE payout_setting_otps (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      phone TEXT NOT NULL,
      otp_code TEXT NOT NULL,
      expires_at DATETIME NOT NULL,
      attempts INTEGER DEFAULT 0,
      consumed INTEGER DEFAULT 0,
      ip TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_ps_otp_coach ON payout_setting_otps(coach_id, consumed, expires_at);
CREATE TABLE partner_agreements (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    role_type TEXT,
    signed_name TEXT NOT NULL,
    signer_title TEXT,
    agreed INTEGER DEFAULT 1,
    version TEXT,
    ip TEXT,
    user_agent TEXT,
    created_at TEXT DEFAULT (datetime('now')),
    UNIQUE(user_id, version)
  );
CREATE TABLE student_coach_affiliations (
      student_user_id TEXT PRIMARY KEY,
      origin_coach_id TEXT NOT NULL,
      bound_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      commission_rate REAL DEFAULT 0.05,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','inactive'))
    );
CREATE INDEX idx_affiliations_coach ON student_coach_affiliations(origin_coach_id);
CREATE TABLE coach_affiliate_payouts (
      id TEXT PRIMARY KEY,
      beneficiary_coach_id TEXT NOT NULL,
      actual_coach_id TEXT NOT NULL,
      student_user_id TEXT NOT NULL,
      booking_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      course_id TEXT NOT NULL,
      order_amount_cents INTEGER NOT NULL,
      commission_amount_cents INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','cleared','paid')),
      cleared_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE UNIQUE INDEX idx_affiliate_unique ON coach_affiliate_payouts(beneficiary_coach_id, booking_id);
CREATE INDEX idx_payouts_beneficiary ON coach_affiliate_payouts(beneficiary_coach_id, status);
CREATE TABLE coach_own_student_uplifts (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      student_user_id TEXT NOT NULL,
      booking_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      order_amount_cents INTEGER NOT NULL,
      uplift_cents INTEGER NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_uplifts_coach ON coach_own_student_uplifts(coach_id, created_at);
CREATE INDEX idx_class_schedules_class_start ON class_schedules(class_id, start_time);
CREATE INDEX idx_class_schedules_start_status ON class_schedules(start_time, status);
CREATE INDEX idx_classes_coach_status ON classes(coach_id, status);
CREATE TABLE inbox_messages (
      id TEXT PRIMARY KEY,
      from_user_id TEXT,
      from_role TEXT,
      from_name TEXT,
      to_user_id TEXT,
      subject TEXT,
      body TEXT NOT NULL,
      read_at DATETIME,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_im_to ON inbox_messages(to_user_id, created_at);
CREATE INDEX idx_im_from ON inbox_messages(from_user_id, created_at);
CREATE INDEX idx_bookings_cancel_guard ON bookings(id, status, pass_id);
CREATE TABLE incident_logs (
        id TEXT PRIMARY KEY, booking_id TEXT, schedule_id TEXT, coach_id TEXT, student_name TEXT,
        body_part TEXT, treatment TEXT, notes TEXT, occurred_at TEXT, ip_address TEXT,
        created_at TEXT DEFAULT (datetime('now'))
      );
CREATE TABLE pending_ops (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      payload_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      completed_at TEXT,
      expires_at TEXT NOT NULL
    );
CREATE UNIQUE INDEX idx_pending_ops_unique
      ON pending_ops(user_id, scope, payload_hash) WHERE status='pending';
CREATE INDEX idx_pending_ops_expiry ON pending_ops(expires_at);
CREATE TABLE student_onboarding_invites (
      id TEXT PRIMARY KEY, coach_id TEXT NOT NULL, student_name TEXT NOT NULL, phone TEXT NOT NULL,
      notes TEXT, initial_pass_quota INTEGER DEFAULT 1, token TEXT UNIQUE NOT NULL,
      status TEXT DEFAULT 'pending', claimed_by_user_id TEXT, created_at TEXT DEFAULT (datetime('now')),
      claimed_at TEXT
    , matched_user_id TEXT, registered_at TEXT, archived_at TEXT, tags TEXT);
CREATE INDEX idx_invites_coach_phone ON student_onboarding_invites(coach_id, phone);
CREATE INDEX idx_invites_matched ON student_onboarding_invites(matched_user_id);
CREATE TABLE coach_student_ledger (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      student_user_id TEXT,
      entry_date TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'income' CHECK(type IN ('income','refund','adjust')),
      amount_cents INTEGER NOT NULL,
      sessions REAL DEFAULT 0,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','void')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_at DATETIME,
      voided_reason TEXT
    , package_id TEXT, source TEXT DEFAULT 'manual', booking_id TEXT);
CREATE INDEX idx_ledger_student ON coach_student_ledger(student_id, entry_date);
CREATE INDEX idx_ledger_coach ON coach_student_ledger(coach_id, entry_date);
CREATE TABLE coach_student_packages (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL,
      student_id TEXT NOT NULL,
      title TEXT NOT NULL,
      total_sessions INTEGER NOT NULL,
      used_sessions INTEGER NOT NULL DEFAULT 0,
      amount_cents INTEGER NOT NULL,
      start_date TEXT NOT NULL,
      note TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','completed','void')),
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_pkg_student ON coach_student_packages(student_id, status);
CREATE INDEX idx_pkg_coach ON coach_student_packages(coach_id, start_date);
CREATE TABLE coach_package_attendance (
      id TEXT PRIMARY KEY,
      package_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      attended_on TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'present' CHECK(status IN ('present','void')),
      note TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      voided_at DATETIME,
      voided_reason TEXT
    );
CREATE UNIQUE INDEX idx_pkg_att_unique ON coach_package_attendance(package_id, attended_on) WHERE status='present';
CREATE INDEX idx_pkg_att_pkg ON coach_package_attendance(package_id, attended_on);
CREATE TABLE analytics_events (
      id TEXT PRIMARY KEY,
      event TEXT NOT NULL,
      meta TEXT,
      path TEXT,
      ua TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
CREATE INDEX idx_ae_event ON analytics_events(event, created_at);
CREATE UNIQUE INDEX ux_credit_topup_stripe_ref ON credit_topup_orders(reference) WHERE method='stripe';
CREATE UNIQUE INDEX ux_wallet_earning_once ON wallet_transactions(coach_earning_id) WHERE coach_earning_id IS NOT NULL AND coach_earning_id <> '' AND type='class_income';
CREATE TABLE attendances (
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
CREATE UNIQUE INDEX ux_attendances_booking ON attendances(booking_id);
CREATE INDEX idx_attendances_session ON attendances(session_id);
CREATE INDEX idx_studios_geo ON merchant_studios(status,latitude,longitude);
CREATE INDEX idx_schedules_flash ON class_schedules(start_time,booking_open,is_flash_sale_enabled);
CREATE TABLE pass_events (
      id TEXT PRIMARY KEY,
      pass_id TEXT NOT NULL,
      booking_id TEXT,
      user_id TEXT,
      event_type TEXT NOT NULL,
      units INTEGER DEFAULT 0,
      amount_cents INTEGER DEFAULT 0,
      reason TEXT,
      meta_json TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_pass_events_pass ON pass_events(pass_id, created_at);
CREATE INDEX idx_pass_events_type ON pass_events(event_type, created_at);
CREATE INDEX idx_mutual_moderation ON mutual_reviews(target_type, target_id, moderation_status);
CREATE TABLE coach_substitution_requests (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      from_coach_id TEXT NOT NULL,
      target_coach_id TEXT NOT NULL,
      reason TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      reviewed_at TEXT,
      reviewed_by TEXT,
      review_note TEXT,
      expires_at TEXT,
      target_responded_at TEXT,
      withdraw_reason TEXT,
      superseded_by TEXT
    );
CREATE INDEX idx_subreq_status ON coach_substitution_requests(status, created_at);
CREATE INDEX idx_subreq_expiry ON coach_substitution_requests(status, expires_at);
CREATE TABLE coach_class_reminders (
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
CREATE INDEX idx_coach_reminders_status
      ON coach_class_reminders(status, scheduled_for);
CREATE TABLE coach_reminder_prefs (
      coach_id TEXT PRIMARY KEY,
      push_enabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT DEFAULT (datetime('now'))
    );
CREATE TABLE corporate_invites (
      id TEXT PRIMARY KEY,
      corporate_id TEXT NOT NULL,
      work_email TEXT NOT NULL,
      token_hash TEXT UNIQUE NOT NULL,
      invited_by_user_id TEXT,
      quota_units INTEGER,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','accepted','revoked','expired')),
      expires_at TEXT NOT NULL,
      accepted_user_id TEXT,
      accepted_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE INDEX idx_corp_invites_company ON corporate_invites(corporate_id, status, created_at DESC);
CREATE UNIQUE INDEX ux_corp_invite_pending
      ON corporate_invites(corporate_id, work_email) WHERE status='pending';
CREATE TABLE corporate_employee_status_events (
      id TEXT PRIMARY KEY,
      corporate_id TEXT NOT NULL,
      employee_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT,
      actor_user_id TEXT,
      actor_kind TEXT,
      reason TEXT,
      note TEXT,
      future_bookings_policy TEXT,
      affected_booking_ids TEXT,
      created_at TEXT NOT NULL
    );
CREATE INDEX idx_corp_emp_status_evt ON corporate_employee_status_events(employee_id, created_at);
CREATE INDEX idx_corp_emp_status_corp ON corporate_employee_status_events(corporate_id, created_at);
CREATE TABLE badminton_team_sessions (
      id TEXT PRIMARY KEY,
      venue_id TEXT NOT NULL,
      rental_id TEXT,
      payee_user_id TEXT,
      court TEXT NOT NULL,
      skill_level TEXT NOT NULL,
      skill_min TEXT,
      skill_max TEXT,
      capacity INTEGER NOT NULL,
      min_players INTEGER NOT NULL DEFAULT 2,
      price_credits REAL NOT NULL,
      join_deadline TEXT,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','full','confirmed','cancelled','unfilled')),
      cancel_reason TEXT,
      weather_cancelled INTEGER DEFAULT 0,
      cancelled_by TEXT,
      deadline_processed_at TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      cancelled_at TEXT,
      settled_at TEXT
    );
CREATE TABLE badminton_team_joins (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits_charged REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'joined'
        CHECK(status IN ('joined','waitlist','promoted','refunded','transferred','attended','no_show')),
      joined_at TEXT DEFAULT (datetime('now')),
      refunded_at TEXT,
      note TEXT
    );
CREATE INDEX idx_bmt_venue_time ON badminton_team_sessions(venue_id, start_time);
CREATE INDEX idx_bmt_status_start ON badminton_team_sessions(status, start_time);
CREATE INDEX idx_bmt_deadline ON badminton_team_sessions(status, join_deadline);
CREATE INDEX idx_bmt_join_session ON badminton_team_joins(session_id, status);
CREATE INDEX idx_bmt_join_user ON badminton_team_joins(user_id, status);
CREATE UNIQUE INDEX ux_bmt_join_once
      ON badminton_team_joins(session_id, user_id)
      WHERE status IN ('joined','waitlist','attended','no_show');
CREATE TABLE badminton_team_matches (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      round_no INTEGER NOT NULL DEFAULT 1,
      court TEXT,
      score_a INTEGER NOT NULL,
      score_b INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','confirmed','disputed')),
      submitted_by TEXT NOT NULL,
      confirmed_by TEXT,
      confirmed_at TEXT,
      disputed_by TEXT,
      disputed_at TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    );
CREATE TABLE badminton_team_match_players (
      id TEXT PRIMARY KEY,
      match_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      side TEXT NOT NULL CHECK(side IN ('a','b')),
      rating_before REAL,
      rating_after REAL,
      rating_delta REAL,
      UNIQUE(match_id, user_id)
    );
CREATE TABLE badminton_player_stats (
      user_id TEXT PRIMARY KEY,
      matches INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      points_for INTEGER NOT NULL DEFAULT 0,
      points_against INTEGER NOT NULL DEFAULT 0,
      no_shows INTEGER NOT NULL DEFAULT 0,
      rating REAL NOT NULL DEFAULT 1000,
      updated_at TEXT DEFAULT (datetime('now'))
    );
CREATE TABLE badminton_rating_history (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      match_id TEXT NOT NULL,
      before REAL NOT NULL,
      after REAL NOT NULL,
      delta REAL NOT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(user_id, match_id)
    );
CREATE TABLE badminton_team_pairings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      round_no INTEGER NOT NULL,
      user_id TEXT NOT NULL,
      partner_id TEXT,
      opp1_id TEXT,
      opp2_id TEXT,
      slot INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(session_id, round_no, user_id)
    );
CREATE TABLE badminton_team_earnings (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL UNIQUE,
      venue_id TEXT,
      payee_user_id TEXT NOT NULL,
      month TEXT NOT NULL,
      joined_count INTEGER NOT NULL DEFAULT 0,
      gross_hkd REAL NOT NULL DEFAULT 0,
      commission_rate REAL NOT NULL DEFAULT 0,
      commission_hkd REAL NOT NULL DEFAULT 0,
      net_hkd REAL NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','void')),
      created_at TEXT DEFAULT (datetime('now')),
      paid_at TEXT
    );

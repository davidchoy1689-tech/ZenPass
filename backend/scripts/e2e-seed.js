#!/usr/bin/env node
/**
 * E2E 隔離測試資料 seeding（只可以對測試 DB 執行）
 *
 * 用法：
 *   DB_PATH=/tmp/zp-e2e/e2e.db node backend/scripts/e2e-seed.js
 *
 * 建立：
 *   - 教練帳號   e2e-coach@zenpass.test   （is_coach=1, role=coach）
 *   - 學生帳號   e2e-student@zenpass.test （credits=50）
 *   - 課程＋時段 e2e-class-1 / e2e-schedule-1（未來 7 日，價格 HK$140 / 14 credits）
 *   - 優惠碼     WELCOME50（percent 50，每位一次）
 *   - 設定       launch.registration_open = 1（測試環境先開放註冊）
 *
 * 全部 id 有 e2e- 前綴，唔會撞到真實資料；重跑係 idempotent（INSERT OR REPLACE）。
 */
const path = require("path");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");

const DB_PATH = process.env.DB_PATH || "";
if (!DB_PATH) {
  console.error("❌ 要設定 DB_PATH（例如 DB_PATH=/tmp/zp-e2e/e2e.db）");
  process.exit(1);
}
if (!/e2e|test|tmp/i.test(DB_PATH)) {
  console.error(`❌ 拒絕執行：DB_PATH (${DB_PATH}) 唔似測試 DB，為防寫入真實資料而中止`);
  process.exit(1);
}

const db = new Database(DB_PATH);
db.pragma("foreign_keys = ON");

const PASSWORD = process.env.E2E_SEED_PASSWORD || "E2ePassw0rd!2026";
const hash = bcrypt.hashSync(PASSWORD, 10);

const now = new Date();
const start = new Date(now.getTime() + 3 * 24 * 60 * 60 * 1000);
// 週末＋香港公眾假期會被日曆過濾 → 推到下一個平日（香港時間 10:00）
const HK_HOLIDAYS = ["12-25", "12-26", "01-01", "07-01", "10-01"];
for (let i = 0; i < 20; i++) {
  const hk = new Date(start.getTime() + 8 * 3600 * 1000);
  const dow = hk.getUTCDay();
  const md = `${String(hk.getUTCMonth() + 1).padStart(2, "0")}-${String(hk.getUTCDate()).padStart(2, "0")}`;
  if (dow !== 0 && dow !== 6 && !HK_HOLIDAYS.includes(md)) break;
  start.setTime(start.getTime() + 24 * 60 * 60 * 1000);
}
start.setUTCHours(2, 0, 0, 0); // 香港時間 10:00
const end = new Date(start.getTime() + 60 * 60 * 1000);

function upsertUser({ id, email, name, phone, credits, isCoach, role }) {
  db.prepare(
    `INSERT INTO users (id, email, password_hash, name, phone, credits, is_coach, coach_verified,
                        role, is_active, email_verified, created_at, updated_at)
     VALUES (@id, @email, @hash, @name, @phone, @credits, @isCoach, @isCoach,
             @role, 1, 1, datetime('now'), datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       email=excluded.email, password_hash=excluded.password_hash, name=excluded.name,
       phone=excluded.phone, credits=excluded.credits, is_coach=excluded.is_coach,
       coach_verified=excluded.coach_verified, role=excluded.role, is_active=1`,
  ).run({ id, email, hash, name, phone, credits, isCoach, role });
}

upsertUser({
  id: "e2e-coach-1",
  email: "e2e-coach@zenpass.test",
  name: "E2E 教練",
  phone: "90000001",
  credits: 0,
  isCoach: 1,
  role: "coach",
});

upsertUser({
  id: "e2e-student-1",
  email: "e2e-student@zenpass.test",
  name: "E2E 學生",
  phone: "90000002",
  credits: 50,
  isCoach: 0,
  role: "user",
});

// 課程（price_hkd 140 / credits_cost 14 → 1 credit = HK$10）
db.prepare(
  `INSERT INTO classes (id, coach_id, title, description, category, sport_slug, difficulty,
                        duration, max_participants, price_hkd, credits_cost, venue_name,
                        venue_address, district, latitude, longitude, booking_open, status,
                        is_demo, course_type, total_sessions, min_participants, created_at, updated_at)
   VALUES ('e2e-class-1', 'e2e-coach-1', 'E2E 測試課程（芬蘭木柱）', 'E2E 自動測試用，唔係真實班',
           'wood', 'molkky', 'beginner', 60, 8, 140, 14, 'E2E 測試場地',
           '九龍尖沙咀柯士甸道 22 號', '油尖旺', 22.3005, 114.1722, 1, 'active',
           0, 'single', 1, 1, datetime('now'), datetime('now'))
   ON CONFLICT(id) DO UPDATE SET
     title=excluded.title, price_hkd=excluded.price_hkd, credits_cost=excluded.credits_cost,
     status='active', booking_open=1, max_participants=8`,
).run();

db.prepare(
  `INSERT INTO class_schedules (id, class_id, start_time, end_time, recurring, max_participants,
                                enrolled_count, status, session_state, min_quorum, quorum_status,
                                title, timezone, created_at)
   VALUES ('e2e-schedule-1', 'e2e-class-1', ?, ?, 'none', 8, 0, 'available', 'scheduled', 1, 'pending',
           'E2E 測試時段', 'Asia/Hong_Kong', datetime('now'))
   ON CONFLICT(id) DO UPDATE SET
     start_time=excluded.start_time, end_time=excluded.end_time,
     enrolled_count=0, status='available', session_state='scheduled'`,
).run(start.toISOString(), end.toISOString());

// 教練已簽「獨立合約人協議」（ca-v1-2026-10），否則教練後台會彈協議 modal
db.prepare(
  `INSERT INTO coach_credentials (id, user_id, status, insurance_expiry_date, license_expiry,
                                  agreement_version, agreement_ack_at)
   VALUES ('e2e-cred-coach-1', 'e2e-coach-1', 'verified', '2027-12-31', '2027-12-31',
           'ca-v1-2026-10', datetime('now'))
   ON CONFLICT(id) DO UPDATE SET status='verified', insurance_expiry_date='2027-12-31',
     license_expiry='2027-12-31', agreement_version='ca-v1-2026-10'`,
).run();

// 教練已簽合作夥伴承諾書（否則教練後台會彈 zp-pa-mask 阻住點擊）
db.prepare(
  `INSERT INTO partner_agreements (id, user_id, role_type, signed_name, agreed, version, ip)
   VALUES ('e2e-agreement-coach-1', 'e2e-coach-1', 'coach', 'E2E 教練', 1, 'v2026.1_partner', '127.0.0.1')
   ON CONFLICT(user_id, version) DO UPDATE SET agreed=1`,
).run();

// ===== 企業福利 fixture（corp journey）=====
// allowed domain: e2ecorp.test → 只有 @e2ecorp.test 電郵可以走 b2b OTP 驗證
db.prepare(
  `INSERT INTO corporate_clients (id, company_name, allowed_email_domains, contract_tier,
                                  discount_percent, monthly_quota_units, credit_pool_cents, status)
   VALUES ('e2e-corp-1', 'E2E 測試企業', '["e2ecorp.test"]', 'gold_discount_10', 10, 4, 100000, 'active')
   ON CONFLICT(id) DO UPDATE SET allowed_email_domains='["e2ecorp.test"]',
     monthly_quota_units=4, credit_pool_cents=100000, status='active'`,
).run();

// HR 管理員（企業看板用）
upsertUser({
  id: "e2e-hr-1",
  email: "e2e-hr@e2ecorp.test",
  name: "E2E HR",
  phone: "90000003",
  credits: 0,
  isCoach: 0,
  role: "org_admin",
});

db.prepare(
  `INSERT INTO corporate_employees (id, corporate_id, user_id, work_email, monthly_quota_units,
                                     consumed_units_this_month, quota_month, status, role)
   VALUES ('e2e-emp-hr', 'e2e-corp-1', 'e2e-hr-1', 'e2e-hr@e2ecorp.test', 4, 0, '2026-12', 'verified', 'hr')
   ON CONFLICT(id) DO UPDATE SET status='verified', role='hr',
     quota_month=strftime('%Y-%m','now')`,
).run();

// 教練 journey 用第二個時段（避免同學生 journey 爭同一班）
const start2 = new Date(start.getTime() + 2 * 60 * 60 * 1000);
const end2 = new Date(start2.getTime() + 60 * 60 * 1000);
db.prepare(
  `INSERT INTO class_schedules (id, class_id, start_time, end_time, recurring, max_participants,
                                enrolled_count, status, session_state, min_quorum, quorum_status,
                                title, timezone, created_at)
   VALUES ('e2e-schedule-2', 'e2e-class-1', ?, ?, 'none', 8, 0, 'available', 'scheduled', 1, 'pending',
           'E2E 教練點名時段', 'Asia/Hong_Kong', datetime('now'))
   ON CONFLICT(id) DO UPDATE SET start_time=excluded.start_time, end_time=excluded.end_time,
     enrolled_count=0, status='available', session_state='scheduled'`,
).run(start2.toISOString(), end2.toISOString());

// WELCOME50：測試 DB 專用 fixture（生產冇此碼；純粹驗證 promo 機制）
db.prepare(
  `INSERT INTO promo_codes (id, code, type, value, max_uses, used_count, per_user_limit,
                            valid_from, valid_to, active, description, created_at)
   VALUES ('e2e-promo-welcome50', 'WELCOME50', 'percent', 50, 1000, 0, 1,
           datetime('now','-1 day'), ?, 1, 'E2E 測試用迎新半價', datetime('now'))
   ON CONFLICT(id) DO UPDATE SET active=1, max_uses=1000, valid_to=excluded.valid_to`,
).run(new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString());

// 開放註冊（只限測試 DB）
db.prepare(
  `INSERT INTO platform_settings (key, value, description) VALUES ('launch.registration_open','1','E2E 測試 DB')
   ON CONFLICT(key) DO UPDATE SET value='1'`,
).run();

// 標記一次性 migration 已完成：否則 server 開機時 init-db 的 booking_open_v1 會把
// 我們 seed 的 class 的 booking_open 重設為 0（只開放身心伸展班）
db.prepare(
  `INSERT INTO platform_settings (key, value, description) VALUES ('migration.booking_open_v1','1','E2E 測試 DB')
   ON CONFLICT(key) DO UPDATE SET value='1'`,
).run();

console.log(
  JSON.stringify(
    {
      ok: true,
      db: DB_PATH,
      password: PASSWORD,
      coach: { id: "e2e-coach-1", email: "e2e-coach@zenpass.test" },
      student: { id: "e2e-student-1", email: "e2e-student@zenpass.test", credits: 50 },
      class: { id: "e2e-class-1", schedule_id: "e2e-schedule-1", schedule2_id: "e2e-schedule-2", start_time: start.toISOString() },
      corp: { client_id: "e2e-corp-1", domain: "e2ecorp.test", hr: "e2e-hr@e2ecorp.test" },
      promo: "WELCOME50",
    },
    null,
    2,
  ),
);
db.close();

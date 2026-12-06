#!/usr/bin/env node
/**
 * ZenPass — 示範資料安全軟下架（Purge Demo，staging 先行）
 *
 * 用法：
 *   node scripts/purge-demo-data.js --dry-run
 *   node scripts/purge-demo-data.js --apply
 *   DB_PATH=/path/to/staging.db node scripts/purge-demo-data.js --dry-run
 *
 * 原則：
 *   1. 只做軟下架：classes → inactive / booking_open=0；未來空班 → cancelled；
 *      demo 教練 → is_active=0。唔會 DELETE 任何金錢／審計紀錄。
 *   2. 若任何 demo 班次有「真實非測試學員」confirmed/attended 預約 →
 *      --apply 會即刻中止並列出清單，唔會靜默取消。
 *   3. 可重入：重複執行結果一致。
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

function loadEnvDbPath() {
  if (process.env.DB_PATH) return process.env.DB_PATH;
  try {
    const envFile = path.join(__dirname, "..", "backend", ".env");
    const txt = fs.readFileSync(envFile, "utf8");
    const line = txt.split(/\r?\n/).find((l) => /^\s*DB_PATH\s*=/.test(l));
    if (line) return line.split("=").slice(1).join("=").trim().replace(/^["']|["']$/g, "");
  } catch (e) {}
  return path.join(__dirname, "..", "backend", "data", "zenpass.db");
}

const args = process.argv.slice(2);
const DRY = args.includes("--dry-run");
const APPLY = args.includes("--apply");
if (!DRY && !APPLY) {
  console.error("用法：node scripts/purge-demo-data.js --dry-run | --apply");
  process.exit(1);
}

const Database = require(path.join(__dirname, "..", "backend", "node_modules", "better-sqlite3"));
const dbPath = loadEnvDbPath();
if (!fs.existsSync(dbPath)) {
  console.error("❌ 找不到資料庫：" + dbPath);
  process.exit(1);
}
const db = new Database(dbPath, { readonly: DRY });
db.pragma("foreign_keys = ON");

const DEMO_COACH_EMAILS = Array.from({ length: 8 }, (_, i) => `demo.coach${i + 1}@zenpass.hk`);

function columns(table) {
  try {
    return db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  } catch (e) {
    return [];
  }
}
const classCols = columns("classes");
const userCols = columns("users");
const hasIsDemo = classCols.includes("is_demo");

const demoClasses = db
  .prepare(
    `SELECT id, title, status, COALESCE(booking_open,1) AS booking_open
       FROM classes
      WHERE ${hasIsDemo ? "COALESCE(is_demo,0)=1 OR " : ""} id LIKE 'demo-%'
      ORDER BY id`,
  )
  .all();
const classIds = demoClasses.map((c) => c.id);
const q = classIds.map(() => "?").join(",");

const demoCoaches = db
  .prepare(
    `SELECT id, email, name, ${userCols.includes("is_active") ? "COALESCE(is_active,1)" : "1"} AS is_active
       FROM users
      WHERE email IN (${DEMO_COACH_EMAILS.map(() => "?").join(",")})
      ORDER BY email`,
  )
  .all(...DEMO_COACH_EMAILS);

const futureSchedules = classIds.length
  ? db
      .prepare(
        `SELECT cs.id, cs.class_id, cs.start_time, cs.status, cs.enrolled_count,
                c.title
           FROM class_schedules cs
           JOIN classes c ON c.id = cs.class_id
          WHERE cs.class_id IN (${q})
            AND datetime(cs.start_time) > datetime('now')
            AND cs.status <> 'cancelled'
          ORDER BY cs.start_time`,
      )
      .all(...classIds)
  : [];

const bookings = classIds.length
  ? db
      .prepare(
        `SELECT b.id, b.booking_reference, b.status, b.payment_status, b.amount,
                b.schedule_id, cs.start_time, c.title,
                u.id AS user_id, u.name AS user_name, u.email, u.phone,
                ${userCols.includes("lead_source") ? "COALESCE(u.lead_source,'')" : "''"} AS lead_source
           FROM bookings b
           JOIN users u ON u.id = b.user_id
           JOIN classes c ON c.id = b.class_id
           JOIN class_schedules cs ON cs.id = b.schedule_id
          WHERE b.class_id IN (${q})
            AND b.status IN ('confirmed','attended')
          ORDER BY datetime(cs.start_time) DESC`,
      )
      .all(...classIds)
  : [];

const isTestUser = (b) => {
  const email = String(b.email || "").toLowerCase();
  const phone = String(b.phone || "").replace(/\D/g, "").slice(-8);
  return (
    email.endsWith("@zenpass.hk") ||
    email.endsWith("@example.com") ||
    email.endsWith("@test.hk") ||
    email.includes("e2e") ||
    phone === "91234567" ||
    phone === "98765432" ||
    b.lead_source === "waitlist_guest"
  );
};
const realBookings = bookings.filter((b) => !isTestUser(b));
const testBookings = bookings.filter(isTestUser);

const schedulesWithBookings = new Set(bookings.map((b) => b.schedule_id));
const cancellable = futureSchedules.filter((s) => !schedulesWithBookings.has(s.id));
const keptSchedules = futureSchedules.filter((s) => schedulesWithBookings.has(s.id));

const waitlistCount = classIds.length
  ? (() => {
      try {
        return db
          .prepare(
            `SELECT COUNT(*) AS n FROM waitlist
              WHERE schedule_id IN (SELECT id FROM class_schedules WHERE class_id IN (${q}))`,
          )
          .get(...classIds).n;
      } catch (e) {
        return 0;
      }
    })()
  : 0;

const maskPhone = (p) => {
  const d = String(p || "").replace(/\D/g, "");
  return d.length >= 4 ? d.slice(0, 2) + "****" + d.slice(-2) : "—";
};

console.log("============================================================");
console.log(`🧹 Purge Demo ${DRY ? "（DRY-RUN 唯讀）" : "（APPLY）"}`);
console.log(`DB: ${dbPath}`);
console.log("============================================================");
console.log(`示範教練：${demoCoaches.length}`);
console.log(`示範課程：${demoClasses.length}`);
console.log(`未來示範時段：${futureSchedules.length}（可取消 ${cancellable.length}；有預約保留 ${keptSchedules.length}）`);
console.log(`示範班預約（confirmed/attended）：${bookings.length}（測試 ${testBookings.length}；真實 ${realBookings.length}）`);
console.log(`候補留名（保留唔刪）：${waitlistCount}`);

if (realBookings.length) {
  console.log("\n🚨 發現真實非測試學員預約（唔會靜默取消）：");
  for (const b of realBookings.slice(0, 30)) {
    console.log(
      `  - ${b.booking_reference || b.id}｜${b.title}｜${b.start_time}｜${b.user_name || "—"}｜${maskPhone(b.phone)}｜${b.status}/${b.payment_status}｜HK$${b.amount || 0}`,
    );
  }
  if (realBookings.length > 30) console.log(`  …另有 ${realBookings.length - 30} 筆`);
  if (APPLY) {
    console.error("\n❌ APPLY 已中止：請先人手處理上述真實預約，再重跑。");
    process.exit(2);
  }
} else {
  console.log("\n✅ 冇真實非測試學員預約，可以安全軟下架。");
}

if (keptSchedules.length) {
  console.log("\n🔒 以下時段有預約（包括測試），會保留而唔取消：");
  for (const s of keptSchedules.slice(0, 20)) {
    console.log(`  - ${s.start_time}｜${s.title}`);
  }
}

if (DRY) {
  console.log("\n📋 DRY-RUN 建議動作：");
  console.log(`  classes → inactive / booking_open=0：${demoClasses.length}`);
  console.log(`  class_schedules → cancelled（無預約）：${cancellable.length}`);
  console.log(`  users → is_active=0（demo 教練）：${demoCoaches.length}`);
  console.log("  唔會 DELETE 任何 classes／schedules／bookings／金錢紀錄");
  db.close();
  process.exit(0);
}

if (realBookings.length) {
  db.close();
  process.exit(2);
}

const tx = db.transaction(() => {
  let archivedClasses = 0;
  let cancelledSchedules = 0;
  let deactivatedCoaches = 0;

  if (demoClasses.length) {
    archivedClasses = db
      .prepare(
        `UPDATE classes
            SET status='inactive', booking_open=0, updated_at=datetime('now')
          WHERE id IN (${q}) AND (status <> 'inactive' OR COALESCE(booking_open,1) <> 0)`,
      )
      .run(...classIds).changes;
  }
  for (const s of cancellable) {
    cancelledSchedules += db
      .prepare(
        `UPDATE class_schedules
            SET status='cancelled', enrolled_count=0
          WHERE id=? AND status <> 'cancelled'`,
      )
      .run(s.id).changes;
  }
  for (const c of demoCoaches) {
    if (!userCols.includes("is_active")) break;
    deactivatedCoaches += db
      .prepare("UPDATE users SET is_active=0, updated_at=datetime('now') WHERE id=? AND COALESCE(is_active,1)<>0")
      .run(c.id).changes;
  }

  try {
    db.prepare(
      `INSERT INTO audit_log (id, action_type, entity_type, entity_id, description, new_values, created_at)
       VALUES (?, 'demo.purge', 'demo_data', 'demo-data', ?, ?, datetime('now'))`,
    ).run(
      crypto.randomUUID(),
      `軟下架示範資料：classes ${demoClasses.length}、schedules ${cancelledSchedules}、coaches ${deactivatedCoaches}`,
      JSON.stringify({
        classes: demoClasses.length,
        cancelled_schedules: cancelledSchedules,
        kept_schedules: keptSchedules.length,
        demo_coaches: demoCoaches.length,
        test_bookings: testBookings.length,
        real_bookings: 0,
      }),
    );
  } catch (e) {
    // 審計失敗唔影響軟下架，但要出聲
    console.warn("⚠️ audit_log 寫入失敗：", e.message);
  }
  return { archivedClasses, cancelledSchedules, deactivatedCoaches };
});

const result = tx();
console.log("\n✅ APPLY 完成（軟下架，冇硬刪）：");
console.log(`  classes 更新：${result.archivedClasses}`);
console.log(`  未來時段取消：${result.cancelledSchedules}`);
console.log(`  demo 教練停用：${result.deactivatedCoaches}`);
console.log("  已保留所有 bookings／金錢／審計紀錄");

db.close();

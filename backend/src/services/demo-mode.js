/**
 * ZenPass — 示範班次（demo-*）報名模式（2026-11-30）
 *
 * 背景：示範課程本來一律「已滿」＋只收候補留名，任何報名都被 DEMO_CLASS 409 擋住，
 *       前端亦會飛去 WhatsApp。David 2026-11-30 要求：
 *       「報名流程要跑通，唔好飛去 WhatsApp，要飛去付款頁」。
 *
 * 開關：platform_settings.demo.bookable
 *   1 / 未設定（預設） → 示範班可以正常報名＋付款（booking 照樣標記該班 is_demo=1，方便日後識別／清理）
 *   0                  → 回復舊行為：只可候補留名，booking 回 409 DEMO_CLASS
 *
 * 想一鍵切返候補模式：
 *   node -e "…" 或後台設定：INSERT OR REPLACE platform_settings('demo.bookable','0')
 */
function demoBookable(db) {
  try {
    const row = db
      .prepare("SELECT value FROM platform_settings WHERE key = 'demo.bookable'")
      .get();
    if (!row || row.value === null || row.value === undefined || row.value === "") return true;
    const v = String(row.value).toLowerCase();
    return !(v === "0" || v === "false" || v === "off" || v === "no");
  } catch (e) {
    return true;
  }
}

function isDemoClass(db, classId) {
  const id = String(classId || "");
  try {
    const has = db
      .prepare("PRAGMA table_info(classes)")
      .all()
      .some((c) => c.name === "is_demo");
    if (!has) return id.startsWith("demo-");
    const row = db.prepare("SELECT is_demo FROM classes WHERE id = ?").get(id);
    if (!row) return id.startsWith("demo-");
    return Number(row.is_demo) === 1;
  } catch (e) {
    return id.startsWith("demo-");
  }
}

function demoBookingBlocked(db, classId) {
  return isDemoClass(db, classId) && !demoBookable(db);
}

module.exports = { demoBookable, isDemoClass, demoBookingBlocked };

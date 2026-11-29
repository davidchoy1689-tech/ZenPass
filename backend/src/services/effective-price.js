/**
 * effective-price.js — 課程有效價格（人手調價優先）2026-11-30
 *
 * 優先次序：
 *   1) classes.manual_credits_cost（人手調價，後台「人手調價」設定）
 *   2) classes.credits_cost（原價）
 * price_hkd 跟隨：manual_price_hkd 優先，否則 1 credit = HK$10 對齊 credits。
 */
function ensureColumns(db) {
  const cols = new Set(db.prepare("PRAGMA table_info(classes)").all().map((c) => c.name));
  const add = [
    ["manual_credits_cost", "INTEGER"],
    ["manual_price_hkd", "REAL"],
    ["manual_price_note", "TEXT"],
    ["manual_price_by", "TEXT"],
    ["manual_price_at", "TEXT"],
  ];
  for (const [name, type] of add) {
    if (!cols.has(name)) {
      try { db.exec(`ALTER TABLE classes ADD COLUMN ${name} ${type}`); } catch (e) {}
    }
  }
}

function getEffective(db, classId) {
  ensureColumns(db);
  const r = db
    .prepare(`SELECT id, title, price_hkd, credits_cost, manual_credits_cost, manual_price_hkd, manual_price_note, manual_price_at
                FROM classes WHERE id = ?`)
    .get(classId);
  if (!r) return null;
  const manual = Number(r.manual_credits_cost);
  const isManual = Number.isFinite(manual) && manual > 0;
  const credits = isManual ? manual : Number(r.credits_cost) || 0;
  let price;
  if (isManual) {
    price = r.manual_price_hkd != null ? Number(r.manual_price_hkd) : credits * 10;
  } else {
    price = Number(r.price_hkd) || 0;
  }
  return { class_id: r.id, title: r.title, credits_cost: credits, price_hkd: price, is_manual: isManual, note: r.manual_price_note || null, updated_at: r.manual_price_at || null };
}

function setManual(db, classId, { credits, price = null, note = "", by = null }) {
  ensureColumns(db);
  const c = Number(credits);
  if (!Number.isFinite(c) || c <= 0) throw new Error("credits 必須大於 0");
  if (c > 100) throw new Error("credits 太大（上限 100）");
  const p = price != null && Number.isFinite(Number(price)) ? Number(price) : c * 10;
  db.prepare(
    `UPDATE classes SET manual_credits_cost = ?, manual_price_hkd = ?, manual_price_note = ?, manual_price_by = ?, manual_price_at = datetime('now') WHERE id = ?`,
  ).run(Math.round(c), p, note || null, by || null, classId);
  return getEffective(db, classId);
}

function clearManual(db, classId) {
  ensureColumns(db);
  db.prepare(
    `UPDATE classes SET manual_credits_cost = NULL, manual_price_hkd = NULL, manual_price_note = NULL, manual_price_by = NULL, manual_price_at = NULL WHERE id = ?`,
  ).run(classId);
  return getEffective(db, classId);
}

module.exports = { ensureColumns, getEffective, setManual, clearManual };

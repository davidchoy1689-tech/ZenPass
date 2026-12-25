/**
 * ZenPass 禪流 — 金融記錄保護系統（IPO Audit 級別）
 *
 * 核心規則：
 * - wallet_transactions, coach_earnings, coach_payouts, bookings,
 *   audit_log, ledger, transactions 等金錢相關 table
 * - 只准 INSERT / UPDATE status
 * - 禁止 DELETE row
 */

const { getDb } = require("./database");
const path = require("path");

// 所有受保護嘅金融 table
const PROTECTED_TABLES = [
  "wallet_transactions",
  "coach_earnings",
  "coach_payouts",
  "bookings",
  "audit_log",
  "ledger",
  "transactions",
  "private_income",
  "venue_rentals",
  "partner_payouts",
  "refund_logs",
  "idempotency_keys",
  "credit_transactions",
];

function quoteSqliteIdent(name) {
  return '"' + String(name).replace(/"/g, '""') + '"';
}

function isIdentChar(ch) {
  return /[A-Za-z0-9_]/.test(ch);
}

function skipSqlWhitespace(sql, i) {
  while (i < sql.length && /\s/.test(sql[i])) i += 1;
  return i;
}

function readSqlSingleQuoted(sql, i) {
  if (sql[i] !== "'") return null;
  let j = i + 1;
  while (j < sql.length) {
    if (sql[j] === "'") {
      if (sql[j + 1] === "'") {
        j += 2;
        continue;
      }
      return j + 1;
    }
    j += 1;
  }
  return null;
}

function readSqlDoubleQuoted(sql, i) {
  if (sql[i] !== '"') return null;
  let j = i + 1;
  let value = "";
  while (j < sql.length) {
    if (sql[j] === '"') {
      if (sql[j + 1] === '"') {
        value += '"';
        j += 2;
        continue;
      }
      return { value, end: j + 1 };
    }
    value += sql[j];
    j += 1;
  }
  return null;
}

function toSqlSingleQuotedLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function skipSqlComment(sql, i) {
  if (sql[i] === "-" && sql[i + 1] === "-") {
    let j = i + 2;
    while (j < sql.length && sql[j] !== "\n") j += 1;
    return j;
  }
  if (sql[i] === "/" && sql[i + 1] === "*") {
    const end = sql.indexOf("*/", i + 2);
    return end === -1 ? sql.length : end + 2;
  }
  return i;
}

/**
 * Rewrite RAISE(..., "message") double-quoted string literals to single quotes.
 * Leaves already single-quoted RAISE messages and non-RAISE SQL unchanged.
 */
function rewriteDoubleQuotedRaiseLiterals(sql) {
  if (!sql || typeof sql !== "string") return sql;

  let out = "";
  let i = 0;
  let changed = false;

  while (i < sql.length) {
    const commentEnd = skipSqlComment(sql, i);
    if (commentEnd !== i) {
      out += sql.slice(i, commentEnd);
      i = commentEnd;
      continue;
    }

    if (sql[i] === "'") {
      const end = readSqlSingleQuoted(sql, i);
      if (end == null) {
        out += sql.slice(i);
        break;
      }
      out += sql.slice(i, end);
      i = end;
      continue;
    }

    if (
      (sql[i] === "R" || sql[i] === "r") &&
      (i === 0 || !isIdentChar(sql[i - 1])) &&
      sql.slice(i, i + 5).toUpperCase() === "RAISE" &&
      (i + 5 === sql.length || !isIdentChar(sql[i + 5]))
    ) {
      const rewritten = rewriteRaiseCall(sql, i);
      if (rewritten) {
        out += rewritten.text;
        i = rewritten.end;
        if (rewritten.changed) changed = true;
        continue;
      }
    }

    if (sql[i] === '"') {
      const dq = readSqlDoubleQuoted(sql, i);
      if (dq) {
        out += sql.slice(i, dq.end);
        i = dq.end;
        continue;
      }
    }

    out += sql[i];
    i += 1;
  }

  return changed ? out : sql;
}

function rewriteRaiseCall(sql, raiseStart) {
  let i = skipSqlWhitespace(sql, raiseStart + 5);
  if (sql[i] !== "(") return null;

  let text = sql.slice(raiseStart, i + 1);
  i += 1;
  let changed = false;
  let depth = 1;

  while (i < sql.length && depth > 0) {
    const commentEnd = skipSqlComment(sql, i);
    if (commentEnd !== i) {
      text += sql.slice(i, commentEnd);
      i = commentEnd;
      continue;
    }

    if (sql[i] === "'") {
      const end = readSqlSingleQuoted(sql, i);
      if (end == null) return null;
      text += sql.slice(i, end);
      i = end;
      continue;
    }

    if (sql[i] === '"') {
      const dq = readSqlDoubleQuoted(sql, i);
      if (!dq) return null;
      text += toSqlSingleQuotedLiteral(dq.value);
      changed = true;
      i = dq.end;
      continue;
    }

    if (sql[i] === "(") depth += 1;
    if (sql[i] === ")") depth -= 1;
    text += sql[i];
    i += 1;
  }

  if (depth !== 0) return null;
  return { text, end: i, changed };
}

/**
 * 舊 SQLite 容許 RAISE(ABORT, "...") 雙引號字串。而家 DQS 關閉之後，
 * schema 重新解析（例如 ALTER TABLE RENAME）會 SQLITE_ERROR。
 * 只改寫 trigger SQL，唔刪、唔改業務資料。
 */
function repairLegacyQuotedTriggers(db) {
  const conn = db || getDb();
  const triggers = conn
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type='trigger' AND sql IS NOT NULL",
    )
    .all();

  const repaired = [];
  const rewrite = conn.transaction(() => {
    for (const trigger of triggers) {
      const nextSql = rewriteDoubleQuotedRaiseLiterals(trigger.sql);
      if (nextSql === trigger.sql) continue;
      conn.exec(`DROP TRIGGER IF EXISTS ${quoteSqliteIdent(trigger.name)}`);
      conn.exec(nextSql);
      repaired.push(trigger.name);
    }
  });
  rewrite();

  if (repaired.length) {
    console.log(
      `[PROTECT] rewritten ${repaired.length} legacy double-quoted trigger(s): ${repaired.join(", ")}`,
    );
  }

  return { repaired, count: repaired.length };
}

/**
 * 安裝 SQLite trigger — 防止 DELETE 金錢記錄
 */
function installDeleteTriggers() {
  const db = getDb();
  db.pragma("foreign_keys = ON");
  repairLegacyQuotedTriggers(db);

  let installed = 0;
  for (const table of PROTECTED_TABLES) {
    try {
      // 檢查 trigger 是否已存在
      const existing = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name=?",
        )
        .get(`protect_${table}_delete`);

      if (!existing) {
        db.exec(`
          CREATE TRIGGER protect_${table}_delete
          BEFORE DELETE ON ${table}
          BEGIN
            SELECT RAISE(ABORT, '❌ 禁止刪除 ${table} 記錄 — 只准 UPDATE status');
          END;
        `);
        installed++;
      }
    } catch (err) {
      console.error(
        `[PROTECT] Failed to install trigger for ${table}:`,
        err.message,
      );
    }
  }

  console.log(`[PROTECT] ✅ ${installed} DELETE triggers installed`);

  // Credits 流水只准 INSERT，任何 UPDATE／DELETE 都係篡改歷史 → 一律禁止
  try {
    const hasUpd = db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?")
      .get("protect_credit_transactions_update");
    if (!hasUpd) {
      db.exec(`
        CREATE TRIGGER protect_credit_transactions_update
        BEFORE UPDATE ON credit_transactions
        BEGIN
          SELECT RAISE(ABORT, '❌ 禁止修改 credit_transactions 記錄 — 流水不可改');
        END;
      `);
      console.log("[PROTECT] ✅ credit_transactions UPDATE trigger installed");
    }
  } catch (err) {
    console.error("[PROTECT] credit update trigger failed:", err.message);
  }

  // 🔒 審計日誌 append-only：連 UPDATE 都禁止（黑客攻破應用層都改唔到歷史）
  try {
    const hasAuditUpd = db
      .prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name=?")
      .get("protect_audit_log_update");
    if (!hasAuditUpd) {
      db.exec(`
        CREATE TRIGGER protect_audit_log_update
        BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, '❌ 禁止修改 audit_log 記錄 — 審計日誌只增不減');
        END;
      `);
      console.log("[PROTECT] ✅ audit_log UPDATE trigger installed (append-only)");
    }
  } catch (err) {
    console.error("[PROTECT] audit_log update trigger failed:", err.message);
  }

  return installed;
}

/**
 * 檢查金融記錄完整性 — 每日維護用
 */
function verifyFinancialIntegrity() {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const results = {};
  let hasError = false;

  for (const table of PROTECTED_TABLES) {
    try {
      const count = db
        .prepare(`SELECT COUNT(*) as count FROM ${table}`)
        .get().count;
      results[table] = { status: "ok", rows: count };

      // 檢查 trigger 是否存在
      const trigger = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name=?",
        )
        .get(`protect_${table}_delete`);

      if (!trigger) {
        results[table].warning = "⚠️ DELETE trigger missing";
        hasError = true;
      }
    } catch (err) {
      results[table] = { status: "error", error: err.message };
      hasError = true;
    }
  }

  return { success: !hasError, tables: results };
}

/**
 * 驗證 booking 四邊拆賬數據一致性
 */
function verifyBookingIntegrity() {
  const db = getDb();
  db.pragma("foreign_keys = ON");

  const issues = [];

  // 檢查每個 booking 嘅 amount = platform_earned + venue_earned + coach_earnings?
  // 注意：coach_earnings 唔係直接放喺 booking，係喺 coach_earnings table
  // 所以用 coach_earnings 做 cross-reference
  const rows = db
    .prepare(
      `
    SELECT b.id, b.booking_reference, b.amount, b.platform_earned_amount,
           b.venue_earned_amount,
           COALESCE((SELECT SUM(net_amount) FROM coach_earnings WHERE schedule_id = b.schedule_id), 0) as coach_amount
    FROM bookings b
    WHERE b.status IN ('confirmed', 'attended')
      AND (b.platform_earned_amount > 0 OR b.amount > 0)
  `,
    )
    .all();

  for (const row of rows) {
    // 四邊總和應該約等於 amount
    const totalSplit =
      (row.platform_earned_amount || 0) +
      (row.venue_earned_amount || 0) +
      (row.coach_amount || 0);

    // 容許微小誤差（四捨五入）
    const diff = Math.abs(totalSplit - (row.amount || 0));
    if (diff > 0.1 && row.amount > 0) {
      issues.push({
        booking_id: row.id,
        reference: row.booking_reference,
        amount: row.amount,
        platform: row.platform_earned_amount,
        venue: row.venue_earned_amount,
        coach: row.coach_amount,
        total_split: totalSplit,
        diff: diff,
      });
    }
  }

  return { issues, total_checked: rows.length };
}

module.exports = {
  installDeleteTriggers,
  repairLegacyQuotedTriggers,
  rewriteDoubleQuotedRaiseLiterals,
  verifyFinancialIntegrity,
  verifyBookingIntegrity,
  PROTECTED_TABLES,
};

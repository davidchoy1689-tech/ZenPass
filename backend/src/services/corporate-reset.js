/**
 * ZenPass - 企業每月 Credit 重置排程（Use it or lose it）
 *
 * 每月自動重置 credit_used，未使用餘額自動到期
 */

const path = require("path");
const { v4: uuidv4 } = require("uuid");

function calcNextReset(cycle, now = new Date()) {
  // 用香港時間計；回傳 UTC ISO（同 DB datetime('now') 可直接比較）
  const hk = new Date(now.getTime() + 8 * 3600 * 1000);
  const y = hk.getUTCFullYear();
  const m = hk.getUTCMonth(); // 0-based
  const hkMidnightUtc = (yy, mm) => new Date(Date.UTC(yy, mm, 1) - 8 * 3600 * 1000).toISOString();

  switch ((cycle || "monthly").toLowerCase()) {
    case "weekly":
      return new Date(now.getTime() + 7 * 86400000).toISOString();
    case "monthly":
      return hkMidnightUtc(m === 11 ? y + 1 : y, (m + 1) % 12);
    case "quarterly": {
      const q = Math.floor(m / 3);
      const nextStartMonth = (q + 1) * 3;
      return hkMidnightUtc(nextStartMonth >= 12 ? y + 1 : y, nextStartMonth % 12);
    }
    case "yearly":
      return hkMidnightUtc(y + 1, 0);
    default:
      return hkMidnightUtc(m === 11 ? y + 1 : y, (m + 1) % 12);
  }
}

/**
 * 執行到期企業重置。
 *
 * 2026-12-01 修正：
 *  - next_reset_at 存 ISO 字串（...T00:00:00.000Z），直接同 datetime('now')
 *    做字串比較會因 'T' > ' ' 而延遲到 UTC 跳日（香港 08:00）才觸發。
 *    改為 datetime(next_reset_at) <= datetime(?) 做真正時間比較。
 *  - 每間公司用 IMMEDIATE transaction：先 atomic claim（UPDATE ... WHERE 仍然到期），
 *    再重設員工用量＋寫 audit；重複／併發呼叫只會成功一次。
 *
 * @param {{ now?: Date }} [opts] 測試用：可注入「現在」時間
 */
function processCorporateResets(opts = {}) {
  const { getDb } = require("./database");
  const db = getDb();
  db.pragma("foreign_keys = ON");

  let resetCount = 0;
  const now = opts && opts.now ? new Date(opts.now) : new Date();
  const nowIso = now.toISOString();

  try {
    const due = db
      .prepare(
        `
      SELECT id
      FROM corporate_companies
      WHERE next_reset_at IS NOT NULL
        AND datetime(next_reset_at) <= datetime(?)
        AND status = 'active'
    `,
      )
      .all(nowIso);

    const resetOne = db.transaction((companyId) => {
      // Atomic claim：讀最新狀態，仍然到期才執行（防併發重複 reset）
      const company = db
        .prepare(
          `SELECT id, name, credit_pool, credit_used, billing_cycle, monthly_allocation
             FROM corporate_companies
            WHERE id = ?
              AND next_reset_at IS NOT NULL
              AND datetime(next_reset_at) <= datetime(?)
              AND status = 'active'`,
        )
        .get(companyId, nowIso);
      if (!company) return 0;

      const nextResetAt = calcNextReset(company.billing_cycle, now);
      // 條件式 UPDATE：同一秒只得一個請求成功（changes=0 即已被其他請求處理）
      const claim = db
        .prepare(
          `UPDATE corporate_companies
              SET credit_used = 0,
                  last_reset_at = datetime('now'),
                  next_reset_at = ?,
                  updated_at = datetime('now')
            WHERE id = ?
              AND datetime(next_reset_at) <= datetime(?)
              AND status = 'active'`,
        )
        .run(nextResetAt, company.id, nowIso);
      if (claim.changes !== 1) return 0;

      // 未用 credits（唔可以負數）
      const unused = Math.max(
        0,
        Number(company.credit_pool || 0) - Number(company.credit_used || 0),
      );

      // 同步重設員工每月用量（legacy corporate_members）
      const hkMonth = new Date(now.getTime() + 8 * 3600 * 1000)
        .toISOString()
        .slice(0, 7);
      db.prepare(
        `UPDATE corporate_members
            SET monthly_credit_used = 0,
                monthly_reset_at = ?
          WHERE company_id = ?`,
      ).run(hkMonth, company.id);

      // Audit log（欄位用 action_type / new_values，唔係 action / details）
      db.prepare(
        `INSERT INTO audit_log (id, action_type, entity_type, entity_id, user_id, description, new_values, created_at)
         VALUES (?, 'corporate.reset', 'corporate_company', ?, 'system', ?, ?, datetime('now'))`,
      ).run(
        uuidv4(),
        company.id,
        `💾 月度重置: ${company.name}，${unused} credit 未使用已過期`,
        JSON.stringify({
          company: company.name,
          unused_credits_expired: unused,
          monthly_allocation: company.monthly_allocation,
          credit_pool_before_reset: company.credit_pool,
          credit_used_before_reset: company.credit_used,
          next_reset_at: nextResetAt,
        }),
      );

      console.log(
        `[CORPORATE RESET] ${company.name}: reset, ${unused} unused credits expired`,
      );
      return 1;
    });

    for (const row of due) {
      try {
        resetCount += resetOne.immediate(row.id);
      } catch (err) {
        console.error(
          `[CORPORATE RESET] company=${row.id} failed:`,
          err.message,
        );
      }
    }

    if (resetCount > 0) {
      console.log(`[CORPORATE RESET] 已完成 ${resetCount} 間企業的月度重置`);
    }
  } catch (err) {
    console.error("[CORPORATE RESET] Error:", err.message);
  }

  return resetCount;
}

module.exports = { processCorporateResets, calcNextReset };

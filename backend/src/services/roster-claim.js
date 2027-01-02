/**
 * Mindbody-style roster claiming.
 * After a student verifies email, link exactly one unclaimed roster row
 * when name and email match. Phone alone never claims a roster record.
 * Claiming keeps attendance, purchased sessions, and receipts on the original row.
 * It does not issue the welcome experience pass.
 */
const crypto = require("crypto");

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CLAIM_DAYS = 7;

function ensureSchema(db) {
  if (!db) return;
  try { require("./coach-students").ensureSchema(db); } catch (e) {}
  const cols = db.prepare("PRAGMA table_info(student_onboarding_invites)").all().map((c) => c.name);
  if (!cols.includes("email")) {
    db.prepare("ALTER TABLE student_onboarding_invites ADD COLUMN email TEXT").run();
  }
  try {
    db.exec("CREATE INDEX IF NOT EXISTS idx_invites_email ON student_onboarding_invites(email)");
  } catch (e) {}
  db.exec(`
    CREATE TABLE IF NOT EXISTS roster_claim_requests (
      id TEXT PRIMARY KEY,
      invite_id TEXT NOT NULL,
      coach_id TEXT NOT NULL,
      email TEXT NOT NULL,
      token TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TEXT DEFAULT (datetime('now')),
      expires_at TEXT,
      confirmed_at TEXT,
      confirmed_by_user_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_roster_claim_invite ON roster_claim_requests(invite_id, status);
    CREATE INDEX IF NOT EXISTS idx_roster_claim_token ON roster_claim_requests(token);
  `);
}

function normEmail(v) {
  return String(v || "").trim().toLowerCase();
}

function normName(v) {
  return String(v || "").replace(/\s+/g, " ").trim();
}

function validEmail(v) {
  const e = normEmail(v);
  return e && EMAIL_RE.test(e) ? e : "";
}

function isUnclaimed(row) {
  if (!row || row.archived_at) return false;
  if (row.matched_user_id) return false;
  if (row.claimed_by_user_id) return false;
  if (String(row.status || "") === "claimed") return false;
  return true;
}

function loadUser(db, userId) {
  try {
    const cols = db.prepare("PRAGMA table_info(users)").all().map((c) => c.name);
    const fields = ["id", "name", "email", "phone"];
    if (cols.includes("email_verified")) fields.push("email_verified");
    if (cols.includes("credits")) fields.push("credits");
    const row = db.prepare(`SELECT ${fields.join(", ")} FROM users WHERE id=?`).get(userId);
    if (!row) return null;
    if (row.email_verified == null) row.email_verified = 0;
    return row;
  } catch (e) {
    return null;
  }
}

function auditSafe(payload) {
  try {
    require("./audit").audit(payload);
  } catch (e) {}
}

function snapshotFees(db, inviteId) {
  const ledger = db.prepare(
    `SELECT COALESCE(SUM(CASE WHEN type='income' THEN amount_cents WHEN 'refund' THEN -amount_cents ELSE amount_cents END),0) AS net
       FROM coach_student_ledger WHERE student_id=? AND status='active'`,
  ).get(inviteId);
  let enroll = { purchased: 0, amount: 0, used: 0 };
  try {
    enroll = db.prepare(
      `SELECT COALESCE(SUM(purchased_sessions),0) AS purchased,
              COALESCE(SUM(amount_cents),0) AS amount,
              COALESCE(SUM(used_sessions),0) AS used
         FROM coach_term_enrollments WHERE student_id=?`,
    ).get(inviteId) || enroll;
  } catch (e) {}
  let attendance = 0;
  try {
    attendance = db.prepare(
      "SELECT COUNT(*) AS n FROM coach_term_attendance WHERE student_id=? AND status='present'",
    ).get(inviteId).n;
  } catch (e) {}
  return {
    ledger_net_cents: Number(ledger && ledger.net || 0),
    purchased_sessions: Number(enroll.purchased || 0),
    amount_cents: Number(enroll.amount || 0),
    used_sessions: Number(enroll.used || 0),
    present_count: Number(attendance || 0),
  };
}

function linkRosterRow(db, invite, user, method) {
  ensureSchema(db);
  if (!invite || !user || !user.id) return { linked: false, reason: "MISSING" };
  const before = snapshotFees(db, invite.id);
  const r = db.prepare(
    `UPDATE student_onboarding_invites
        SET matched_user_id=?, registered_at=COALESCE(registered_at, datetime('now'))
      WHERE id=? AND archived_at IS NULL
        AND matched_user_id IS NULL
        AND (claimed_by_user_id IS NULL OR claimed_by_user_id='')
        AND COALESCE(status,'pending') <> 'claimed'`,
  ).run(user.id, invite.id);
  if (!r.changes) return { linked: false, reason: "ALREADY_LINKED" };

  try {
    db.prepare(
      "UPDATE coach_student_ledger SET student_user_id=? WHERE student_id=? AND (student_user_id IS NULL OR student_user_id='')",
    ).run(user.id, invite.id);
  } catch (e) {}

  try { require("./coach-affiliate").bindStudent(db, user.id, invite.coach_id); } catch (e) {}

  const after = snapshotFees(db, invite.id);
  auditSafe({
    actionType: "coach.student_matched",
    entityType: "user",
    entityId: user.id,
    userId: invite.coach_id,
    newValues: { invite_id: invite.id, matched_by: method, email: normEmail(user.email) },
    description: "已驗證電郵認領教練名冊",
  });
  return { linked: true, invite_id: invite.id, fees_before: before, fees_after: after };
}

function unclaimedRows(db) {
  ensureSchema(db);
  return db.prepare(
    `SELECT * FROM student_onboarding_invites
      WHERE archived_at IS NULL
        AND matched_user_id IS NULL
        AND (claimed_by_user_id IS NULL OR claimed_by_user_id='')
        AND COALESCE(status,'pending') <> 'claimed'`,
  ).all();
}

function matchingUnclaimed(db, user) {
  const email = normEmail(user && user.email);
  const name = normName(user && user.name);
  if (!email || !name) return [];
  return unclaimedRows(db).filter((row) => normEmail(row.email) === email && normName(row.student_name) === name);
}

/**
 * Auto-link only after email verification, and only when name+email match
 * exactly one unclaimed roster row.
 */
function tryAutoClaim(db, userOrId) {
  try {
    ensureSchema(db);
    const user = userOrId && userOrId.id && userOrId.email != null
      ? (userOrId.email_verified != null ? userOrId : loadUser(db, userOrId.id))
      : loadUser(db, userOrId && userOrId.id ? userOrId.id : userOrId);
    if (!user) return { claimed: 0, reason: "USER_NOT_FOUND" };
    if (Number(user.email_verified) !== 1) return { claimed: 0, reason: "EMAIL_UNVERIFIED" };

    const email = normEmail(user.email);
    const name = normName(user.name);
    if (!email || !name) return { claimed: 0, reason: "NO_MATCH" };

    const emailRows = db.prepare(
      "SELECT * FROM student_onboarding_invites WHERE archived_at IS NULL",
    ).all().filter((row) => normEmail(row.email) === email);
    const nameEmailRows = emailRows.filter((row) => normName(row.student_name) === name);
    const unclaimedNameEmail = nameEmailRows.filter(isUnclaimed);

    if (nameEmailRows.some((row) => !isUnclaimed(row))) {
      return { claimed: 0, reason: "ALREADY_LINKED" };
    }
    if (unclaimedNameEmail.length === 0) {
      return { claimed: 0, reason: emailRows.length ? "NAME_MISMATCH" : "NO_MATCH" };
    }
    if (unclaimedNameEmail.length !== 1) {
      return { claimed: 0, reason: "DUPLICATE" };
    }

    const target = unclaimedNameEmail[0];

    const linked = linkRosterRow(db, target, user, "verified_email");
    return {
      claimed: linked.linked ? 1 : 0,
      reason: linked.linked ? "LINKED" : linked.reason,
      invite_id: linked.invite_id || null,
      fees_before: linked.fees_before,
      fees_after: linked.fees_after,
    };
  } catch (e) {
    console.error("[ROSTER-CLAIM] tryAutoClaim:", e.message);
    return { claimed: 0, reason: "ERROR", error: e.message };
  }
}

function tryAutoClaimForCoachEmail(db, coachId, inviteId) {
  ensureSchema(db);
  const inv = db.prepare("SELECT * FROM student_onboarding_invites WHERE id=? AND coach_id=?").get(inviteId, coachId);
  if (!inv || !isUnclaimed(inv) || !normEmail(inv.email)) return { claimed: 0 };
  let users = [];
  try {
    users = db.prepare("SELECT id, name, email, email_verified FROM users WHERE email IS NOT NULL").all();
  } catch (e) {
    users = db.prepare("SELECT id, name, email FROM users WHERE email IS NOT NULL").all().map((u) => Object.assign({ email_verified: 0 }, u));
  }
  const hits = users.filter((u) => Number(u.email_verified) === 1 && normEmail(u.email) === normEmail(inv.email));
  if (hits.length !== 1) return { claimed: 0 };
  return tryAutoClaim(db, hits[0]);
}

function publicBase() {
  return process.env.PUBLIC_BASE_URL || "https://zenpass.hk";
}

async function sendClaimEmail(to, { coachName, studentName, token }) {
  const link = `${publicBase()}/claim-roster.html?token=${encodeURIComponent(token)}`;
  const html = `<div style="font-family:system-ui,-apple-system,'PingFang HK',sans-serif;max-width:520px;margin:auto;color:#222">
    <h2 style="color:#059669">確認連結教練名冊</h2>
    <p>${coachName || "教練"} 請你確認，將名冊上的「${studentName || "學生"}」連結到你已驗證的 ZenPass 帳號。</p>
    <p>確認後會保留原本的出席、已購堂數同收據，不會另開第二個學生紀錄，也不會發出迎新體驗卡。</p>
    <p><a href="${link}" style="display:inline-block;background:#059669;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:700">確認連結名冊</a></p>
    <p style="color:#888;font-size:13px">連結 ${CLAIM_DAYS} 日內有效。如非本人，可以忽略呢封電郵。</p>
  </div>`;
  try {
    await require("./notification").emailNotification(to, "ZenPass — 確認連結教練名冊", html);
  } catch (e) {
    console.error("[ROSTER-CLAIM] email:", e.message);
  }
  return link;
}

function sendClaimVerification(db, coachId, inviteId) {
  ensureSchema(db);
  const inv = db.prepare(
    "SELECT * FROM student_onboarding_invites WHERE id=? AND coach_id=? AND archived_at IS NULL",
  ).get(inviteId, coachId);
  if (!inv) return { status: 404, error: "學生不存在" };
  const email = validEmail(inv.email);
  if (!email) return { status: 400, error: "請先在名冊填寫學生電郵", code: "EMAIL_REQUIRED" };
  if (!isUnclaimed(inv) && inv.matched_user_id) {
    return { status: 409, error: "此名冊已連結帳號", code: "ALREADY_LINKED" };
  }
  if (!isUnclaimed(inv)) {
    return { status: 409, error: "此名冊已連結帳號", code: "ALREADY_LINKED" };
  }

  db.prepare(
    "UPDATE roster_claim_requests SET status='cancelled' WHERE invite_id=? AND status='pending'",
  ).run(inv.id);

  const id = "rcl_" + crypto.randomBytes(8).toString("hex");
  const token = crypto.randomBytes(32).toString("hex");
  db.prepare(
    `INSERT INTO roster_claim_requests (id, invite_id, coach_id, email, token, status, expires_at)
     VALUES (?,?,?,?,?, 'pending', datetime('now', '+${CLAIM_DAYS} days'))`,
  ).run(id, inv.id, coachId, email, token);

  const coach = db.prepare("SELECT name FROM users WHERE id=?").get(coachId) || {};
  const still = db.prepare("SELECT matched_user_id, claimed_by_user_id, status FROM student_onboarding_invites WHERE id=?").get(inv.id);
  if (!isUnclaimed(still)) {
    return { status: 409, error: "此名冊已連結帳號", code: "ALREADY_LINKED" };
  }

  sendClaimEmail(email, { coachName: coach.name, studentName: inv.student_name, token }).catch(() => {});
  auditSafe({
    actionType: "coach.roster_claim_email",
    entityType: "student_onboarding_invite",
    entityId: inv.id,
    userId: coachId,
    newValues: { email, request_id: id },
    description: "教練發出名冊認領驗證電郵",
  });

  const isDev = process.env.NODE_ENV !== "production" && process.env.ALLOW_DEV_RESET_TOKEN === "1";
  return {
    status: 200,
    body: {
      success: true,
      sent: true,
      email,
      expires_in_days: CLAIM_DAYS,
      message: "已發出驗證電郵，學生確認後才會連結名冊",
      ...(isDev ? { dev_claim_url: `/claim-roster.html?token=${token}`, dev_claim_token: token } : {}),
    },
  };
}

function loadClaimRequest(db, token) {
  ensureSchema(db);
  if (!/^[a-f0-9]{64}$/.test(String(token || ""))) return { error: "連結無效", status: 400 };
  const req = db.prepare("SELECT * FROM roster_claim_requests WHERE token=?").get(token);
  if (!req) return { error: "找不到認領邀請", status: 404 };
  if (req.status === "confirmed") return { error: "此名冊已確認連結", status: 409, request: req };
  if (req.status !== "pending") return { error: "認領邀請已失效", status: 410, request: req };
  const expired = db.prepare(
    "SELECT 1 FROM roster_claim_requests WHERE id=? AND expires_at IS NOT NULL AND expires_at <= datetime('now')",
  ).get(req.id);
  if (expired) {
    db.prepare("UPDATE roster_claim_requests SET status='expired' WHERE id=? AND status='pending'").run(req.id);
    return { error: "認領邀請已過期，請教練重新發送", status: 410, request: req };
  }
  const inv = db.prepare("SELECT * FROM student_onboarding_invites WHERE id=?").get(req.invite_id);
  if (!inv || inv.archived_at) return { error: "名冊紀錄不存在", status: 404 };
  const coach = db.prepare("SELECT name FROM users WHERE id=?").get(req.coach_id) || {};
  return { request: req, invite: inv, coach_name: coach.name || "教練" };
}

function previewClaim(db, token) {
  const loaded = loadClaimRequest(db, token);
  if (loaded.error && !loaded.invite) {
    return { status: loaded.status, error: loaded.error };
  }
  const inv = loaded.invite;
  return {
    status: 200,
    body: {
      success: true,
      status: loaded.request.status,
      coach_name: loaded.coach_name,
      student_name: inv.student_name,
      email: loaded.request.email,
      already_linked: !isUnclaimed(inv),
      needs_confirmation: isUnclaimed(inv),
    },
  };
}

function confirmClaim(db, userId, token) {
  const user = loadUser(db, userId);
  if (!user) return { status: 401, error: "需要登入認證" };
  if (Number(user.email_verified) !== 1) {
    return { status: 403, error: "請先驗證電郵，再確認連結名冊", code: "EMAIL_UNVERIFIED" };
  }
  const loaded = loadClaimRequest(db, token);
  if (loaded.error) return { status: loaded.status, error: loaded.error };
  const { request, invite } = loaded;
  if (normEmail(user.email) !== normEmail(request.email)) {
    return { status: 403, error: "請用名冊上的電郵登入後再確認", code: "EMAIL_MISMATCH" };
  }
  if (!isUnclaimed(invite)) {
    if (String(invite.matched_user_id || invite.claimed_by_user_id || "") === String(user.id)) {
      db.prepare(
        "UPDATE roster_claim_requests SET status='confirmed', confirmed_at=datetime('now'), confirmed_by_user_id=? WHERE id=?",
      ).run(user.id, request.id);
      return { status: 200, body: { success: true, already_linked: true, invite_id: invite.id } };
    }
    return { status: 409, error: "此名冊已連結其他帳號", code: "ALREADY_LINKED" };
  }

  const before = snapshotFees(db, invite.id);
  const linked = linkRosterRow(db, invite, user, "coach_verification");
  if (!linked.linked) return { status: 409, error: "連結失敗", code: linked.reason };
  db.prepare(
    "UPDATE roster_claim_requests SET status='confirmed', confirmed_at=datetime('now'), confirmed_by_user_id=? WHERE id=? AND status='pending'",
  ).run(user.id, request.id);
  const after = snapshotFees(db, invite.id);
  return {
    status: 200,
    body: {
      success: true,
      invite_id: invite.id,
      student_name: invite.student_name,
      fees_unchanged: JSON.stringify(before) === JSON.stringify(after),
      next: "profile.html",
    },
  };
}

function studentClaimState(db, userId) {
  ensureSchema(db);
  const user = loadUser(db, userId);
  if (!user) return { status: 401, error: "需要登入認證" };
  const linked = db.prepare(
    `SELECT i.id, i.student_name, i.email, i.coach_id, u.name AS coach_name
       FROM student_onboarding_invites i
       LEFT JOIN users u ON u.id=i.coach_id
      WHERE i.archived_at IS NULL
        AND (i.matched_user_id=? OR i.claimed_by_user_id=?)`,
  ).all(user.id, user.id);
  const pending = db.prepare(
    `SELECT r.token, r.email, r.expires_at, i.student_name, i.id AS invite_id, u.name AS coach_name
       FROM roster_claim_requests r
       JOIN student_onboarding_invites i ON i.id=r.invite_id
       LEFT JOIN users u ON u.id=r.coach_id
      WHERE r.status='pending' AND lower(r.email)=? AND i.archived_at IS NULL`,
  ).all(normEmail(user.email));
  return {
    status: 200,
    body: {
      success: true,
      email_verified: Number(user.email_verified) === 1,
      linked: linked.map((r) => ({
        invite_id: r.id,
        student_name: r.student_name,
        coach_name: r.coach_name || "教練",
        email: r.email || "",
      })),
      pending_confirmations: pending.map((r) => ({
        token: r.token,
        invite_id: r.invite_id,
        student_name: r.student_name,
        coach_name: r.coach_name || "教練",
        email: r.email,
        expires_at: r.expires_at,
      })),
    },
  };
}

function parseOptionalEmail(raw) {
  if (raw == null) return { email: null, skip: true };
  const text = String(raw).trim();
  if (!text) return { email: "" };
  const email = validEmail(text);
  if (!email) return { error: "電郵格式不正確", code: "EMAIL_INVALID" };
  return { email };
}

module.exports = {
  ensureSchema,
  normEmail,
  normName,
  validEmail,
  isUnclaimed,
  tryAutoClaim,
  tryAutoClaimForCoachEmail,
  sendClaimVerification,
  previewClaim,
  confirmClaim,
  studentClaimState,
  parseOptionalEmail,
  snapshotFees,
  matchingUnclaimed,
};

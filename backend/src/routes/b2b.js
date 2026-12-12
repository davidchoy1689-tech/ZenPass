/**
 * Phase 5.1 — B2B Corporate Perks API
 *
 * POST /api/b2b/employee/verify           工作電郵 → 寄 6 位 OTP
 * POST /api/b2b/employee/verify/confirm   OTP → 綁定員工 ＋ 發企業 Pass
 * GET  /api/b2b/employee/me               企業身份、配额、池餘額
 * POST /api/bookings/book-with-corporate-pass
 * GET  /api/b2b/employees                 員工列表（HR／平台管理員）
 * POST /api/b2b/employees/:id/disable     停用員工
 * POST /api/b2b/employees/:id/enable      重新啟用員工
 * GET  /api/b2b/dashboard                 企業 HR 看板
 * GET  /api/b2b/invoice?month=YYYY-MM     統一發票（HTML / PDF / CSV）
 * POST /api/admin/corporate/clients       建立企業客戶（平台管理員／super_admin）
 * GET  /api/admin/corporate/clients       企業列表（admin）
 * POST /api/admin/corporate/clients/:id/topup  企業預付款充值（admin）
 * POST /api/admin/corporate/clients/:id/employees/:employeeId/role  設定 B2B 角色（平台管理員）
 */
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { getDb } = require("../services/database");
const { authenticateToken, requirePermission } = require("../middleware/auth");
const { requireIdempotency } = require("../middleware/idempotency");
const { audit } = require("../services/audit");
const { sendEmail } = require("../services/email");
const { sendNotification } = require("../services/notification");
const b2b = require("../services/b2b-corporate");

const router = express.Router();
const execFileAsync = promisify(execFile);

function fail(res, status, code, error, extra) {
  return res.status(status).json({ success: false, code, error, ...(extra || {}) });
}

function isAdminUser(db, userId) {
  const u = db.prepare("SELECT role FROM users WHERE id=?").get(userId);
  return u && ["admin", "super_admin"].includes(u.role);
}

function actorForCorporate(db, userId, corporateId) {
  if (isAdminUser(db, userId)) return { ok: true, kind: "platform_admin" };
  if (b2b.isHrOf(db, userId, corporateId)) return { ok: true, kind: "hr" };
  return { ok: false };
}

function parsePositiveInt(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) return fallback;
  return n;
}

/** HR 管理權限：企業員工 role=admin/owner/hr，或平台 admin */
function isCorporateAdmin(db, userId, clientId) {
  if (isAdminUser(db, userId)) return true;
  const emp = db
    .prepare("SELECT role FROM corporate_employees WHERE corporate_id=? AND user_id=? AND status='verified'")
    .get(clientId, userId);
  return !!emp && ["admin", "owner", "hr"].includes(String(emp.role || "").toLowerCase());
}

function hashInviteToken(raw) {
  return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
}

function getInvite(db, rawToken) {
  const t = String(rawToken || "").trim();
  if (!t) return { error: "INVITE_REQUIRED" };
  const inv = db.prepare("SELECT * FROM corporate_invites WHERE token_hash=?").get(hashInviteToken(t));
  if (!inv) return { error: "INVITE_INVALID" };
  if (inv.status !== "pending") return { error: "INVITE_" + String(inv.status).toUpperCase() };
  if (new Date(String(inv.expires_at).replace(" ", "T") + (/Z|[+-]\d\d:?\d\d$/.test(String(inv.expires_at)) ? "" : "Z")).getTime() < Date.now()) {
    db.prepare("UPDATE corporate_invites SET status='expired' WHERE id=? AND status='pending'").run(inv.id);
    return { error: "INVITE_EXPIRED" };
  }
  return { invite: inv };
}

function publicBaseUrl() {
  return String(process.env.APP_URL || process.env.PUBLIC_BASE_URL || "https://zenpass.hk").replace(/\/+$/, "");
}

function rateLimitOtp(db, workEmail) {
  const row = db.prepare("SELECT created_at FROM corporate_email_otps WHERE work_email=? ORDER BY created_at DESC LIMIT 1").get(workEmail);
  if (!row) return null;
  const t = new Date(String(row.created_at).replace(" ", "T") + "Z").getTime();
  const wait = 60 * 1000 - (Date.now() - t);
  return wait > 0 ? Math.ceil(wait / 1000) : null;
}

// ===== 1. 寄送工作電郵 OTP =====
router.post("/b2b/employee/verify", authenticateToken, async (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const workEmail = String(req.body?.work_email || req.body?.workEmail || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(workEmail)) return fail(res, 400, "WORK_EMAIL_INVALID", "請輸入有效嘅公司工作電郵");

    const client = b2b.findClientByEmail(db, workEmail);
    if (!client) return fail(res, 403, "DOMAIN_NOT_ELIGIBLE", "此電郵域名未屬於任何合作企業。請聯絡 HR 或 ZenPass 企業團隊。");

    let invite = null;
    if (req.body?.invite_token) {
      const iv = getInvite(db, req.body.invite_token);
      if (iv.error) return fail(res, 400, iv.error, "邀請連結無效或已過期，請聯絡 HR 重新邀請");
      if (String(iv.invite.work_email).toLowerCase() !== workEmail) {
        return fail(res, 400, "INVITE_EMAIL_MISMATCH", "此邀請唔屬於呢個工作電郵");
      }
      if (iv.invite.corporate_id !== client.id) return fail(res, 400, "INVITE_COMPANY_MISMATCH", "邀請企業不符");
      invite = iv.invite;
    }

    const linked = db.prepare("SELECT user_id, status FROM corporate_employees WHERE work_email=?").get(workEmail);
    if (linked && linked.status === "disabled") return fail(res, 403, "EMPLOYEE_DISABLED", "你的企業福利已被停用，請聯絡 HR");
    const byUser = db.prepare("SELECT status FROM corporate_employees WHERE corporate_id=? AND user_id=?").get(client.id, req.user.id);
    if (byUser && byUser.status === "disabled") return fail(res, 403, "EMPLOYEE_DISABLED", "你的企業福利已被停用，請聯絡 HR");
    if (linked && linked.user_id !== req.user.id) return fail(res, 409, "EMAIL_ALREADY_LINKED", "此工作電郵已綁定其他帳戶，請聯絡企業管理員");

    const wait = rateLimitOtp(db, workEmail);
    if (wait) return fail(res, 429, "OTP_TOO_SOON", `請 ${wait} 秒後再試`, { retry_after: wait });

    const otp = b2b.createOtp(db, { workEmail, corporateId: client.id });
    const html = `
      <div style="font-family:system-ui,-apple-system,'Noto Sans TC',sans-serif;max-width:520px;margin:auto">
        <h2 style="color:#0f766e">ZenPass for Business</h2>
        <p>你正在驗證 <b>${client.company_name}</b> 企業員工福利。</p>
        <p style="font-size:34px;letter-spacing:8px;font-weight:700;background:#f1f5f9;padding:16px;text-align:center;border-radius:10px">${otp.code}</p>
        <p>驗證碼 10 分鐘內有效，只可使用一次。</p>
        <p style="color:#64748b;font-size:12px">如非你本人操作，請忽略此電郵。</p>
      </div>`;
    const mail = await sendEmail(workEmail, `ZenPass 企業福利驗證碼：${otp.code}`, html).catch(() => ({ sent: false }));
    if (!mail.sent) console.log(`[B2B OTP] ${b2b.maskEmail(workEmail)} code=${otp.code}`);

    audit({
      actionType: "corporate.employee_otp_sent",
      entityType: "corporate_client",
      entityId: client.id,
      userId: req.user.id,
      newValues: { work_email: b2b.maskEmail(workEmail), email_sent: !!mail.sent },
      description: "企業員工工作電郵驗證碼",
    });

    res.json({
      success: true,
      otp_id: otp.id,
      work_email_masked: b2b.maskEmail(workEmail),
      company_name: client.company_name,
      expires_in_seconds: 600,
      email_sent: !!mail.sent,
      dev_code: process.env.B2B_OTP_DEBUG === "1" ? otp.code : undefined,
      message: mail.sent ? "驗證碼已寄到你的公司電郵" : "驗證碼已生成（SMTP 未配置，請看伺服器日誌）",
    });
  } catch (e) {
    console.error("[B2B] verify:", e.message);
    fail(res, 500, "SERVER_ERROR", "驗證碼發送失敗");
  }
});

// ===== 2. 確認 OTP =====
router.post("/b2b/employee/verify/confirm", authenticateToken, (req, res) => {
  const db = getDb();
  let inTx = false;
  try {
    b2b.ensureSchema(db);
    const workEmail = String(req.body?.work_email || req.body?.workEmail || "").trim().toLowerCase();
    const code = String(req.body?.code || "").trim();
    if (!/^\d{6}$/.test(code)) return fail(res, 400, "OTP_INVALID", "請輸入 6 位驗證碼");

    const client = b2b.findClientByEmail(db, workEmail);
    if (!client) return fail(res, 403, "DOMAIN_NOT_ELIGIBLE", "此電郵域名未屬於任何合作企業");

    let invite = null;
    if (req.body?.invite_token) {
      const iv = getInvite(db, req.body.invite_token);
      if (iv.error) return fail(res, 400, iv.error, "邀請連結無效或已過期，請聯絡 HR 重新邀請");
      if (String(iv.invite.work_email).toLowerCase() !== workEmail) {
        return fail(res, 400, "INVITE_EMAIL_MISMATCH", "此邀請唔屬於呢個工作電郵");
      }
      if (iv.invite.corporate_id !== client.id) return fail(res, 400, "INVITE_COMPANY_MISMATCH", "邀請企業不符");
      invite = iv.invite;
    }

    const otp = db
      .prepare("SELECT * FROM corporate_email_otps WHERE work_email=? AND consumed=0 ORDER BY created_at DESC LIMIT 1")
      .get(workEmail);
    if (!otp) return fail(res, 400, "OTP_NOT_FOUND", "請先取得驗證碼");
    if (new Date(otp.expires_at).getTime() < Date.now()) return fail(res, 400, "OTP_EXPIRED", "驗證碼已過期，請重新發送");
    if (Number(otp.attempts) >= b2b.OTP_MAX_ATTEMPTS) return fail(res, 429, "OTP_LOCKED", "嘗試次數過多，請重新發送驗證碼");

    if (otp.code_hash !== b2b.hashOtp(code)) {
      db.prepare("UPDATE corporate_email_otps SET attempts=attempts+1 WHERE id=?").run(otp.id);
      return fail(res, 400, "OTP_INVALID", "驗證碼不正確");
    }

    db.exec("BEGIN IMMEDIATE");
    inTx = true;
    db.prepare("UPDATE corporate_email_otps SET consumed=1 WHERE id=?").run(otp.id);

    const linked = b2b.linkEmployee(db, {
      client,
      userId: req.user.id,
      workEmail,
      quotaUnits: invite ? invite.quota_units : undefined,
    });
    if (linked.error) {
      db.exec("ROLLBACK");
      inTx = false;
      if (linked.error === "EMPLOYEE_DISABLED") return fail(res, 403, "EMPLOYEE_DISABLED", "你的企業福利已被停用，請聯絡 HR");
      return fail(res, 409, linked.error, "此工作電郵已綁定其他帳戶");
    }
    if (invite) {
      const used = db.prepare(
        "UPDATE corporate_invites SET status='accepted', accepted_user_id=?, accepted_at=datetime('now') WHERE id=? AND status='pending'",
      ).run(req.user.id, invite.id);
      if (used.changes !== 1) {
        db.exec("ROLLBACK");
        inTx = false;
        return fail(res, 409, "INVITE_ALREADY_USED", "此邀請已被使用");
      }
    }
    db.exec("COMMIT");
    inTx = false;

    const emp = db.prepare("SELECT * FROM corporate_employees WHERE id=?").get(linked.employee.id);
    const quota = b2b.quotaState(db, emp, client);

    audit({
      actionType: "corporate.employee_verified",
      entityType: "corporate_employee",
      entityId: emp.id,
      userId: req.user.id,
      newValues: { corporate_id: client.id, work_email: b2b.maskEmail(workEmail), quota },
      description: `企業員工認證：${client.company_name}`,
    });

    res.json({
      success: true,
      employee_id: emp.id,
      corporate: { id: client.id, name: client.company_name, tier: client.contract_tier },
      pass_id: linked.pass_id,
      quota,
      badge: `🏢 ${client.company_name} 企業會員`,
      message: `已開通 ${client.company_name} 企業福利`,
    });
  } catch (e) {
    if (inTx) { try { db.exec("ROLLBACK"); } catch (x) {} }
    console.error("[B2B] confirm:", e.message);
    fail(res, 500, "SERVER_ERROR", "驗證失敗，請再試");
  }
});

// ===== 3. 我的企業身份 =====
router.get("/b2b/employee/me", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const emp = db.prepare("SELECT * FROM corporate_employees WHERE user_id=? AND status='verified' ORDER BY created_at DESC LIMIT 1").get(req.user.id);
    if (!emp) {
      const dis = db.prepare(
        `SELECT c.company_name FROM corporate_employees e
           LEFT JOIN corporate_clients c ON c.id = e.corporate_id
          WHERE e.user_id=? AND e.status='disabled'
          ORDER BY COALESCE(e.disabled_at, e.created_at) DESC LIMIT 1`,
      ).get(req.user.id);
      if (dis) return res.json({ success: true, corporate: null, disabled: true, company_name: dis.company_name || "" });
      return res.json({ success: true, corporate: null });
    }
    const client = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(emp.corporate_id);
    if (!client || client.status !== "active") return res.json({ success: true, corporate: null, suspended: true });
    const quota = b2b.quotaState(db, emp, client);
    res.json({
      success: true,
      corporate: {
        id: client.id,
        name: client.company_name,
        tier: client.contract_tier,
        pool_cents: Number(client.credit_pool_cents || 0),
        badge: `🏢 ${client.company_name} 企業會員`,
      },
      employee: {
        id: emp.id,
        role: emp.role || "member",
        work_email_masked: b2b.maskEmail(emp.work_email),
      },
      quota,
    });
  } catch (e) {
    console.error("[B2B] me:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取企業身份失敗");
  }
});

// ===== 4. 企業 Pass 預約 =====
router.post("/bookings/book-with-corporate-pass", authenticateToken, requireIdempotency, (req, res) => {
  const db = getDb();
  let inTx = false;
  try {
    b2b.ensureSchema(db);
    const scheduleId = String(req.body?.schedule_id || req.body?.scheduleId || "");
    const attendeeId = String(req.body?.attendee_user_id || req.body?.attendeeUserId || req.user.id);
    if (!scheduleId) return fail(res, 400, "SCHEDULE_REQUIRED", "缺少班次");

    const emp = db.prepare("SELECT * FROM corporate_employees WHERE user_id=? AND status='verified' ORDER BY created_at DESC LIMIT 1").get(req.user.id);
    if (!emp) {
      const disabled = db.prepare("SELECT id FROM corporate_employees WHERE user_id=? AND status='disabled' LIMIT 1").get(req.user.id);
      if (disabled) return fail(res, 403, "EMPLOYEE_DISABLED", "你的企業福利已被停用，請聯絡 HR");
      return fail(res, 403, "CORPORATE_MEMBER_REQUIRED", "你未完成企業員工認證");
    }
    if (attendeeId !== req.user.id) return fail(res, 403, "CORPORATE_SEAT_TRANSFER_FORBIDDEN", "企業福利只限本人使用，不可轉贈");

    const client = db.prepare("SELECT * FROM corporate_clients WHERE id=? AND status='active'").get(emp.corporate_id);
    if (!client) return fail(res, 403, "CORPORATE_SUSPENDED", "企業帳戶已暫停");

    const sched = db.prepare(
      `SELECT s.*, c.title, c.price_hkd, c.price_hkd_cents, COALESCE(s.max_participants,c.max_participants,20) capacity,
              COALESCE(s.enrolled_count,0) enrolled, COALESCE(s.booking_open, c.booking_open, 1) open_flag
         FROM class_schedules s JOIN classes c ON c.id=s.class_id WHERE s.id=?`,
    ).get(scheduleId);
    if (!sched) return fail(res, 404, "SCHEDULE_NOT_FOUND", "班次不存在");
    if (["cancelled", "completed"].includes(String(sched.status || ""))) return fail(res, 409, "SCHEDULE_CLOSED", "此班次已取消或完結");
    if (Number(sched.open_flag) !== 1) return fail(res, 409, "BOOKING_CLOSED", "此班次暫未開放預約");
    const startIso = /Z$|[+-]\d\d:?\d\d$/.test(String(sched.start_time)) ? sched.start_time : String(sched.start_time).replace(" ", "T") + "Z";
    if (new Date(startIso).getTime() - Date.now() < 2 * 3600000) return fail(res, 409, "CUTOFF", "開課前 2 小時已截止即時預約");
    if (Number(sched.enrolled) >= Number(sched.capacity)) return fail(res, 409, "CLASS_FULL", "該班次已額滿");
    if (db.prepare("SELECT id FROM bookings WHERE schedule_id=? AND user_id=? AND status<>'cancelled' LIMIT 1").get(scheduleId, req.user.id)) {
      return fail(res, 409, "ALREADY_BOOKED", "你已預約此班次");
    }

    const quota = b2b.quotaState(db, emp, client);
    if (quota.remaining <= 0) {
      return fail(res, 402, "CORPORATE_QUOTA_EXCEEDED", `本月 ${quota.quota} 堂企業配額已用完，可改用個人家庭 Pass 預約`, { quota });
    }
    const price = b2b.resolveSchedulePrice({ ...sched, schedule_price_cents: sched.price_hkd_cents });
    if (price.price_cents <= 0) return fail(res, 409, "PRICE_UNAVAILABLE", "此班次未設定價格");
    if (Number(client.credit_pool_cents || 0) < price.price_cents) {
      return fail(res, 402, "CORPORATE_POOL_INSUFFICIENT", "企業預付款池餘額不足，請聯絡 HR 充值");
    }

    db.exec("BEGIN IMMEDIATE");
    inTx = true;
    const liveEmp = db.prepare("SELECT status FROM corporate_employees WHERE id=?").get(emp.id);
    if (!liveEmp || liveEmp.status !== "verified") {
      db.exec("ROLLBACK");
      inTx = false;
      if (liveEmp && liveEmp.status === "disabled") return fail(res, 403, "EMPLOYEE_DISABLED", "你的企業福利已被停用，請聯絡 HR");
      return fail(res, 403, "CORPORATE_MEMBER_REQUIRED", "你未完成企業員工認證");
    }
    const seat = db.prepare("UPDATE class_schedules SET enrolled_count=COALESCE(enrolled_count,0)+1 WHERE id=? AND COALESCE(enrolled_count,0) < ?").run(scheduleId, Number(sched.capacity));
    if (seat.changes !== 1) { db.exec("ROLLBACK"); inTx = false; return fail(res, 409, "CLASS_FULL", "該班次已額滿"); }

    const pool = db.prepare("UPDATE corporate_clients SET credit_pool_cents=credit_pool_cents-?, updated_at=datetime('now') WHERE id=? AND credit_pool_cents >= ?").run(price.price_cents, client.id, price.price_cents);
    if (pool.changes !== 1) { db.exec("ROLLBACK"); inTx = false; return fail(res, 402, "CORPORATE_POOL_INSUFFICIENT", "企業預付款池餘額不足"); }

    db.prepare("UPDATE corporate_employees SET consumed_units_this_month=consumed_units_this_month+1 WHERE id=?").run(emp.id);
    const max = db.prepare("SELECT MAX(CAST(SUBSTR(booking_reference,4) AS INTEGER)) m FROM bookings WHERE booking_reference GLOB 'ZP-[0-9]*'").get().m || 0;
    const bookingRef = "ZP-" + String(max + 1).padStart(4, "0");
    const bookingId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO bookings (id, booking_reference, user_id, schedule_id, class_id, payment_type, payment_status, status, amount, amount_cents, group_size, corporate_id, corporate_employee_id, created_at)
       VALUES (?,?,?,?,?, 'corporate', 'paid', 'confirmed', ?, ?, 1, ?, ?, datetime('now'))`,
    ).run(bookingId, bookingRef, req.user.id, scheduleId, sched.class_id, price.price_cents / 100, price.price_cents, client.id, emp.id);

    const fresh = db.prepare("SELECT * FROM corporate_employees WHERE id=?").get(emp.id);
    const passId = b2b.syncPass(db, fresh, client);
    db.exec("COMMIT");
    inTx = false;

    audit({
      actionType: "booking.corporate_pass_booked",
      entityType: "booking",
      entityId: bookingId,
      userId: req.user.id,
      newValues: {
        corporate_id: client.id,
        employee_id: emp.id,
        schedule_id: scheduleId,
        price_cents: price.price_cents,
        is_flash: price.is_flash,
        pool_after_cents: Number(client.credit_pool_cents || 0) - price.price_cents,
      },
      description: `企業福利預約 ${sched.title || scheduleId}`,
    });
    try { sendNotification("booking.confirmed", { recipient: req.user.id, data: { booking_id: bookingId, class_name: sched.title || "課堂", date: String(sched.start_time).slice(0, 16) } }); } catch (e) {}

    res.status(201).json({
      success: true,
      booking_id: bookingId,
      booking_reference: bookingRef,
      status: "confirmed",
      payment_type: "corporate",
      corporate: { id: client.id, name: client.company_name, badge: `🏢 ${client.company_name} 企業會員` },
      charged_cents: price.price_cents,
      is_flash: price.is_flash,
      quota: { ...quota, used: quota.used + 1, remaining: quota.remaining - 1 },
      pass_id: passId,
    });
  } catch (e) {
    if (inTx) { try { db.exec("ROLLBACK"); } catch (x) {} }
    console.error("[B2B] book:", e.message);
    fail(res, 500, "SERVER_ERROR", "企業福利預約失敗");
  }
});

// ===== 4b. 員工列表／停用／重新啟用 =====
router.get("/b2b/employees", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const admin = isAdminUser(db, req.user.id);
    let corporateId = String(req.query.corporate_id || "").trim();
    if (!corporateId) {
      const mine = db.prepare(
        `SELECT corporate_id FROM corporate_employees
          WHERE user_id=? AND status='verified' AND role IN ('hr','admin','owner')
          ORDER BY created_at DESC LIMIT 1`,
      ).get(req.user.id);
      if (mine) corporateId = mine.corporate_id;
      else if (admin) return fail(res, 400, "CORPORATE_ID_REQUIRED", "請指定 corporate_id");
      else return fail(res, 403, "HR_REQUIRED", "只限企業 HR 或平台管理員");
    }
    if (!actorForCorporate(db, req.user.id, corporateId).ok) return fail(res, 403, "HR_REQUIRED", "只限企業 HR 或平台管理員");
    const client = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(corporateId);
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");

    const status = String(req.query.status || "all").trim().toLowerCase();
    if (!["all", "verified", "disabled"].includes(status)) return fail(res, 400, "INVALID_STATUS", "status 必須為 all、verified 或 disabled");
    const q = String(req.query.q || "").trim().slice(0, 80);
    const page = parsePositiveInt(req.query.page, 1);
    const limit = Math.min(100, parsePositiveInt(req.query.limit, 50));
    const where = ["e.corporate_id = ?"];
    const params = [corporateId];
    if (status !== "all") {
      where.push("e.status = ?");
      params.push(status);
    }
    if (q) {
      where.push("(IFNULL(u.name,'') LIKE ? ESCAPE '\\' OR e.work_email LIKE ? ESCAPE '\\')");
      const like = "%" + q.replace(/[\\%_]/g, (ch) => "\\" + ch) + "%";
      params.push(like, like);
    }
    const whereSql = where.join(" AND ");
    const total = Number(db.prepare(
      `SELECT COUNT(*) c FROM corporate_employees e LEFT JOIN users u ON u.id = e.user_id WHERE ${whereSql}`,
    ).get(...params).c || 0);
    const rows = db.prepare(
      `SELECT e.*, u.name AS user_name
         FROM corporate_employees e LEFT JOIN users u ON u.id = e.user_id
        WHERE ${whereSql}
        ORDER BY datetime(e.created_at) DESC, e.id ASC
        LIMIT ? OFFSET ?`,
    ).all(...params, limit, (page - 1) * limit);
    const employees = rows.map((e) => {
      const quota = b2b.quotaState(db, e, client);
      return {
        employee_id: e.id,
        user_id: e.user_id,
        name: e.user_name || "",
        work_email_masked: b2b.maskEmail(e.work_email),
        role: e.role || "member",
        status: e.status,
        quota,
        future_corporate_bookings: b2b.countFutureCorporateBookings(db, e.id),
        disabled_at: e.disabled_at || null,
      };
    });
    res.json({ success: true, employees, pagination: { page, limit, total } });
  } catch (e) {
    console.error("[B2B] employees:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取員工列表失敗");
  }
});

router.post("/b2b/employees/:employeeId/disable", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const emp = db.prepare("SELECT * FROM corporate_employees WHERE id=?").get(req.params.employeeId);
    if (!emp) return fail(res, 404, "EMPLOYEE_NOT_FOUND", "找不到此員工");
    const actor = actorForCorporate(db, req.user.id, emp.corporate_id);
    if (!actor.ok) return fail(res, 403, "HR_REQUIRED", "只限企業 HR 或平台管理員");

    let policy = "keep";
    const rawPolicy = req.body ? req.body.future_bookings_policy : undefined;
    if (rawPolicy !== undefined && rawPolicy !== null && String(rawPolicy).trim() !== "") {
      policy = String(rawPolicy).trim().toLowerCase();
    }
    if (policy !== "keep") return fail(res, 400, "INVALID_POLICY", "未來預約只支援保留（keep）");

    let reason = "other";
    const rawReason = req.body ? req.body.reason : undefined;
    if (rawReason !== undefined && rawReason !== null && String(rawReason).trim() !== "") {
      reason = String(rawReason).trim().toLowerCase();
      if (!b2b.DISABLE_REASONS.includes(reason)) return fail(res, 400, "INVALID_REASON", "原因必須為 left_company、policy 或 other");
    }
    const note = String((req.body && req.body.note) || "").trim().slice(0, 500);

    if (emp.status !== "disabled" && String(emp.user_id) === String(req.user.id)) {
      return fail(res, 403, "CANNOT_DISABLE_SELF", "不可停用自己的企業身份");
    }
    if (emp.status === "verified" && b2b.isHrRole(emp.role) && b2b.countVerifiedHrs(db, emp.corporate_id) <= 1) {
      return fail(res, 409, "LAST_HR_CANNOT_BE_DISABLED", "不可停用企業唯一的 HR");
    }

    const result = b2b.disableEmployee(db, {
      employeeId: emp.id,
      actorUserId: req.user.id,
      actorKind: actor.kind,
      reason,
      note,
    });
    if (result.notFound) return fail(res, 404, "EMPLOYEE_NOT_FOUND", "找不到此員工");
    if (!result.already) {
      audit({
        actionType: "corporate.employee_disabled",
        entityType: "corporate_employee",
        entityId: emp.id,
        userId: req.user.id,
        oldValues: { status: result.from_status || emp.status },
        newValues: {
          status: "disabled",
          reason,
          note,
          future_bookings_policy: "keep",
          affected_booking_ids: (result.future || []).map((b) => b.booking_id),
          disabled_by: req.user.id,
        },
        description: "停用企業員工",
      });
    }
    res.json({
      success: true,
      already: !!result.already,
      employee: result.employee,
      future_corporate_bookings: result.future || [],
      pool_refunded_cents: 0,
    });
  } catch (e) {
    console.error("[B2B] disable:", e.message);
    fail(res, 500, "SERVER_ERROR", "停用員工失敗");
  }
});

router.post("/b2b/employees/:employeeId/enable", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const emp = db.prepare("SELECT * FROM corporate_employees WHERE id=?").get(req.params.employeeId);
    if (!emp) return fail(res, 404, "EMPLOYEE_NOT_FOUND", "找不到此員工");
    const actor = actorForCorporate(db, req.user.id, emp.corporate_id);
    if (!actor.ok) return fail(res, 403, "HR_REQUIRED", "只限企業 HR 或平台管理員");

    if (emp.status !== "verified") {
      const client = db.prepare("SELECT status FROM corporate_clients WHERE id=?").get(emp.corporate_id);
      if (!client || client.status !== "active") return fail(res, 409, "CORPORATE_SUSPENDED", "企業帳戶已暫停，未能重新啟用員工");
    }
    const note = String((req.body && req.body.note) || "").trim().slice(0, 500);
    const result = b2b.enableEmployee(db, {
      employeeId: emp.id,
      actorUserId: req.user.id,
      actorKind: actor.kind,
      note,
    });
    if (result.notFound) return fail(res, 404, "EMPLOYEE_NOT_FOUND", "找不到此員工");
    if (result.suspended) return fail(res, 409, "CORPORATE_SUSPENDED", "企業帳戶已暫停，未能重新啟用員工");
    if (!result.already) {
      audit({
        actionType: "corporate.employee_reenabled",
        entityType: "corporate_employee",
        entityId: emp.id,
        userId: req.user.id,
        oldValues: { status: result.from_status || emp.status },
        newValues: { status: "verified", note, reenabled_by: req.user.id },
        description: "重新啟用企業員工",
      });
    }
    res.json({ success: true, already: !!result.already, employee: result.employee });
  } catch (e) {
    console.error("[B2B] enable:", e.message);
    fail(res, 500, "SERVER_ERROR", "重新啟用員工失敗");
  }
});

// ===== 5. 企業 HR 看板 =====
router.get("/b2b/dashboard", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    let clientId = String(req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    const client = clientId ? db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(clientId) : null;
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");

    const month = b2b.hktMonthKey();
    const employees = db.prepare("SELECT COUNT(*) c FROM corporate_employees WHERE corporate_id=? AND status='verified'").get(clientId).c;
    const active = db.prepare(
      `SELECT COUNT(DISTINCT b.user_id) c FROM bookings b JOIN corporate_employees e ON e.user_id=b.user_id
        WHERE e.corporate_id=? AND b.corporate_id=? AND b.status IN ('confirmed','attended') AND strftime('%Y-%m', b.created_at)=?`,
    ).get(clientId, clientId, month).c;
    const spend = db.prepare(
      `SELECT COALESCE(SUM(amount_cents),0) s, COUNT(*) n FROM bookings WHERE corporate_id=? AND status IN ('confirmed','attended') AND strftime('%Y-%m', created_at)=?`,
    ).get(clientId, month);
    const top = db.prepare(
      `SELECT c.category, COUNT(*) n FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE b.corporate_id=? AND strftime('%Y-%m', b.created_at)=? GROUP BY c.category ORDER BY n DESC LIMIT 5`,
    ).all(clientId, month);

    // 2026-12-07：HR dashboard v2 需要的公司層級數據
    const quotaAgg = db.prepare(
      `SELECT COALESCE(SUM(monthly_quota_units),0) allocated,
              COUNT(*) employees
         FROM corporate_employees WHERE corporate_id=? AND status='verified'`,
    ).get(clientId);
    const usedUnitsRow = db.prepare(
      `SELECT COUNT(*) n FROM bookings
        WHERE corporate_id=? AND status IN ('confirmed','attended')
          AND strftime('%Y-%m', created_at, '+8 hours')=?`,
    ).get(clientId, month);
    const upcoming = db.prepare(
      `SELECT s.id schedule_id, c.id class_id, c.title, s.start_time, s.end_time,
              COALESCE(c.venue_name,'') venue_name, COALESCE(u.name,'') coach_name,
              COALESCE(s.max_participants,c.max_participants,20) - COALESCE(s.enrolled_count,0) remaining_seats
         FROM class_schedules s JOIN classes c ON c.id=s.class_id
         LEFT JOIN users u ON u.id=COALESCE(s.coach_override_id,c.coach_id)
        WHERE COALESCE(c.status,'active')='active'
          AND COALESCE(c.is_private,0)=0
          AND COALESCE(s.booking_open,c.booking_open,1)=1
          AND COALESCE(s.status,'scheduled') NOT IN ('cancelled','completed')
          AND datetime(s.start_time) > datetime('now')
        ORDER BY datetime(s.start_time) ASC LIMIT 4`,
    ).all();
    const topClasses = db.prepare(
      `SELECT c.title, COUNT(*) bookings, COALESCE(SUM(b.amount_cents),0) amount_cents
         FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE b.corporate_id=? AND b.status IN ('confirmed','attended')
          AND strftime('%Y-%m', b.created_at, '+8 hours')=?
        GROUP BY c.id, c.title ORDER BY bookings DESC LIMIT 5`,
    ).all(clientId, month);
    const recent = db.prepare(
      `SELECT b.id, b.status, b.created_at, b.amount_cents,
              COALESCE(u.name,'員工') name, COALESCE(u.email,'') email,
              COALESCE(c.title,'課堂') title, s.start_time
         FROM bookings b
         LEFT JOIN users u ON u.id=b.user_id
         LEFT JOIN classes c ON c.id=b.class_id
         LEFT JOIN class_schedules s ON s.id=b.schedule_id
        WHERE b.corporate_id=?
        ORDER BY datetime(b.created_at) DESC LIMIT 5`,
    ).all(clientId);
    const weeklyRows = db.prepare(
      `SELECT CAST((CAST(strftime('%d', created_at, '+8 hours') AS INTEGER) + 6) / 7 AS INTEGER) wk,
              COUNT(*) n
         FROM bookings
        WHERE corporate_id=? AND status IN ('confirmed','attended')
          AND strftime('%Y-%m', created_at, '+8 hours')=?
        GROUP BY wk`,
    ).all(clientId, month);
    const byWeek = new Map(weeklyRows.map((r) => [Number(r.wk), Number(r.n)]));
    let cumulative = 0;
    const weeklyUsage = [1, 2, 3, 4, 5].map((w) => {
      const used = byWeek.get(w) || 0;
      cumulative += used;
      return { week: "第 " + w + " 週", used, cumulative };
    });
    const categoryUsage = db.prepare(
      `SELECT COALESCE(c.category,'其他') category, COUNT(*) n, COALESCE(SUM(b.amount_cents),0) amount_cents
         FROM bookings b JOIN classes c ON c.id=b.class_id
        WHERE b.corporate_id=? AND b.status IN ('confirmed','attended')
          AND strftime('%Y-%m', b.created_at, '+8 hours')=?
        GROUP BY COALESCE(c.category,'其他') ORDER BY amount_cents DESC LIMIT 6`,
    ).all(clientId, month);
    const maskName = (n) => {
      const s = String(n || "員工").trim();
      return s.length <= 1 ? s : s.slice(0, 1) + "**";
    };
    const nextMonth = (() => {
      const now = new Date();
      const hkt = new Date(now.getTime() + 8 * 3600000);
      return new Date(Date.UTC(hkt.getUTCFullYear(), hkt.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
    })();

    res.json({
      success: true,
      month,
      corporate: { id: client.id, name: client.company_name, tier: client.contract_tier, status: client.status },
      pool_cents: Number(client.credit_pool_cents || 0),
      employees,
      active_employees: active,
      active_rate: employees ? Math.round((active / employees) * 1000) / 10 : 0,
      month_spend_cents: Number(spend.s || 0),
      month_bookings: Number(spend.n || 0),
      top_categories: top,
      allocated_units: Number(quotaAgg.allocated || 0),
      used_units: Number(usedUnitsRow.n || 0),
      remaining_units: Math.max(0, Number(quotaAgg.allocated || 0) - Number(usedUnitsRow.n || 0)),
      reset_date: nextMonth,
      upcoming_classes: upcoming,
      top_classes: topClasses.map((x) => ({
        title: x.title,
        bookings: Number(x.bookings || 0),
        amount_cents: Number(x.amount_cents || 0),
      })),
      weekly_usage: weeklyUsage,
      category_usage: categoryUsage.map((x) => ({
        category: x.category,
        bookings: Number(x.n || 0),
        amount_cents: Number(x.amount_cents || 0),
      })),
      recent_bookings: recent.map((x) => ({
        id: x.id,
        name: maskName(x.name),
        email: x.email ? b2b.maskEmail(x.email) : "",
        title: x.title,
        start_time: x.start_time,
        status: x.status,
        amount_cents: Number(x.amount_cents || 0),
      })),
    });
  } catch (e) {
    console.error("[B2B] dashboard:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取企業看板失敗");
  }
});

// ===== 5b. HR：員工列表 =====
router.get("/b2b/employees", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    let clientId = String(req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    const client = clientId ? db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(clientId) : null;
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");

    const month = String(req.query.month || b2b.hktMonthKey());
    if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 400, "MONTH_INVALID", "月份格式 YYYY-MM");
    const rows = db.prepare(
      `SELECT e.id, e.user_id, e.work_email, e.status, e.role, e.monthly_quota_units quota,
              e.verified_at,
              COALESCE(u.name,'員工') name,
              (SELECT COUNT(*) FROM bookings b
                WHERE b.corporate_id=e.corporate_id AND b.user_id=e.user_id
                  AND b.status IN ('confirmed','attended')
                  AND strftime('%Y-%m', b.created_at, '+8 hours')=?) used
         FROM corporate_employees e LEFT JOIN users u ON u.id=e.user_id
        WHERE e.corporate_id=? ORDER BY e.status='verified' DESC, u.name COLLATE NOCASE ASC`,
    ).all(month, clientId);

    res.json({
      success: true,
      month,
      corporate: { id: client.id, name: client.company_name },
      employees: rows.map((x) => ({
        id: x.id,
        name: x.name,
        work_email: x.work_email,
        status: x.status,
        role: x.role || "member",
        quota: Number(x.quota || 0),
        used: Number(x.used || 0),
        remaining: Math.max(0, Number(x.quota || 0) - Number(x.used || 0)),
        verified_at: x.verified_at,
      })),
    });
  } catch (e) {
    console.error("[B2B] employees:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取員工列表失敗");
  }
});

// ===== 5c. HR：企業預約紀錄 =====
router.get("/b2b/bookings", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    let clientId = String(req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    const client = clientId ? db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(clientId) : null;
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");

    const month = String(req.query.month || b2b.hktMonthKey());
    if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 400, "MONTH_INVALID", "月份格式 YYYY-MM");
    const page = Math.max(1, parseInt(req.query.page || "1", 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit || "20", 10) || 20));
    const offset = (page - 1) * limit;

    const total = db.prepare(
      `SELECT COUNT(*) c FROM bookings WHERE corporate_id=?
        AND strftime('%Y-%m', created_at, '+8 hours')=?`,
    ).get(clientId, month).c;
    const rows = db.prepare(
      `SELECT b.id, b.booking_reference, b.status, b.amount_cents, b.created_at,
              COALESCE(u.name,'員工') name, COALESCE(u.email,'') email,
              COALESCE(c.title,'課堂') title, s.start_time
         FROM bookings b
         LEFT JOIN users u ON u.id=b.user_id
         LEFT JOIN classes c ON c.id=b.class_id
         LEFT JOIN class_schedules s ON s.id=b.schedule_id
        WHERE b.corporate_id=? AND strftime('%Y-%m', b.created_at, '+8 hours')=?
        ORDER BY datetime(b.created_at) DESC LIMIT ? OFFSET ?`,
    ).all(clientId, month, limit, offset);

    res.json({
      success: true,
      month,
      total: Number(total || 0),
      page,
      limit,
      bookings: rows.map((x) => ({
        id: x.id,
        booking_reference: x.booking_reference,
        name: x.name,
        email: x.email,
        title: x.title,
        start_time: x.start_time,
        status: x.status,
        amount_cents: Number(x.amount_cents || 0),
        created_at: x.created_at,
      })),
    });
  } catch (e) {
    console.error("[B2B] bookings:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取企業預約失敗");
  }
});

// ===== 5d. HR：邀請員工 =====
router.post("/b2b/employees/invite", authenticateToken, async (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const workEmail = String(req.body?.work_email || req.body?.workEmail || "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(workEmail)) return fail(res, 400, "WORK_EMAIL_INVALID", "請輸入有效嘅公司工作電郵");

    let clientId = String(req.body?.corporate_id || req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    const client = clientId ? db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(clientId) : null;
    if (!client || client.status !== "active") return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");

    const domains = b2b.parseDomains(client);
    if (!domains.includes(b2b.emailDomain(workEmail))) {
      return fail(res, 400, "DOMAIN_NOT_ALLOWED", "此電郵域名不在公司允許名單");
    }
    if (db.prepare("SELECT id FROM corporate_employees WHERE work_email=?").get(workEmail)) {
      return fail(res, 409, "ALREADY_EMPLOYEE", "此電郵已經是企業員工");
    }
    if (db.prepare("SELECT id FROM corporate_invites WHERE corporate_id=? AND work_email=? AND status='pending'").get(clientId, workEmail)) {
      return fail(res, 409, "INVITE_PENDING", "此電郵已有待接受邀請");
    }
    const recent = db.prepare(
      "SELECT COUNT(*) c FROM corporate_invites WHERE corporate_id=? AND datetime(created_at) >= datetime('now','-1 hour')",
    ).get(clientId).c;
    if (recent >= 10) return fail(res, 429, "INVITE_RATE_LIMITED", "每小時最多發送 10 個邀請，請稍後再試");

    const token = crypto.randomBytes(32).toString("base64url");
    const id = "cinv_" + crypto.randomBytes(8).toString("hex");
    const expires = new Date(Date.now() + 7 * 24 * 3600 * 1000).toISOString();
    const quota = req.body?.quota_units != null ? Math.max(1, Math.min(20, Number(req.body.quota_units) || 4)) : null;
    db.prepare(
      `INSERT INTO corporate_invites (id, corporate_id, work_email, token_hash, invited_by_user_id, quota_units, status, expires_at)
       VALUES (?,?,?,?,?,?,'pending',?)`,
    ).run(id, clientId, workEmail, hashInviteToken(token), req.user.id, quota, expires);

    const link = `${publicBaseUrl()}/corporate.html?invite=${encodeURIComponent(token)}&email=${encodeURIComponent(workEmail)}`;
    const html = `
      <div style="font-family:system-ui,-apple-system,'Noto Sans TC',sans-serif;max-width:560px;margin:auto">
        <h2 style="color:#0f766e">${client.company_name} · ZenPass 企業福利邀請</h2>
        <p>你獲邀請使用公司健康福利。請用公司工作電郵完成一次驗證：</p>
        <p style="margin:22px 0"><a href="${link}" style="background:#047857;color:#fff;padding:13px 20px;border-radius:10px;text-decoration:none;font-weight:700">接受邀請</a></p>
        <p style="color:#64748b;font-size:12.5px">連結 7 日內有效，只可使用一次。若你唔係此公司員工，請忽略此電郵。</p>
      </div>`;
    const mail = await sendEmail(workEmail, `${client.company_name} 邀請你使用 ZenPass 企業福利`, html).catch(() => ({ sent: false }));
    audit({
      actionType: "corporate.employee_invited",
      entityType: "corporate_invite",
      entityId: id,
      userId: req.user.id,
      newValues: { corporate_id: clientId, work_email: b2b.maskEmail(workEmail), quota_units: quota, email_sent: !!mail.sent },
      description: `邀請企業員工：${client.company_name}`,
    });
    res.status(201).json({
      success: true,
      invite: { id, work_email_masked: b2b.maskEmail(workEmail), expires_at: expires, quota_units: quota },
      email_sent: !!mail.sent,
      invite_token: process.env.B2B_INVITE_DEBUG === "1" ? token : undefined,
      message: mail.sent ? "邀請已寄出" : "邀請已建立，但電郵發送失敗，請重試或檢查 SMTP",
    });
  } catch (e) {
    console.error("[B2B] invite:", e.message);
    fail(res, 500, "SERVER_ERROR", "建立邀請失敗");
  }
});

router.get("/b2b/employees/invites", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    let clientId = String(req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    if (!clientId) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");
    db.prepare("UPDATE corporate_invites SET status='expired' WHERE corporate_id=? AND status='pending' AND datetime(expires_at) < datetime('now')").run(clientId);
    const rows = db.prepare(
      `SELECT id, work_email, status, quota_units, expires_at, accepted_at, created_at
         FROM corporate_invites WHERE corporate_id=? ORDER BY datetime(created_at) DESC LIMIT 50`,
    ).all(clientId);
    res.json({
      success: true,
      invites: rows.map((x) => ({
        id: x.id,
        work_email: x.work_email,
        status: x.status,
        quota_units: x.quota_units == null ? null : Number(x.quota_units),
        expires_at: x.expires_at,
        accepted_at: x.accepted_at,
        created_at: x.created_at,
      })),
    });
  } catch (e) {
    console.error("[B2B] invites:", e.message);
    fail(res, 500, "SERVER_ERROR", "讀取邀請失敗");
  }
});

router.post("/b2b/employees/invites/:id/revoke", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const inv = db.prepare("SELECT * FROM corporate_invites WHERE id=?").get(String(req.params.id));
    if (!inv) return fail(res, 404, "INVITE_NOT_FOUND", "找不到邀請");
    if (!isCorporateAdmin(db, req.user.id, inv.corporate_id)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");
    if (inv.status !== "pending") return fail(res, 409, "INVITE_NOT_PENDING", "此邀請唔可以撤銷");
    const up = db.prepare("UPDATE corporate_invites SET status='revoked' WHERE id=? AND status='pending'").run(inv.id);
    if (up.changes !== 1) return fail(res, 409, "INVITE_NOT_PENDING", "此邀請已被處理");
    audit({
      actionType: "corporate.employee_invite_revoked",
      entityType: "corporate_invite",
      entityId: inv.id,
      userId: req.user.id,
      newValues: { corporate_id: inv.corporate_id, work_email: b2b.maskEmail(inv.work_email) },
      description: "撤銷企業員工邀請",
    });
    res.json({ success: true });
  } catch (e) {
    console.error("[B2B] invite revoke:", e.message);
    fail(res, 500, "SERVER_ERROR", "撤銷邀請失敗");
  }
});

// ===== 6. 統一發票 =====
router.get("/b2b/invoice", authenticateToken, async (req, res) => {
  try {
    const db = getDb();
    const month = String(req.query.month || b2b.hktMonthKey());
    if (!/^\d{4}-\d{2}$/.test(month)) return fail(res, 400, "MONTH_INVALID", "月份格式 YYYY-MM");
    let clientId = String(req.query.corporate_id || "");
    if (!clientId) {
      const emp = db.prepare("SELECT corporate_id FROM corporate_employees WHERE user_id=? AND status='verified' LIMIT 1").get(req.user.id);
      clientId = emp?.corporate_id || "";
    }
    const client = clientId ? db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(clientId) : null;
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "找不到企業帳戶");
    if (!isCorporateAdmin(db, req.user.id, clientId)) return fail(res, 403, "FORBIDDEN", "只限企業管理員");

    const rows = db.prepare(
      `SELECT b.booking_reference, b.created_at, b.amount_cents, c.title, u.name
         FROM bookings b LEFT JOIN classes c ON c.id=b.class_id LEFT JOIN users u ON u.id=b.user_id
        WHERE b.corporate_id=? AND b.status IN ('confirmed','attended') AND strftime('%Y-%m', b.created_at)=?
        ORDER BY b.created_at ASC`,
    ).all(clientId, month);
    const total = rows.reduce((s, r) => s + Number(r.amount_cents || 0), 0);
    const invoiceNo = `ZP-CORP-${month.replace("-", "")}-${clientId.slice(0, 6).toUpperCase()}`;
    const fmt = String(req.query.format || "html").toLowerCase();

    if (fmt === "csv") {
      const cell = (v) => `"${String(v == null ? "" : v).replace(/"/g, '""')}"`;
      const out = ["\uFEFF" + ["發票編號", "日期", "員工", "課程", "金額(HKD)", "訂單編號"].map(cell).join(",")]
        .concat(rows.map((r) => [invoiceNo, String(r.created_at).slice(0, 10), r.name || "", r.title || "", (Number(r.amount_cents) / 100).toFixed(2), r.booking_reference].map(cell).join(",")))
        .concat([["合計", "", "", "", (total / 100).toFixed(2), ""].map(cell).join(",")])
        .join("\r\n");
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="invoice-${month}.csv"`);
      return res.send(out);
    }

    const esc = (v) => String(v == null ? "" : v).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const html = `<!doctype html><html lang="zh-HK"><head><meta charset="utf-8"><title>${esc(invoiceNo)}</title>
      <style>body{font-family:'Noto Sans TC',system-ui,sans-serif;padding:36px;color:#0f172a}h1{color:#0f766e;font-size:22px}
      table{width:100%;border-collapse:collapse;margin-top:18px;font-size:13px}th,td{border-bottom:1px solid #e2e8f0;padding:8px;text-align:left}
      th{background:#f8fafc}.total{font-weight:700;font-size:16px;text-align:right;margin-top:18px}.muted{color:#64748b;font-size:12px}</style></head><body>
      <h1>ZenPass 禪流 · 企業健康福利發票</h1>
      <div class="muted">發票編號：${esc(invoiceNo)} · 月份：${esc(month)} · 狀態：已付款（預付款池扣減）</div>
      <p><b>客戶：</b>${esc(client.company_name)}<br><b>商業登記：</b>${esc(client.business_reg_no || "-")}<br><b>帳單聯絡：</b>${esc(client.billing_contact_name || "-")} ${esc(client.billing_email || "")}</p>
      <table><thead><tr><th>日期</th><th>員工</th><th>課程</th><th>訂單編號</th><th>金額 (HKD)</th></tr></thead><tbody>
      ${rows.map((r) => `<tr><td>${esc(String(r.created_at).slice(0, 10))}</td><td>${esc(r.name || "")}</td><td>${esc(r.title || "")}</td><td>${esc(r.booking_reference)}</td><td>${(Number(r.amount_cents) / 100).toFixed(2)}</td></tr>`).join("")}
      </tbody></table><div class="total">合計：HK$ ${(total / 100).toFixed(2)}（${rows.length} 堂）</div>
      <p class="muted">此發票由 ZenPass 系統自動生成，對應企業預付款池扣減，不另收費。</p></body></html>`;

    if (fmt === "pdf") {
      const tmp = path.join(os.tmpdir(), `zp-invoice-${Date.now()}.html`);
      const pdf = tmp.replace(/\.html$/, ".pdf");
      fs.writeFileSync(tmp, html, "utf8");
      const bins = [process.env.CHROME_BIN, "/usr/bin/google-chrome", "/usr/bin/chromium", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].filter(Boolean);
      const bin = bins.find((p) => { try { return fs.existsSync(p); } catch (e) { return false; } });
      if (!bin) { try { fs.unlinkSync(tmp); } catch (e) {} return fail(res, 501, "PDF_UNAVAILABLE", "伺服器未安裝 PDF 引擎，請用 HTML 或 CSV"); }
      try {
        await execFileAsync(bin, ["--headless=new", "--no-sandbox", "--disable-gpu", "--no-pdf-header-footer", `--print-to-pdf=${pdf}`, `file://${tmp}`], { timeout: 25000, maxBuffer: 4 * 1024 * 1024 });
        const buf = fs.readFileSync(pdf);
        res.setHeader("Content-Type", "application/pdf");
        res.setHeader("Content-Disposition", `attachment; filename="invoice-${month}.pdf"`);
        return res.send(buf);
      } finally {
        try { fs.unlinkSync(tmp); } catch (e) {}
        try { fs.unlinkSync(pdf); } catch (e) {}
      }
    }

    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(html);
  } catch (e) {
    console.error("[B2B] invoice:", e.message);
    fail(res, 500, "SERVER_ERROR", "生成發票失敗");
  }
});

// ===== 7. Admin：企業客戶 =====
router.get("/admin/corporate/clients", authenticateToken, requirePermission("finance.view"), (req, res) => {
  const db = getDb();
  b2b.ensureSchema(db);
  const rows = db.prepare("SELECT * FROM corporate_clients ORDER BY created_at DESC LIMIT 200").all();
  res.json({ success: true, clients: rows.map((c) => ({ ...c, allowed_email_domains: b2b.parseDomains(c) })) });
});

router.post("/admin/corporate/clients", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    // 同設定員工角色一樣：只信資料庫 users.role，限平台管理員／super_admin。
    if (!isAdminUser(db, req.user.id)) return fail(res, 403, "ADMIN_REQUIRED", "只限平台管理員");
    const b = req.body || {};
    const name = String(b.company_name || "").trim();
    const domains = Array.isArray(b.allowed_email_domains) ? b.allowed_email_domains : String(b.allowed_email_domains || "").split(",");
    const clean = [...new Set(domains.map((d) => String(d).trim().toLowerCase().replace(/^@/, "")).filter(Boolean))];
    if (name.length < 2) return fail(res, 400, "COMPANY_NAME_REQUIRED", "請填公司名稱");
    if (!clean.length) return fail(res, 400, "DOMAINS_REQUIRED", "請填至少一個工作電郵域名");
    const id = crypto.randomUUID();
    db.prepare(
      `INSERT INTO corporate_clients (id, company_name, business_reg_no, allowed_email_domains, billing_contact_name, billing_email, contract_tier, discount_percent, monthly_quota_units, credit_pool_cents, status)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(id, name, String(b.business_reg_no || ""), JSON.stringify(clean), String(b.billing_contact_name || ""), String(b.billing_email || ""),
      String(b.contract_tier || "gold_discount_10"), Number(b.discount_percent ?? 10), Number(b.monthly_quota_units ?? 4), Math.round(Number(b.credit_pool_cents ?? 0)), String(b.status || "active"));
    audit({ actionType: "corporate.client_created", entityType: "corporate_client", entityId: id, userId: req.user.id, newValues: { name, domains: clean }, description: "建立企業客戶" });
    res.status(201).json({ success: true, id, company_name: name, allowed_email_domains: clean });
  } catch (e) {
    console.error("[B2B] create client:", e.message);
    fail(res, 500, "SERVER_ERROR", "建立企業客戶失敗");
  }
});

router.post("/admin/corporate/clients/:id/topup", authenticateToken, requirePermission("finance.payout.process"), (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    const cents = Math.round(Number(req.body?.amount_cents || 0));
    if (!Number.isInteger(cents) || cents <= 0) return fail(res, 400, "AMOUNT_INVALID", "充值金額必須為正整數 cents");
    const client = db.prepare("SELECT * FROM corporate_clients WHERE id=?").get(req.params.id);
    if (!client) return fail(res, 404, "CORPORATE_NOT_FOUND", "企業不存在");
    db.prepare("UPDATE corporate_clients SET credit_pool_cents=credit_pool_cents+?, updated_at=datetime('now') WHERE id=?").run(cents, client.id);
    audit({ actionType: "corporate.pool_topup", entityType: "corporate_client", entityId: client.id, userId: req.user.id, newValues: { amount_cents: cents, before: client.credit_pool_cents }, description: "企業預付款充值" });
    res.json({ success: true, pool_cents: Number(client.credit_pool_cents || 0) + cents });
  } catch (e) {
    fail(res, 500, "SERVER_ERROR", "充值失敗");
  }
});

router.post("/admin/corporate/clients/:id/employees/:employeeId/role", authenticateToken, (req, res) => {
  try {
    const db = getDb();
    b2b.ensureSchema(db);
    if (!isAdminUser(db, req.user.id)) return fail(res, 403, "ADMIN_REQUIRED", "只限平台管理員");
    const role = String((req.body && req.body.role) || "").trim().toLowerCase();
    if (!b2b.ASSIGNABLE_ROLES.includes(role)) return fail(res, 400, "INVALID_ROLE", "角色必須為 member、hr、admin 或 owner");
    const force = !!(req.body && req.body.force === true);
    const apply = db.transaction(() => {
      const emp = db.prepare("SELECT * FROM corporate_employees WHERE id=? AND corporate_id=?").get(req.params.employeeId, req.params.id);
      if (!emp) return { notFound: true };
      const prev = emp.role || "member";
      if (prev === role) return { already: true, emp };
      const leavingLastHr = emp.status === "verified"
        && b2b.isHrRole(prev)
        && !b2b.isHrRole(role)
        && b2b.countVerifiedHrs(db, emp.corporate_id) <= 1;
      if (leavingLastHr && !force) return { lastHr: true, emp };
      db.prepare("UPDATE corporate_employees SET role=? WHERE id=?").run(role, emp.id);
      return { already: false, emp, prev, forced: !!(leavingLastHr && force) };
    });
    const result = apply();
    if (result.notFound) return fail(res, 404, "EMPLOYEE_NOT_FOUND", "找不到此員工");
    if (result.lastHr) return fail(res, 409, "LAST_HR_CANNOT_BE_DEMOTED", "不可降級企業唯一的已驗證 HR");
    if (result.already) {
      return res.json({ success: true, already: true, employee_id: result.emp.id, corporate_id: result.emp.corporate_id, role });
    }
    const newValues = { role, corporate_id: result.emp.corporate_id };
    if (result.forced) newValues.force = true;
    audit({
      actionType: "corporate.employee_role_changed",
      entityType: "corporate_employee",
      entityId: result.emp.id,
      userId: req.user.id,
      oldValues: { role: result.prev },
      newValues,
      description: "設定企業員工角色",
    });
    res.json({
      success: true,
      already: false,
      employee_id: result.emp.id,
      corporate_id: result.emp.corporate_id,
      role,
      ...(result.forced ? { forced: true } : {}),
    });
  } catch (e) {
    console.error("[B2B] role:", e.message);
    fail(res, 500, "SERVER_ERROR", "設定角色失敗");
  }
});

module.exports = router;

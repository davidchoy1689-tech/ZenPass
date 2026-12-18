/**
 * 共用改期服務（P1-1 方案 B）
 * 比 student / guest 兩條路徑共用，確保 24h、同課程、座位原子轉移規則一致。
 *
 * 回傳 { status, body }，唔會 throw（除咗未預期 DB error 會變 409）。
 */
const DEFAULT_AUDIT = require("./audit").audit;

function dbMs(v) {
  const raw = String(v || "").trim();
  if (!raw) return NaN;
  // DB 無時區字串一律當 UTC（同前端 zpParseTime 一致）
  const iso = /Z|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw.replace(" ", "T") + "Z";
  return new Date(iso).getTime();
}

function rescheduleBooking({
  db,
  bookingId,
  newSessionId,
  userId,
  isAdmin = false,
  actorType = "student",
  ip = null,
  userAgent = null,
  auditFn = DEFAULT_AUDIT,
} = {}) {
  if (!db) db = require("./database").getDb();
  try { require("./class-seats").ensureSeatSchema(db); } catch (e) {}
  const fail = (status, error, code) => ({ status, body: { success: false, error, code } });

  try {
    const cols = db.prepare("PRAGMA table_info(bookings)").all().map((c) => c.name);
    if (!cols.includes("rescheduled_at")) db.exec("ALTER TABLE bookings ADD COLUMN rescheduled_at TEXT");

    const bookingIdStr = String(bookingId || "").trim();
    const targetId = String(newSessionId || "").trim();
    if (!bookingIdStr) return fail(400, "缺少預約編號", "BOOKING_REQUIRED");
    if (!targetId) return fail(400, "請選擇新時段", "TARGET_REQUIRED");

    const b = db
      .prepare(
        `SELECT b.id, b.user_id, b.class_id, b.schedule_id, b.status,
                COALESCE(b.group_size,1) AS group_size, s.start_time AS old_start
           FROM bookings b JOIN class_schedules s ON s.id = b.schedule_id
          WHERE b.id = ?`,
      )
      .get(bookingIdStr);
    if (!b) return fail(404, "找不到預約", "BOOKING_NOT_FOUND");
    if (!isAdmin && String(b.user_id) !== String(userId)) return fail(403, "只可改自己嘅預約", "FORBIDDEN");
    if (b.status !== "confirmed") return fail(400, "只有確認中嘅預約可以改期", "NOT_CONFIRMED");
    if (String(b.schedule_id) === targetId) return fail(400, "已係同一時段", "SAME_SCHEDULE");

    const oldStart = dbMs(b.old_start);
    if (!Number.isFinite(oldStart) || oldStart - Date.now() < 24 * 3600e3) {
      return fail(400, "開課前 24 小時內不可自主改期，請聯絡客服", "RESCHEDULE_WINDOW_CLOSED");
    }

    const target = db
      .prepare(
        `SELECT id, class_id, start_time, status, max_participants, enrolled_count
           FROM class_schedules WHERE id = ?`,
      )
      .get(targetId);
    if (!target) return fail(404, "找不到新時段", "TARGET_NOT_FOUND");
    if (String(target.class_id) !== String(b.class_id)) {
      return fail(400, "只可改同一課程嘅時段", "TARGET_CLASS_MISMATCH");
    }
    if (String(target.status || "available") === "cancelled") {
      return fail(400, "該時段已取消", "TARGET_CANCELLED");
    }
    if (String(target.status || "available") === "full") {
      return fail(409, "該時段已滿或剩餘名額不足", "TARGET_FULL");
    }
    const newStart = dbMs(target.start_time);
    if (!Number.isFinite(newStart) || newStart <= Date.now()) {
      return fail(400, "不可改到已開始或過去嘅時段", "TARGET_STARTED");
    }

    const seats = Math.max(1, Number(b.group_size) || 1);
    if (Number(target.enrolled_count || 0) + seats > Number(target.max_participants || 0)) {
      return fail(409, "該時段已滿或剩餘名額不足", "TARGET_FULL");
    }

    const dup = db
      .prepare(
        "SELECT id FROM bookings WHERE user_id = ? AND schedule_id = ? AND status IN ('confirmed','pending_payment') AND id <> ? LIMIT 1",
      )
      .get(b.user_id, targetId, bookingIdStr);
    if (dup) return fail(409, "你已經預約咗目標時段", "DUPLICATE_TARGET");

    let moved = false;
    const tx = db.transaction(() => {
      const dec = db
        .prepare("UPDATE class_schedules SET enrolled_count = MAX(0, COALESCE(enrolled_count,0) - ?) WHERE id = ?")
        .run(seats, b.schedule_id);
      if (!dec.changes) throw new Error("舊班次更新失敗");
      const inc = db
        .prepare(
          "UPDATE class_schedules SET enrolled_count = COALESCE(enrolled_count,0) + ? WHERE id = ? AND COALESCE(enrolled_count,0) + ? <= COALESCE(max_participants,0) - COALESCE(own_reserved,0)",
        )
        .run(seats, targetId, seats);
      if (!inc.changes) throw new Error("新班次已滿");
      const upd = db
        .prepare("UPDATE bookings SET schedule_id = ?, rescheduled_at = datetime('now') WHERE id = ? AND schedule_id = ? AND status = 'confirmed'")
        .run(targetId, bookingIdStr, b.schedule_id);
      if (!upd.changes) throw new Error("預約更新失敗");
      moved = true;
    });
    tx.immediate();

    try {
      auditFn({
        actionType: "booking.rescheduled",
        entityType: "booking",
        entityId: bookingIdStr,
        userId: userId || b.user_id,
        oldValues: { schedule_id: b.schedule_id, start_time: b.old_start, group_size: seats },
        newValues: { schedule_id: targetId, start_time: target.start_time, group_size: seats, actor: actorType },
        description: actorType === "guest" ? "訪客自助改期" : "學員自助改期",
        ipAddress: ip,
        userAgent,
      });
    } catch (e) {
      console.error("[RESCHEDULE AUDIT]", e.message);
    }

    return {
      status: 200,
      body: {
        success: true,
        booking_id: bookingIdStr,
        new_session_id: targetId,
        schedule_id: targetId,
        start_time: target.start_time,
        group_size: seats,
      },
    };
  } catch (e) {
    console.error("[RESCHEDULE SERVICE]", e.message);
    return fail(409, e.message || "改期失敗", "RESCHEDULE_FAILED");
  }
}

module.exports = { rescheduleBooking, dbMs };

/**
 * booking-mode.js — 單一來源：一堂「可唔可以即時付款」定係「只可以留名」
 *
 * 2026-12-14 David 要求：
 *   真班（已開班／已成團）→ 預約直接去付款頁
 *   待開班（未成團／未開放／示範）→ 留名等開班
 *
 * 之前卡片、預約頁、詳情頁各自判斷，造成「卡寫待成團、撳入去付款」嘅矛盾。
 * 由呢個 function 統一判斷，API 回傳 booking_mode，前端只跟住做。
 *
 * 回傳：'pay' | 'wait'
 *   wait_reason：'demo' | 'closed' | 'not_forming' | null
 */
function bookingsOfSchedules(schedules) {
  return (schedules || []).reduce((a, s) => a + Number((s && s.enrolled_count) || 0), 0);
}

function bookingMode(cls, schedules, opts) {
  opts = opts || {};
  const c = cls || {};
  const min = Math.max(1, Number(c.min_participants) || 1);
  const enrolled = c.enrolled_count != null ? Number(c.enrolled_count) : bookingsOfSchedules(schedules);
  const closed = Number(c.booking_open || 0) === 0;
  const demo = Number(c.is_demo) === 1 || /^demo-/.test(String(c.id || ""));
  const expired = Number(c.is_expired) === 1 || c.is_expired === true;
  const hasFuture = opts.hasFutureSessions !== false;

  if (demo) return { mode: "wait", reason: "demo", enrolled, min };
  if (expired || !hasFuture) return { mode: "wait", reason: "closed", enrolled, min };
  if (closed) return { mode: "wait", reason: "closed", enrolled, min };
  if (min > 1 && enrolled < min) return { mode: "wait", reason: "not_forming", enrolled, min };
  return { mode: "pay", reason: null, enrolled, min };
}

module.exports = { bookingMode };

import { test, expect } from "../fixtures/auth.fixture";
import { ENV } from "../helpers/test-data";

/**
 * 教練旅程
 *  - 用種子學生（e2e-student-1）先預約「e2e-schedule-2」（避免同學生 journey 爭班）
 *  - 教練（e2e-coach-1）登入 → coach-dashboard.html → 學員名單 → 簽到
 *  - 防重複：再簽一次 = already_checked_in
 *  - 數位存證：發證書 → verify 端點 200 + verify_hash
 */
const SCHEDULE = { id: "e2e-schedule-2" };

test.describe("Coach journey", () => {
  test("view roster → check in student → duplicate blocked → certificate proof", async ({
    studentPage,
    coachPage,
  }) => {
    // 1. 學生用 Pass/Credits 預約指定時段（page 內 api.js 帶 token + CSRF + idempotency）
    const booked = await studentPage.evaluate(async (scheduleId) => {
      // @ts-expect-error window.api
      const r = await window.api.post(
        "/bookings/batch",
        { items: [{ scheduleId, classId: "e2e-class-1", paymentType: "credits", penaltyConsent: true }] },
        { idempotencyKey: "e2e-coach-" + scheduleId + "-" + Date.now() },
      );
      return { ok: r.ok, status: r.status, data: r.data };
    }, SCHEDULE.id);
    expect(booked.ok).toBe(true);
    const created = (booked.data?.results || []).find(
      (x: { status: number }) => x.status === 201,
    );
    expect(created?.body?.booking_id).toBeTruthy();
    const bookingId: string = created.body.booking_id;
    const bookingRef: string | undefined = created.body.booking_reference;

    // 2. 教練：儀錶板 → 學員名單
    await coachPage.goto(`${ENV.baseUrl}/coach-dashboard.html`, { waitUntil: "domcontentloaded" });
    // 預設係月曆檢視；要撳「列表」才見到各班嘅「學員名單」按鈕
    await coachPage.locator('#viewSeg button[data-v="list"]').click();
    const rosterBtn = coachPage.locator(`[data-testid="coach-roster-btn-${SCHEDULE.id}"]`);
    await expect(rosterBtn).toBeVisible({ timeout: 20_000 });
    await rosterBtn.click();

    // 3. 點名簽到
    const attendBtn = coachPage.locator('[data-testid="attend-btn"]').first();
    await expect(attendBtn).toBeVisible({ timeout: 15_000 });
    const attendResp = coachPage.waitForResponse(
      (r) => /\/api\/bookings\/[^/]+\/attend$/.test(new URL(r.url()).pathname),
    );
    await attendBtn.click();
    expect((await attendResp).ok()).toBe(true);

    // 4. 狀態更新為已簽到（名單 reload 後）
    await expect(coachPage.locator('[data-testid="attendance-status"]').first()).toBeVisible({
      timeout: 15_000,
    });

    // 5. 防重複簽到：再打一次 = already_checked_in
    const dup = await coachPage.evaluate(async (ref) => {
      // @ts-expect-error window.api
      const r = await window.api.post("/bookings/checkin", { booking_reference: ref });
      return { ok: r.ok, status: r.status, already: r.data?.already_checked_in };
    }, bookingRef);
    expect(dup.ok).toBe(true);
    expect(dup.already).toBe(true);

    // 6. 數位存證：教練發證書 → 公開 verify 端點查到 verify_hash
    const cert = await coachPage.evaluate(async (bid) => {
      // @ts-expect-error window.api
      const r = await window.api.post(`/certificates/${bid}/issue`, {});
      return { ok: r.ok, status: r.status, code: r.data?.certificate?.code, hash: r.data?.certificate?.verify_hash };
    }, bookingId);
    expect(cert.ok).toBe(true);
    expect(cert.code).toBeTruthy();
    expect(String(cert.hash || "")).toHaveLength(64);

    const verify = await coachPage.request.get(
      `${ENV.baseUrl}/api/certificates/verify/${encodeURIComponent(cert.code)}`,
    );
    expect(verify.status()).toBe(200);
    const verifyBody = (await verify.json()) as {
      valid?: boolean;
      certificate?: { verify_hash?: string; student_name?: string };
    };
    expect(verifyBody.valid).toBe(true);
    expect(verifyBody.certificate?.verify_hash).toHaveLength(64);

    // 7. reload 後狀態持久化
    await coachPage.reload({ waitUntil: "domcontentloaded" });
    await coachPage.locator('#viewSeg button[data-v="list"]').click();
    await coachPage.locator(`[data-testid="coach-roster-btn-${SCHEDULE.id}"]`).click();
    await expect(coachPage.locator('[data-testid="attendance-status"]').first()).toBeVisible({
      timeout: 15_000,
    });
  });
});

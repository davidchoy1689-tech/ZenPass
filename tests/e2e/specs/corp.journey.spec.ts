import { test, expect } from "../fixtures/auth.fixture";
import { ENV, createDisposableEmail, createRunId, createTestPhone } from "../helpers/test-data";

/**
 * 企業福利旅程（fixture：corporate_clients e2e-corp-1，domain e2ecorp.test）
 *
 *  1. 新用戶註冊 → corporate.html 工作電郵 6 位 OTP 開通 → 見到企業會員卡＋剩餘配額
 *  2. 用企業預付款池預約 → 成功扣池
 *  3. 不可轉贈：指定別人做 attendee → 403 CORPORATE_SEAT_TRANSFER_FORBIDDEN
 *  4. HR 登入 corporate-dashboard.html → 預約紀錄／員工表見到
 */
const CORP = {
  domain: "e2ecorp.test",
  hrEmail: "e2e-hr@e2ecorp.test",
  scheduleId: ENV.fixture.scheduleId,
};

test.describe("Corporate journey", () => {
  test("verify 6-digit work-email OTP → book from corporate pool → non-transferable", async ({
    page,
  }) => {
    const runId = createRunId("corp");
    const workEmail = createDisposableEmail(runId).replace("@zenpass.test", `@${CORP.domain}`);

    // 1. 註冊新帳戶（企業員工本人）
    await page.goto(`${ENV.baseUrl}/register.html`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("register-name").fill(`E2E 員工 ${runId.slice(-4)}`);
    await page.getByTestId("register-email").fill(workEmail);
    await page.getByTestId("register-phone").fill(createTestPhone());
    await page.getByTestId("register-password").fill(ENV.seedPassword);
    await page.getByTestId("register-password2").fill(ENV.seedPassword);
    await page.getByTestId("register-submit").click();
    await page.waitForFunction(() => !!localStorage.getItem("zenpass_token"), undefined, {
      timeout: 15_000,
    });
    // 註冊成功會自動跳去 my.html；等佢穩定再導航，避免 race
    await page.waitForURL(/my\.html/, { timeout: 15_000 }).catch(() => {});

    // 2. 企業驗證頁：寄 OTP（測試 server 回傳 dev_code）
    await page.goto(`${ENV.baseUrl}/corporate.html`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("corp-email-input").fill(workEmail);
    const otpResp = page.waitForResponse(
      (r) => r.url().includes("/api/b2b/employee/verify") && !r.url().includes("confirm"),
    );
    await page.getByTestId("corp-send-otp").click();
    const otpRes = await otpResp;
    expect(otpRes.status()).toBe(200);
    const otpBody = (await otpRes.json()) as { dev_code?: string };
    expect(otpBody.dev_code).toMatch(/^\d{6}$/);

    await page.getByTestId("corp-otp-input").fill(otpBody.dev_code!);
    await page.getByTestId("corp-confirm-otp").click();

    // 3. 企業會員卡＋配額
    await expect(page.getByTestId("corp-member-card")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("corp-quota-left")).toHaveText("4");

    // 4. 用企業池預約（去有 api.js 的頁面，帶 CSRF＋token）
    await page.goto(`${ENV.baseUrl}/explore.html`, { waitUntil: "domcontentloaded" });
    const bookResult = await page.evaluate(async (scheduleId) => {
      // @ts-expect-error window.api 由 assets/api.js 提供
      const r = await window.api.post("/bookings/book-with-corporate-pass", {
        schedule_id: scheduleId,
      });
      return { ok: r.ok, status: r.status, data: r.data };
    }, CORP.scheduleId);
    expect(bookResult.ok).toBe(true);
    expect(bookResult.data?.charged_cents).toBeGreaterThan(0);
    expect(bookResult.data?.quota?.remaining).toBe(3);

    // 5. 不可轉贈：指定他人做 attendee 必被拒
    const transfer = await page.evaluate(async (scheduleId) => {
      // @ts-expect-error window.api
      const r = await window.api.post("/bookings/book-with-corporate-pass", {
        schedule_id: scheduleId,
        attendee_user_id: "e2e-student-1",
      });
      return { ok: r.ok, status: r.status, code: r.data?.code };
    }, CORP.scheduleId);
    expect(transfer.ok).toBe(false);
    expect(transfer.status).toBe(403);
    expect(transfer.code).toBe("CORPORATE_SEAT_TRANSFER_FORBIDDEN");

    // 6. 我的預約見到呢張單（已確認）
    await page.goto(`${ENV.baseUrl}/my-bookings.html`, { waitUntil: "domcontentloaded" });
    await expect(page.getByTestId("booking-item").first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("booking-item").first()).toContainText(/E2E 測試課程/);
  });

  test("HR dashboard shows corporate bookings & employee usage", async ({ browser }) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(`${ENV.baseUrl}/login.html`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("login-email").fill(CORP.hrEmail);
    await page.getByTestId("login-password").fill(ENV.seedPassword);
    await page.getByTestId("login-submit").click();
    await page.waitForFunction(() => !!localStorage.getItem("zenpass_token"), undefined, {
      timeout: 15_000,
    });

    await page.goto(`${ENV.baseUrl}/corporate-dashboard.html`, { waitUntil: "domcontentloaded" });
    // 看板係分頁式（.nav a[data-page]），要先撳入去
    await page.locator('.nav a[data-page="employees"]').click();
    await expect(page.getByTestId("hr-employees-table")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId("hr-employees-table")).toContainText(/e2e-hr@e2ecorp\.test/);

    await page.locator('.nav a[data-page="bookings"]').click();
    await expect(page.getByTestId("hr-bookings-table")).toBeVisible({ timeout: 15_000 });
    await context.close();
  });
});

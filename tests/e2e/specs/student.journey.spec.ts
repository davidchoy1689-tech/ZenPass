import { test, expect } from "../fixtures/auth.fixture";
import { ENV, createDisposableEmail, createRunId, createTestPhone } from "../helpers/test-data";

/**
 * 學生旅程（隔離 DB：schema 快照 + fixture，見 backend/scripts/e2e-seed.js）
 *
 *  1. 新用戶註冊 → 自動登入
 *  2. 揀 E2E 測試班 → 套用 WELCOME50（半價）→ 下單（FPS 渠道：booking 建立為 pending_payment）
 *  3. 已有 Credits 的種子學生 → 用 Credits 下單 → confirmed
 *  4. my-bookings 見到預約、狀態正確、持久化（reload 後仍在）
 */
test.describe("Student journey", () => {
  test("register → apply WELCOME50 → create booking (pending payment)", async ({ page }) => {
    const runId = createRunId("student");
    const email = createDisposableEmail(runId);

    // 1. 註冊
    await page.goto(`${ENV.baseUrl}/register.html`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("register-name").fill(`E2E 學生 ${runId.slice(-4)}`);
    await page.getByTestId("register-email").fill(email);
    await page.getByTestId("register-phone").fill(createTestPhone());
    await page.getByTestId("register-password").fill(ENV.seedPassword);
    await page.getByTestId("register-password2").fill(ENV.seedPassword);
    await page.getByTestId("register-submit").click();

    await page.waitForFunction(() => !!localStorage.getItem("zenpass_token"), undefined, {
      timeout: 15_000,
    });
    // 註冊成功會自動跳去 my.html；等佢穩定再導航，避免 race
    await page.waitForURL(/my\.html/, { timeout: 15_000 }).catch(() => {});

    // 2. 去 booking 頁（帶 sid 預選時段）
    await page.goto(
      `${ENV.baseUrl}/booking.html?id=${ENV.fixture.classId}&sid=${ENV.fixture.scheduleId}`,
      { waitUntil: "domcontentloaded" },
    );
    // 帶 sid 進入時 booking.html 會自動預選該時段並直接跳去 step2（確認頁）
    await expect(page.locator("#summary")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#summary")).toContainText("E2E 測試課程");

    // 3. 套用 WELCOME50（fixture：50% off）
    await page.getByTestId("promo-code-input").fill(ENV.fixture.promoCode);
    await page.getByTestId("promo-apply").click();
    await expect(page.getByTestId("discount-summary")).toContainText(/WELCOME50|50%|減|off/i, {
      timeout: 10_000,
    });

    // 4. 選 FPS／PayMe（人手核實渠道）→ 確認付款 → 建立 pending_payment booking
    await page.locator('input[name="pm"][value="single"]').check();
    if (!(await page.locator("#waiverAgree").isChecked())) {
      await page.locator("#waiverAgree").check();
    }
    await page.getByTestId("to-step3").click();
    await expect(page.getByTestId("pay-summary")).toBeVisible();
    await expect(page.getByTestId("pay-summary")).toContainText(/70|WELCOME50|優惠/);

    const batchResp = page.waitForResponse(
      (res) => res.url().includes("/api/bookings/batch") && res.request().method() === "POST",
    );
    await page.getByTestId("pay-now").click();
    const res = await batchResp;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      success?: boolean;
      created?: number;
      results?: Array<{ status: number; body?: { booking_id?: string; amount?: number } }>;
    };
    expect(body.success).toBe(true);
    expect(body.created).toBe(1);

    // 折扣真正落到金額（HK$140 → HK$70）
    const created = (body.results || []).find((r) => r.status === 201);
    expect(created?.body?.amount).toBe(70);
    expect(created?.body?.booking_id).toBeTruthy();

    // 5. my-bookings 見到這張單（狀態：待付款／待核實，唔係已確認）
    const bookingId = created!.body!.booking_id!;
    await page.goto(`${ENV.baseUrl}/my-bookings.html`, { waitUntil: "domcontentloaded" });
    const card = page.locator(`[data-testid="booking-item"][data-booking-id="${bookingId}"]`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card.getByTestId("booking-status")).not.toBeEmpty();

    // reload 後仍在（持久化）
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(
      page.locator(`[data-testid="booking-item"][data-booking-id="${bookingId}"]`),
    ).toBeVisible({ timeout: 15_000 });
  });

  test("seeded student pays with Credits → confirmed booking", async ({ studentPage }) => {
    const page = studentPage;
    await page.goto(
      `${ENV.baseUrl}/booking.html?id=${ENV.fixture.classId}&sid=${ENV.fixture.scheduleId}`,
      { waitUntil: "domcontentloaded" },
    );

    // 帶 sid 進入時 booking.html 會自動預選該時段並直接跳去 step2（確認頁）
    await expect(page.locator("#summary")).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#summary")).toContainText("E2E 測試課程");

    // Credits 付款（預設選中）
    await page.locator('input[name="pm"][value="credits"]').check();
    if (!(await page.locator("#waiverAgree").isChecked())) {
      await page.locator("#waiverAgree").check();
    }
    await page.getByTestId("to-step3").click();
    await expect(page.getByTestId("pay-summary")).toContainText(/14\s*credits/i);

    const batchResp = page.waitForResponse(
      (res) => res.url().includes("/api/bookings/batch") && res.request().method() === "POST",
    );
    await page.getByTestId("pay-now").click();
    const res = await batchResp;
    expect(res.status()).toBe(200);
    const body = (await res.json()) as {
      success?: boolean;
      created?: number;
      results?: Array<{ status: number; body?: { booking_id?: string } }>;
    };
    expect(body.success).toBe(true);
    expect(body.created).toBe(1);

    // 成功頁（Credits 唔應該顯示 HK$）
    const done = page.getByTestId("done-summary");
    await expect(done).toBeVisible({ timeout: 15_000 });
    await expect(page.locator("#doneSummary")).not.toContainText("HK$140");

    // my-bookings：確認狀態 + 入場 QR 按鈕存在
    const bookingId = (body.results || []).find((r) => r.status === 201)!.body!.booking_id!;
    await page.goto(`${ENV.baseUrl}/my-bookings.html`, { waitUntil: "domcontentloaded" });
    const card = page.locator(`[data-testid="booking-item"][data-booking-id="${bookingId}"]`);
    await expect(card).toBeVisible({ timeout: 15_000 });
    await expect(card).toContainText(/已確認|已預約|confirmed/i);
    await expect(card.getByRole("button", { name: /入場 QR/ })).toBeVisible();
  });
});

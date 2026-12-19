import { test as base, expect, type Page, type BrowserContext } from "@playwright/test";
import { ENV } from "../helpers/test-data";

type RoleCredentials = { email: string; password: string };

type RoleFixtures = {
  studentPage: Page;
  coachPage: Page;
};

/** 每個角色用獨立 context（cookie / localStorage 完全隔離） */
async function loginAs(context: BrowserContext, creds: RoleCredentials): Promise<Page> {
  if (!creds.email || !creds.password) throw new Error("Missing E2E credentials");
  const page = await context.newPage();
  await page.goto(`${ENV.baseUrl}/login.html`, { waitUntil: "domcontentloaded" });
  await page.getByTestId("login-email").fill(creds.email);
  await page.getByTestId("login-password").fill(creds.password);
  await page.getByTestId("login-submit").click();
  // 登入成功：api.js 會寫 zenpass_token，頁面跳去角色首頁
  await page.waitForFunction(
    () => !!localStorage.getItem("zenpass_token"),
    undefined,
    { timeout: 15_000 },
  );
  // 登入成功後 api.js 會自動跳去角色首頁；等跳轉完成，避免之後 goto 被中斷
  await page.waitForURL((u) => !u.pathname.includes("login"), { timeout: 10_000 }).catch(() => {});
  await page.waitForLoadState("domcontentloaded");
  return page;
}

export const test = base.extend<RoleFixtures>({
  studentPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await loginAs(context, ENV.student);
    await use(page);
    await context.close();
  },
  coachPage: async ({ browser }, use) => {
    const context = await browser.newContext();
    const page = await loginAs(context, ENV.coach);
    await use(page);
    await context.close();
  },
});

export { expect };
export { ENV };

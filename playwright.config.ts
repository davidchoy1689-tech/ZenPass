import { defineConfig, devices } from '@playwright/test';

/**
 * ZenPass Playwright 設定
 *
 * E2E 一律用「隔離 server」：scripts/e2e-server.sh
 *   → DB 用 /tmp/zp-e2e/e2e.db（schema 快照 + fixture），Port 3199，SMTP 關閉
 *   → 唔會碰 backend/data/zenpass.db（真實金錢表）
 *
 * 指令：
 *   npx playwright test --project=student     # 學生旅程
 *   npx playwright test                       # 全部
 *   E2E_PORT=3199 BASE_URL=http://127.0.0.1:3199 npx playwright test
 */
const PORT = process.env.E2E_PORT ?? '3199';
const BASE_URL = process.env.BASE_URL ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './tests/e2e',
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 1 : undefined,
  reporter: 'html',
  use: {
    baseURL: BASE_URL,
    trace: 'on-first-retry',
  },
  projects: [
    {
      name: 'frontend-audit',
      testMatch: /frontend-audit\.spec\.js/,
      // 原有審計 spec 係對住本機 3001（真實 DB）；保持原行為，唔受隔離 server 影響
      use: {
        ...devices['Desktop Chrome'],
        baseURL: process.env.AUDIT_BASE_URL ?? 'http://localhost:3001',
      },
    },
    {
      name: 'student',
      testMatch: /student\.journey\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'corp',
      testMatch: /corp\.journey\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    {
      name: 'coach',
      testMatch: /coach\.journey\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: 'bash scripts/e2e-server.sh --reset',
    url: `${BASE_URL}/api/health`,
    reuseExistingServer: !process.env.CI,
    timeout: 30_000,
    env: {
      E2E_PORT: PORT,
    },
  },
});

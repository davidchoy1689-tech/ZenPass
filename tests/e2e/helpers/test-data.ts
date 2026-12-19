import crypto from "node:crypto";

/**
 * E2E 測試資料 helper
 *
 * 全部帳號都用 `@zenpass.test`（launch-mode allow_domains 已包含，唔會寄真 email）
 * 同 `e2e-` 前綴，唔會撞到真實用戶／真實班。
 */
export const ENV = {
  baseUrl: process.env.BASE_URL ?? "http://127.0.0.1:3199",
  /** 隔離 DB seed 出嚟嘅固定帳號（見 backend/scripts/e2e-seed.js） */
  seedPassword: process.env.E2E_SEED_PASSWORD ?? "E2ePassw0rd!2026",
  student: {
    email: process.env.E2E_STUDENT_EMAIL ?? "e2e-student@zenpass.test",
    password: process.env.E2E_STUDENT_PASSWORD ?? "E2ePassw0rd!2026",
  },
  coach: {
    email: process.env.E2E_COACH_EMAIL ?? "e2e-coach@zenpass.test",
    password: process.env.E2E_COACH_PASSWORD ?? "E2ePassw0rd!2026",
  },
  fixture: {
    classId: "e2e-class-1",
    scheduleId: "e2e-schedule-1",
    promoCode: "WELCOME50",
    classPriceHkd: 140,
    classCredits: 14,
  },
};

export function createRunId(role: "student" | "corp" | "coach"): string {
  const suffix = crypto.randomBytes(3).toString("hex");
  return `e2e-${role}-${Date.now()}-${suffix}`;
}

/** 只可寄去 @zenpass.test（launch-mode 白名單），唔會真寄出 */
export function createDisposableEmail(runId: string): string {
  return `${runId}@zenpass.test`;
}

/** 每次跑用新手機號，避開 PHONE_EXISTS */
export function createTestPhone(): string {
  const n = Number.parseInt(crypto.randomBytes(3).toString("hex"), 16) % 10_000_000;
  return `5${String(n).padStart(7, "0")}`;
}

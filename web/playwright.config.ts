import { defineConfig, devices } from "@playwright/test";

/**
 * Browser evidence harness.
 *
 * - Runs against a local Next production server. No Vercel, Neon or Resend
 *   credential is required; the values below are local placeholders.
 * - Set PLAYWRIGHT_BASE_URL to point at an already-running server instead; in
 *   that case PLAYWRIGHT_SKIP_WEB_SERVER=1 stops Playwright from starting one.
 * - Tests live in tests/e2e and are named *.e2e.ts so Vitest never collects
 *   them (`pnpm test` remains the unit-test command).
 * - The webServer inherits process.env, so DATABASE_URL and
 *   AUTH_DATABASE_URL from web/scripts/test-db.sh or CI reach the app.
 */
const port = Number(process.env.PLAYWRIGHT_PORT ?? 3100);
const baseURL = (process.env.PLAYWRIGHT_BASE_URL ?? `http://127.0.0.1:${port}`).replace(
  /\/+$/,
  "",
);

const serverDefaults: Record<string, string> = {
  APP_ORIGIN: baseURL,
  CONTENT_ORIGIN: `http://content.localhost:${port}`,
  AUTH_URL: baseURL,
  AUTH_TRUST_HOST: "true",
  // Local placeholder only. CI and local runs provide real scratch values.
  PLAYWRIGHT_TEST: "1",
  AUTH_SECRET: "e2e-only-not-a-secret-32-bytes-long",
  AUTH_RESEND_KEY: "e2e-only",
  EMAIL_FROM: "e2e@brief-portal.test",
  INSTANCE_SETUP_TOKEN: "e2e-only-setup-token",
  STORAGE_DRIVER: "local",
  STORAGE_LOCAL_ROOT: "./.data/e2e-content",
  DATABASE_URL: "postgres://app_runtime:app@127.0.0.1:5432/brief_portal",
  AUTH_DATABASE_URL: "postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal",
};

const missingServerEnv = Object.fromEntries(
  Object.entries(serverDefaults).filter(([key]) => !process.env[key]),
);

/** Playwright's webServer env must include the scratch DB DSNs exported by
 * test-db.sh; otherwise the server silently falls back to 127.0.0.1:5432. */
const serverEnv = Object.fromEntries(
  Object.entries({ ...process.env, ...missingServerEnv }).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string",
  ),
);

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: /.*\.e2e\.ts/,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 2 : 0,
  workers: process.env.CI ? 2 : undefined,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  outputDir: "test-results",
  reporter: [
    ["list"],
    ["html", { outputFolder: "playwright-report", open: "never" }],
  ],
  use: {
    baseURL,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "retain-on-failure",
  },
  projects: [
    { name: "chromium", use: { ...devices["Desktop Chrome"] } },
    { name: "webkit", use: { ...devices["Desktop Safari"] } },
    { name: "firefox", use: { ...devices["Desktop Firefox"] } },
  ],
  webServer:
    process.env.PLAYWRIGHT_SKIP_WEB_SERVER === "1"
      ? undefined
      : {
          command: `pnpm build && pnpm start -p ${port} -H 0.0.0.0`,
          url: `${baseURL}/login`,
          reuseExistingServer: !process.env.CI,
          timeout: 180_000,
          env: serverEnv,
        },
});

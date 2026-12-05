/**
 * App pool connection-string precedence (issue #18).
 *
 * A platform integration can rewrite DATABASE_URL (Neon on Vercel
 * Marketplace). APP_DATABASE_URL wins when set; DATABASE_URL remains the
 * fallback. Building a pg Pool opens no connection, so these tests prove
 * the resolution without a database.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const APP_URL = "postgres://app_precedence:***@127.0.0.1:5432/appdb";
const DB_URL = "postgres://integration_owner:***@127.0.0.1:5432/intdb";

const ENV_KEYS = ["APP_DATABASE_URL", "DATABASE_URL"] as const;
const saved: Record<(typeof ENV_KEYS)[number], string | undefined> = {
  APP_DATABASE_URL: undefined,
  DATABASE_URL: undefined,
};

beforeEach(() => {
  // Fresh module per test: the pool and the role-check flag are module state.
  vi.resetModules();
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe("appConnectionString", () => {
  it("prefers APP_DATABASE_URL when both variables are set", async () => {
    process.env.APP_DATABASE_URL = APP_URL;
    process.env.DATABASE_URL = DB_URL;
    const { appConnectionString } = await import("../lib/db");
    expect(appConnectionString()).toBe(APP_URL);
  });

  it("falls back to DATABASE_URL when APP_DATABASE_URL is unset", async () => {
    process.env.DATABASE_URL = DB_URL;
    const { appConnectionString } = await import("../lib/db");
    expect(appConnectionString()).toBe(DB_URL);
  });

  it("throws naming both variables when neither is set", async () => {
    const { appConnectionString } = await import("../lib/db");
    expect(() => appConnectionString()).toThrowError(
      "APP_DATABASE_URL or DATABASE_URL is not set",
    );
  });
});

describe("getAppPool", () => {
  it("builds the app pool from APP_DATABASE_URL without connecting", async () => {
    process.env.APP_DATABASE_URL = APP_URL;
    process.env.DATABASE_URL = DB_URL;
    const { getAppPool } = await import("../lib/db");
    const pool = getAppPool();
    expect(pool.options.connectionString).toBe(APP_URL);
  });

  it("builds the app pool from DATABASE_URL when APP_DATABASE_URL is unset", async () => {
    process.env.DATABASE_URL = DB_URL;
    const { getAppPool } = await import("../lib/db");
    const pool = getAppPool();
    expect(pool.options.connectionString).toBe(DB_URL);
  });
});
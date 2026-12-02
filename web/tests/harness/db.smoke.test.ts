import { afterAll, describe, expect, it } from "vitest";
import { createPool, withRequestRole } from "./db";

/**
 * The database gate. Point DATABASE_URL at a database that has had
 * db/bootstrap.sql and db/migrations/*.sql applied (web/scripts/test-db.sh, or
 * the Postgres service in CI) before running `pnpm test:db`.
 */
const pool = createPool("app");
const userId = "00000000-0000-4000-8000-000000000001";

afterAll(async () => {
  await pool.end();
});

describe("database harness", () => {
  it("connects as app_runtime and switches request roles inside a transaction", async () => {
    const runtime = await pool.query<{
      current_user: string;
      has_items: boolean;
      has_settings: boolean;
    }>(`
      select current_user::text as current_user,
             to_regclass('public.items') is not null as has_items,
             to_regclass('public.instance_settings') is not null as has_settings
    `);

    expect(runtime.rows[0]?.current_user).toBe("app_runtime");
    expect(runtime.rows[0]?.has_items).toBe(true);
    expect(runtime.rows[0]?.has_settings).toBe(true);

    const anonymous = await withRequestRole(pool, { role: "anon" }, async (client) => {
      const result = await client.query<{ current_user: string; uid: string | null }>(`
        select current_user::text as current_user, public.app_uid()::text as uid
      `);
      return result.rows[0];
    });

    expect(anonymous?.current_user).toBe("anon");
    expect(anonymous?.uid).toBeNull();

    const authenticated = await withRequestRole(
      pool,
      { role: "authenticated", userId },
      async (client) => {
        const result = await client.query<{ current_user: string; uid: string | null }>(`
          select current_user::text as current_user, public.app_uid()::text as uid
        `);
        return result.rows[0];
      },
    );

    expect(authenticated?.current_user).toBe("authenticated");
    expect(authenticated?.uid).toBe(userId);
  }, 30_000);
});

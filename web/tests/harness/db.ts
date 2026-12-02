/**
 * Database evidence harness.
 *
 * The application connects as `app_runtime` (LOGIN NOINHERIT) and becomes
 * `anon` or `authenticated` with `SET LOCAL ROLE` inside one transaction, after
 * setting the `app.user_id` / `app.agent_key_id` GUCs (see web/lib/db.ts).
 * These helpers reproduce that contract so tests exercise the same RLS surface
 * as a request instead of connecting as a superuser or the table owner.
 *
 * Connection strings come from DATABASE_URL, AUTH_DATABASE_URL and
 * MIGRATE_DATABASE_URL. The fallbacks are the local-scratch values created by
 * db/bootstrap.sql, which web/scripts/test-db.sh applies. Nothing here reads or
 * needs production credentials.
 */
import { Pool, type PoolClient } from "pg";

export type DatabaseKind = "app" | "auth" | "migrate";
export type RequestRole = "anon" | "authenticated";

export type RequestIdentity = {
  role: RequestRole;
  /** Set for an authenticated browser session. */
  userId?: string | null;
  /** Set for an agent-key request; mutually exclusive with a user in practice. */
  agentKeyId?: string | null;
};

const ENV_NAME: Record<DatabaseKind, string> = {
  app: "DATABASE_URL",
  auth: "AUTH_DATABASE_URL",
  migrate: "MIGRATE_DATABASE_URL",
};

const LOCAL_URL: Record<DatabaseKind, string> = {
  app: "postgres://app_runtime:app@127.0.0.1:5432/brief_portal",
  auth: "postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal",
  migrate: "postgres://migrator:migrate@127.0.0.1:5432/brief_portal",
};

/**
 * The DSN for a harness role. `auth` falls back to `DATABASE_URL` exactly like
 * web/lib/db.ts does, so a single-role local database still works.
 */
export function databaseUrl(kind: DatabaseKind = "app"): string {
  const configured = process.env[ENV_NAME[kind]]?.trim();
  if (configured) return configured;
  if (kind === "auth") {
    const fallback = process.env.DATABASE_URL?.trim();
    if (fallback) return fallback;
  }
  return LOCAL_URL[kind];
}

/**
 * A pool with a small connection budget. Call `end()` when the test file is
 * done; `allowExitOnIdle` keeps a forgotten pool from holding the runner open.
 */
export function createPool(kind: DatabaseKind = "app", max = 2): Pool {
  return new Pool({
    connectionString: databaseUrl(kind),
    max,
    idleTimeoutMillis: 5_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
}

/** Refuse a session that would bypass RLS by accident. */
export async function assertRequestRole(client: PoolClient): Promise<void> {
  const result = await client.query<{
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
    owns_items: boolean;
  }>(`
    select current_user::text as current_user,
           r.rolsuper,
           r.rolbypassrls,
           exists (
             select 1 from pg_tables
              where schemaname = 'public' and tablename = 'items'
                and tableowner = current_user
           ) as owns_items
      from pg_roles r
     where r.rolname = current_user
  `);
  const facts = result.rows[0];
  if (!facts) throw new Error("database session has no pg_roles row");
  if (facts.rolsuper || facts.rolbypassrls || facts.owns_items) {
    throw new Error(
      `unsafe harness role ${facts.current_user}: superuser=${facts.rolsuper} ` +
        `bypassrls=${facts.rolbypassrls} owns_items=${facts.owns_items}`,
    );
  }
}

/** Run `work` in a transaction that is committed on success and rolled back on failure. */
export async function withTransaction<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    try {
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

/**
 * Run `work` as a request would see it: transaction-scoped identity GUCs, then
 * `SET LOCAL ROLE` to anon or authenticated. The role reset is automatic.
 */
export async function withRequestRole<T>(
  pool: Pool,
  identity: RequestIdentity,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(pool, async (client) => {
    await client.query("select set_config('app.user_id', $1, true)", [
      identity.userId ?? "",
    ]);
    await client.query("select set_config('app.agent_key_id', $1, true)", [
      identity.agentKeyId ?? "",
    ]);
    // `identity.role` is a closed union, never interpolated request input.
    await client.query(`set local role ${identity.role}`);
    return work(client);
  });
}

/**
 * Run `work` inside a transaction that is always rolled back. Use this for
 * fixtures that must not leak between tests or into a shared CI database.
 */
export async function withRollback<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    try {
      return await work(client);
    } finally {
      await client.query("rollback");
    }
  } finally {
    client.release();
  }
}

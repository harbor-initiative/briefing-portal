import { Pool, type PoolClient, type QueryResultRow } from "pg";

let appPool: Pool | null = null;
let authPool: Pool | null = null;
let appRoleChecked = false;

function poolFor(url: string, max: number): Pool {
  return new Pool({
    connectionString: url,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
}

/**
 * The app pool's connection string. APP_DATABASE_URL wins when set, because
 * a platform integration (Neon on Vercel Marketplace, for example) owns and
 * rewrites DATABASE_URL. DATABASE_URL remains the fallback. assertAppRole
 * runs on whatever string this resolves to.
 */
export function appConnectionString(): string {
  const url = process.env.APP_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error("APP_DATABASE_URL or DATABASE_URL is not set");
  return url;
}

export function getAppPool(): Pool {
  if (!appPool) {
    appPool = poolFor(appConnectionString(), 10);
  }
  return appPool;
}

export function getAuthPool(): Pool {
  if (!authPool) {
    const url = process.env.AUTH_DATABASE_URL || process.env.DATABASE_URL;
    if (!url) throw new Error("AUTH_DATABASE_URL or DATABASE_URL is not set");
    authPool = poolFor(url, 5);
  }
  return authPool;
}

type RoleFacts = {
  current_user: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  service_member: boolean;
  owns_items: boolean;
};

/**
 * The app runtime must not be able to bypass RLS. This checks the live session,
 * not the DSN string. Auth.js uses a separate role and pool.
 */
export async function assertAppRole(client: PoolClient): Promise<void> {
  if (appRoleChecked) return;
  const result = await client.query<RoleFacts>(`
    select current_user,
           r.rolsuper,
           r.rolbypassrls,
           pg_has_role(current_user, 'service_role', 'member') as service_member,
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
  if (facts.rolsuper || facts.rolbypassrls || facts.service_member || facts.owns_items) {
    throw new Error(
      `unsafe DATABASE_URL role ${facts.current_user}: superuser=${facts.rolsuper} ` +
        `bypassrls=${facts.rolbypassrls} service_role=${facts.service_member} ` +
        `owns_items=${facts.owns_items}`,
    );
  }
  appRoleChecked = true;
}

async function transaction<T>(
  client: PoolClient,
  role: "anon" | "authenticated",
  userId: string | null,
  agentKeyId: string | null,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  try {
    await client.query("begin");
    await client.query("select set_config('app.user_id', $1, true)", [userId ?? ""]);
    await client.query("select set_config('app.agent_key_id', $1, true)", [agentKeyId ?? ""]);
    await client.query(`set local role ${role}`);
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    try {
      await client.query("rollback");
    } catch {
      // The original error is the useful one.
    }
    throw error;
  }
}

export async function withUser<T>(
  userId: string | null,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getAppPool().connect();
  try {
    await assertAppRole(client);
    return await transaction(client, userId ? "authenticated" : "anon", userId, null, work);
  } finally {
    client.release();
  }
}

export async function withAgent<T>(
  agentKeyId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getAppPool().connect();
  try {
    await assertAppRole(client);
    return await transaction(client, "authenticated", null, agentKeyId, work);
  } finally {
    client.release();
  }
}

export async function authQuery<T extends QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await getAuthPool().query<T>(sql, params);
  return result.rows;
}

export async function appQuery<T extends QueryResultRow>(
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withUser(null, async (client) => {
    const result = await client.query<T>(sql, params);
    return result.rows;
  });
}

export async function healthcheck(): Promise<boolean> {
  const client = await getAppPool().connect();
  try {
    await assertAppRole(client);
    const result = await client.query("select 1 as ok");
    return result.rows[0]?.ok === 1;
  } finally {
    client.release();
  }
}

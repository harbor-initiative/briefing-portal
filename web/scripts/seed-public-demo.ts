/**
 * Seed the hosted, read-only public demo.
 *
 * This seeder is deliberately separate from `pnpm seed:demo` (local/dev):
 *   - it requires PUBLIC_DEMO=1 and PUBLIC_DEMO_SEED=1;
 *   - it reads dedicated PUBLIC_DEMO_* database credentials and never falls
 *     back to the production DATABASE_URL / AUTH_DATABASE_URL pair;
 *   - it refuses obvious production aliases and a database that already holds
 *     a different public-demo marker or owner;
 *   - it writes only synthetic content from `scripts/demo-content.ts`.
 *
 * The seeded principal is the fixed non-owner reader from `lib/public-demo.ts`.
 * The catalogue is owned by a synthetic owner; no session, mail, agent key or
 * write path is created.
 *
 * Storage:
 *   - STORAGE_DRIVER=local writes under STORAGE_LOCAL_ROOT and uses no network.
 *   - STORAGE_DRIVER=vercel-blob uses PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN only,
 *     and every object stays under the `demo/` prefix.
 *
 * IDs, slugs and storage keys are fixed, so rerunning does not duplicate items,
 * users, files or the instance marker. Stale demo-owned items left behind by
 * an older proof are pruned in the same transaction as the catalogue upsert;
 * anything not marked as demo content is left alone. This prune is an explicit
 * demo-reset behavior, not a production cleanup path.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { put } from "@vercel/blob";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import {
  PUBLIC_DEMO_INSTANCE_KEY,
  PUBLIC_DEMO_READER_USER_ID,
} from "../lib/public-demo";
import { DEMO_COLLECTIONS, DEMO_ITEMS } from "./demo-content";
import {
  DEFAULT_STORAGE_ROOT,
  DEMO_LOCK_KEY,
  demoUuid,
  prepareItem,
  seedCatalogue,
  storageKey,
  writeStorage,
  type PreparedItem,
} from "./demo-seed-lib";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(MODULE_DIR, "..");

const OWNER_USER_ID = demoUuid("user:public-demo-owner");
const OWNER_EMAIL = "public-demo-owner@public-demo.invalid";
const READER_EMAIL = "public-demo-reader@public-demo.invalid";
const DEMO_MATERIAL = "ink-midnight" as const;
const BRAND = {
  name: "Briefing Portal Public Demo",
  mark: "B",
  favicon: "/favicon.ico",
  footer: "Synthetic, read-only public demo. No customer material.",
  supportEmail: "",
} as const;
const IMPORT_DENY = ["personal/", "transcripts/", "legal/", "private/", ".trash/"];

const PRODUCTION_ALIAS = /(^|[._-])(prod|production|prd)([._-]|$)/i;
const TRUTHY: Record<string, true> = {
  "1": true,
  "true": true,
  yes: true,
  on: true,
};

type IdRow = { id: string };
type SettingRow = { value: unknown };

function requirePublicDemoFlags(): void {
  for (const name of ["PUBLIC_DEMO", "PUBLIC_DEMO_SEED"]) {
    const value = (process.env[name] ?? "").trim().toLowerCase();
    if (TRUTHY[value] !== true) {
      throw new Error(`${name} must be 1 (or true/yes/on) to run the public-demo seeder.`);
    }
  }
}

function instanceId(): string {
  const value = process.env.PUBLIC_DEMO_INSTANCE_ID?.trim();
  if (!value) {
    throw new Error("PUBLIC_DEMO_INSTANCE_ID is required and must match the deployment marker.");
  }
  if (/replace[-_ ]?with|changeme/i.test(value)) {
    throw new Error("PUBLIC_DEMO_INSTANCE_ID still contains a placeholder value.");
  }
  return value;
}

function storageDriver(): "local" | "vercel-blob" {
  const driver = (process.env.STORAGE_DRIVER ?? "").trim() || "local";
  if (driver !== "local" && driver !== "vercel-blob") {
    throw new Error(
      `Unsupported STORAGE_DRIVER "${driver}". The public demo seed supports local or vercel-blob.`,
    );
  }
  return driver;
}

function contentOrigin(): string {
  const value = process.env.CONTENT_ORIGIN?.trim().replace(/\/+$/, "");
  if (!value) {
    throw new Error("CONTENT_ORIGIN is required so the public demo can address its content host.");
  }
  const parsed = new URL(value);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("CONTENT_ORIGIN must be an absolute http(s) origin.");
  }
  if (parsed.origin !== value) {
    throw new Error("CONTENT_ORIGIN must be a bare origin with no path, query or credentials.");
  }
  return value;
}

function redactDatabaseUrl(value: string): string {
  const parsed = new URL(value);
  return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
}

function assertDemoDatabaseUrl(name: string, value: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${name} is not a valid PostgreSQL URL.`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(`${name} must use postgres:// or postgresql://.`);
  }

  const host = parsed.hostname.toLowerCase();
  let database: string;
  try {
    database = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).toLowerCase();
  } catch {
    throw new Error(`${name} has an invalid database path.`);
  }
  if (PRODUCTION_ALIAS.test(host) || PRODUCTION_ALIAS.test(database)) {
    throw new Error(
      `${name} targets a production-looking host or database. Use a dedicated public-demo database.`,
    );
  }
  if (!database) {
    throw new Error(`${name} must name a database.`);
  }

  // Dedicated public-demo credentials must not be the production DSN by another
  // name. Local verification may deliberately reuse a local DSN; a remote
  // production DSN must never be reused.
  const loopback =
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "[::1]" ||
    host.endsWith(".localhost") ||
    /^127(?:\.\d{1,3}){3}$/.test(host);
  if (!loopback) {
    for (const productionName of ["DATABASE_URL", "AUTH_DATABASE_URL", "MIGRATE_DATABASE_URL"]) {
      const productionValue = process.env[productionName]?.trim();
      if (productionValue && productionValue === value) {
        throw new Error(
          `${name} must not reuse ${productionName}. Use dedicated public-demo credentials.`,
        );
      }
    }
  }
}

function databaseUrls(): { authUrl: string; migrateUrl: string } {
  const authUrl = process.env.PUBLIC_DEMO_AUTH_DATABASE_URL?.trim();
  if (!authUrl) {
    throw new Error(
      "PUBLIC_DEMO_AUTH_DATABASE_URL is required (auth_runtime role for the public-demo database).",
    );
  }
  const migrateUrl = process.env.PUBLIC_DEMO_MIGRATE_DATABASE_URL?.trim();
  if (!migrateUrl) {
    throw new Error(
      "PUBLIC_DEMO_MIGRATE_DATABASE_URL is required (migrator role for the public-demo database).",
    );
  }
  assertDemoDatabaseUrl("PUBLIC_DEMO_AUTH_DATABASE_URL", authUrl);
  assertDemoDatabaseUrl("PUBLIC_DEMO_MIGRATE_DATABASE_URL", migrateUrl);
  if (authUrl === migrateUrl) {
    throw new Error("The public-demo auth and migrate URLs must use different roles.");
  }
  const authTarget = new URL(authUrl);
  const migrateTarget = new URL(migrateUrl);
  if (
    authTarget.hostname.toLowerCase() !== migrateTarget.hostname.toLowerCase() ||
    authTarget.port !== migrateTarget.port ||
    authTarget.pathname !== migrateTarget.pathname
  ) {
    throw new Error(
      "PUBLIC_DEMO_AUTH_DATABASE_URL and PUBLIC_DEMO_MIGRATE_DATABASE_URL must target the same database.",
    );
  }
  return { authUrl, migrateUrl };
}

function blobToken(): string {
  // Deliberately no BLOB_READ_WRITE_TOKEN fallback: the seeder writes only with
  // the demo store's token, never the production store's credential.
  const token = process.env.PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN?.trim();
  if (!token) {
    throw new Error(
      "PUBLIC_DEMO_BLOB_READ_WRITE_TOKEN is required when STORAGE_DRIVER=vercel-blob.",
    );
  }
  return token;
}

async function query<T extends QueryResultRow>(
  client: PoolClient,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const result = await client.query<T>(sql, params);
  return result.rows;
}

/**
 * Read the existing marker and owner before touching content. A database that
 * already serves another demo instance, or a real instance, must not be
 * repointed at this one.
 */
async function assertDemoTarget(
  migrateUrl: string,
  instance: string,
): Promise<void> {
  const pool = new Pool({
    connectionString: migrateUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  try {
    await client.query("begin");
    await client.query("set local role ingest_runtime");

    const marker = await query<SettingRow>(
      client,
      "select value from public.instance_settings where key = $1",
      [PUBLIC_DEMO_INSTANCE_KEY],
    );
    if (marker.length > 0) {
      const value = marker[0]?.value;
      if (typeof value !== "string" || value !== instance) {
        throw new Error(
          `This database already carries a different ${PUBLIC_DEMO_INSTANCE_KEY} marker. ` +
            "Refusing to repoint it at the public demo.",
        );
      }
    }

    const owners = await query<IdRow>(
      client,
      "select id from public.users where is_owner limit 1",
    );
    const owner = owners[0]?.id;
    if (owner && owner !== OWNER_USER_ID) {
      throw new Error(
        "This database already has a different owner. " +
          "Use an empty database dedicated to the public demo.",
      );
    }

    if (marker.length === 0) {
      const counts = await query<{ items: number; users: number; settings: number }>(
        client,
        `select
           (select count(*) from public.items)::int as items,
           (select count(*) from public.users)::int as users,
           (select count(*) from public.instance_settings)::int as settings`,
      );
      const count = counts[0];
      if (
        !count ||
        Number(count.items) > 0 ||
        Number(count.users) > 0 ||
        Number(count.settings) > 0
      ) {
        throw new Error(
          "This database is not empty. Use an empty database dedicated to the public demo; " +
            "a partial or real instance must not be repointed.",
        );
      }
    }

    await client.query("rollback");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

async function writeBlobStorage(token: string, items: PreparedItem[]): Promise<void> {
  for (const item of items) {
    for (const file of item.files) {
      const key = storageKey(item.slug, file.path);
      if (!key.startsWith("demo/")) {
        throw new Error(`public demo Blob key must live under demo/: ${key}`);
      }
      await put(key, Buffer.from(file.body, "utf8"), {
        access: "private",
        token,
        contentType: file.contentType,
        addRandomSuffix: false,
        allowOverwrite: true,
      });
    }
  }
}

async function seedUsers(authUrl: string): Promise<void> {
  const pool = new Pool({
    connectionString: authUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }

  try {
    await client.query("begin");
    for (const user of [
      {
        id: PUBLIC_DEMO_READER_USER_ID,
        name: "Public Demo Reader",
        email: READER_EMAIL,
      },
      { id: OWNER_USER_ID, name: "Public Demo Owner", email: OWNER_EMAIL },
    ]) {
      await client.query(
        `insert into public.users
           (id, name, email, "emailVerified", is_owner, status, updated_at)
         values ($1,$2,$3,null,false,'active',now())
         on conflict (id) do update set
           name = excluded.name,
           email = excluded.email,
           updated_at = now()`,
        [user.id, user.name, user.email],
      );
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

async function putSetting(
  client: PoolClient,
  key: string,
  value: unknown,
  updatedBy: string,
): Promise<void> {
  await client.query(
    `insert into public.instance_settings (key, value, updated_by, updated_at)
     values ($1, $2::jsonb, $3, now())
     on conflict (key) do update set
       value = excluded.value,
       updated_by = excluded.updated_by,
       updated_at = now()`,
    [key, JSON.stringify(value), updatedBy],
  );
}

/** Promote the synthetic owner only after the reader is confirmed non-owner. */
async function promoteDemoUsers(migrateUrl: string): Promise<void> {
  const pool = new Pool({
    connectionString: migrateUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }

  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [DEMO_LOCK_KEY]);
    await client.query("set local role ingest_runtime");

    // Demote first: users_single_owner_idx is a unique partial index, so an old
    // owner row must be cleared before the synthetic owner is promoted.
    await client.query(
      `update public.users
          set is_owner = false,
              status = 'active',
              updated_at = now()
        where id = $1`,
      [PUBLIC_DEMO_READER_USER_ID],
    );
    const promoted = await client.query<IdRow>(
      `update public.users
          set is_owner = true,
              status = 'active',
              updated_at = now()
        where id = $1
        returning id`,
      [OWNER_USER_ID],
    );
    if (!promoted.rows[0]?.id) {
      throw new Error("The synthetic public-demo owner row is missing.");
    }

    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

/**
 * Write the marker and the settings the public app reads. The marker is written
 * last, after the catalogue, so a partially seeded instance never looks
 * readable.
 */
async function seedSettings(
  migrateUrl: string,
  instance: string,
  origin: string,
): Promise<void> {
  const pool = new Pool({
    connectionString: migrateUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }

  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [DEMO_LOCK_KEY]);
    await client.query("set local role ingest_runtime");

    const setupMetadata = {
      owner_email: OWNER_EMAIL,
      allowed_email_domain: "",
      allowed_emails: [],
      instance_name: BRAND.name,
      material: DEMO_MATERIAL,
      content_origin: origin,
      public_demo_instance: instance,
    };

    const settings: Array<[string, unknown]> = [
      ["brand", BRAND],
      ["material", DEMO_MATERIAL],
      ["content_origin", origin],
      ["allowed_email_domain", ""],
      ["allowed_emails", []],
      ["import_allow", []],
      ["import_deny", IMPORT_DENY],
      ["workbench_visibility", "owner_only"],
      ["agent_keys_enabled", false],
      ["setup_complete", true],
      ["setup_completed_at", new Date().toISOString()],
      ["setup_completed_by", OWNER_USER_ID],
      ["setup_metadata", setupMetadata],
    ];
    for (const [key, value] of settings) {
      await putSetting(client, key, value, OWNER_USER_ID);
    }

    // Exact string: the deployment's PUBLIC_DEMO_INSTANCE_ID must match this
    // value byte for byte or `readPublicDemoReader()` returns no reader.
    await putSetting(client, PUBLIC_DEMO_INSTANCE_KEY, instance, OWNER_USER_ID);

    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  requirePublicDemoFlags();
  const instance = instanceId();
  const { authUrl, migrateUrl } = databaseUrls();
  const driver = storageDriver();
  const origin = contentOrigin();

  const storageRoot = path.resolve(
    WEB_ROOT,
    process.env.STORAGE_LOCAL_ROOT?.trim() || DEFAULT_STORAGE_ROOT,
  );
  const token = driver === "vercel-blob" ? blobToken() : "";
  const items = DEMO_ITEMS.map(prepareItem);
  const fileCount = items.reduce((total, item) => total + item.files.length, 0);
  const semanticCount = items.filter((item) => item.contentKind === "semantic").length;
  const interactiveCount = items.filter((item) => item.interactive).length;
  const legacyCount = items.length - semanticCount - interactiveCount;

  console.log(`Public demo seed target (redacted): instance "${instance}"`);
  console.log(`  auth database: ${redactDatabaseUrl(authUrl)}`);
  console.log(`  catalogue database: ${redactDatabaseUrl(migrateUrl)}`);
  console.log(
    driver === "vercel-blob"
      ? "  storage: vercel-blob private objects under demo/"
      : `  storage: local ${storageRoot}`,
  );

  await assertDemoTarget(migrateUrl, instance);

  if (driver === "vercel-blob") {
    await writeBlobStorage(token, items);
  } else {
    await writeStorage(storageRoot, items);
  }

  await seedUsers(authUrl);
  await promoteDemoUsers(migrateUrl);
  await seedCatalogue(OWNER_USER_ID, items, migrateUrl, {
    collectionVisibility: "members",
    collections: DEMO_COLLECTIONS,
    // The public demo is rebuilt in place: demo-owned rows from an earlier
    // proof must not linger beside the current content. The delete shares the
    // seed transaction and never touches non-demo items.
    pruneDemoItems: true,
  });
  await seedSettings(migrateUrl, instance, origin);

  console.log(
    `Seeded ${items.length} demo items (${semanticCount} semantic, ` +
      `${interactiveCount} interactive, ${legacyCount} legacy) ` +
      `and ${fileCount} files, owned by the synthetic demo owner.`,
  );
  console.log(
    "Pruned demo-owned items that are not part of the current content; " +
      "non-demo items were left untouched.",
  );
  console.log(
    `Reader ${PUBLIC_DEMO_READER_USER_ID} is active and non-owner; ` +
      `${DEMO_COLLECTIONS.length} collections are members-visible: ` +
      DEMO_COLLECTIONS.map(
        (collection) => `"${collection.name}" (${collection.members.length} members)`,
      ).join(", ") +
      ".",
  );
  console.log("The public demo is read-only: no session, mail, agent key or write path was created.");
}

main().catch((error: unknown) => {
  console.error(
    `seed-public-demo failed: ${error instanceof Error ? error.message : String(error)}`,
  );
  process.exitCode = 1;
});

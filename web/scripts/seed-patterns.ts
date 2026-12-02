import { Pool } from "pg";
import { SEED_PATTERNS } from "../lib/patterns";

/**
 * Idempotent Pattern Studio seed.
 *
 * The patterns are data: manifest, slot contract, default material, body
 * template and scoped CSS all live in `manifest`, so no blob upload is needed
 * to make previews and create-from-pattern work. Re-running the script updates
 * the same twelve slugs in place.
 *
 * Patterns are writable only through the owner RLS policy for `authenticated`,
 * so this script connects with the app runtime DSN, assumes `authenticated` and
 * sets `app.user_id` to the active owner. Resolve that owner from
 * AUTH_DATABASE_URL, or pass PATTERN_OWNER_ID / PATTERN_OWNER_EMAIL:
 *
 *   DATABASE_URL=postgres://app_runtime... \
 *   AUTH_DATABASE_URL=postgres://auth_runtime... \
 *   pnpm exec tsx scripts/seed-patterns.ts
 */

const ADVISORY_LOCK_KEY = 7_642_071_500_002;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type OwnerRow = { id: string };

async function resolveOwnerId(): Promise<string> {
  const explicit = process.env.PATTERN_OWNER_ID?.trim();
  if (explicit) {
    if (!UUID.test(explicit)) throw new Error("PATTERN_OWNER_ID is not a UUID");
    return explicit;
  }

  const authUrl = process.env.AUTH_DATABASE_URL?.trim();
  if (!authUrl) {
    throw new Error(
      "Set PATTERN_OWNER_ID, or AUTH_DATABASE_URL so the active owner can be resolved.",
    );
  }
  const email = process.env.PATTERN_OWNER_EMAIL?.trim().toLowerCase();

  const auth = new Pool({ connectionString: authUrl, max: 1 });
  try {
    const result = await auth.query<OwnerRow>(
      `select id
         from public.users
        where is_owner and status = 'active'
          and ($1::text is null or lower(email) = $1)
        order by created_at
        limit 1`,
      [email || null],
    );
    const id = result.rows[0]?.id;
    if (!id) throw new Error("No active owner account found.");
    return id;
  } finally {
    await auth.end().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) {
    throw new Error("DATABASE_URL (app_runtime DSN) is required to seed patterns");
  }
  const ownerId = await resolveOwnerId();

  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();

  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);
    await client.query("set local role authenticated");
    await client.query("select set_config('app.user_id', $1, true)", [ownerId]);

    let applied = 0;
    for (const pattern of SEED_PATTERNS) {
      const manifest = JSON.stringify(pattern);
      await client.query(
        `insert into public.patterns
           (slug, name, type, description, manifest, files, preview_blob,
            version, license, attribution, is_public)
         values ($1,$2,$3,$4,$5::jsonb,'{}'::jsonb,null,$6,$7,$8,true)
         on conflict (slug) do update set
           name = excluded.name,
           type = excluded.type,
           description = excluded.description,
           manifest = excluded.manifest,
           files = excluded.files,
           preview_blob = excluded.preview_blob,
           version = excluded.version,
           license = excluded.license,
           attribution = excluded.attribution,
           is_public = true`,
        [
          pattern.slug,
          pattern.name,
          pattern.type,
          pattern.description,
          manifest,
          pattern.version,
          pattern.license,
          pattern.attribution,
        ],
      );
      applied += 1;
      console.log(`seeded ${pattern.slug} v${pattern.version}`);
    }

    await client.query("commit");
    console.log(`done: ${applied} patterns upserted`);
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(`seed-patterns failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});

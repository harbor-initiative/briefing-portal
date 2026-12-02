/**
 * Migration guard: the forward migrations are recorded once, a missing record
 * is applied once and skipped on the next run, a changed checksum is refused,
 * and the latest down/up pair is a reversible smoke test.
 *
 * CI applies `db/migrations/*.sql` with `psql`, which does not populate
 * `public.schema_migrations`. This test records the already-applied files with
 * their real checksums (the state `pnpm migrate` would have produced) and then
 * exercises the runner. It never rewrites the application schema outside a
 * transaction except for the idempotent `0005` policy/index migration.
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, databaseUrl } from "../harness/db";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = path.resolve(WEB_ROOT, "../db/migrations");
const MIGRATOR = path.join(WEB_ROOT, "scripts", "migrate.ts");

const LATEST_FORWARD = "0008_agent_library_policy.sql";
const REVERSIBLE_FORWARD = "0005_search_policy.sql";
const REVERSIBLE_DOWN = "0005_search_policy_down.sql";

const migratePool = createPool("migrate");

type MigrationFile = { filename: string; checksum: string };

function checksumOf(sql: string): string {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

async function forwardMigrations(): Promise<MigrationFile[]> {
  const names = (await readdir(MIGRATIONS_DIR))
    .filter((name) => name.endsWith(".sql") && !/_down\.sql$/i.test(name))
    .sort();
  const files: MigrationFile[] = [];
  for (const filename of names) {
    const sql = await readFile(path.join(MIGRATIONS_DIR, filename), "utf8");
    files.push({ filename, checksum: checksumOf(sql) });
  }
  return files;
}

function runMigrator(): { status: number | null; output: string } {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", MIGRATOR],
    {
      cwd: WEB_ROOT,
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, MIGRATE_DATABASE_URL: databaseUrl("migrate") },
    },
  );
  return {
    status: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

async function ensureMigrationTable(): Promise<void> {
  await migratePool.query(`
    create table if not exists public.schema_migrations (
      filename text primary key,
      checksum text not null,
      applied_at timestamptz not null default now(),
      duration_ms integer not null
    )
  `);
}

async function recordApplied(files: MigrationFile[]): Promise<void> {
  for (const file of files) {
    await migratePool.query(
      `insert into public.schema_migrations (filename, checksum, duration_ms)
       values ($1, $2, 0)
       on conflict (filename) do nothing`,
      [file.filename, file.checksum],
    );
  }
}

beforeAll(async () => {
  const schema = await migratePool.query<{ present: boolean }>(
    "select to_regclass('public.items') is not null as present",
  );
  if (schema.rows[0]?.present !== true) {
    throw new Error(
      "migrations test needs a database with db/bootstrap.sql and db/migrations/*.sql applied",
    );
  }
  await ensureMigrationTable();
  await recordApplied(await forwardMigrations());
}, 60_000);

afterAll(async () => {
  await migratePool.end();
});

describe("migration runner", () => {
  it("skips every recorded forward migration and never counts a down file", async () => {
    const result = runMigrator();
    expect(result.status, result.output).toBe(0);
    expect(result.output).toContain(`skip ${LATEST_FORWARD}`);
    expect(result.output).toMatch(/done: 0 applied, \d+ already recorded/);

    const again = runMigrator();
    expect(again.status, again.output).toBe(0);
    expect(again.output).toMatch(/done: 0 applied, \d+ already recorded/);

    const recorded = await migratePool.query<{ filename: string }>(
      "select filename from public.schema_migrations order by filename",
    );
    expect(recorded.rows.map((row) => row.filename)).not.toContain(REVERSIBLE_DOWN);
  }, 180_000);

  it("applies a missing migration once and skips it on the next run", async () => {
    const latest = (await forwardMigrations()).find((file) => file.filename === LATEST_FORWARD);
    expect(latest, `${LATEST_FORWARD} exists`).toBeDefined();

    await migratePool.query("delete from public.schema_migrations where filename = $1", [
      LATEST_FORWARD,
    ]);

    try {
      const applied = runMigrator();
      expect(applied.status, applied.output).toBe(0);
      expect(applied.output).toContain(`applied ${LATEST_FORWARD}`);

      const skipped = runMigrator();
      expect(skipped.status, skipped.output).toBe(0);
      expect(skipped.output).toContain(`skip ${LATEST_FORWARD}`);
    } finally {
      await migratePool.query(
        `insert into public.schema_migrations (filename, checksum, duration_ms)
         values ($1, $2, 0)
         on conflict (filename) do update set checksum = excluded.checksum`,
        [LATEST_FORWARD, latest!.checksum],
      );
    }
  }, 240_000);

  it("refuses a migration whose checksum changed after it was recorded", async () => {
    const latest = (await forwardMigrations()).find((file) => file.filename === LATEST_FORWARD);
    expect(latest, `${LATEST_FORWARD} exists`).toBeDefined();

    await migratePool.query(
      "update public.schema_migrations set checksum = 'stale-checksum' where filename = $1",
      [LATEST_FORWARD],
    );
    try {
      const result = runMigrator();
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toContain("changed after application");
    } finally {
      await migratePool.query(
        "update public.schema_migrations set checksum = $2 where filename = $1",
        [LATEST_FORWARD, latest!.checksum],
      );
    }
  }, 180_000);
});

describe("0005 down/up smoke", () => {
  it("restores the 0001 policy on down and the index-first policy on up", async () => {
    const downSql = await readFile(path.join(MIGRATIONS_DIR, REVERSIBLE_DOWN), "utf8");
    const upSql = await readFile(path.join(MIGRATIONS_DIR, REVERSIBLE_FORWARD), "utf8");

    const client = await migratePool.connect();
    try {
      await client.query("begin");
      await client.query("set local lock_timeout = '20s'");

      await client.query(downSql);
      const afterDown = await client.query<{ present: boolean; expr: string }>(`
        select to_regclass('public.items_published_category_idx') is not null as present,
               (select pg_get_expr(polqual, polrelid)
                  from pg_policy
                 where polname = 'items_select'
                   and polrelid = 'public.items'::regclass) as expr
      `);
      expect(afterDown.rows[0]?.present).toBe(false);
      expect(afterDown.rows[0]?.expr).toContain("app_can_read_item");

      await client.query(upSql);
      // Applying the same forward file again must be a no-op, not an error.
      await client.query(upSql);
      const afterUp = await client.query<{ present: boolean; expr: string }>(`
        select to_regclass('public.items_published_category_idx') is not null as present,
               (select pg_get_expr(polqual, polrelid)
                  from pg_policy
                 where polname = 'items_select'
                   and polrelid = 'public.items'::regclass) as expr
      `);
      expect(afterUp.rows[0]?.present).toBe(true);
      expect(afterUp.rows[0]?.expr).not.toContain("app_can_read_item");
    } finally {
      await client.query("rollback");
      client.release();
    }
  }, 60_000);
});

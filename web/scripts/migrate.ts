import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

/**
 * A fixed session-level advisory lock so two deploys cannot apply migrations at
 * the same time. It is deliberately not derived from anything per-run.
 */
const ADVISORY_LOCK_KEY = 7_642_071_500_001;

const MIGRATIONS_DIR = process.env.MIGRATIONS_DIR
  ? path.resolve(process.env.MIGRATIONS_DIR)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../db/migrations");

async function main(): Promise<void> {
  const connectionString = process.env.MIGRATE_DATABASE_URL;
  if (!connectionString) {
    throw new Error("MIGRATE_DATABASE_URL is not set");
  }

  const pool = new Pool({ connectionString, max: 1 });
  const client = await pool.connect();
  let locked = false;

  try {
    await client.query("select pg_advisory_lock($1)", [ADVISORY_LOCK_KEY]);
    locked = true;

    await client.query(`
      create table if not exists public.schema_migrations (
        filename text primary key,
        checksum text not null,
        applied_at timestamptz not null default now(),
        duration_ms integer not null
      )
    `);

    const appliedRows = await client.query<{ filename: string; checksum: string }>(
      "select filename, checksum from public.schema_migrations",
    );
    const applied = new Map(appliedRows.rows.map((row) => [row.filename, row.checksum]));

    const files = (await readdir(MIGRATIONS_DIR))
      .filter((name) => name.endsWith(".sql") && !/_down\.sql$/i.test(name))
      .sort();

    if (files.length === 0) {
      console.log(`no migrations found in ${MIGRATIONS_DIR}`);
      return;
    }

    let appliedCount = 0;
    for (const filename of files) {
      const sql = await readFile(path.join(MIGRATIONS_DIR, filename), "utf8");
      const checksum = createHash("sha256").update(sql).digest("hex");
      const recorded = applied.get(filename);
      if (recorded !== undefined) {
        if (recorded !== checksum) {
          throw new Error(
            `migration ${filename} changed after application; add a new migration instead`,
          );
        }
        console.log(`skip ${filename}`);
        continue;
      }

      const startedAt = Date.now();

      await client.query("begin");
      try {
        await client.query(sql);
        await client.query(
          `insert into public.schema_migrations (filename, checksum, duration_ms)
           values ($1, $2, $3)`,
          [filename, checksum, Date.now() - startedAt],
        );
        await client.query("commit");
      } catch (error) {
        await client.query("rollback");
        throw new Error(`migration ${filename} failed`, { cause: error });
      }

      appliedCount += 1;
      console.log(`applied ${filename}`);
    }

    console.log(
      `done: ${appliedCount} applied, ${files.length - appliedCount} already recorded`,
    );
  } finally {
    if (locked) {
      try {
        await client.query("select pg_advisory_unlock($1)", [ADVISORY_LOCK_KEY]);
      } catch {
        // The lock is released when the session ends anyway.
      }
    }
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});

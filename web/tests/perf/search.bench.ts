/**
 * Search latency benchmark: 5,000 seeded items, p95 < 150 ms.
 *
 * Command (from the repository root):
 *
 *   web/scripts/test-db.sh -- pnpm --dir web test:perf
 *
 * `test-db.sh` exports DATABASE_URL, AUTH_DATABASE_URL and MIGRATE_DATABASE_URL
 * for the disposable Postgres instance. The benchmark fails when DATABASE_URL
 * is absent: `pnpm test:perf` is a required CI measurement and must never pass
 * by skipping. SEARCH_BENCH_ALLOW_SKIP=1 is an explicit local dry-run opt-out;
 * it is ignored whenever CI=true.
 *
 * The measured code path is the application's own `searchItems()` — the same
 * RLS transaction, `websearch_to_tsquery`, ranking and `ts_headline` the Search
 * route calls — not a reimplementation of the SQL.
 *
 * Fixture isolation: every run owns a `bench-<id>` category and deletes every
 * row it inserted. Seeding runs as `ingest_runtime`, the BYPASSRLS worker role.
 */
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { Pool, type PoolClient } from "pg";
import { getAppPool } from "@/lib/db";
import { searchItems } from "@/lib/queries";

const ITEM_COUNT = 5_000;
const BATCH_SIZE = 250;
const BUDGET_P95_MS = 150;
const WARMED_QUERY_COUNT = 20;
const SAMPLE_COUNT = 40;

const LOCAL_MIGRATE_URL = "postgres://migrator:migrate@127.0.0.1:5432/brief_portal";

/** Twenty distinct terms, one carried by every 250th seeded item. */
const QUERY_WORDS = [
  "benchalpha",
  "benchbravo",
  "benchcharlie",
  "benchdelta",
  "benchecho",
  "benchfoxtrot",
  "benchgolf",
  "benchhotel",
  "benchindia",
  "benchjuliet",
  "benchkilo",
  "benchlima",
  "benchmike",
  "benchnovember",
  "benchoscar",
  "benchpapa",
  "benchquebec",
  "benchromeo",
  "benchsierra",
  "benchtango",
] as const;

function percentile(sorted: number[], fraction: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index]!;
}

async function asIngest<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role ingest_runtime");
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function seedItems(
  pool: Pool,
  userId: string,
  category: string,
  runId: string,
): Promise<void> {
  const started = performance.now();
  await asIngest(pool, async (client) => {
    for (let start = 0; start < ITEM_COUNT; start += BATCH_SIZE) {
      const end = Math.min(start + BATCH_SIZE, ITEM_COUNT);
      const params: unknown[] = [];
      const rows: string[] = [];

      for (let index = start; index < end; index += 1) {
        const word = QUERY_WORDS[index % QUERY_WORDS.length];
        const base = params.length + 1;
        params.push(
          randomUUID(),
          `bench-${runId}-${index}`,
          `Benchmark briefing ${index} ${word}`,
          `Seeded search latency fixture ${index} for ${word}.`,
          `Full text for benchmark item ${index}. ${word} appears here. ` +
            "Procurement, compliance, delivery and decision-log notes.",
          category,
          userId,
          index,
        );
        rows.push(
          `($${base}::uuid, $${base + 1}, $${base + 2}, $${base + 3}, 'report',
             $${base + 5}, '["bench"]'::jsonb, false, 'published',
             now() - make_interval(secs => $${base + 7}::int), $${base + 6}::uuid,
             $${base + 4})`,
        );
      }

      await client.query(
        `insert into public.items (
           id, slug, title, summary, type, category, tags, interactive, status,
           published_at, created_by, search_text
         ) values ${rows.join(",\n")}`,
        params,
      );
    }
  });

  const counted = await asIngest(pool, (client) =>
    client.query<{ count: string }>(
      "select count(*)::text as count from public.items where category = $1",
      [category],
    ),
  );
  const count = Number(counted.rows[0]?.count ?? 0);
  if (count !== ITEM_COUNT) {
    throw new Error(`seeded ${count} benchmark items; expected ${ITEM_COUNT}`);
  }
  console.log(
    `[search-bench] seeded ${count} items in ${Math.round(performance.now() - started)}ms`,
  );
}

async function run(): Promise<void> {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    const message =
      "[search-bench] DATABASE_URL is required. " +
      "Run: web/scripts/test-db.sh -- pnpm --dir web test:perf";
    // CI=true is set by GitHub Actions; never let the escape hatch pass there.
    if (process.env.SEARCH_BENCH_ALLOW_SKIP === "1" && process.env.CI !== "true") {
      console.log(`[search-bench] SKIP (SEARCH_BENCH_ALLOW_SKIP=1): ${message}`);
      return;
    }
    throw new Error(message);
  }
  if (QUERY_WORDS.length < WARMED_QUERY_COUNT) {
    throw new Error(`need at least ${WARMED_QUERY_COUNT} warmed queries`);
  }

  const runId = randomUUID().replaceAll("-", "").slice(0, 12);
  const category = `bench-${runId}`;
  const userId = randomUUID();
  const userEmail = `search-bench-${runId}@example.test`;
  const authPool = new Pool({
    connectionString: process.env.AUTH_DATABASE_URL?.trim() || databaseUrl,
    max: 1,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  const migratePool = new Pool({
    connectionString: process.env.MIGRATE_DATABASE_URL?.trim() || LOCAL_MIGRATE_URL,
    max: 2,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });

  try {
    await authPool.query(
      `insert into public.users (id, email, name, is_owner, status)
       values ($1::uuid, $2, 'Search benchmark', false, 'active')`,
      [userId, userEmail],
    );
    await seedItems(migratePool, userId, category, runId);

    // Warm every query once so JIT/plan/cache noise is not the p95.
    for (const word of QUERY_WORDS) {
      const result = await searchItems(userId, { q: word });
      if (result.hits.length === 0) {
        throw new Error(`warm query "${word}" returned no hits`);
      }
    }

    const samples: number[] = [];
    for (let index = 0; index < SAMPLE_COUNT; index += 1) {
      const word = QUERY_WORDS[index % QUERY_WORDS.length];
      const started = performance.now();
      const result = await searchItems(userId, { q: word });
      samples.push(performance.now() - started);
      if (result.hits.length === 0) {
        throw new Error(`measured query "${word}" returned no hits`);
      }
    }

    const sorted = [...samples].sort((left, right) => left - right);
    const p50 = percentile(sorted, 0.5);
    const p95 = percentile(sorted, 0.95);
    const max = sorted[sorted.length - 1]!;

    console.log(
      `[search-bench] ${samples.length} measured queries over ${QUERY_WORDS.length} warmed queries`,
    );
    console.log(
      `[search-bench] p50=${p50.toFixed(1)}ms p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms budget=${BUDGET_P95_MS}ms`,
    );

    if (samples.length < 20) {
      throw new Error(`need at least 20 measured queries; got ${samples.length}`);
    }
    if (p95 >= BUDGET_P95_MS) {
      throw new Error(
        `search p95 ${p95.toFixed(1)}ms exceeds the ${BUDGET_P95_MS}ms budget`,
      );
    }
    console.log("[search-bench] PASS");
  } finally {
    await asIngest(migratePool, async (client) => {
      await client.query("delete from public.items where category = $1", [category]);
      await client.query("delete from public.access_log where actor_id = $1::uuid", [userId]);
    }).catch((error: unknown) => {
      console.error("[search-bench] cleanup of seeded items failed", error);
      process.exitCode = 1;
    });
    await authPool
      .query("delete from public.users where id = $1::uuid", [userId])
      .catch((error: unknown) => {
        console.error("[search-bench] cleanup of the benchmark user failed", error);
        process.exitCode = 1;
      });
    await Promise.all([
      migratePool.end().catch(() => undefined),
      authPool.end().catch(() => undefined),
      getAppPool().end().catch(() => undefined),
    ]);
  }
}

run().catch((error: unknown) => {
  console.error("[search-bench] FAIL", error);
  process.exitCode = 1;
});

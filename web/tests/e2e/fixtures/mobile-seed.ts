/**
 * Deterministic mobile / accessibility evidence fixture.
 *
 * `seedMobile()` builds on `seedPortal()` (one static HTML reader plus the
 * interactive and PDF content shapes) and adds 30 published list items, all in
 * one run-specific category. Every run owns its category and its search token,
 * so Playwright projects and workers can seed concurrently against one scratch
 * database without seeing each other's rows.
 *
 * Rows are written through `pg` as the BYPASSRLS `ingest_runtime` worker, the
 * same role the fixture producer uses. `cleanup()` removes the added rows, the
 * notes a test writes, the user/session and the storage directory. It is safe
 * to call twice.
 *
 * Setup completion is owned by `seedPortal()`, which claims the shared
 * `setup_complete` marker and restores the prior value in `portal.cleanup()`.
 * This fixture must not write instance-level settings of its own: doing so
 * would leave global state behind after the mobile run.
 */
import { randomUUID } from "node:crypto";
import { Pool, type QueryResultRow } from "pg";
import { createPool, withRequestRole } from "../../harness/db";
import { seedPortal, type PortalSeed } from "./seed";

const LOCAL_MIGRATE_URL = "postgres://migrator:migrate@127.0.0.1:5432/brief_portal";

/** The three browser widths this evidence covers. */
export const MOBILE_VIEWPORTS = [
  { name: "phone", width: 390, height: 844 },
  { name: "tablet", width: 768, height: 1024 },
  { name: "desktop", width: 1280, height: 800 },
] as const;

/** 30 list items in addition to the three seeded content shapes. */
export const MOBILE_LIST_ITEM_COUNT = 30;

/** 30 list items + static reader + interactive HTML + PDF. */
export const MOBILE_LIBRARY_ITEM_COUNT = MOBILE_LIST_ITEM_COUNT + 3;

export type MobileSeed = {
  runId: string;
  userId: string;
  userEmail: string;
  sessionToken: string;
  sessionCookieName: string;
  /** Run-specific category; the Library evidence filters on it. */
  category: string;
  /** Run-specific word every seeded summary contains. */
  searchQuery: string;
  reader: {
    id: string;
    slug: string;
    title: string;
  };
  libraryItemCount: number;
  query: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  /** Query as the seeded member, for member-owned RLS tables such as notes. */
  queryMember: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  cleanup: () => Promise<void>;
};

async function withIngest<T>(
  pool: Pool,
  work: (query: <R extends QueryResultRow>(sql: string, params?: unknown[]) => Promise<R[]>) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local role ingest_runtime");
    const query = async <R extends QueryResultRow>(sql: string, params: unknown[] = []) => {
      const result = await client.query<R>(sql, params);
      return result.rows;
    };
    const result = await work(query);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export async function seedMobile(): Promise<MobileSeed> {
  const portal: PortalSeed = await seedPortal();
  const runId = portal.runId;
  const category = `mobile-${runId}`;
  const searchQuery = `mobfix${runId}`;
  const pool = new Pool({
    connectionString: process.env.MIGRATE_DATABASE_URL?.trim() || LOCAL_MIGRATE_URL,
    max: 2,
    idleTimeoutMillis: 2_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });

  const listItems = Array.from({ length: MOBILE_LIST_ITEM_COUNT }, (_, offset) => {
    const index = offset + 2; // 01 is the static reader.
    const id = randomUUID();
    return {
      id,
      slug: `mobile-${pad2(index)}-${runId}`,
      title: `Mobile fixture ${pad2(index)} — Seeded item`,
      summary: `Seeded mobile evidence item ${pad2(index)} for ${searchQuery}.`,
    };
  });
  const addedIds = [portal.staticItem.id, portal.interactiveItem.id, portal.pdfItem.id, ...listItems.map((item) => item.id)];

  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await withIngest(pool, async (query) => {
        await query(
          "delete from public.access_log where actor_id = $1::uuid or item_id = any($2::uuid[])",
          [portal.userId, addedIds],
        );
        // Items cascade to notes/read_state; clear the self-FK before delete.
        await query(
          "update public.items set current_changeset_id = null where id = any($1::uuid[])",
          [addedIds],
        );
        await query("delete from public.items where id = any($1::uuid[])", [addedIds]);
      });
    } finally {
      await portal.cleanup().catch(() => undefined);
      await pool.end().catch(() => undefined);
    }
  };

  try {
    await withIngest(pool, async (query) => {
      // The static HTML fixture is the keyboard path target and must be the
      // newest row. Give the two other content shapes older timestamps so the
      // Library order is deterministic.
      await query(
        `update public.items
            set title = $2, summary = $3, category = $4, tags = '["mobile","e2e"]'::jsonb,
                status = 'published',
                published_at = now()
          where id = $1::uuid`,
        [
          portal.staticItem.id,
          "Mobile fixture 01 — Keyboard path",
          `Seeded mobile evidence item 01 for ${searchQuery}. Static HTML reader.`,
          category,
        ],
      );
      await query(
        `update public.items
            set title = $2, summary = $3, category = $4, tags = '["mobile","e2e"]'::jsonb,
                status = 'published',
                published_at = now() - interval '2 days'
          where id = $1::uuid`,
        [
          portal.interactiveItem.id,
          "Mobile fixture 32 — Interactive HTML",
          `Seeded mobile evidence for ${searchQuery}. Interactive HTML shape.`,
          category,
        ],
      );
      await query(
        `update public.items
            set title = $2, summary = $3, category = $4, tags = '["mobile","e2e"]'::jsonb,
                status = 'published',
                published_at = now() - interval '3 days'
          where id = $1::uuid`,
        [
          portal.pdfItem.id,
          "Mobile fixture 33 — PDF",
          `Seeded mobile evidence for ${searchQuery}. PDF shape.`,
          category,
        ],
      );

      // One multi-row insert keeps 30 items in a single round trip.
      // `clock_timestamp()` in the activity trigger is per row, so the batch
      // still gets distinct activity values; `published_at` only orders the
      // legacy ties.
      const params: unknown[] = [];
      const rows = listItems.map((item, offset) => {
        const index = offset + 2;
        const base = params.length + 1;
        params.push(
          item.id,
          item.slug,
          item.title,
          item.summary,
          category,
          portal.userId,
          index,
        );
        return `($${base}::uuid, $${base + 1}, $${base + 2}, $${base + 3},
                  'report', $${base + 4}, '["mobile","e2e"]'::jsonb, false, 'published',
                  now() - make_interval(mins => $${base + 6}::int), $${base + 5}::uuid)`;
      });
      await query(
        `insert into public.items (
           id, slug, title, summary, type, category, tags, interactive, status,
           published_at, created_by
         ) values ${rows.join(",\n")}`,
        params,
      );

      // Latest activity is the Library default. Revise the static reader now,
      // after every other row, so it is the most recently changed fixture and
      // the first row. The new changeset copies the current manifest, so the
      // reader still serves its content.
      const revised = await query<{ id: string }>(
        `insert into public.changesets (item_id, files, created_at)
         select i.id, c.files, now()
           from public.items i
           join public.changesets c on c.id = i.current_changeset_id
          where i.id = $1::uuid
         returning id`,
        [portal.staticItem.id],
      );
      await query(
        "update public.items set current_changeset_id = $2::uuid where id = $1::uuid",
        [portal.staticItem.id, revised[0]!.id],
      );

      const counted = await query<{ count: string }>(
        "select count(*)::text as count from public.items where category = $1 and status = 'published'",
        [category],
      );
      const count = Number(counted[0]?.count ?? 0);
      if (count !== MOBILE_LIBRARY_ITEM_COUNT) {
        throw new Error(
          `mobile fixture seeded ${count} published items; expected ${MOBILE_LIBRARY_ITEM_COUNT}`,
        );
      }
    });

    // A returning-reader marker suppresses the "Recent additions" strip, so
    // the first rendered item title is the first item of the filtered library
    // list. read_state is member-owned under RLS, not an ingest table.
    const appPool = createPool("app");
    try {
      await withRequestRole(
        appPool,
        { role: "authenticated", userId: portal.userId },
        (client) =>
          client.query(
            `insert into public.read_state (user_id, item_id, progress, last_read_at)
             values ($1::uuid, $2::uuid, 0, now() + interval '1 hour')
             on conflict (user_id, item_id) do update
               set last_read_at = excluded.last_read_at`,
            [portal.userId, portal.staticItem.id],
          ),
      );
    } finally {
      await appPool.end();
    }
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    runId,
    userId: portal.userId,
    userEmail: portal.userEmail,
    sessionToken: portal.sessionToken,
    sessionCookieName: portal.sessionCookieName,
    category,
    searchQuery,
    reader: {
      id: portal.staticItem.id,
      slug: portal.staticItem.slug,
      title: "Mobile fixture 01 — Keyboard path",
    },
    libraryItemCount: MOBILE_LIBRARY_ITEM_COUNT,
    query: <T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) =>
      withIngest(pool, async (query) => query<T>(sql, params)),
    queryMember: async <T extends QueryResultRow = QueryResultRow>(
      sql: string,
      params: unknown[] = [],
    ) => {
      const memberPool = createPool("app");
      try {
        return await withRequestRole(
          memberPool,
          { role: "authenticated", userId: portal.userId },
          async (client) => (await client.query<T>(sql, params)).rows,
        );
      } finally {
        await memberPool.end();
      }
    },
    cleanup,
  };
}

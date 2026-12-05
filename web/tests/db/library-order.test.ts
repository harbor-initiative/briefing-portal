/**
 * Library recency evidence: the stored activity key, the guard trigger, the
 * two indexes and the "Date added" sort.
 *
 * Fixtures are written as the BYPASSRLS ingest role; reads go through the same
 * `getLibrary` the page calls, as an authenticated owner.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRollback, withTransaction } from "../harness/db";
import { ensureOwnerFixture, withIngest, type OwnerFixture } from "../harness/fixtures";
import { getLibrary, buildLibraryPageQuery } from "../../lib/queries";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = path.resolve(WEB_ROOT, "../db/migrations");
const FORWARD = "0017_item_activity_at.sql";
const DOWN = "0017_item_activity_at_down.sql";
const FIX = "0018_item_activity_at_backfill_fix.sql";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let category = `activity-${randomUUID().slice(0, 8)}`;
const itemIds: string[] = [];
let owner: OwnerFixture;

function freshCategory(label: string): string {
  category = `activity-${label}-${randomUUID().slice(0, 8)}`;
  return category;
}

type InsertInput = {
  title: string;
  createdAt: string;
  publishedAt?: string | null;
  status?: "draft" | "published";
  sourceMtime?: string | null;
  sourceSha256?: string | null;
};

async function insertItem(input: InsertInput): Promise<string> {
  const id = randomUUID();
  itemIds.push(id);
  await withIngest(migratePool, (client) =>
    client.query(
      `insert into public.items
         (id, slug, title, summary, type, category, status, created_at,
          published_at, source_mtime, source_sha256, created_by)
       values ($1, $2, $3, $4, 'report', $5, $6, $7, $8, $9, $10, $11)`,
      [
        id,
        `activity-${id.slice(0, 8)}`,
        input.title,
        `Recency fixture ${input.title}`,
        category,
        input.status ?? "published",
        input.createdAt,
        input.publishedAt ?? null,
        input.sourceMtime ?? null,
        input.sourceSha256 ?? null,
        owner.id,
      ],
    ),
  );
  return id;
}

/**
 * Test-only: pin the stored key so the order assertions are deterministic.
 *
 * `migrator` owns the table, but FORCE ROW LEVEL SECURITY applies the policies
 * to the owner and no policy names `migrator`, so an UPDATE there matches zero
 * rows. Disable the guard trigger as the owner, then write as `ingest_runtime`,
 * which can update the row, and fail if the pin did not land.
 */
async function setActivityAt(id: string, at: string): Promise<void> {
  await withTransaction(migratePool, async (client) => {
    await client.query("alter table public.items disable trigger items_activity_touch_trigger");
    await client.query("set local role ingest_runtime");
    const result = await client.query(
      "update public.items set activity_at = $2::timestamptz where id = $1::uuid",
      [id, at],
    );
    await client.query("reset role");
    await client.query("alter table public.items enable trigger items_activity_touch_trigger");
    expect(result.rowCount, `pin for ${id} updated no row`).toBe(1);
  });
}

async function activityAt(id: string): Promise<string> {
  const result = await withIngest(migratePool, (client) =>
    client.query<{ activity_at: Date }>(
      "select activity_at from public.items where id = $1::uuid",
      [id],
    ),
  );
  return result.rows[0]!.activity_at.toISOString();
}

async function readMigration(name: string): Promise<string> {
  return readFile(path.join(MIGRATIONS_DIR, name), "utf8");
}

beforeAll(async () => {
  owner = await ensureOwnerFixture(authPool);
}, 60_000);

afterAll(async () => {
  if (itemIds.length > 0) {
    await withIngest(migratePool, (client) =>
      client.query("delete from public.items where id = any($1::uuid[])", [itemIds]),
    ).catch(() => undefined);
  }
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("items.activity_at", () => {
  it("exists on a migrated database and is NOT NULL", async () => {
    const result = await migratePool.query<{
      column_name: string;
      data_type: string;
      is_nullable: string;
      column_default: string | null;
    }>(
      `select column_name, data_type, is_nullable, column_default
         from information_schema.columns
        where table_schema = 'public' and table_name = 'items'
          and column_name = 'activity_at'`,
    );
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      column_name: "activity_at",
      data_type: "timestamp with time zone",
      is_nullable: "NO",
    });
    expect(result.rows[0]!.column_default).toContain("clock_timestamp()");
  });

  it("up -> down -> up backfills the newest of the four times, capped at now()", async () => {
    const forward = await readMigration(FORWARD);
    const down = await readMigration(DOWN);

    await withRollback(migratePool, async (client) => {
      freshCategory("backfill");
      // One row whose four candidate times are four distinct instants, and the
      // changeset is the maximum, so dropping the changeset term changes the
      // answer. With `source_mtime` newest, the assertion held either way.
      const newestSource = randomUUID();
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at, published_at,
            source_mtime, source_sha256, created_by)
         values ($1, $2, 'Backfill fixture', 'report', $3, 'published',
                 '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z',
                 '2026-04-01T00:00:00Z', 'sha-old', $4)`,
        [newestSource, `backfill-${newestSource.slice(0, 8)}`, category, owner.id],
      );
      const changeset = await client.query<{ id: string }>(
        `insert into public.changesets (item_id, files, created_at)
         values ($1, '[]'::jsonb, '2026-05-01T00:00:00Z') returning id`,
        [newestSource],
      );
      await client.query(
        "update public.items set current_changeset_id = $2::uuid where id = $1::uuid",
        [newestSource, changeset.rows[0]!.id],
      );

      // A future source mtime must not put the key in the future.
      const futureSource = randomUUID();
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at, source_mtime,
            source_sha256, created_by)
         values ($1, $2, 'Future fixture', 'report', $3, 'draft',
                 '2026-01-01T00:00:00Z', '2099-01-01T00:00:00Z', 'sha-future', $4)`,
        [futureSource, `future-${futureSource.slice(0, 8)}`, category, owner.id],
      );
      await client.query("reset role");

      await client.query(down);
      const dropped = await client.query<{ present: boolean }>(
        "select to_regclass('public.items') is not null as present",
      );
      expect(dropped.rows[0]?.present).toBe(true);

      await client.query(forward);
      await client.query("set local role ingest_runtime");

      const backfilled = await client.query<{ id: string; activity_at: Date }>(
        `select id, activity_at from public.items where id = any($1::uuid[])`,
        [[newestSource, futureSource]],
      );
      const byId = new Map(backfilled.rows.map((row) => [row.id, row.activity_at.toISOString()]));
      // The current changeset (2026-05-01) is the newest of the four times, so
      // this value only appears when the backfill reads public.changesets.
      expect(byId.get(newestSource)).toBe("2026-05-01T00:00:00.000Z");
      const future = new Date(byId.get(futureSource)!);
      expect(future.getTime()).toBeLessThanOrEqual(Date.now());

      // The force that the backfill lifts is restored on both tables.
      const forced = await client.query<{ relname: string; relforcerowsecurity: boolean }>(
        `select relname, relforcerowsecurity
           from pg_class
          where oid in ('public.items'::regclass, 'public.changesets'::regclass)
          order by relname`,
      );
      expect(forced.rows).toEqual([
        { relname: "changesets", relforcerowsecurity: true },
        { relname: "items", relforcerowsecurity: true },
      ]);

      // The trigger is back with the column.
      await client.query(
        "update public.items set title = 'Metadata only' where id = $1::uuid",
        [newestSource],
      );
      const after = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [newestSource],
      );
      expect(after.rows[0]!.activity_at.toISOString()).toBe("2026-05-01T00:00:00.000Z");
    });
  });

  it("backfills a source write older than the row's creation to the creation time", async () => {
    const forward = await readMigration(FORWARD);
    const fix = await readMigration(FIX);
    const down = await readMigration(DOWN);

    await withRollback(migratePool, async (client) => {
      freshCategory("backfill-created");
      // Row 1 is the case the review measured: created after the source file
      // was written, with no current changeset and no publish. Its only two
      // candidate times are the creation (2026-06-01) and the source write
      // (2026-01-01), so the newest is the creation. An expression that
      // replaced `created_at` with the source term backfills this row 151 days
      // before it existed.
      //
      // 0017 carries the pre-fix backfill and cannot be edited after
      // application; 0018 applies the corrected raise-only expression on top.
      // The pair must end at the creation time for both rows.
      const withSource = randomUUID();
      // Row 2 has no source file at all. It passes on the old expression too,
      // and it pins the term that must stay NULL there: PostgreSQL `least` and
      // `greatest` ignore NULL arguments, so a bare `least(source_mtime, now())`
      // returns `now()`, wins the `greatest`, and stamps the row with the
      // migration clock instead of its creation.
      const withoutSource = randomUUID();
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at, source_mtime,
            source_sha256, created_by)
         values ($1, $2, 'Created after source', 'report', $3, 'draft',
                 '2026-06-01T00:00:00Z', '2026-01-01T00:00:00Z', 'sha-created', $4),
                ($5, $6, 'Created without source', 'report', $3, 'draft',
                 '2026-06-01T00:00:00Z', null, null, $4)`,
        [
          withSource,
          `backfill-created-${withSource.slice(0, 8)}`,
          category,
          owner.id,
          withoutSource,
          `backfill-nosrc-${withoutSource.slice(0, 8)}`,
        ],
      );
      await client.query("reset role");

      await client.query(down);
      await client.query(forward);
      await client.query(fix);
      await client.query("set local role ingest_runtime");

      const backfilled = await client.query<{ id: string; activity_at: Date }>(
        "select id, activity_at from public.items where id = any($1::uuid[])",
        [[withSource, withoutSource]],
      );
      const byId = new Map(backfilled.rows.map((row) => [row.id, row.activity_at.toISOString()]));
      expect(byId.get(withSource)).toBe("2026-06-01T00:00:00.000Z");
      expect(byId.get(withoutSource)).toBe("2026-06-01T00:00:00.000Z");
      await client.query("reset role");
    });
  });

  it("raise-only holds: a re-apply never lowers a key that already holds a later instant", async () => {
    const forward = await readMigration(FORWARD);
    const down = await readMigration(DOWN);
    const fix = await readMigration(FIX);

    await withRollback(migratePool, async (client) => {
      freshCategory("raise-only");
      // Created 2026-01-01 with no source write, no publish and no changeset,
      // so the corrected expression computes the creation time.
      const item = randomUUID();
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at,
            source_sha256, created_by)
         values ($1, $2, 'Raise-only fixture', 'report', $3, 'draft',
                 '2026-01-01T00:00:00Z', 'sha-raise', $4)`,
        [item, `raise-only-${item.slice(0, 8)}`, category, owner.id],
      );
      await client.query("reset role");

      await client.query(down);
      await client.query(forward);

      // Pin the key to a LATER instant than the corrected expression computes,
      // the way a row the trigger already moved forward would. The raise-only
      // predicate must leave it untouched on a re-apply; without the predicate
      // the re-apply drags it back down to the computed value.
      await client.query("alter table public.items disable trigger items_activity_touch_trigger");
      await client.query("set local role ingest_runtime");
      const pinned = await client.query(
        "update public.items set activity_at = '2026-06-01T00:00:00Z' where id = $1::uuid",
        [item],
      );
      expect(pinned.rowCount, `pin for ${item} updated no row`).toBe(1);
      await client.query("reset role");
      await client.query("alter table public.items enable trigger items_activity_touch_trigger");

      // Re-apply the corrected file, the way a database that already ran it would.
      await client.query(fix);

      await client.query("set local role ingest_runtime");
      const after = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [item],
      );
      await client.query("reset role");
      expect(after.rows[0]!.activity_at.toISOString()).toBe("2026-06-01T00:00:00.000Z");
    });
  });

  it("the outer now() cap holds: a future created_at is capped at the run clock", async () => {
    const forward = await readMigration(FORWARD);
    const down = await readMigration(DOWN);
    const fix = await readMigration(FIX);

    await withRollback(migratePool, async (client) => {
      freshCategory("future-cap");
      // A future created_at makes the greatest() term land past the clock. The
      // source term is already capped by its own inner least, so created_at is
      // the term that exercises the outer least(..., now()).
      const item = randomUUID();
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at,
            source_sha256, created_by)
         values ($1, $2, 'Future created fixture', 'report', $3, 'draft',
                 '2099-01-01T00:00:00Z', 'sha-future-created', $4)`,
        [item, `future-created-${item.slice(0, 8)}`, category, owner.id],
      );
      await client.query("reset role");

      await client.query(down);
      await client.query(forward);
      await client.query(fix);

      const runClock = await client.query<{ run_clock: Date }>("select now() as run_clock");
      const runClockMs = runClock.rows[0]!.run_clock.getTime();
      await client.query("set local role ingest_runtime");
      const after = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [item],
      );
      await client.query("reset role");
      const afterMs = new Date(after.rows[0]!.activity_at).getTime();
      // The key is the run clock, not the future created_at. Deleting the outer
      // least(..., now()) stores 2099 and this assertion fails.
      expect(afterMs).toBeLessThanOrEqual(runClockMs);
      expect(after.rows[0]!.activity_at.toISOString()).not.toBe("2099-01-01T00:00:00.000Z");
    });
  });

  it("recomputes a stale key on a re-apply instead of only filling NULLs", async () => {
    const forward = await readMigration(FORWARD);
    const down = await readMigration(DOWN);

    await withRollback(migratePool, async (client) => {
      freshCategory("recompute");
      const item = randomUUID();
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at, published_at,
            source_sha256, created_by)
         values ($1, $2, 'Recompute fixture', 'report', $3, 'draft',
                 '2026-01-01T00:00:00Z', null, 'sha-recompute', $4)`,
        [item, `recompute-${item.slice(0, 8)}`, category, owner.id],
      );
      const changeset = await client.query<{ id: string }>(
        `insert into public.changesets (item_id, files, created_at)
         values ($1, '[]'::jsonb, '2026-06-01T00:00:00Z') returning id`,
        [item],
      );
      await client.query(
        "update public.items set current_changeset_id = $2::uuid where id = $1::uuid",
        [item, changeset.rows[0]!.id],
      );
      await client.query("reset role");

      await client.query(down);
      await client.query(forward);
      await client.query("set local role ingest_runtime");
      const first = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [item],
      );
      expect(first.rows[0]!.activity_at.toISOString()).toBe("2026-06-01T00:00:00.000Z");

      // Reproduce the key the broken backfill wrote (no changeset term), then
      // re-apply the file the way a deployment that already ran it would.
      await client.query("reset role");
      await client.query("alter table public.items disable trigger items_activity_touch_trigger");
      await client.query("set local role ingest_runtime");
      await client.query(
        "update public.items set activity_at = '2026-01-01T00:00:00Z' where id = $1::uuid",
        [item],
      );
      await client.query("reset role");
      await client.query("alter table public.items enable trigger items_activity_touch_trigger");

      await client.query(forward);
      await client.query("set local role ingest_runtime");
      const repaired = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [item],
      );
      expect(repaired.rows[0]!.activity_at.toISOString()).toBe("2026-06-01T00:00:00.000Z");
      await client.query("reset role");
    });
  });

  it("moves the key for a content revision and a publish, and keeps it otherwise", async () => {
    freshCategory("trigger");
    const item = await insertItem({
      title: "Trigger fixture",
      createdAt: "2026-01-01T00:00:00Z",
    });
    await setActivityAt(item, "2026-01-10T00:00:00Z");

    const before = await activityAt(item);
    const changeset = await withIngest(migratePool, (client) =>
      client.query<{ id: string }>(
        `insert into public.changesets (item_id, files, created_at)
         values ($1, '[]'::jsonb, now()) returning id`,
        [item],
      ),
    );
    await withIngest(migratePool, (client) =>
      client.query("update public.items set current_changeset_id = $2::uuid where id = $1::uuid", [
        item,
        changeset.rows[0]!.id,
      ]),
    );
    const afterRevision = await activityAt(item);
    expect(new Date(afterRevision).getTime()).toBeGreaterThan(new Date(before).getTime());

    // A metadata-only edit does not move the key.
    await withIngest(migratePool, (client) =>
      client.query("update public.items set title = 'Trigger fixture renamed' where id = $1::uuid", [
        item,
      ]),
    );
    expect(await activityAt(item)).toBe(afterRevision);

    // An unchanged ingester re-scan (updated_at only) does not move it.
    await withIngest(migratePool, (client) =>
      client.query("update public.items set updated_at = now() where id = $1::uuid", [item]),
    );
    expect(await activityAt(item)).toBe(afterRevision);

    // A publish moves a draft.
    const draft = await insertItem({
      title: "Publish fixture",
      createdAt: "2026-01-02T00:00:00Z",
      status: "draft",
      publishedAt: null,
    });
    await setActivityAt(draft, "2026-01-05T00:00:00Z");
    await withIngest(migratePool, (client) =>
      client.query(
        "update public.items set status = 'published', published_at = now() where id = $1::uuid",
        [draft],
      ),
    );
    expect(new Date(await activityAt(draft)).getTime()).toBeGreaterThan(
      new Date("2026-01-05T00:00:00Z").getTime(),
    );
  });

  it("moves the key to the source write time when the ingested bytes change", async () => {
    freshCategory("source-rewrite");
    const item = await insertItem({
      title: "Source rewrite fixture",
      createdAt: "2026-01-01T00:00:00Z",
      sourceMtime: "2026-01-02T00:00:00Z",
      sourceSha256: "sha-before",
    });
    // Pin a key that neither the source write time nor the clock produced, so
    // the assertion below can only pass if the rewrite branch ran.
    await setActivityAt(item, "2026-01-09T00:00:00Z");

    // An ingester re-scan that found different bytes: the same item, a new
    // digest and a new file write time. No changeset and no publish, so the
    // first trigger branch cannot fire.
    await withIngest(migratePool, (client) =>
      client.query(
        "update public.items set source_sha256 = $2, source_mtime = $3::timestamptz where id = $1::uuid",
        [item, "sha-after", "2026-01-03T00:00:00Z"],
      ),
    );

    const rewritten = await activityAt(item);
    // least(source_mtime, now()): the file write time, which is in the past,
    // not the transaction clock and not the pinned value.
    expect(rewritten).toBe("2026-01-03T00:00:00.000Z");
    expect(rewritten).not.toBe("2026-01-09T00:00:00.000Z");
  });

  it("backs both recency sorts with an index at the default planner setting", async () => {
    const indexes = await migratePool.query<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
        where schemaname = 'public' and tablename = 'items'
          and indexname in ('items_activity_idx', 'items_added_idx')
        order by indexname`,
    );
    expect(indexes.rows.map((row) => row.indexname)).toEqual([
      "items_activity_idx",
      "items_added_idx",
    ]);
    expect(indexes.rows[0]!.indexdef).toContain("activity_at DESC");
    expect(indexes.rows[1]!.indexdef).toContain("created_at DESC");
    expect(indexes.rows[1]!.indexdef).toContain("source_mtime DESC NULLS LAST");

    await withRollback(migratePool, async (client) => {
      freshCategory("index");
      await client.query("set local role ingest_runtime");
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at,
            source_mtime, source_sha256, created_by)
         select gen_random_uuid(),
                'index-' || g,
                'Index fixture ' || g,
                'report',
                $1,
                'published',
                now() - make_interval(secs => g),
                now() - make_interval(secs => g * 2),
                'sha-' || g,
                $2
           from generate_series(1, 20000) as g`,
        [category, owner.id],
      );
      await client.query("reset role");
      await client.query("analyze public.items");

      // Explain the statement getLibrary actually runs at the planner's default
      // settings. The exact total is a scalar subquery; only the page sort must
      // be index-backed. The harness owner pool connects as `migrator`, which is
      // not a member of `authenticated`, so explain as the read role it can
      // assume; the request role picks the same plan (checked in the fix pass).
      await client.query("set local role ingest_runtime");
      for (const [sort, index] of [
        ["newest", "items_activity_idx"],
        ["added", "items_added_idx"],
      ] as const) {
        const page = buildLibraryPageQuery({
          sort,
          q: "",
          category: "",
          type: "",
          userId: owner.id,
          cursor: null,
          limit: 60,
        });
        const explained = await client.query<{ "QUERY PLAN": string }>(
          `explain (costs off) ${page.text}`,
          page.values,
        );
        const plan = explained.rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(plan, `${sort} plan`).toMatch(
          new RegExp(`Index(?: Only)? Scan using ${index}`),
        );
        expect(plan, `${sort} plan must not sort`).not.toMatch(/\bSort\b/);
        expect(plan, `${sort} plan must not scan items i`).not.toContain("Seq Scan on items i");
      }
    });
  }, 120_000);

  it("returns activity_at on every Library item and sorts by Date added", async () => {
    freshCategory("library");
    const oldest = await insertItem({
      title: "Recency oldest",
      createdAt: "2026-01-01T00:00:00Z",
    });
    const middle = await insertItem({
      title: "Recency middle",
      createdAt: "2026-01-02T00:00:00Z",
    });
    const newest = await insertItem({
      title: "Recency newest",
      createdAt: "2026-01-03T00:00:00Z",
    });
    // Deliberately disagree with the created_at order. If the pins do not land,
    // the insert trigger leaves every key at its own transaction clock, which
    // follows the insertion order and would make Latest activity match Date
    // added.
    await setActivityAt(oldest, "2026-03-01T00:00:00Z");
    await setActivityAt(middle, "2026-02-01T00:00:00Z");
    await setActivityAt(newest, "2026-01-10T00:00:00Z");

    const added = await getLibrary(owner.id, { category, sort: "added" });
    expect(added.items.length).toBe(3);
    expect(added.items.every((item) => typeof item.activityAt === "string")).toBe(true);
    expect(added.items.map((item) => item.title)).toEqual([
      "Recency newest",
      "Recency middle",
      "Recency oldest",
    ]);

    // The pinned keys put the oldest-created item first under Latest activity,
    // so the two sorts disagree. That only holds when the pins landed.
    const pinned = await getLibrary(owner.id, { category, sort: "newest" });
    expect(pinned.items.map((item) => item.title)).toEqual([
      "Recency oldest",
      "Recency middle",
      "Recency newest",
    ]);
    expect(pinned.items.map((item) => item.id)).not.toEqual(
      added.items.map((item) => item.id),
    );

    // A revision moves the item under Latest activity, not under Date added.
    const changeset = await withIngest(migratePool, (client) =>
      client.query<{ id: string }>(
        `insert into public.changesets (item_id, files, created_at)
         values ($1, '[]'::jsonb, now()) returning id`,
        [newest],
      ),
    );
    await withIngest(migratePool, (client) =>
      client.query("update public.items set current_changeset_id = $2::uuid where id = $1::uuid", [
        newest,
        changeset.rows[0]!.id,
      ]),
    );

    const latest = await getLibrary(owner.id, { category, sort: "newest" });
    expect(latest.items.map((item) => item.title)).toEqual([
      "Recency newest",
      "Recency oldest",
      "Recency middle",
    ]);
    expect(latest.items[0]!.activityAt > latest.items[1]!.activityAt).toBe(true);

    const addedAgain = await getLibrary(owner.id, { category, sort: "added" });
    expect(addedAgain.items.map((item) => item.title)).toEqual([
      "Recency newest",
      "Recency middle",
      "Recency oldest",
    ]);
    expect(addedAgain.items.map((item) => item.id)).not.toEqual(
      latest.items.map((item) => item.id),
    );
  });

  it("pages the newest, oldest and Date added sorts with no duplicate and no gap", async () => {
    freshCategory("paging");
    const created = [
      "2026-01-01T00:00:00Z",
      "2026-01-02T00:00:00Z",
      "2026-01-03T00:00:00Z",
      "2026-01-04T00:00:00Z",
      "2026-01-04T00:00:00Z", // tie with the previous row, ordered by source_mtime
      "2026-01-05T00:00:00Z",
      "2026-01-06T00:00:00Z",
    ];
    const activity = [
      "2026-06-01T00:00:00Z",
      "2026-05-01T00:00:00Z",
      "2026-04-01T00:00:00Z",
      "2026-03-01T00:00:00Z",
      "2026-02-01T00:00:00Z",
      "2026-01-15T00:00:00Z",
      "2026-01-10T00:00:00Z",
    ];
    const ids: string[] = [];
    for (let index = 0; index < created.length; index += 1) {
      const id = await insertItem({
        title: `Paging ${index}`,
        createdAt: created[index]!,
        sourceMtime: index === 4 ? "2026-01-05T00:00:00Z" : null,
      });
      await setActivityAt(id, activity[index]!);
      ids.push(id);
    }

    // The three sorts keyed on a timestamp. `oldest` walks the same activity
    // index backwards, so its first four rows are the reverse of the pinned
    // keys and land on the same four ids as `added` in this fixture. `title`
    // and `recently-read` are paged below.
    for (const sort of ["newest", "oldest", "added"] as const) {
      const all = await getLibrary(owner.id, { category, sort, limit: 50 });
      expect(all.items.length).toBe(7);
      const first = await getLibrary(owner.id, { category, sort, limit: 2 });
      expect(first.items.length).toBe(2);
      expect(first.nextCursor).toBeTruthy();
      const second = await getLibrary(owner.id, {
        category,
        sort,
        limit: 2,
        cursor: first.nextCursor!,
      });
      expect(second.items.length).toBe(2);

      const paged = [...first.items, ...second.items].map((item) => item.id);
      expect(new Set(paged).size).toBe(paged.length);
      expect(paged).toEqual(all.items.slice(0, 4).map((item) => item.id));
      expect(paged).toEqual(
        sort === "newest" ? ids.slice(0, 4) : [ids[6], ids[5], ids[4], ids[3]],
      );
    }

    // The cursor rewrite also touches title and recently-read; page them so a
    // predicate that only worked as a subquery column cannot regress.
    const byTitle = await getLibrary(owner.id, { category, sort: "title", limit: 50 });
    const titleFirst = await getLibrary(owner.id, { category, sort: "title", limit: 2 });
    const titleSecond = await getLibrary(owner.id, {
      category,
      sort: "title",
      limit: 2,
      cursor: titleFirst.nextCursor!,
    });
    const pagedByTitle = [...titleFirst.items, ...titleSecond.items].map((item) => item.id);
    expect(new Set(pagedByTitle).size).toBe(pagedByTitle.length);
    expect(pagedByTitle).toEqual(byTitle.items.slice(0, 4).map((item) => item.id));

    // Five read rows and two unread rows. A page of six ends on an unread row,
    // so the second page exercises the null-key cursor branch.
    await withTransaction(appPool, async (client) => {
      await client.query("set local role authenticated");
      await client.query("select set_config('app.user_id', $1, true)", [owner.id]);
      for (let index = 0; index < 5; index += 1) {
        await client.query(
          `insert into public.read_state (user_id, item_id, progress, last_read_at)
           values ($1::uuid, $2::uuid, 0.5, $3::timestamptz)`,
          [owner.id, ids[index], `2026-07-0${index + 1}T00:00:00Z`],
        );
      }
    });
    const byRead = await getLibrary(owner.id, { category, sort: "recently-read", limit: 50 });
    const readFirst = await getLibrary(owner.id, { category, sort: "recently-read", limit: 6 });
    expect(readFirst.items.length).toBe(6);
    expect(readFirst.nextCursor).toBeTruthy();
    const readSecond = await getLibrary(owner.id, {
      category,
      sort: "recently-read",
      limit: 6,
      cursor: readFirst.nextCursor!,
    });
    const pagedByRead = [...readFirst.items, ...readSecond.items].map((item) => item.id);
    expect(new Set(pagedByRead).size).toBe(pagedByRead.length);
    expect(pagedByRead).toEqual(byRead.items.map((item) => item.id));
  }, 60_000);

  it("breaks a cursor tie on the row id for Date added and Latest activity", async () => {
    // Both predicates order a tie group by `i.id` and use `i.id > <cursor id>`
    // to step past the row the page ended on. Flipping either comparison to
    // `i.id <` must drop the next row, so each page below starts inside a tie
    // group and ends on its last row.
    freshCategory("cursor-tie");
    const tie = "2026-02-02T00:00:00Z";
    const addedLow = await insertItem({
      title: "Added tie low",
      createdAt: tie,
      sourceMtime: tie,
    });
    const addedHigh = await insertItem({
      title: "Added tie high",
      createdAt: tie,
      sourceMtime: tie,
    });
    await insertItem({ title: "Added tie other", createdAt: "2026-02-01T00:00:00Z" });
    // `added` orders on created_at desc, source_mtime desc nulls last, id asc,
    // so the two rows sharing both times come first, ordered by id.
    const [addedFirst, addedSecond] = [addedLow, addedHigh].sort();

    const addedPage = await getLibrary(owner.id, { category, sort: "added", limit: 1 });
    expect(addedPage.items.map((item) => item.id)).toEqual([addedFirst]);
    expect(addedPage.nextCursor).toBeTruthy();
    const addedNext = await getLibrary(owner.id, {
      category,
      sort: "added",
      limit: 1,
      cursor: addedPage.nextCursor!,
    });
    expect(addedNext.items.map((item) => item.id)).toEqual([addedSecond]);

    // Latest activity orders on activity_at desc, id asc. Two rows pinned to
    // one instant tie, and the page ends inside that tie group.
    freshCategory("cursor-tie-activity");
    const shared = "2026-03-01T00:00:00Z";
    const activityLow = await insertItem({
      title: "Activity tie low",
      createdAt: "2026-02-01T00:00:00Z",
    });
    const activityHigh = await insertItem({
      title: "Activity tie high",
      createdAt: "2026-02-02T00:00:00Z",
    });
    await setActivityAt(activityLow, shared);
    await setActivityAt(activityHigh, shared);
    const [activityFirst, activitySecond] = [activityLow, activityHigh].sort();

    const activityPage = await getLibrary(owner.id, { category, sort: "newest", limit: 1 });
    expect(activityPage.items.map((item) => item.id)).toEqual([activityFirst]);
    expect(activityPage.nextCursor).toBeTruthy();
    const activityNext = await getLibrary(owner.id, {
      category,
      sort: "newest",
      limit: 1,
      cursor: activityPage.nextCursor!,
    });
    expect(activityNext.items.map((item) => item.id)).toEqual([activitySecond]);
  });

  it("expires a v:1 cursor instead of paging a mixed sort key", async () => {
    freshCategory("legacy-cursor");
    for (let index = 0; index < 4; index += 1) {
      const id = await insertItem({
        title: `Legacy cursor ${index}`,
        createdAt: `2026-01-0${index + 1}T00:00:00Z`,
      });
      await setActivityAt(id, `2026-02-0${index + 1}T00:00:00Z`);
    }

    // Build the legacy cursor from a real first page. An earlier build hashed
    // an empty category into the fingerprint and keyed on "0", which lies
    // before every row, so the accepted and the rejected path both returned an
    // empty page and removing the version guard changed nothing.
    const first = await getLibrary(owner.id, { category, sort: "newest", limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();

    const payload = JSON.parse(
      Buffer.from(first.nextCursor!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(payload.v).toBe(2);
    const legacy = Buffer.from(
      JSON.stringify({ ...payload, v: 1 }),
      "utf8",
    ).toString("base64url");

    // The same cursor with its version intact pages the rest of the list, so
    // the empty result below can only come from the version guard.
    const accepted = await getLibrary(owner.id, {
      category,
      sort: "newest",
      limit: 2,
      cursor: first.nextCursor!,
    });
    expect(accepted.items).toHaveLength(2);
    expect(accepted.total).toBe(4);

    const rejected = await getLibrary(owner.id, {
      category,
      sort: "newest",
      limit: 2,
      cursor: legacy,
    });
    // A rejected cursor is not the first page: it is an empty page with a zero
    // total, which the Library renders as the expired-cursor state.
    expect(rejected.items).toEqual([]);
    expect(rejected.total).toBe(0);
    expect(rejected.nextCursor).toBeNull();
  });
});

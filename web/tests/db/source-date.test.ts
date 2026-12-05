/**
 * Per-item source-date switch evidence (migration 0020, briefing-portal#20).
 *
 * The switch is the owner decision that resolves the 0018 contradiction: an
 * insert starts at its arrival unless the item carries the switch, and the
 * switch starts it at the source file's own write time, capped at the clock.
 * Fixtures are written as the BYPASSRLS ingest role, the way the ingester
 * writes them; every assertion reads the stored row back.
 *
 * The create-path tests (the first three) are the red/green proof: at base
 * 93c3319 the columns do not exist and the inserts fail; at the head that
 * carries 0020 they pass.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRollback } from "../harness/db";
import { ensureOwnerFixture, withIngest, type OwnerFixture } from "../harness/fixtures";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = path.resolve(WEB_ROOT, "../db/migrations");
const FORWARD = "0020_item_source_date.sql";
const DOWN = "0020_item_source_date_down.sql";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const category = `sourcedate-${randomUUID().slice(0, 8)}`;
const itemIds: string[] = [];
let owner: OwnerFixture;

type InsertInput = {
  title: string;
  createdAt: string;
  status?: "draft" | "published";
  publishedAt?: string | null;
  sourceMtime?: string | null;
  sourceSha256?: string | null;
  honorSourceDate?: boolean;
};

/** Insert one item as the ingest role, the way the ingester writes a file. */
async function insertItem(input: InsertInput): Promise<string> {
  const id = randomUUID();
  itemIds.push(id);
  await withIngest(migratePool, (client) =>
    client.query(
      `insert into public.items
         (id, slug, title, summary, type, category, status, created_at,
          published_at, source_mtime, source_sha256, created_by, honor_source_date)
       values ($1, $2, $3, $4, 'report', $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        id,
        `sourcedate-${id.slice(0, 8)}`,
        input.title,
        `Source-date fixture ${input.title}`,
        category,
        input.status ?? "published",
        input.createdAt,
        input.publishedAt ?? null,
        input.sourceMtime ?? null,
        input.sourceSha256 ?? null,
        owner.id,
        input.honorSourceDate ?? false,
      ],
    ),
  );
  return id;
}

type ItemState = {
  activityAt: string;
  sourceDate: string | null;
  honorSourceDate: boolean;
};

async function readState(id: string): Promise<ItemState> {
  const result = await withIngest(migratePool, (client) =>
    client.query<{
      activity_at: Date;
      source_date: Date | null;
      honor_source_date: boolean;
    }>(
      "select activity_at, source_date, honor_source_date from public.items where id = $1::uuid",
      [id],
    ),
  );
  const row = result.rows[0]!;
  return {
    activityAt: row.activity_at.toISOString(),
    sourceDate: row.source_date?.toISOString() ?? null,
    honorSourceDate: row.honor_source_date,
  };
}

async function updateItem(id: string, sql: string, params: unknown[] = []): Promise<void> {
  await withIngest(migratePool, (client) => client.query(sql, params));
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

describe("items source-date switch (0020)", () => {
  it("insert with the switch on and an older source time stores the source time capped at now", async () => {
    const item = await insertItem({
      title: "Honored source",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-02T00:00:00Z",
      sourceSha256: "sha-honored",
      honorSourceDate: true,
    });
    const state = await readState(item);
    expect(state.honorSourceDate).toBe(true);
    expect(state.activityAt).toBe("2026-01-02T00:00:00.000Z");
    expect(state.sourceDate).toBe("2026-01-02T00:00:00.000Z");
  });

  it("caps a future source time at the clock on insert", async () => {
    const item = await insertItem({
      title: "Future source",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2099-01-01T00:00:00Z",
      sourceSha256: "sha-future",
      honorSourceDate: true,
    });
    const state = await readState(item);
    const now = Date.now();
    expect(new Date(state.activityAt).getTime()).toBeLessThanOrEqual(now + 5_000);
    expect(new Date(state.sourceDate!).getTime()).toBeLessThanOrEqual(now + 5_000);
  });

  it("insert with the switch off starts at creation, not the source write time", async () => {
    const item = await insertItem({
      title: "Arrival dated",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-02T00:00:00Z",
      sourceSha256: "sha-arrival",
    });
    const state = await readState(item);
    expect(state.honorSourceDate).toBe(false);
    expect(state.activityAt).toBe("2026-06-01T00:00:00.000Z");
    expect(state.sourceDate).toBeNull();
  });

  it("insert with the switch on but no source time starts at creation and records nothing", async () => {
    const item = await insertItem({
      title: "No source time",
      createdAt: "2026-06-01T00:00:00Z",
      honorSourceDate: true,
    });
    const state = await readState(item);
    expect(state.activityAt).toBe("2026-06-01T00:00:00.000Z");
    expect(state.sourceDate).toBeNull();
  });

  it("flipping the switch on for a dormant row retimes the key to the source date", async () => {
    const item = await insertItem({
      title: "Dormant flip",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-dormant",
    });
    const before = await readState(item);
    expect(before.activityAt).toBe("2026-06-01T00:00:00.000Z");

    await updateItem(
      item,
      "update public.items set honor_source_date = true where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(after.honorSourceDate).toBe(true);
    expect(after.sourceDate).toBe("2026-01-01T00:00:00.000Z");
    expect(after.activityAt).toBe("2026-01-01T00:00:00.000Z");
  });

  it("flipping the switch on for a row with later activity records source_date and keeps the key", async () => {
    const item = await insertItem({
      title: "Active flip",
      createdAt: "2026-06-01T00:00:00Z",
      status: "draft",
      publishedAt: null,
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-active",
    });
    // A publish is real activity: the key leaves creation.
    await updateItem(
      item,
      "update public.items set status = 'published', published_at = now() where id = $1::uuid",
      [item],
    );
    const before = await readState(item);
    expect(new Date(before.activityAt).getTime()).toBeGreaterThan(
      new Date("2026-06-01T00:00:00Z").getTime(),
    );

    await updateItem(
      item,
      "update public.items set honor_source_date = true where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(after.sourceDate).toBe("2026-01-01T00:00:00.000Z");
    expect(after.activityAt).toBe(before.activityAt);
  });

  it("a later publish on a switched-on row moves the key and source_date still shows", async () => {
    const item = await insertItem({
      title: "Switched-on publish",
      createdAt: "2026-06-01T00:00:00Z",
      status: "draft",
      publishedAt: null,
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-publish",
      honorSourceDate: true,
    });
    const before = await readState(item);
    expect(before.activityAt).toBe("2026-01-01T00:00:00.000Z");
    expect(before.sourceDate).toBe("2026-01-01T00:00:00.000Z");

    await updateItem(
      item,
      "update public.items set status = 'published', published_at = now() where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(new Date(after.activityAt).getTime()).toBeGreaterThan(
      new Date("2026-06-01T00:00:00Z").getTime(),
    );
    expect(after.sourceDate).toBe("2026-01-01T00:00:00.000Z");
  });

  it("flipping the switch off clears source_date and leaves the key", async () => {
    const item = await insertItem({
      title: "Flip off",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-off",
      honorSourceDate: true,
    });
    const before = await readState(item);
    expect(before.sourceDate).toBe("2026-01-01T00:00:00.000Z");

    await updateItem(
      item,
      "update public.items set honor_source_date = false where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(after.honorSourceDate).toBe(false);
    expect(after.sourceDate).toBeNull();
    expect(after.activityAt).toBe(before.activityAt);
  });

  it("keeps the recorded source date when a later update carries a newer source_mtime", async () => {
    // The create-only semantics: the source date is copied from source_mtime
    // at the honoured moment. A re-ingest of the same file with changed bytes
    // moves the activity key (the unchanged source-rewrite rule) but cannot
    // retime the recorded original date.
    const item = await insertItem({
      title: "Re-ingest preservation",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-before",
      honorSourceDate: true,
    });
    const before = await readState(item);
    expect(before.sourceDate).toBe("2026-01-01T00:00:00.000Z");

    await updateItem(
      item,
      "update public.items set source_sha256 = $2, source_mtime = $3::timestamptz where id = $1::uuid",
      [item, "sha-after", "2026-02-01T00:00:00Z"],
    );
    const after = await readState(item);
    expect(after.sourceDate).toBe("2026-01-01T00:00:00.000Z");
    // The key itself moves to the new file write time: the source-rewrite
    // rule is unchanged by 0020.
    expect(after.activityAt).toBe("2026-02-01T00:00:00.000Z");
  });

  it("preserves the recorded source date across an update with no source field", async () => {
    const item = await insertItem({
      title: "Metadata preservation",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-meta",
      honorSourceDate: true,
    });
    const before = await readState(item);

    await updateItem(
      item,
      "update public.items set title = 'Metadata preservation renamed', updated_at = now() where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(after.sourceDate).toBe(before.sourceDate);
    expect(after.activityAt).toBe(before.activityAt);
  });

  it("overwrites a direct write to source_date with the stored value", async () => {
    // The trigger owns the column: an UPDATE that tries to set source_date
    // directly is overwritten with the stored value while the switch is
    // unchanged. Removing the preservation branch would let this write stick.
    const item = await insertItem({
      title: "Direct write refusal",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-direct",
      honorSourceDate: true,
    });
    const before = await readState(item);
    expect(before.sourceDate).toBe("2026-01-01T00:00:00.000Z");

    await updateItem(
      item,
      "update public.items set source_date = '2026-03-01T00:00:00Z'::timestamptz where id = $1::uuid",
      [item],
    );
    const after = await readState(item);
    expect(after.sourceDate).toBe("2026-01-01T00:00:00.000Z");
  });

  it("orders a switched-on row by its source date and a switched-off row by arrival", async () => {
    // Both rows were created 2026-06-01 with the same source write time. The
    // recency index orders on activity_at: the switched-on row carries its
    // source date (2026-01-01), the switched-off row its arrival (2026-06-01).
    const honored = await insertItem({
      title: "Order honored",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-order-honored",
      honorSourceDate: true,
    });
    const arrival = await insertItem({
      title: "Order arrival",
      createdAt: "2026-06-01T00:00:00Z",
      sourceMtime: "2026-01-01T00:00:00Z",
      sourceSha256: "sha-order-arrival",
    });
    const honoredState = await readState(honored);
    const arrivalState = await readState(arrival);
    expect(honoredState.activityAt).toBe("2026-01-01T00:00:00.000Z");
    expect(arrivalState.activityAt).toBe("2026-06-01T00:00:00.000Z");
    expect(new Date(honoredState.activityAt).getTime()).toBeLessThan(
      new Date(arrivalState.activityAt).getTime(),
    );
  });

  it("round-trips 0020 down and up inside one transaction", async () => {
    const forward = await readMigration(FORWARD);
    const down = await readMigration(DOWN);

    await withRollback(migratePool, async (client) => {
      await client.query(down);
      const dropped = await client.query<{ present: boolean }>(
        `select exists (
           select 1 from information_schema.columns
            where table_schema = 'public' and table_name = 'items'
              and column_name = 'honor_source_date'
         ) as present`,
      );
      expect(dropped.rows[0]?.present).toBe(false);

      // The 0017 trigger rule is back: an insert with an old source_mtime
      // takes the source write time again, and the columns are gone.
      await client.query("set local role ingest_runtime");
      const id = randomUUID();
      await client.query(
        `insert into public.items
           (id, slug, title, type, category, status, created_at, source_mtime,
            source_sha256, created_by)
         values ($1, $2, 'Rollback fixture', 'report', $3, 'published',
                 '2026-06-01T00:00:00Z', '2026-01-01T00:00:00Z', 'sha-rollback', $4)`,
        [id, `rollback-${id.slice(0, 8)}`, category, owner.id],
      );
      const legacy = await client.query<{ activity_at: Date }>(
        "select activity_at from public.items where id = $1::uuid",
        [id],
      );
      expect(legacy.rows[0]!.activity_at.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      itemIds.push(id);
      await client.query("reset role");

      await client.query(forward);
      const restored = await client.query<{ present: boolean }>(
        `select exists (
           select 1 from information_schema.columns
            where table_schema = 'public' and table_name = 'items'
              and column_name = 'source_date'
         ) as present`,
      );
      expect(restored.rows[0]?.present).toBe(true);
    });
  });
});

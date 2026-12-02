/**
 * Shared mechanics for the local and public demo seeders.
 *
 * Everything here writes synthetic content from `demo-content.ts`. Item,
 * collection and storage keys are fixed, so reruns update the same rows and
 * overwrite the same keys. Changesets are append-only: their ids combine the
 * item id with a digest of the immutable payload, so unchanged content reuses
 * its row while changed content adds a new one and leaves the old one intact.
 */
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { Pool, type PoolClient, type QueryResultRow } from "pg";
import {
  CONTENT_CONTRACT_SCHEMA_VERSION,
  extractBlocks,
  validateSemanticDocument,
} from "../lib/content-contract";
import {
  DEMO_COLLECTION,
  type DemoCollection,
  type DemoItem,
} from "./demo-content";

export const DEFAULT_STORAGE_ROOT = "./.data/content";
export const DEMO_LOCK_KEY = 7_642_071_500_103;

type IdRow = { id: string };

export type DbFile = {
  path: string;
  blob_key: string;
  sha256: string;
  bytes: number;
  contentType: string;
  change: "added";
};

export type PreparedItem = DemoItem & {
  dbFiles: DbFile[];
  searchText: string;
};

export type SeedCatalogueOptions = {
  /** Collection visibility. The local demo keeps its existing private value. */
  collectionVisibility?: "private" | "members";
  /** Legacy collection id; applies only to the default single collection. */
  collectionId?: string;
  /** Collections to seed. Omit to keep the legacy private demo library. */
  collections?: readonly DemoCollection[];
  /**
   * Delete demo-owned items that are no longer in the supplied item list.
   *
   * Runs inside the seed transaction after every current item and collection is
   * written, so a failed seed rolls back with the old content still intact.
   * Only rows marked `provenance.demo = true` are eligible; user-created items
   * are never touched. Off by default.
   */
  pruneDemoItems?: boolean;
};

/** Stable UUID for a labelled demo entity. */
export function demoUuid(label: string): string {
  const hex = createHash("sha256").update(`briefing-portal-demo:${label}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(
    17,
    20,
  )}-${hex.slice(20, 32)}`;
}

/**
 * Storage keys always live under `demo/`. The path is validated before it is
 * used by either the local writer or the Blob writer.
 */
export function storageKey(slug: string, filePath: string): string {
  if (
    !filePath ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    filePath.includes("\0") ||
    filePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new Error(`unsafe demo bundle path: ${filePath}`);
  }
  return `demo/${slug}/${filePath}`;
}

/**
 * Digest of the immutable changeset payload for a demo item: sorted file paths
 * with their hashes and content types, the block ids, the content kind and the
 * schema version. Identical content always yields the same digest, so a rerun
 * reuses the same changeset row; any content change yields a new one.
 */
export function demoChangesetDigest(
  item: Pick<PreparedItem, "dbFiles" | "blocks" | "contentKind">,
  schemaVersion: number | null,
): string {
  const files = [...item.dbFiles]
    .map((file) => [file.path, file.sha256, file.contentType] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

  return createHash("sha256")
    .update(
      JSON.stringify({
        files,
        blocks: item.blocks.map((block) => block.id),
        contentKind: item.contentKind,
        schemaVersion,
      }),
    )
    .digest("hex");
}

export function prepareItem(item: DemoItem): PreparedItem {
  const entry = item.files.find((file) => file.path === item.entryPath);
  if (!entry) {
    throw new Error(`Demo item ${item.slug} has no entry file at ${item.entryPath}`);
  }

  const dbFiles: DbFile[] = item.files.map((file) => {
    const body = Buffer.from(file.body, "utf8");
    return {
      path: file.path,
      blob_key: storageKey(item.slug, file.path),
      sha256: createHash("sha256").update(body).digest("hex"),
      bytes: body.byteLength,
      contentType: file.contentType,
      change: "added",
    };
  });

  if (item.contentKind === "semantic") {
    const headings = new Map(
      extractBlocks(entry.body).map((block) => [block.id, block.heading] as const),
    );
    const manifest = {
      schemaVersion: CONTENT_CONTRACT_SCHEMA_VERSION,
      title: item.title,
      summary: item.summary,
      type: item.type,
      category: item.category,
      tags: item.tags,
      theme: null,
      interactive: false,
      entryPath: item.entryPath,
      files: dbFiles.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        bytes: file.bytes,
        mime: file.contentType,
        role: file.path === item.entryPath ? "document" : "asset",
      })),
      blocks: item.blocks.map((block) => {
        const heading = headings.get(block.id);
        return {
          id: block.id,
          kind: block.kind,
          ...(heading ? { heading: heading.slice(0, 200) } : {}),
        };
      }),
      capabilities: {
        scripts: false,
        forms: false,
        externalNavigation: false,
        network: false,
        annotations: true,
      },
      license: "Apache-2.0",
    };

    const validation = validateSemanticDocument({ manifest, html: entry.body });
    if (!validation.ok) {
      const details = validation.errors
        .map((error) => `${error.path}: [${error.code}] ${error.message}`)
        .join("\n");
      throw new Error(
        `Demo semantic content "${item.slug}" does not satisfy the content contract:\n${details}`,
      );
    }
  }

  const plain = entry.body
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z][a-z0-9]+;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  const searchText = `${item.title} ${item.summary} ${plain}`.slice(0, 20_000);

  return { ...item, dbFiles, searchText };
}

/** Write the prepared bundles to the local storage root. Never touches network. */
export async function writeStorage(root: string, items: PreparedItem[]): Promise<void> {
  for (const item of items) {
    for (const file of item.files) {
      const key = storageKey(item.slug, file.path);
      const target = path.resolve(root, key);
      if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error(`demo storage key escapes root: ${key}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.body, "utf8");
    }
  }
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
 * Upsert the demo items and their collections, appending a changeset only
 * when the item's immutable payload has no changeset row yet.
 *
 * The caller supplies a migrator connection; this function switches to
 * `ingest_runtime` and holds a transaction-scoped advisory lock so concurrent
 * runs cannot interleave.
 *
 * With `pruneDemoItems`, the same transaction then deletes demo-owned items
 * that the current content no longer lists. The delete runs last, so pruning
 * only happens after every new row is safely written. Dependent rows
 * (changesets, collection memberships, content tokens, annotations, read
 * state) go with them through the existing ON DELETE CASCADE constraints.
 */
export async function seedCatalogue(
  ownerId: string,
  items: PreparedItem[],
  connectionString: string,
  options: SeedCatalogueOptions = {},
): Promise<void> {
  const collectionVisibility = options.collectionVisibility ?? "private";
  const pruneDemoItems = options.pruneDemoItems ?? false;
  const pool = new Pool({
    connectionString,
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

    const itemIdBySlug = new Map<string, string>();
    for (const item of items) {
      const existing = await query<IdRow>(
        client,
        "select id from public.items where slug = $1",
        [item.slug],
      );
      const itemId = existing[0]?.id ?? demoUuid(`item:${item.slug}`);
      const schemaVersion =
        item.contentKind === "semantic" ? CONTENT_CONTRACT_SCHEMA_VERSION : null;
      const blockIds = item.blocks.map((block) => block.id);
      const changesetId = demoUuid(
        `changeset:${itemId}:${demoChangesetDigest(item, schemaVersion)}`,
      );

      const inserted = await query<IdRow>(
        client,
        `insert into public.items (
           id, slug, title, summary, type, category, tags, theme, interactive,
           status, published_at, entry_path, mime, content_kind, schema_version,
           created_by, search_text, provenance
         ) values (
           $1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,
           'published',now(),$10,$11,$12,$13,
           $14,$15,$16::jsonb
         )
         on conflict (slug) do update set
           title = excluded.title,
           summary = excluded.summary,
           type = excluded.type,
           category = excluded.category,
           tags = excluded.tags,
           theme = excluded.theme,
           interactive = excluded.interactive,
           status = 'published',
           published_at = coalesce(items.published_at, excluded.published_at),
           entry_path = excluded.entry_path,
           mime = excluded.mime,
           content_kind = excluded.content_kind,
           schema_version = excluded.schema_version,
           created_by = excluded.created_by,
           created_by_agent = null,
           tombstoned_at = null,
           search_text = excluded.search_text,
           provenance = excluded.provenance,
           updated_at = now()
         returning id`,
        [
          itemId,
          item.slug,
          item.title,
          item.summary,
          item.type,
          item.category,
          JSON.stringify(item.tags),
          null,
          item.interactive,
          item.entryPath,
          item.mime,
          item.contentKind,
          schemaVersion,
          ownerId,
          item.searchText,
          JSON.stringify(item.provenance ?? { demo: true }),
        ],
      );
      const actualItemId = inserted[0]?.id ?? itemId;

      await client.query(
        `insert into public.changesets (
           id, item_id, parent_id, actor_id, message, files, blocks,
           content_kind, schema_version
         ) values ($1,$2,null,$3,$4,$5::jsonb,$6::jsonb,$7,$8)
         on conflict (id) do nothing`,
        [
          changesetId,
          actualItemId,
          ownerId,
          "Demo seed: synthetic example",
          JSON.stringify(item.dbFiles),
          JSON.stringify(blockIds),
          item.contentKind,
          schemaVersion,
        ],
      );

      await client.query(
        `update public.items
            set current_changeset_id = $2,
                status = 'published',
                published_at = coalesce(published_at, now()),
                updated_at = now()
          where id = $1`,
        [actualItemId, changesetId],
      );
      itemIdBySlug.set(item.slug, actualItemId);
    }

    const collections: readonly DemoCollection[] = options.collections ?? [
      {
        slug: "demo-library",
        name: DEMO_COLLECTION.name,
        description: DEMO_COLLECTION.description,
        query: DEMO_COLLECTION.query,
        members: items.map((item) => item.slug),
      },
    ];

    for (const collection of collections) {
      // The legacy collectionId option only applies to the implicit default
      // collection; explicit collections use their stable slug.
      const collectionId =
        options.collections === undefined && options.collectionId
          ? options.collectionId
          : demoUuid(`collection:${collection.slug}`);

      await client.query(
        `insert into public.collections
           (id, owner_id, name, description, visibility, query)
         values ($1,$2,$3,$4,$5,$6::jsonb)
         on conflict (id) do update set
           owner_id = excluded.owner_id,
           name = excluded.name,
           description = excluded.description,
           visibility = excluded.visibility,
           query = excluded.query,
           updated_at = now()`,
        [
          collectionId,
          ownerId,
          collection.name,
          collection.description,
          collectionVisibility,
          JSON.stringify(collection.query),
        ],
      );

      const memberIds: string[] = [];
      for (let index = 0; index < collection.members.length; index += 1) {
        const slug = collection.members[index];
        const itemId = itemIdBySlug.get(slug);
        if (!itemId) {
          throw new Error(
            `Demo collection "${collection.slug}" references unknown item "${slug}".`,
          );
        }
        await client.query(
          `insert into public.collection_items
             (collection_id, item_id, position, pinned)
           values ($1,$2,$3,false)
           on conflict (collection_id, item_id) do update set
             position = excluded.position,
             pinned = false`,
          [collectionId, itemId, index],
        );
        memberIds.push(itemId);
      }
      await client.query(
        `delete from public.collection_items
          where collection_id = $1
            and not (item_id = any($2::uuid[]))`,
        [collectionId, memberIds],
      );
    }

    if (pruneDemoItems) {
      // Every current item and collection is written by now, and the delete
      // shares their transaction: a later failure rolls it back too. Only
      // demo-owned rows are candidates, so user-created items survive.
      const currentItemIds = [...itemIdBySlug.values()];
      await client.query(
        `delete from public.items
          where provenance->>'demo' = 'true'
            and not (id = any($1::uuid[]))`,
        [currentItemIds],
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

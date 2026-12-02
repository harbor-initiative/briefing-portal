import type { PoolClient } from "pg";
import { withUser } from "@/lib/db";
import { recordAudit } from "@/lib/audit";
import { ApiError } from "@/lib/http";
import { escapeLikePattern } from "@/lib/queries";
import type { ItemStatus, ItemType } from "@/lib/types";

/**
 * Collections: a saved query plus an ordered, pinned set of manual items.
 *
 * Reads and writes go through `withUser`, so collection ownership and the
 * private/members visibility boundary are enforced by RLS as well as the
 * explicit owner checks below. Query JSON is normalised to a fixed filter set
 * before it is stored or turned into SQL; no caller string becomes SQL.
 */

export const COLLECTION_VISIBILITIES = ["private", "members"] as const;
export type CollectionVisibility = (typeof COLLECTION_VISIBILITIES)[number];

export const COLLECTION_SORTS = ["newest", "oldest", "title", "recently-read"] as const;
export type CollectionSort = (typeof COLLECTION_SORTS)[number];

export type CollectionQuery = {
  q?: string;
  category?: string;
  type?: ItemType;
  status?: ItemStatus;
  tags?: string[];
  sort?: CollectionSort;
};

export type Collection = {
  id: string;
  ownerId: string;
  ownerName: string | null;
  name: string;
  description: string;
  visibility: CollectionVisibility;
  query: CollectionQuery;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
};

export type CollectionEntry = {
  itemId: string;
  slug: string;
  title: string;
  summary: string;
  type: ItemType;
  status: ItemStatus;
  category: string;
  publishedAt: string | null;
  updatedAt: string;
  position: number;
  pinned: boolean;
  addedAt: string;
  source: "manual" | "query";
};

export type CollectionDetail = {
  collection: Collection;
  entries: CollectionEntry[];
};

export type CollectionInput = {
  name: string;
  description?: string;
  visibility?: CollectionVisibility;
  query?: CollectionQuery;
};

export type CollectionPatch = {
  name?: string;
  description?: string;
  visibility?: CollectionVisibility;
  query?: CollectionQuery;
};

export type CollectionListOptions = {
  limit?: number;
};

export type ResolveOptions = {
  limit?: number;
};

const COLLECTION_NAME_MAX = 120;
const COLLECTION_DESCRIPTION_MAX = 2000;
const COLLECTION_QUERY_MAX = 120;
const COLLECTION_CATEGORY_MAX = 80;
const COLLECTION_TAG_MAX = 40;
const COLLECTION_TAGS_MAX = 10;
const COLLECTION_LIST_MAX = 100;
const COLLECTION_ENTRIES_MAX = 500;
const COLLECTION_QUERY_LIMIT_MAX = 200;

const ITEM_TYPES: Readonly<Record<string, ItemType>> = {
  report: "report",
  deck: "deck",
  diagram: "diagram",
  tool: "tool",
  "code-review": "code-review",
  "design-system": "design-system",
  explainer: "explainer",
  data: "data",
  letter: "letter",
  answer: "answer",
  other: "other",
};

const ITEM_STATUSES: Readonly<Record<string, ItemStatus>> = {
  draft: "draft",
  published: "published",
  archived: "archived",
};

const SORT_SQL: Readonly<Record<CollectionSort, string>> = {
  newest: "coalesce(i.published_at, i.created_at) desc, i.id",
  oldest: "coalesce(i.published_at, i.created_at) asc, i.id",
  title: "i.title asc, i.id",
  "recently-read": "rs.last_read_at desc nulls last, i.id",
};

/** Query text uses relevance, ahead of the saved browse sort. */
const RELEVANCE_SQL =
  "ts_rank(i.search, websearch_to_tsquery('english', $5)) desc";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Timestamp = Date | string | null;

type CollectionRow = {
  id: string;
  owner_id: string;
  owner_name: string | null;
  name: string;
  description: string;
  visibility: string;
  query: unknown;
  item_count: string | number;
  created_at: Timestamp;
  updated_at: Timestamp;
};

type EntryRow = {
  item_id: string;
  slug: string;
  title: string;
  summary: string;
  type: string;
  status: string;
  category: string;
  published_at: Timestamp;
  updated_at: Timestamp;
  position: number | string;
  pinned: boolean;
  added_at: Timestamp;
};

const ENTRY_COLUMNS = `
  i.id as item_id, i.slug, i.title, i.summary, i.type, i.status, i.category,
  i.published_at, i.updated_at
`;

function invalid(message: string): ApiError {
  return ApiError.fromCode("invalid_request", message);
}

function notFound(message = "Collection not found."): ApiError {
  return ApiError.fromCode("not_found", message);
}

function iso(value: Timestamp): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function asVisibility(value: string): CollectionVisibility {
  return value === "members" ? "members" : "private";
}

function asItemType(value: string): ItemType {
  return ITEM_TYPES[value] ?? "other";
}

function asItemStatus(value: string): ItemStatus {
  return ITEM_STATUSES[value] ?? "draft";
}

function normalizeName(value: string): string {
  const clean = value.trim().slice(0, COLLECTION_NAME_MAX);
  if (!clean) throw invalid("Collection name is required.");
  return clean;
}

function normalizeDescription(value: string | undefined): string {
  return (value ?? "").trim().slice(0, COLLECTION_DESCRIPTION_MAX);
}

function normalizeVisibility(value: CollectionVisibility | undefined): CollectionVisibility {
  if (value === undefined) return "private";
  if (value !== "private" && value !== "members") {
    throw invalid("Collection visibility must be private or members.");
  }
  return value;
}

const QUERY_KEYS: Readonly<Record<string, true>> = {
  q: true,
  category: true,
  type: true,
  status: true,
  tags: true,
  sort: true,
};

function normalizeQuery(value: CollectionQuery | undefined): CollectionQuery {
  if (!value) return {};
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!Object.prototype.hasOwnProperty.call(QUERY_KEYS, key)) {
      throw invalid(`Unknown collection query field: ${key}.`);
    }
  }
  const clean: CollectionQuery = {};

  if ("q" in raw) {
    if (typeof raw.q !== "string") throw invalid("Collection query text must be a string.");
    const q = raw.q.trim().slice(0, COLLECTION_QUERY_MAX);
    if (q) clean.q = q;
  }
  if ("category" in raw) {
    if (typeof raw.category !== "string") {
      throw invalid("Collection category filter must be a string.");
    }
    const category = raw.category.trim().slice(0, COLLECTION_CATEGORY_MAX);
    if (category) clean.category = category;
  }
  if ("type" in raw) {
    if (typeof raw.type !== "string" || !ITEM_TYPES[raw.type]) {
      throw invalid("Unknown item type in collection query.");
    }
    clean.type = ITEM_TYPES[raw.type];
  }
  if ("status" in raw) {
    if (typeof raw.status !== "string" || !ITEM_STATUSES[raw.status]) {
      throw invalid("Unknown item status in collection query.");
    }
    clean.status = ITEM_STATUSES[raw.status];
  }
  if ("tags" in raw) {
    if (!Array.isArray(raw.tags)) throw invalid("Collection tags must be an array.");
    const tags: string[] = [];
    for (const tag of raw.tags.slice(0, COLLECTION_TAGS_MAX)) {
      if (typeof tag !== "string") throw invalid("Collection tags must be strings.");
      const cleanTag = tag.trim().slice(0, COLLECTION_TAG_MAX);
      if (cleanTag && !tags.includes(cleanTag)) tags.push(cleanTag);
    }
    if (tags.length) clean.tags = tags;
  }
  if ("sort" in raw) {
    if (typeof raw.sort !== "string" || !COLLECTION_SORTS.includes(raw.sort as CollectionSort)) {
      throw invalid("Unknown collection sort.");
    }
    clean.sort = raw.sort as CollectionSort;
  }
  return clean;
}

function parseQuery(value: unknown): CollectionQuery {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const raw = value as Record<string, unknown>;
  const input: CollectionQuery = {};
  if (typeof raw.q === "string") input.q = raw.q;
  if (typeof raw.category === "string") input.category = raw.category;
  if (typeof raw.type === "string") input.type = raw.type as ItemType;
  if (typeof raw.status === "string") input.status = raw.status as ItemStatus;
  if (Array.isArray(raw.tags)) input.tags = raw.tags.filter((tag) => typeof tag === "string");
  if (typeof raw.sort === "string") input.sort = raw.sort as CollectionSort;
  try {
    return normalizeQuery(input);
  } catch {
    return {};
  }
}

function mapCollection(row: CollectionRow): Collection {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
    name: row.name,
    description: row.description,
    visibility: asVisibility(row.visibility),
    query: parseQuery(row.query),
    itemCount: Number(row.item_count) || 0,
    createdAt: iso(row.created_at) ?? "",
    updatedAt: iso(row.updated_at) ?? "",
  };
}

function mapEntry(row: EntryRow, source: CollectionEntry["source"]): CollectionEntry {
  return {
    itemId: row.item_id,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    type: asItemType(row.type),
    status: asItemStatus(row.status),
    category: row.category,
    publishedAt: iso(row.published_at),
    updatedAt: iso(row.updated_at) ?? "",
    position: Number(row.position) || 0,
    pinned: row.pinned,
    addedAt: iso(row.added_at) ?? "",
    source,
  };
}

function boundedLimit(value: number | undefined, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 1) throw invalid("Limit must be a positive number.");
  return Math.min(max, Math.floor(value));
}

async function assertOwner(
  client: PoolClient,
  userId: string,
  collectionId: string,
): Promise<void> {
  const result = await client.query<{ owner_id: string }>(
    "select owner_id from collections where id = $1::uuid limit 1",
    [collectionId],
  );
  const row = result.rows[0];
  if (!row || row.owner_id !== userId) throw notFound();
}

/** Collections the caller may read: their own plus member-visible ones. */
export async function listCollections(
  userId: string,
  options: CollectionListOptions = {},
): Promise<Collection[]> {
  const limit = boundedLimit(options.limit, COLLECTION_LIST_MAX, 50);
  return withUser(userId, async (client) => {
    const result = await client.query<CollectionRow>(
      `select c.id, c.owner_id, app_member_display_name(c.owner_id) as owner_name,
              c.name, c.description, c.visibility, c.query,
              (select count(*) from collection_items ci where ci.collection_id = c.id)
                as item_count,
              c.created_at, c.updated_at
         from collections c
        where c.owner_id = $1::uuid or c.visibility = 'members'
        order by (c.owner_id = $1::uuid) desc, c.updated_at desc, c.id
        limit $2`,
      [userId, limit],
    );
    return result.rows.map(mapCollection);
  });
}

export async function getCollection(
  userId: string,
  collectionId: string,
): Promise<CollectionDetail | null> {
  if (!UUID.test(collectionId)) throw notFound();
  return withUser(userId, async (client) => {
    const result = await client.query<CollectionRow>(
      `select c.id, c.owner_id, app_member_display_name(c.owner_id) as owner_name,
              c.name, c.description, c.visibility, c.query,
              (select count(*) from collection_items ci where ci.collection_id = c.id)
                as item_count,
              c.created_at, c.updated_at
         from collections c
        where c.id = $1::uuid
        limit 1`,
      [collectionId],
    );
    const row = result.rows[0];
    if (!row) return null;

    const entries = await client.query<EntryRow>(
      `select ${ENTRY_COLUMNS}, ci.position, ci.pinned, ci.created_at as added_at
         from collection_items ci
         join items i on i.id = ci.item_id
        where ci.collection_id = $1::uuid
          and i.tombstoned_at is null
        order by ci.pinned desc, ci.position asc, ci.created_at asc
        limit ${COLLECTION_ENTRIES_MAX}`,
      [collectionId],
    );

    return {
      collection: mapCollection(row),
      entries: entries.rows.map((entry) => mapEntry(entry, "manual")),
    };
  });
}

export async function createCollection(
  userId: string,
  input: CollectionInput,
): Promise<Collection> {
  const name = normalizeName(input.name);
  const description = normalizeDescription(input.description);
  const visibility = normalizeVisibility(input.visibility);
  const query = normalizeQuery(input.query);

  return withUser(userId, async (client) => {
    const result = await client.query<CollectionRow>(
      `insert into collections (owner_id, name, description, visibility, query)
       values ($1::uuid, $2, $3, $4, $5::jsonb)
       returning id, owner_id, app_member_display_name(owner_id) as owner_name,
                 name, description, visibility, query,
                 0 as item_count, created_at, updated_at`,
      [userId, name, description, visibility, JSON.stringify(query)],
    );
    const row = result.rows[0];
    if (!row) throw new Error("collection insert returned no row");
    await recordAudit(
      {
        action: "collection.create",
        via: "app",
        detail: { collection_id: row.id, visibility },
      },
      { client, userId },
    ).catch((failure) => {
      console.error("collection create audit failed", failure);
    });
    return mapCollection(row);
  });
}

export async function updateCollection(
  userId: string,
  collectionId: string,
  patch: CollectionPatch,
): Promise<Collection> {
  if (!UUID.test(collectionId)) throw notFound();
  const name = patch.name === undefined ? undefined : normalizeName(patch.name);
  const description =
    patch.description === undefined ? undefined : normalizeDescription(patch.description);
  const visibility =
    patch.visibility === undefined ? undefined : normalizeVisibility(patch.visibility);
  const query = patch.query === undefined ? undefined : normalizeQuery(patch.query);

  return withUser(userId, async (client) => {
    const result = await client.query<CollectionRow>(
      `update collections
          set name = coalesce($3, name),
              description = coalesce($4, description),
              visibility = coalesce($5, visibility),
              query = coalesce($6::jsonb, query),
              updated_at = now()
        where id = $1::uuid and owner_id = $2::uuid
        returning id, owner_id, app_member_display_name(owner_id) as owner_name,
                  name, description, visibility, query,
                  (select count(*) from collection_items ci where ci.collection_id = collections.id)
                    as item_count,
                  created_at, updated_at`,
      [
        collectionId,
        userId,
        name ?? null,
        description ?? null,
        visibility ?? null,
        query === undefined ? null : JSON.stringify(query),
      ],
    );
    const row = result.rows[0];
    if (!row) throw notFound();
    return mapCollection(row);
  });
}

export async function deleteCollection(userId: string, collectionId: string): Promise<void> {
  if (!UUID.test(collectionId)) throw notFound();
  await withUser(userId, async (client) => {
    const result = await client.query(
      "delete from collections where id = $1::uuid and owner_id = $2::uuid",
      [collectionId, userId],
    );
    if (result.rowCount !== 1) throw notFound();
    await recordAudit(
      {
        action: "collection.delete",
        via: "app",
        detail: { collection_id: collectionId },
      },
      { client, userId },
    ).catch((failure) => {
      console.error("collection delete audit failed", failure);
    });
  });
}

/** Add an item the caller can currently read. Re-adding is a no-op. */
export async function addCollectionItem(
  userId: string,
  collectionId: string,
  itemId: string,
): Promise<CollectionEntry> {
  if (!UUID.test(collectionId)) throw notFound();
  if (!UUID.test(itemId)) throw invalid("Item id is not valid.");

  return withUser(userId, async (client) => {
    await assertOwner(client, userId, collectionId);
    await client.query(
      `insert into collection_items (collection_id, item_id, position, pinned)
       select $1::uuid, i.id,
              coalesce((select max(ci.position) + 1 from collection_items ci
                         where ci.collection_id = $1::uuid), 0),
              false
         from items i
        where i.id = $2::uuid
       on conflict (collection_id, item_id) do nothing`,
      [collectionId, itemId],
    );

    const entry = await client.query<EntryRow>(
      `select ${ENTRY_COLUMNS}, ci.position, ci.pinned, ci.created_at as added_at
         from collection_items ci
         join items i on i.id = ci.item_id
        where ci.collection_id = $1::uuid and ci.item_id = $2::uuid
        limit 1`,
      [collectionId, itemId],
    );
    const row = entry.rows[0];
    if (!row) throw notFound("Item not found.");
    return mapEntry(row, "manual");
  });
}

export async function removeCollectionItem(
  userId: string,
  collectionId: string,
  itemId: string,
): Promise<void> {
  if (!UUID.test(collectionId) || !UUID.test(itemId)) throw notFound();
  await withUser(userId, async (client) => {
    await assertOwner(client, userId, collectionId);
    await client.query(
      "delete from collection_items where collection_id = $1::uuid and item_id = $2::uuid",
      [collectionId, itemId],
    );
  });
}

/**
 * Replace manual order. `itemIds` must be unique, cover every visible
 * (non-tombstoned) collection item, and keep pinned items ahead of unpinned
 * ones: the rendered list sorts pinned first regardless of stored position.
 */
export async function reorderCollectionItems(
  userId: string,
  collectionId: string,
  itemIds: readonly string[],
): Promise<void> {
  if (!UUID.test(collectionId)) throw notFound();
  if (itemIds.length > COLLECTION_ENTRIES_MAX) throw invalid("Too many items to reorder.");
  const seen = new Set<string>();
  for (const id of itemIds) {
    if (!UUID.test(id)) throw invalid("Item id is not valid.");
    if (seen.has(id)) throw invalid("Item ids must be unique.");
    seen.add(id);
  }

  await withUser(userId, async (client) => {
    await assertOwner(client, userId, collectionId);
    const visible = await client.query<{ item_id: string; pinned: boolean }>(
      `select ci.item_id, ci.pinned
         from collection_items ci
         join items i on i.id = ci.item_id
        where ci.collection_id = $1::uuid
          and i.tombstoned_at is null
        order by ci.pinned desc, ci.position asc, ci.created_at asc
        limit ${COLLECTION_ENTRIES_MAX}`,
      [collectionId],
    );
    const pinnedById = new Map(visible.rows.map((row) => [row.item_id, row.pinned]));
    if (pinnedById.size !== itemIds.length || !itemIds.every((id) => pinnedById.has(id))) {
      throw invalid("Order must include every visible collection item.");
    }
    let afterPinned = false;
    for (const id of itemIds) {
      if (pinnedById.get(id) === true) {
        if (afterPinned) {
          throw invalid(
            "Move items within their pinned group; pinned items stay above unpinned items.",
          );
        }
      } else {
        afterPinned = true;
      }
    }
    if (!itemIds.length) return;
    const result = await client.query(
      `update collection_items ci
          set position = v.position
         from unnest($2::uuid[]) with ordinality as v(item_id, position)
        where ci.collection_id = $1::uuid and ci.item_id = v.item_id`,
      [collectionId, itemIds],
    );
    if (result.rowCount !== itemIds.length) throw notFound("Collection item not found.");
  });
}

export async function setCollectionItemPinned(
  userId: string,
  collectionId: string,
  itemId: string,
  pinned: boolean,
): Promise<void> {
  if (!UUID.test(collectionId) || !UUID.test(itemId)) throw notFound();
  await withUser(userId, async (client) => {
    await assertOwner(client, userId, collectionId);
    const result = await client.query(
      `update collection_items
          set pinned = $3
        where collection_id = $1::uuid and item_id = $2::uuid`,
      [collectionId, itemId, pinned],
    );
    if (result.rowCount !== 1) throw notFound("Collection item not found.");
  });
}

/**
 * Hybrid view: manual items in pinned/position order, then saved-query matches
 * that are not already manual. RLS limits both halves to readable items.
 */
export async function resolveCollectionItems(
  userId: string,
  collectionId: string,
  options: ResolveOptions = {},
): Promise<CollectionEntry[]> {
  if (!UUID.test(collectionId)) throw notFound();
  const limit = boundedLimit(options.limit, COLLECTION_QUERY_LIMIT_MAX, 60);

  return withUser(userId, async (client) => {
    const collection = await client.query<{ query: unknown }>(
      "select query from collections where id = $1::uuid limit 1",
      [collectionId],
    );
    const row = collection.rows[0];
    if (!row) throw notFound();

    const manual = await client.query<EntryRow>(
      `select ${ENTRY_COLUMNS}, ci.position, ci.pinned, ci.created_at as added_at
         from collection_items ci
         join items i on i.id = ci.item_id
        where ci.collection_id = $1::uuid
          and i.tombstoned_at is null
        order by ci.pinned desc, ci.position asc, ci.created_at asc
        limit ${COLLECTION_ENTRIES_MAX}`,
      [collectionId],
    );

    const query = parseQuery(row.query);
    const entries = manual.rows.map((entry) => mapEntry(entry, "manual"));
    if (
      entries.length >= limit &&
      !query.q &&
      !query.category &&
      !query.type &&
      !query.status &&
      !query.tags
    ) {
      return entries.slice(0, limit);
    }

    const tags = query.tags ?? [];
    const trimmedQ = query.q ?? "";
    const orderBy = trimmedQ
      ? `${RELEVANCE_SQL}, ${SORT_SQL.newest}`
      : SORT_SQL[query.sort ?? "newest"];
    const category = query.category ?? "";
    const type = query.type ?? "";
    const status = query.status ?? "";

    const matches = await client.query<EntryRow>(
      `select ${ENTRY_COLUMNS},
              row_number() over (order by ${orderBy}) - 1 as position,
              false as pinned, i.created_at as added_at
         from items i
         left join read_state rs on rs.item_id = i.id and rs.user_id = $6::uuid
        where i.tombstoned_at is null
          and ($3 <> '' or i.status <> 'archived')
          and ($1 = '' or i.category = $1)
          and ($2 = '' or i.type = $2)
          and ($3 = '' or i.status = $3)
          and (cardinality($4::text[]) = 0 or i.tags ?| $4::text[])
          and (
            $5 = ''
            or i.title ilike ('%' || $8 || '%') escape '\\'
            or i.summary ilike ('%' || $8 || '%') escape '\\'
            or i.search_text ilike ('%' || $8 || '%') escape '\\'
          )
        order by ${orderBy}
        limit $7`,
      [
        category,
        type,
        status,
        tags,
        trimmedQ,
        userId,
        limit,
        escapeLikePattern(trimmedQ),
      ],
    );

    const seen = new Set(entries.map((entry) => entry.itemId));
    for (const match of matches.rows) {
      if (seen.has(match.item_id)) continue;
      entries.push(mapEntry(match, "query"));
      seen.add(match.item_id);
      if (entries.length >= limit) break;
    }
    return entries.slice(0, limit);
  });
}

import { createHash, randomBytes, randomUUID } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import type { PoolClient } from "pg";
import { withUser } from "@/lib/db";
import { evaluateAgentGate, readAgentKeysEnv, type AgentGateEvaluation } from "@/lib/gates";
import type { IndexSort } from "@/lib/preferences";
import type {
  AgentKeyGrant,
  AgentRequest,
  ContentKind,
  InboxEvent,
  Item,
  ItemChangeset,
  ItemDetail,
  ItemType,
  ManifestFile,
  Note,
  Pattern,
  ReadState,
  SavedView,
  ShareSummary,
} from "@/lib/types";

const ITEM_COLUMNS = `
  i.id, i.slug, i.rel_path, i.title, i.summary, i.type, i.category, i.tags,
  i.theme, i.interactive, i.status, i.current_changeset_id, i.published_at,
  i.activity_at, i.source_mtime, i.source_date, i.honor_source_date,
  i.tombstoned_at, i.created_at, i.updated_at, i.entry_path, i.mime,
  i.content_kind, i.schema_version
`;

// JS dates lose the microseconds Postgres stores, so keyset cursors round-trip
// the sort key as epoch microseconds instead of an ISO string.
const ITEM_SORT_US =
  "((extract(epoch from i.activity_at) * 1000000)::bigint)";
const ITEM_ADDED_US = "((extract(epoch from i.created_at) * 1000000)::bigint)";
const ITEM_MTIME_US =
  "((extract(epoch from i.source_mtime) * 1000000)::bigint)";
const READ_SORT_US = "((extract(epoch from rs.last_read_at) * 1000000)::bigint)";

const CATEGORY_CACHE_TTL_MS = 30_000;
const categoryCache = new Map<string, { expiresAt: number; categories: string[] }>();

async function categoriesFor(client: PoolClient, userId: string): Promise<string[]> {
  const now = Date.now();
  const cached = categoryCache.get(userId);
  if (cached && cached.expiresAt > now) return cached.categories;

  const result = await client.query<{ category: string }>(
    `select distinct category from items
      where tombstoned_at is null and status <> 'archived' and category <> ''
      order by category`,
  );
  const categories = result.rows.map((row) => row.category);
  if (categoryCache.size > 1000) categoryCache.clear();
  categoryCache.set(userId, { expiresAt: now + CATEGORY_CACHE_TTL_MS, categories });
  return categories;
}

const ITEM_TYPES: Record<string, true> = {
  report: true,
  deck: true,
  diagram: true,
  tool: true,
  "code-review": true,
  "design-system": true,
  explainer: true,
  data: true,
  letter: true,
  answer: true,
  other: true,
};

type Timestamp = Date | string | null;

type ItemRow = {
  id: string;
  slug: string;
  rel_path: string | null;
  title: string;
  summary: string;
  type: string;
  category: string;
  tags: unknown;
  theme: string | null;
  interactive: boolean;
  status: string;
  current_changeset_id: string | null;
  published_at: Timestamp;
  activity_at: Timestamp;
  source_mtime: Timestamp;
  source_date: Timestamp;
  honor_source_date: boolean;
  tombstoned_at: Timestamp;
  created_at: Timestamp;
  updated_at: Timestamp;
  entry_path: string | null;
  mime: string | null;
  content_kind: string;
  schema_version: number | string | null;
};

type LibraryRow = ItemRow & { files: unknown; total_count?: string | number };

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function parseTags(value: unknown): string[] {
  const parsed = jsonValue(value);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((tag): tag is string => typeof tag === "string");
}

function parseManifest(value: unknown): ManifestFile[] {
  const parsed = jsonValue(value);
  if (!Array.isArray(parsed)) return [];
  const files: ManifestFile[] = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    if (typeof row.path !== "string" || typeof row.blob_key !== "string") continue;
    files.push({
      path: row.path,
      blob_key: row.blob_key,
      sha256: typeof row.sha256 === "string" ? row.sha256 : "",
      bytes: typeof row.bytes === "number" ? row.bytes : 0,
      contentType: typeof row.contentType === "string" ? row.contentType : undefined,
      change: typeof row.change === "string" ? row.change : undefined,
    });
  }
  return files;
}

function parseRecord(value: unknown): Record<string, unknown> {
  const parsed = jsonValue(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

function iso(value: Timestamp): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function asItemType(value: string): ItemType {
  return ITEM_TYPES[value] === true ? (value as ItemType) : "other";
}

const CONTENT_KINDS: Record<string, ContentKind> = {
  legacy: "legacy",
  semantic: "semantic",
  interactive: "interactive",
};

function asSchemaVersion(value: unknown): number | null {
  const version = typeof value === "number" ? value : Number(value);
  if (!Number.isInteger(version) || version <= 0) return null;
  return version;
}

function mapItem(row: ItemRow): Item {
  return {
    id: row.id,
    slug: row.slug,
    relPath: row.rel_path,
    title: row.title,
    summary: row.summary,
    type: asItemType(row.type),
    category: row.category,
    tags: parseTags(row.tags),
    theme: row.theme,
    interactive: row.interactive,
    status: row.status === "published" || row.status === "archived" ? row.status : "draft",
    currentChangesetId: row.current_changeset_id,
    publishedAt: iso(row.published_at),
    activityAt: iso(row.activity_at) ?? iso(row.created_at) ?? new Date(0).toISOString(),
    sourceDate: iso(row.source_date),
    sourceMtime: iso(row.source_mtime),
    honorSourceDate: row.honor_source_date === true,
    tombstonedAt: iso(row.tombstoned_at),
    createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
    updatedAt: iso(row.updated_at) ?? new Date(0).toISOString(),
    entryPath: row.entry_path,
    mime: row.mime,
    contentKind: CONTENT_KINDS[row.content_kind] ?? "legacy",
    schemaVersion: asSchemaVersion(row.schema_version),
  };
}

export type LibrarySort = IndexSort;

const LIBRARY_PAGE_SIZE = 60;
const SEARCH_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const LIBRARY_ORDER: Record<LibrarySort, string> = {
  newest: "i.activity_at desc, i.id",
  oldest: "i.activity_at asc, i.id",
  added: "i.created_at desc, i.source_mtime desc nulls last, i.id",
  title: "sort_title asc, i.id",
  "recently-read": "read_us desc nulls last, i.id",
};

type LibraryCursor = { key: string | null; mtime?: string | null; id: string };
type SearchCursor = { rank: number; date: string; id: string };

function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeCursor(raw: string): Record<string, unknown> | null {
  if (!raw || raw.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function cursorFingerprint(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex").slice(0, 16);
}

/**
 * Escape LIKE/ILIKE metacharacters so bound user text matches literally.
 * Pair the result with `ESCAPE '\'` in the query.
 */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

const BIGINT_TEXT = /^-?\d{1,19}$/;
const BIGINT_MIN = -(2n ** 63n);
const BIGINT_MAX = 2n ** 63n - 1n;

function validMicroseconds(value: unknown): value is string {
  if (typeof value !== "string" || !BIGINT_TEXT.test(value)) return false;
  const parsed = BigInt(value);
  return parsed >= BIGINT_MIN && parsed <= BIGINT_MAX;
}

function clampLimit(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const limit = Math.trunc(value);
  if (limit < 1) return fallback;
  return Math.min(MAX_PAGE_SIZE, limit);
}

function decodeLibraryCursor(
  raw: string,
  sort: LibrarySort,
  fingerprint: string,
): LibraryCursor | null {
  const payload = decodeCursor(raw);
  // v:2 is the activity_at cursor. A v:1 cursor carries the retired
  // published_at/created_at key, so it expires instead of paging a mixed key.
  if (!payload || payload.v !== 2 || payload.s !== sort || payload.f !== fingerprint) return null;
  const id = payload.id;
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) return null;
  const key = payload.k;
  if (sort === "title") {
    if (typeof key !== "string" || key.length > 1000) return null;
    return { key, id };
  }
  if (sort === "recently-read") {
    if (key === null) return { key: null, id };
    return validMicroseconds(key) ? { key, id } : null;
  }
  if (sort === "added") {
    if (!validMicroseconds(key)) return null;
    const mtime = payload.m;
    if (mtime !== null && !validMicroseconds(mtime)) return null;
    return { key, mtime, id };
  }
  return validMicroseconds(key) ? { key, id } : null;
}

function decodeSearchCursor(raw: string, fingerprint: string): SearchCursor | null {
  const payload = decodeCursor(raw);
  if (!payload || payload.v !== 2 || payload.s !== "search" || payload.f !== fingerprint) return null;
  const rank = payload.r;
  if (typeof rank !== "number" || !Number.isFinite(rank)) return null;
  const date = payload.d;
  if (!validMicroseconds(date)) return null;
  const id = payload.id;
  if (typeof id !== "string" || !UUID_PATTERN.test(id)) return null;
  return { rank, date, id };
}

export type LibraryParams = {
  q?: string;
  category?: string;
  type?: string;
  view?: "shelf" | "index";
  sort?: LibrarySort;
  cursor?: string;
  limit?: number;
};

export type LibraryResult = {
  items: Item[];
  total: number;
  categories: string[];
  newItems: Item[];
  newSince: string | null;
  nextCursor: string | null;
};

type LibraryPageQueryInput = {
  sort: LibrarySort;
  q: string;
  category: string;
  type: string;
  userId: string;
  cursor: LibraryCursor | null;
  limit: number;
};

/**
 * Build the Library page query.
 *
 * The ORDER BY uses the raw timestamp columns so `items_activity_idx` and
 * `items_added_idx` can supply the order. The microsecond expressions stay in
 * the select list only, for the cursor payload. The total is a scalar subquery
 * instead of `count(*) over()`: a window function blocks subquery pull-up and
 * forces the page sort to fall back to a sequential scan and a full sort.
 *
 * Exported so the plan test explains the exact statement the page runs.
 */
export function buildLibraryPageQuery(input: LibraryPageQueryInput): {
  text: string;
  values: unknown[];
} {
  const { sort, q, category, type, userId, cursor, limit } = input;
  const values: unknown[] = [category, type, q];
  const param = (value: unknown): string => {
    values.push(value);
    return `$${values.length}`;
  };
  const likeQ = param(escapeLikePattern(q));

  let readJoin = "";
  let readSelect = "null::bigint as read_us";
  if (sort === "recently-read") {
    readJoin = `left join read_state rs on rs.item_id = i.id and rs.user_id = ${param(userId)}::uuid`;
    readSelect = `${READ_SORT_US} as read_us`;
  }

  // Cursors carry epoch microseconds because JS dates drop Postgres microseconds.
  // Convert the key back to an exact timestamptz so the predicate is sargable.
  const at = (microseconds: string): string =>
    `(timestamptz 'epoch' + (${microseconds}::bigint) * interval '1 microsecond')`;

  let cursorClause = "";
  if (cursor) {
    if (sort === "newest") {
      const key = at(param(cursor.key));
      const id = param(cursor.id);
      cursorClause = `i.activity_at <= ${key}
        and (i.activity_at < ${key} or i.id > ${id}::uuid)`;
    } else if (sort === "oldest") {
      const key = at(param(cursor.key));
      const id = param(cursor.id);
      cursorClause = `(i.activity_at, i.id) > (${key}, ${id}::uuid)`;
    } else if (sort === "title") {
      const key = param(cursor.key);
      const id = param(cursor.id);
      cursorClause = `lower(i.title) > ${key}::text
        or (lower(i.title) = ${key}::text and i.id > ${id}::uuid)`;
    } else if (sort === "added") {
      const key = at(param(cursor.key));
      const mtimeRaw = param(cursor.mtime ?? null);
      const mtime = at(mtimeRaw);
      const id = param(cursor.id);
      cursorClause = `i.created_at <= ${key}
        and (i.created_at < ${key} or (
          (${mtimeRaw}::bigint is not null and (
            i.source_mtime < ${mtime}
            or i.source_mtime is null
            or (i.source_mtime = ${mtime} and i.id > ${id}::uuid)
          ))
          or (${mtimeRaw}::bigint is null and i.source_mtime is null and i.id > ${id}::uuid)
        ))`;
    } else if (cursor.key === null) {
      const id = param(cursor.id);
      cursorClause = `rs.last_read_at is null and i.id > ${id}::uuid`;
    } else {
      const key = param(cursor.key);
      const id = param(cursor.id);
      cursorClause = `${READ_SORT_US} < ${key}::bigint
        or (${READ_SORT_US} = ${key}::bigint and i.id > ${id}::uuid)
        or rs.last_read_at is null`;
    }
  }

  const filters = (alias: string): string => `
          ${alias}.tombstoned_at is null and ${alias}.status <> 'archived'
          and ($1 = '' or ${alias}.category = $1)
          and ($2 = '' or ${alias}.type = $2)
          and (
            $3 = ''
            or ${alias}.title ilike ('%' || ${likeQ} || '%') escape '\\'
            or ${alias}.summary ilike ('%' || ${likeQ} || '%') escape '\\'
            or ${alias}.search_text ilike ('%' || ${likeQ} || '%') escape '\\'
          )`;

  const text = `select ${ITEM_COLUMNS}, c.files,
                ${ITEM_SORT_US} as sort_us,
                ${ITEM_ADDED_US} as added_us,
                ${ITEM_MTIME_US} as added_mtime_us,
                lower(i.title) as sort_title,
                ${readSelect},
                (select count(*) from items t where ${filters("t")}) as total_count
           from items i
           left join changesets c on c.id = i.current_changeset_id
           ${readJoin}
          where ${filters("i")}
            and (${cursorClause || "true"})
          order by ${LIBRARY_ORDER[sort]}
          limit ${param(limit + 1)}`;

  return { text, values };
}

export async function getLibrary(userId: string, params: LibraryParams = {}): Promise<LibraryResult> {
  const q = params.q?.trim() ?? "";
  const category = params.category?.trim() ?? "";
  const type = params.type?.trim() ?? "";
  const sort: LibrarySort =
    params.sort === "oldest" ||
    params.sort === "title" ||
    params.sort === "recently-read" ||
    params.sort === "added"
      ? params.sort
      : "newest";
  const limit = clampLimit(params.limit, LIBRARY_PAGE_SIZE);
  const fingerprint = cursorFingerprint(["library", sort, q, category, type]);
  const rawCursor = params.cursor?.trim() ?? "";
  const cursor = rawCursor ? decodeLibraryCursor(rawCursor, sort, fingerprint) : null;
  const invalidCursor = rawCursor !== "" && cursor === null;

  return withUser(userId, async (client) => {
    const lastRead = await client.query<{ last_read_at: Timestamp }>(
      "select max(last_read_at) as last_read_at from read_state where user_id = $1::uuid",
      [userId],
    );
    const newSince = iso(lastRead.rows[0]?.last_read_at ?? null);

    const categories = await categoriesFor(client, userId);

    const newRows = await client.query<LibraryRow>(
      `select ${ITEM_COLUMNS}, c.files
         from items i
         left join changesets c on c.id = i.current_changeset_id
        where i.tombstoned_at is null and i.status <> 'archived'
          and i.published_at is not null
          and i.published_at > coalesce(
            (select max(last_read_at) from read_state where user_id = $1::uuid),
            now() - interval '14 days'
          )
        order by i.published_at desc
        limit 5`,
      [userId],
    );

    if (invalidCursor) {
      return {
        items: [],
        total: 0,
        nextCursor: null,
        categories,
        newItems: newRows.rows.map(mapItem),
        newSince,
      };
    }

    const page = buildLibraryPageQuery({
      sort,
      q,
      category,
      type,
      userId,
      cursor,
      limit,
    });
    const rows = await client.query<
      LibraryRow & {
        sort_us: string;
        sort_title: string;
        read_us: string | null;
        added_us: string;
        added_mtime_us: string | null;
      }
    >(page.text, page.values);

    let nextCursor: string | null = null;
    if (rows.rows.length > limit) {
      rows.rows.pop();
      const last = rows.rows[rows.rows.length - 1];
      const key =
        sort === "title"
          ? last.sort_title
          : sort === "recently-read"
            ? last.read_us
            : sort === "added"
              ? last.added_us
              : last.sort_us;
      nextCursor = encodeCursor({
        v: 2,
        s: sort,
        f: fingerprint,
        k: key,
        ...(sort === "added" ? { m: last.added_mtime_us } : {}),
        id: last.id,
      });
    }

    return {
      items: rows.rows.map(mapItem),
      total: Number(rows.rows[0]?.total_count ?? 0),
      nextCursor,
      categories,
      newItems: newRows.rows.map(mapItem),
      newSince,
    };
  });
}

export async function getOwnerDrafts(userId: string): Promise<Item[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<LibraryRow>(
      `select ${ITEM_COLUMNS}, c.files
         from items i
         left join changesets c on c.id = i.current_changeset_id
        where i.status = 'draft' and i.tombstoned_at is null
        order by i.updated_at desc
        limit 40`,
    );
    return result.rows.map(mapItem);
  });
}

/**
 * Draft allowlist for bulk publish. It matches the submitted slugs exactly
 * instead of reusing the bounded display list, so a draft outside the
 * Workbench window can still publish while forged/non-draft slugs do not.
 */
export async function getOwnerDraftsBySlugs(
  userId: string,
  slugs: string[],
): Promise<Item[]> {
  if (slugs.length === 0) return [];
  return withUser(userId, async (client) => {
    const result = await client.query<LibraryRow>(
      `select ${ITEM_COLUMNS}, c.files
         from items i
         left join changesets c on c.id = i.current_changeset_id
        where i.slug = any($1::text[]) and i.status = 'draft' and i.tombstoned_at is null`,
      [slugs],
    );
    return result.rows.map(mapItem);
  });
}

/**
 * Draft-only publish. The conditional UPDATE is the concurrency boundary:
 * overlapping submits can both read the draft, but only the first row update
 * returns, and only that winner writes the audit row. Returns false when the
 * item is no longer a draft or has no changeset.
 */
export async function publishDraftOnce(userId: string, slug: string): Promise<boolean> {
  return withUser(userId, async (client) => {
    const result = await client.query<{ id: string }>(
      `update items
          set status = 'published', published_at = coalesce(published_at, now()),
              updated_at = now()
        where slug = $1 and status = 'draft' and current_changeset_id is not null
          and tombstoned_at is null
        returning id`,
      [slug],
    );
    const item = result.rows[0];
    if (!item) return false;
    await client.query("select app_log_access($1::uuid,'briefing.publish','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug }),
    ]);
    return true;
  });
}

export async function publishItem(userId: string, slug: string): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query<{ id: string }>(
      `update items
          set status = 'published', published_at = coalesce(published_at, now()),
              updated_at = now()
        where slug = $1 and current_changeset_id is not null and tombstoned_at is null
          and status <> 'archived'
        returning id`,
      [slug],
    );
    const item = result.rows[0];
    if (!item) throw new Error("item not found or has no changeset");
    await client.query("select app_log_access($1::uuid,'briefing.publish','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug }),
    ]);
  });
}

export async function unpublishItem(userId: string, slug: string): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query<{ id: string }>(
      `update items
          set status = 'draft', published_at = null, updated_at = now()
        where slug = $1 and tombstoned_at is null and status <> 'archived'
        returning id`,
      [slug],
    );
    const item = result.rows[0];
    if (!item) throw new Error("item not found");
    await client.query("select app_revoke_item_tokens($1::uuid)", [item.id]);
    await client.query(
      "update share_links set revoked_at = now() where item_id = $1 and revoked_at is null",
      [item.id],
    );
    await client.query("select app_log_access($1::uuid,'briefing.unpublish','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug }),
    ]);
  });
}

export async function archiveItem(userId: string, slug: string): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query<{ id: string }>(
      `update items
          set status = 'archived', published_at = null, updated_at = now()
        where slug = $1 and tombstoned_at is null
        returning id`,
      [slug],
    );
    const item = result.rows[0];
    if (!item) throw new Error("item not found");
    await client.query("select app_revoke_item_tokens($1::uuid)", [item.id]);
    await client.query(
      "update share_links set revoked_at = now() where item_id = $1 and revoked_at is null",
      [item.id],
    );
    await client.query("select app_log_access($1::uuid,'briefing.archive','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug }),
    ]);
  });
}

/**
 * The owner control behind the per-item source-date switch (migration 0020).
 *
 * Turning the switch on requires a source time: the guard trigger records
 * `source_date` from `source_mtime` only when one exists, and the control is
 * disabled in the UI when the item has none. The function refuses the same
 * case server-side. Turning it off clears `source_date` through the trigger
 * and never moves the activity key. The trigger owns `source_date`; this
 * function writes only the switch.
 */
export async function setSourceDateHonor(
  userId: string,
  slug: string,
  honor: boolean,
): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query<{ id: string; source_mtime: Timestamp }>(
      `select id, source_mtime
         from items
        where slug = $1 and tombstoned_at is null
        limit 1`,
      [slug],
    );
    const item = result.rows[0];
    if (!item) throw new Error("item not found");
    if (honor && item.source_mtime === null) {
      throw new Error("item has no source time");
    }
    await client.query(
      "update items set honor_source_date = $2, updated_at = now() where id = $1",
      [item.id, honor],
    );
    await client.query("select app_log_access($1::uuid,'briefing.source_date','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug, honor }),
    ]);
  });
}

export type DraftDeletion = {
  deleted: { slug: string; title: string }[];
  skipped: string[];
  blobKeys: string[];
};

/**
 * Permanently remove selected drafts. Only rows that are still drafts are
 * eligible; a concurrent publish or archive wins and is reported as skipped.
 * All changesets and their dependent rows cascade from the item. Blob keys are
 * returned so the caller can remove stored files after the transaction.
 */
export async function deleteDrafts(
  userId: string,
  slugs: string[],
): Promise<DraftDeletion> {
  const submitted = [...new Set(slugs)];
  if (submitted.length === 0) return { deleted: [], skipped: [], blobKeys: [] };

  return withUser(userId, async (client) => {
    const rows = await client.query<{
      id: string;
      slug: string;
      title: string;
    }>(
      `select i.id, i.slug, i.title
         from items i
        where i.slug = any($1::text[]) and i.status = 'draft'
          and i.tombstoned_at is null
        order by i.slug
        for update of i`,
      [submitted],
    );
    if (rows.rows.length === 0) {
      return { deleted: [], skipped: submitted, blobKeys: [] };
    }

    const ids = rows.rows.map((row) => row.id);
    const blobs = await client.query<{ blob_key: string }>(
      `select distinct entry->>'blob_key' as blob_key
         from public.changesets c
         cross join lateral jsonb_array_elements(c.files) as entry
        where c.item_id = any($1::uuid[])
          and jsonb_typeof(entry) = 'object'
          and entry ? 'blob_key'`,
      [ids],
    );

    for (const row of rows.rows) {
      await client.query("select app_log_access($1::uuid,'briefing.delete','app',$2::jsonb)", [
        row.id,
        JSON.stringify({ slug: row.slug }),
      ]);
    }
    await client.query(
      `delete from items
        where id = any($1::uuid[]) and status = 'draft' and tombstoned_at is null`,
      [ids],
    );

    const found = new Set(rows.rows.map((row) => row.slug));
    return {
      deleted: rows.rows.map((row) => ({ slug: row.slug, title: row.title })),
      skipped: submitted.filter((slug) => !found.has(slug)),
      blobKeys: blobs.rows.map((row) => row.blob_key).filter(Boolean),
    };
  });
}

export async function rollbackItem(
  userId: string,
  slug: string,
  changesetId: string,
): Promise<{ changesetId: string }> {
  return withUser(userId, async (client) => {
    const locked = await client.query<{
      id: string;
      current_changeset_id: string | null;
      status: string;
    }>(
      `select id, current_changeset_id, status
         from items
        where slug = $1 and tombstoned_at is null
        for update`,
      [slug],
    );
    const item = locked.rows[0];
    if (!item || item.status === "archived") throw new Error("item not found");
    const target = await client.query<{
      files: unknown;
      content_kind: string;
      schema_version: number | string | null;
    }>(
      `select files, content_kind, schema_version
         from changesets where id = $1 and item_id = $2`,
      [changesetId, item.id],
    );
    const source = target.rows[0];
    if (!source) throw new Error("changeset not found");
    const files = source.files;
    if (!Array.isArray(files) || files.length === 0) throw new Error("changeset not found");
    const contentKind = CONTENT_KINDS[source.content_kind] ?? "legacy";
    const schemaVersion = asSchemaVersion(source.schema_version);

    const newId = randomUUID();
    await client.query(
      `insert into changesets
         (id, item_id, parent_id, actor_id, message, files, content_kind, schema_version)
       values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
      [
        newId,
        item.id,
        item.current_changeset_id,
        userId,
        `Rollback to ${changesetId}`,
        JSON.stringify(files),
        contentKind,
        schemaVersion,
      ],
    );
    await client.query("select app_revoke_item_tokens($1::uuid)", [item.id]);
    await client.query(
      `update items
          set current_changeset_id = $2,
              content_kind = $3::text,
              schema_version = $4::integer,
              interactive = case
                when $3::text = 'semantic' then false
                when $3::text = 'interactive' then true
                else interactive
              end,
              updated_at = now()
        where id = $1`,
      [item.id, newId, contentKind, schemaVersion],
    );
    await client.query("select app_log_access($1::uuid,'briefing.rollback','app',$2::jsonb)", [
      item.id,
      JSON.stringify({ slug, changeset_id: newId, target_changeset_id: changesetId }),
    ]);
    return { changesetId: newId };
  });
}

export type ImportGate = { allow: string[]; deny: string[] };

export async function getImportGate(userId: string): Promise<ImportGate> {
  return withUser(userId, async (client) => {
    const result = await client.query<{ key: string; value: unknown }>(
      `select key, value from instance_settings
        where key in ('import_allow', 'import_deny')`,
    );
    const values = new Map(result.rows.map((row) => [row.key, jsonValue(row.value)]));
    const allow = values.get("import_allow");
    const deny = values.get("import_deny");
    return {
      allow: Array.isArray(allow) ? allow.map(String) : [],
      deny: Array.isArray(deny) ? deny.map(String) : [],
    };
  });
}

export async function setImportAllow(userId: string, allow: string[]): Promise<void> {
  await withUser(userId, async (client) => {
    await client.query(
      `insert into instance_settings (key, value, updated_by, updated_at)
       values ('import_allow', $1::jsonb, $2, now())
       on conflict (key) do update
         set value = excluded.value, updated_by = excluded.updated_by, updated_at = now()`,
      [JSON.stringify(allow), userId],
    );
    await client.query("select app_log_access(null::uuid,'settings.import_allow','app',$1::jsonb)", [
      JSON.stringify({ count: allow.length, prefixes: allow }),
    ]);
  });
}

export type ReaderItem = ItemDetail & {
  gitStatus: string | null;
  notes: Note[];
  readState: ReadState | null;
};

export async function getItem(userId: string, slug: string): Promise<ReaderItem | null> {
  return withUser(userId, async (client) => {
    const result = await client.query<
      LibraryRow & {
        latest_changeset_id: string | null;
        agent_name: string | null;
        git_status: string | null;
      }
    >(
      `select ${ITEM_COLUMNS}, c.files, c.id as latest_changeset_id,
              c.git_status,
              case when i.agent_identity_deleted then 'Deleted agent'
                   else ai.name end as agent_name
         from items i
         left join changesets c on c.id = i.current_changeset_id
         left join agent_identities ai on ai.id = i.agent_identity_id
        where i.slug = $1 and i.tombstoned_at is null
        limit 1`,
      [slug],
    );
    const row = result.rows[0];
    if (!row) return null;

    const notes = await client.query<{
      id: string;
      body: string;
      created_at: Timestamp;
      updated_at: Timestamp;
    }>(
      `select id, body, created_at, updated_at
         from notes
        where item_id = $1 and user_id = $2::uuid
        order by created_at desc`,
      [row.id, userId],
    );

    const state = await client.query<{
      progress: string | number;
      position: string | null;
      last_read_at: Timestamp;
    }>(
      `select progress, position, last_read_at
         from read_state
        where item_id = $1 and user_id = $2::uuid
        limit 1`,
      [row.id, userId],
    );
    const stateRow = state.rows[0];

    return {
      ...mapItem(row),
      files: parseManifest(row.files),
      latestChangesetId: row.latest_changeset_id,
      agentName: row.agent_name,
      gitStatus: row.git_status,
      notes: notes.rows.map((note) => ({
        id: note.id,
        body: note.body,
        createdAt: iso(note.created_at) ?? "",
        updatedAt: iso(note.updated_at) ?? "",
      })),
      readState: stateRow
        ? {
            progress: Number(stateRow.progress) || 0,
            position: stateRow.position,
            lastReadAt: iso(stateRow.last_read_at) ?? "",
          }
        : null,
    };
  });
}

const CHANGESET_HISTORY_LIMIT = 50;

/**
 * Recent changesets for one item, newest first. The reader page renders this
 * for the owner only, so a rollback target can be picked from the same surface
 * instead of copying a UUID out of the agent API. RLS still applies.
 */
export async function getItemChangesets(
  userId: string,
  itemId: string,
): Promise<ItemChangeset[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      parent_id: string | null;
      created_at: Timestamp;
      git_status: string;
      git_commit: string | null;
      message: string | null;
    }>(
      `select id, parent_id, created_at, git_status, git_commit, message
         from changesets
        where item_id = $1::uuid
        order by created_at desc
        limit ${CHANGESET_HISTORY_LIMIT}`,
      [itemId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      parentId: row.parent_id,
      createdAt: iso(row.created_at) ?? "",
      gitStatus:
        row.git_status === "committed" || row.git_status === "failed"
          ? row.git_status
          : "pending",
      gitCommit: row.git_commit,
      message: row.message,
    }));
  });
}

export async function getReadState(userId: string, itemId: string): Promise<ReadState | null> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      progress: string | number;
      position: string | null;
      last_read_at: Timestamp;
    }>(
      `select progress, position, last_read_at
         from read_state
        where item_id = $1 and user_id = $2::uuid
        limit 1`,
      [itemId, userId],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      progress: Number(row.progress) || 0,
      position: row.position,
      lastReadAt: iso(row.last_read_at) ?? "",
    };
  });
}

export async function getNotes(userId: string, itemId: string): Promise<Note[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      body: string;
      created_at: Timestamp;
      updated_at: Timestamp;
    }>(
      `select id, body, created_at, updated_at
         from notes
        where item_id = $1 and user_id = $2::uuid
        order by created_at desc`,
      [itemId, userId],
    );
    return result.rows.map((note) => ({
      id: note.id,
      body: note.body,
      createdAt: iso(note.created_at) ?? "",
      updatedAt: iso(note.updated_at) ?? "",
    }));
  });
}

export type ContinueReading = {
  item: Item;
  progress: number;
  lastReadAt: string;
};

export type TodayResult = {
  lastReadAt: string | null;
  newItems: Item[];
  continueReading: ContinueReading[];
  recentlyRead: Item[];
  pinnedViews: SavedView[];
};

export async function getToday(userId: string): Promise<TodayResult> {
  return withUser(userId, async (client) => {
    const lastRead = await client.query<{ last_read_at: Timestamp }>(
      "select max(last_read_at) as last_read_at from read_state where user_id = $1::uuid",
      [userId],
    );
    const lastReadAt = iso(lastRead.rows[0]?.last_read_at ?? null);

    const newRows = await client.query<LibraryRow>(
      `select ${ITEM_COLUMNS}, c.files
         from items i
         left join changesets c on c.id = i.current_changeset_id
        where i.tombstoned_at is null and i.status <> 'archived'
          and i.published_at is not null
          and i.published_at > coalesce($1::timestamptz, now() - interval '14 days')
        order by i.published_at desc
        limit 10`,
      [lastReadAt],
    );

    const continueRows = await client.query<
      LibraryRow & { progress: string | number; last_read_at: Timestamp }
    >(
      `select ${ITEM_COLUMNS}, c.files, rs.progress, rs.last_read_at
         from read_state rs
         join items i on i.id = rs.item_id
         left join changesets c on c.id = i.current_changeset_id
        where rs.user_id = $1::uuid
          and rs.progress > 0.02 and rs.progress < 0.98
          and i.tombstoned_at is null and i.status <> 'archived'
        order by rs.last_read_at desc
        limit 3`,
      [userId],
    );

    const recentRows = await client.query<LibraryRow>(
      `select ${ITEM_COLUMNS}, c.files
         from read_state rs
         join items i on i.id = rs.item_id
         left join changesets c on c.id = i.current_changeset_id
        where rs.user_id = $1::uuid and rs.progress >= 0.98
          and i.tombstoned_at is null and i.status <> 'archived'
        order by rs.last_read_at desc
        limit 3`,
      [userId],
    );

    const views = await client.query<{
      id: string;
      name: string;
      query: unknown;
      pinned: boolean;
    }>(
      `select id, name, query, pinned
         from saved_views
        where user_id = $1::uuid and pinned
        order by updated_at desc
        limit 6`,
      [userId],
    );

    return {
      lastReadAt,
      newItems: newRows.rows.map(mapItem),
      continueReading: continueRows.rows.map((row) => ({
        item: mapItem(row),
        progress: Number(row.progress) || 0,
        lastReadAt: iso(row.last_read_at) ?? "",
      })),
      recentlyRead: recentRows.rows.map(mapItem),
      pinnedViews: views.rows.map((view) => ({
        id: view.id,
        name: view.name,
        query: parseQuery(view.query),
        pinned: view.pinned,
      })),
    };
  });
}

export async function getInbox(userId: string): Promise<InboxEvent[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      kind: string;
      item_slug: string | null;
      item_title: string | null;
      payload: unknown;
      created_at: Timestamp;
      read_at: Timestamp;
      handled_at: Timestamp;
    }>(
      `select e.id, e.kind, i.slug as item_slug, i.title as item_title,
              e.payload, e.created_at, e.read_at, e.handled_at
         from inbox_events e
         left join items i on i.id = e.item_id
        order by e.created_at desc
        limit 50`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      itemSlug: row.item_slug,
      itemTitle: row.item_title,
      payload: parseRecord(row.payload),
      createdAt: iso(row.created_at) ?? "",
      readAt: iso(row.read_at),
      handledAt: iso(row.handled_at),
    }));
  });
}

export type FailedProjection = {
  id: string;
  itemSlug: string;
  itemTitle: string;
  createdAt: string;
};

export type RequestsResult = {
  requests: AgentRequest[];
  failedProjections: FailedProjection[];
};

export async function getRequests(userId: string): Promise<RequestsResult> {
  return withUser(userId, async (client) => {
    const requests = await client.query<{
      id: string;
      pattern_slug: string | null;
      theme: string | null;
      prompt: string;
      status: string;
      created_at: Timestamp;
    }>(
      `select r.id, p.slug as pattern_slug, r.theme, r.prompt, r.status, r.created_at
         from agent_requests r
         left join patterns p on p.id = r.pattern_id
        where r.status in ('open', 'accepted')
        order by r.created_at desc
        limit 20`,
    );

    const failed = await client.query<{
      id: string;
      slug: string;
      title: string;
      created_at: Timestamp;
    }>(
      `select c.id, i.slug, i.title, c.created_at
         from changesets c
         join items i on i.id = c.item_id
        where c.git_status = 'failed'
        order by c.created_at desc
        limit 10`,
    );

    return {
      requests: requests.rows.map((row) => ({
        id: row.id,
        patternSlug: row.pattern_slug,
        theme: row.theme,
        prompt: row.prompt,
        status: row.status === "accepted" || row.status === "done" || row.status === "declined"
          ? row.status
          : "open",
        createdAt: iso(row.created_at) ?? "",
      })),
      failedProjections: failed.rows.map((row) => ({
        id: row.id,
        itemSlug: row.slug,
        itemTitle: row.title,
        createdAt: iso(row.created_at) ?? "",
      })),
    };
  });
}

export async function getPatterns(userId: string): Promise<Pattern[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      slug: string;
      name: string;
      type: string;
      description: string;
      manifest: unknown;
      preview_blob: string | null;
      version: number | string;
    }>(
      `select id, slug, name, type, description, manifest, preview_blob, version
         from patterns
        where is_public
        order by name`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      type: row.type,
      description: row.description,
      manifest: parseRecord(row.manifest),
      previewBlob: row.preview_blob,
      version: Number(row.version) || 1,
    }));
  });
}

function parseQuery(value: unknown): Record<string, string> {
  const record = parseRecord(value);
  const query: Record<string, string> = {};
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === "string") query[key] = raw;
  }
  return query;
}

export async function getSavedViews(userId: string): Promise<SavedView[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      name: string;
      query: unknown;
      pinned: boolean;
    }>(
      `select id, name, query, pinned
         from saved_views
        where user_id = $1::uuid
        order by pinned desc, updated_at desc`,
      [userId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      query: parseQuery(row.query),
      pinned: row.pinned,
    }));
  });
}

export type ShareTarget = {
  shareId: string | null;
  itemId: string;
  slug: string;
  title: string;
  summary: string;
  type: ItemType;
  category: string;
  tags: string[];
  theme: string | null;
  interactive: boolean;
  entryPath: string | null;
  mime: string | null;
  status: string;
  files: ManifestFile[];
  /**
   * Database transaction time in epoch milliseconds. The share page subtracts
   * the content cookie's expiry from this stable server timestamp instead of
   * calling `Date.now()` while rendering.
   */
  serverNow: number;
};

function hashShareToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export async function getShareTarget(token: string): Promise<ShareTarget | null> {
  if (!token) return null;
  return withUser(null, async (client) => {
    const result = await client.query<{
      share_id: string | null;
      item_id: string;
      slug: string;
      title: string;
      summary: string;
      type: string;
      category: string;
      tags: unknown;
      theme: string | null;
      interactive: boolean;
      entry_path: string | null;
      mime: string | null;
      status: string;
      server_now: Date | string;
    }>(
      "select t.*, now() as server_now from app_share_target($1) as t",
      [hashShareToken(token)],
    );
    const row = result.rows[0];
    if (!row) return null;

    // Inert manifest lookup for reader mode; does not spend a single-use link.
    const manifest = await client.query<{ files: unknown }>(
      "select app_share_files($1) as files",
      [hashShareToken(token)],
    );

    return {
      shareId: row.share_id ?? null,
      itemId: row.item_id,
      slug: row.slug,
      title: row.title,
      summary: row.summary,
      type: asItemType(row.type),
      category: row.category,
      tags: parseTags(row.tags),
      theme: row.theme,
      interactive: row.interactive,
      entryPath: row.entry_path,
      mime: row.mime,
      status: row.status,
      files: parseManifest(manifest.rows[0]?.files),
      serverNow:
        row.server_now instanceof Date
          ? row.server_now.getTime()
          : new Date(row.server_now).getTime(),
    };
  });
}

export type ShareState = {
  shareId: string;
  itemId: string;
  singleUse: boolean;
  usedAt: string | null;
  openedAt: string | null;
  live: boolean;
};

/**
 * Inert lifecycle state for a share link.
 *
 * `getShareTarget` keeps returning metadata for a spent single-use link so the
 * same browser can reload after opening it. This helper adds the signal the
 * page needs to withhold that metadata when the browser holds no validated
 * content cookie: whether the link has been spent and whether it is still live.
 * It never spends, increments access counters or writes the audit log.
 */
export async function getShareState(token: string): Promise<ShareState | null> {
  if (!token) return null;
  return withUser(null, async (client) => {
    const result = await client.query<{
      share_id: string;
      item_id: string;
      single_use: boolean;
      used_at: Timestamp;
      opened_at: Timestamp;
      live: boolean;
    }>("select * from app_share_state($1)", [hashShareToken(token)]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      shareId: row.share_id,
      itemId: row.item_id,
      singleUse: row.single_use,
      usedAt: iso(row.used_at),
      openedAt: iso(row.opened_at),
      live: row.live,
    };
  });
}

export type SearchParams = {
  q: string;
  category?: string;
  type?: string;
  cursor?: string;
  limit?: number;
};

export type SearchHit = {
  item: Item;
  snippet: string;
};

export type SearchResult = {
  hits: SearchHit[];
  categories: string[];
  nextCursor: string | null;
};

const SNIPPET_RULES: sanitizeHtml.IOptions = {
  allowedTags: ["mark"],
  allowedAttributes: {},
};

export async function searchItems(userId: string, params: SearchParams): Promise<SearchResult> {
  const q = params.q.trim();
  const category = params.category?.trim() ?? "";
  const type = params.type?.trim() ?? "";
  const limit = clampLimit(params.limit, SEARCH_PAGE_SIZE);
  const fingerprint = cursorFingerprint(["search", q, category, type]);
  const rawCursor = params.cursor?.trim() ?? "";
  const cursor = rawCursor ? decodeSearchCursor(rawCursor, fingerprint) : null;
  const invalidCursor = rawCursor !== "" && cursor === null;

  return withUser(userId, async (client) => {
    const categories = await categoriesFor(client, userId);

    if (q.length < 2 || invalidCursor) return { hits: [], categories, nextCursor: null };

    const values: unknown[] = [q, category, type];
    const param = (value: unknown): string => {
      values.push(value);
      return `$${values.length}`;
    };

    let cursorClause = "";
    if (cursor) {
      const rank = param(cursor.rank);
      const date = param(cursor.date);
      const id = param(cursor.id);
      cursorClause = `and (
          i.search_rank < ${rank}::float8
          or (
            i.search_rank = ${rank}::float8
            and (
              i.sort_us < ${date}::bigint
              or (i.sort_us = ${date}::bigint and i.id > ${id}::uuid)
            )
          )
        )`;
    }

    const result = await client.query<
      ItemRow & { snippet: string | null; search_rank: number; sort_us: string }
    >(
      `with query as (
         select websearch_to_tsquery('english', $1) as tsq
       ),
       scored as (
         select i.*,
                coalesce(ts_rank(i.search, query.tsq), 0) as search_rank,
                ${ITEM_SORT_US} as sort_us
           from items i
           cross join query
          where i.tombstoned_at is null and i.status <> 'archived'
            and ($2 = '' or i.category = $2)
            and ($3 = '' or i.type = $3)
            -- Keep the filter sargable for the GIN tsvector index. The old
            -- ILIKE OR branches forced a full scan and made 5k-item search ~1s.
            and i.search @@ query.tsq
       ),
       ranked as (
         select * from scored i
          where true
          ${cursorClause}
          order by i.search_rank desc, i.sort_us desc, i.id asc
          limit ${param(limit + 1)}
       )
       select ${ITEM_COLUMNS},
              ts_headline(
                'english',
                coalesce(nullif(i.summary, ''), i.search_text),
                query.tsq,
                'StartSel=<mark>,StopSel=</mark>,MaxWords=32,MinWords=8'
              ) as snippet,
              i.search_rank,
              i.sort_us
         from ranked i
         cross join query
        order by i.search_rank desc, i.sort_us desc, i.id asc`,
      values,
    );

    let nextCursor: string | null = null;
    if (result.rows.length > limit) {
      result.rows.pop();
      const last = result.rows[result.rows.length - 1];
      nextCursor = encodeCursor({
        v: 2,
        s: "search",
        f: fingerprint,
        r: Number(last.search_rank) || 0,
        d: last.sort_us,
        id: last.id,
      });
    }

    return {
      hits: result.rows.map((row) => ({
        item: mapItem(row),
        snippet: sanitizeHtml(row.snippet ?? "", SNIPPET_RULES),
      })),
      categories,
      nextCursor,
    };
  });
}

export type IndexFacet = { value: string; count: number };
export type IndexTypeFacet = { value: ItemType; count: number };
export type IndexReadCounts = { reading: number; finished: number; unread: number };

export type IndexFacets = {
  categories: IndexFacet[];
  types: IndexTypeFacet[];
  readCounts: IndexReadCounts;
};

/**
 * Filter counts for the Index surface. Counts use the same visibility rules as
 * `getLibrary`; read counts are per user and match Today's progress thresholds.
 */
export async function getIndexFacets(userId: string): Promise<IndexFacets> {
  return withUser(userId, async (client) => {
    const categoryRows = await client.query<{ value: string; count: number }>(
      `select i.category as value, count(*)::int as count
         from items i
        where i.tombstoned_at is null and i.status <> 'archived' and i.category <> ''
        group by i.category
        order by lower(i.category), i.category`,
    );

    const typeRows = await client.query<{ value: string; count: number }>(
      `select i.type as value, count(*)::int as count
         from items i
        where i.tombstoned_at is null and i.status <> 'archived'
        group by i.type`,
    );

    const readRows = await client.query<{ reading: number; finished: number; unread: number }>(
      `select (count(*) filter (where rs.progress > 0.02 and rs.progress < 0.98))::int as reading,
              (count(*) filter (where rs.progress >= 0.98))::int as finished,
              (count(*) filter (where rs.item_id is null or rs.progress <= 0.02))::int as unread
         from items i
         left join read_state rs on rs.item_id = i.id and rs.user_id = $1::uuid
        where i.tombstoned_at is null and i.status <> 'archived'`,
      [userId],
    );

    const byType = new Map<ItemType, number>();
    for (const row of typeRows.rows) {
      const value = asItemType(row.value);
      byType.set(value, (byType.get(value) ?? 0) + Number(row.count));
    }

    return {
      categories: categoryRows.rows.map((row) => ({ value: row.value, count: Number(row.count) })),
      types: [...byType.entries()]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => a.value.localeCompare(b.value)),
      readCounts: {
        reading: Number(readRows.rows[0]?.reading ?? 0),
        finished: Number(readRows.rows[0]?.finished ?? 0),
        unread: Number(readRows.rows[0]?.unread ?? 0),
      },
    };
  });
}

export async function addNote(userId: string, itemId: string, body: string): Promise<Note> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      body: string;
      created_at: Timestamp;
      updated_at: Timestamp;
    }>(
      `insert into notes (user_id, item_id, body)
       values ($1::uuid, $2, $3)
       returning id, body, created_at, updated_at`,
      [userId, itemId, body],
    );
    const row = result.rows[0];
    if (!row) throw new Error("note insert returned no row");
    return {
      id: row.id,
      body: row.body,
      createdAt: iso(row.created_at) ?? "",
      updatedAt: iso(row.updated_at) ?? "",
    };
  });
}

export async function deleteNote(userId: string, noteId: string): Promise<void> {
  await withUser(userId, async (client) => {
    await client.query("delete from notes where id = $1 and user_id = $2::uuid", [noteId, userId]);
  });
}

export async function saveReadState(
  userId: string,
  itemId: string,
  progress: number,
  position: string | null,
): Promise<void> {
  await withUser(userId, async (client) => {
    await client.query(
      `insert into read_state (user_id, item_id, progress, position, last_read_at)
       values ($1::uuid, $2, $3, $4, now())
       on conflict (user_id, item_id) do update
         set progress = excluded.progress,
             position = coalesce(excluded.position, read_state.position),
             last_read_at = now()`,
      [userId, itemId, Math.min(1, Math.max(0, progress)), position],
    );
  });
}

export async function createAgentRequest(
  userId: string,
  input: { patternId: string | null; theme: string | null; prompt: string; agentKeyId: string },
): Promise<AgentRequest> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      theme: string | null;
      prompt: string;
      status: string;
      created_at: Timestamp;
    }>(
      `insert into agent_requests (pattern_id, theme, prompt, status, created_by, agent_key_id)
       values ($1, $2, $3, 'open', $4::uuid, $5::uuid)
       returning id, theme, prompt, status, created_at`,
      [input.patternId, input.theme, input.prompt, userId, input.agentKeyId],
    );
    const row = result.rows[0];
    if (!row) throw new Error("request insert returned no row");

    await client.query(
      `insert into inbox_events (kind, request_id, agent_key_id, payload)
       values ('request', $1, $2::uuid, $3::jsonb)`,
      [
        row.id,
        input.agentKeyId,
        JSON.stringify({ patternId: input.patternId, theme: input.theme, prompt: input.prompt }),
      ],
    );
    await client.query("select app_log_access(null::uuid,'agent_request.create','app',$1::jsonb)", [
      JSON.stringify({
        request_id: row.id,
        agent_key_id: input.agentKeyId,
        pattern_id: input.patternId,
        theme: input.theme,
      }),
    ]);

    return {
      id: row.id,
      patternSlug: null,
      theme: row.theme,
      prompt: row.prompt,
      status: "open",
      createdAt: iso(row.created_at) ?? "",
    };
  });
}

export async function markInboxHandled(userId: string, eventId: string): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query<{ id: string; request_id: string | null }>(
      `update inbox_events
          set read_at = coalesce(read_at, now()), handled_at = coalesce(handled_at, now())
        where id = $1
        returning id, request_id`,
      [eventId],
    );
    const event = result.rows[0];
    if (event) {
      await client.query("select app_log_access(null::uuid,'inbox.handle','app',$1::jsonb)", [
        JSON.stringify({ event_id: event.id, request_id: event.request_id }),
      ]);
    }
  });
}

export async function createShareLink(
  userId: string,
  itemId: string,
  options: { days: number; singleUse: boolean },
): Promise<{ token: string; expiresAt: string }> {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + options.days * 24 * 60 * 60 * 1000);
  await withUser(userId, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `insert into share_links (item_id, token_hash, scope, expires_at, single_use, created_by)
       values ($1, $2, 'item', $3, $4, $5::uuid)
       returning id`,
      [itemId, hashShareToken(token), expiresAt.toISOString(), options.singleUse, userId],
    );
    await client.query("select app_log_access($1::uuid,'share.mint','app',$2::jsonb)", [
      itemId,
      JSON.stringify({ share_id: inserted.rows[0]?.id ?? null, days: options.days }),
    ]);
  });
  return { token, expiresAt: expiresAt.toISOString() };
}

/**
 * Owner-facing share metadata. `app_list_shares` is owner-gated in SQL and
 * never returns a token hash.
 */
export async function listShares(userId: string, itemId?: string): Promise<ShareSummary[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      share_id: string;
      item_id: string;
      item_slug: string;
      item_title: string;
      creator_agent_key_id: string | null;
      creator_agent_key_name: string | null;
      created_by: string | null;
      created_at: Timestamp;
      expires_at: Timestamp;
      single_use: boolean;
      used_at: Timestamp;
      opened_at: Timestamp;
      access_count: number;
      last_access_at: Timestamp;
      revoked_at: Timestamp;
    }>("select * from app_list_shares($1::uuid, null)", [itemId ?? null]);
    return result.rows.map((row) => ({
      id: row.share_id,
      itemId: row.item_id,
      itemSlug: row.item_slug,
      itemTitle: row.item_title,
      creatorAgentKeyId: row.creator_agent_key_id,
      creatorName: row.creator_agent_key_name,
      createdBy: row.created_by,
      createdAt: iso(row.created_at) ?? "",
      expiresAt: iso(row.expires_at),
      singleUse: row.single_use,
      usedAt: iso(row.used_at),
      openedAt: iso(row.opened_at),
      accessCount: row.access_count,
      lastAccessAt: iso(row.last_access_at),
      revokedAt: iso(row.revoked_at),
    }));
  });
}

/** Owner revocation; revokes the share's content tokens through the definer. */
export async function revokeShare(userId: string, shareId: string): Promise<void> {
  await withUser(userId, async (client) => {
    const share = await client.query<{ item_id: string }>(
      "select item_id from share_links where id = $1",
      [shareId],
    );
    const item = share.rows[0];
    if (!item) throw new Error("share not found");
    await client.query("select app_revoke_share($1::uuid)", [shareId]);
    await client.query("select app_log_access($1::uuid,'share.revoke','app',$2::jsonb)", [
      item.item_id,
      JSON.stringify({ share_id: shareId }),
    ]);
  });
}

export async function listAgentKeyGrants(
  userId: string,
  agentKeyId?: string,
): Promise<AgentKeyGrant[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      agent_key_id: string;
      item_id: string;
      item_slug: string;
      item_title: string;
      key_name: string;
      created_by: string | null;
      created_at: Timestamp;
    }>(
      `select g.agent_key_id, g.item_id, i.slug as item_slug, i.title as item_title,
              k.name as key_name, g.created_by, g.created_at
         from agent_key_grants g
         join items i on i.id = g.item_id
         join agent_keys k on k.id = g.agent_key_id
        where ($1::uuid is null or g.agent_key_id = $1::uuid)
        order by g.created_at desc
        limit 500`,
      [agentKeyId ?? null],
    );
    return result.rows.map((row) => ({
      agentKeyId: row.agent_key_id,
      itemId: row.item_id,
      itemSlug: row.item_slug,
      itemTitle: row.item_title,
      keyName: row.key_name,
      createdBy: row.created_by,
      createdAt: iso(row.created_at) ?? "",
    }));
  });
}

/** Grants confer read only; they never confer write or share. */
export async function grantAgentKeyItem(
  userId: string,
  agentKeyId: string,
  itemId: string,
): Promise<void> {
  await withUser(userId, async (client) => {
    await client.query(
      `insert into agent_key_grants (agent_key_id, item_id, created_by)
       values ($1::uuid, $2::uuid, $3::uuid)
       on conflict (agent_key_id, item_id) do nothing`,
      [agentKeyId, itemId, userId],
    );
    await client.query("select app_log_access($1::uuid,'agent_key.grant','app',$2::jsonb)", [
      itemId,
      JSON.stringify({ agent_key_id: agentKeyId }),
    ]);
  });
}

export async function revokeAgentKeyGrant(
  userId: string,
  agentKeyId: string,
  itemId: string,
): Promise<void> {
  await withUser(userId, async (client) => {
    await client.query(
      "delete from agent_key_grants where agent_key_id = $1::uuid and item_id = $2::uuid",
      [agentKeyId, itemId],
    );
    await client.query("select app_log_access($1::uuid,'agent_key.grant_revoke','app',$2::jsonb)", [
      itemId,
      JSON.stringify({ agent_key_id: agentKeyId }),
    ]);
  });
}

/** Owner key page gate state: deploy flag plus the effective database half. */
export async function getAgentGate(userId: string): Promise<AgentGateEvaluation> {
  const instanceEnabled = await withUser(userId, async (client) => {
    const result = await client.query<{ enabled: boolean }>(
      "select app_agent_keys_enabled() as enabled",
    );
    return result.rows[0]?.enabled === true;
  });
  return evaluateAgentGate({
    envAllowed: readAgentKeysEnv(),
    instanceEnabled,
  });
}

// ---------------------------------------------------------------------------
// Saved views
//
// A saved view is a named query object owned by one member. The query column is
// JSONB and the UI round-trips it through `/search`; `shared` is a marker stored
// alongside the filters so a view can be labelled for link hand-off without a
// schema change (the RLS policy keeps every row private to its owner).
// ---------------------------------------------------------------------------

const SAVED_VIEW_NAME_MAX = 80;
const SAVED_VIEW_QUERY_VALUE_MAX = 200;
const SAVED_VIEW_QUERY_KEY = /^[a-z][a-z0-9_-]{0,39}$/i;

type SavedViewRow = {
  id: string;
  name: string;
  query: unknown;
  pinned: boolean;
};

export type SavedViewInput = {
  name: string;
  query: Record<string, string>;
  pinned?: boolean;
  shared?: boolean;
};

function normalizeSavedViewName(name: string): string {
  const clean = name.trim().slice(0, SAVED_VIEW_NAME_MAX);
  if (!clean) throw new Error("saved view name is empty");
  return clean;
}

/** Keep only simple string filters; the `shared` marker is reserved. */
function normalizeSavedViewQuery(
  query: Record<string, string>,
  shared: boolean,
): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, raw] of Object.entries(query)) {
    if (key === "shared" || !SAVED_VIEW_QUERY_KEY.test(key)) continue;
    const value = raw.trim().slice(0, SAVED_VIEW_QUERY_VALUE_MAX);
    if (value) clean[key] = value;
  }
  if (shared) clean.shared = "1";
  return clean;
}

function mapSavedView(row: SavedViewRow): SavedView {
  return {
    id: row.id,
    name: row.name,
    query: parseQuery(row.query),
    pinned: row.pinned,
  };
}

export async function createSavedView(
  userId: string,
  input: SavedViewInput,
): Promise<SavedView> {
  const name = normalizeSavedViewName(input.name);
  const query = normalizeSavedViewQuery(input.query, input.shared === true);
  return withUser(userId, async (client) => {
    const result = await client.query<SavedViewRow>(
      `insert into saved_views (user_id, name, query, pinned)
       values ($1::uuid, $2, $3::jsonb, $4)
       returning id, name, query, pinned`,
      [userId, name, JSON.stringify(query), input.pinned === true],
    );
    const row = result.rows[0];
    if (!row) throw new Error("saved view insert returned no row");
    return mapSavedView(row);
  });
}

export async function setSavedViewPinned(
  userId: string,
  viewId: string,
  pinned: boolean,
): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query(
      `update saved_views
          set pinned = $3, updated_at = now()
        where id = $1::uuid and user_id = $2::uuid`,
      [viewId, userId, pinned],
    );
    if (result.rowCount !== 1) throw new Error("saved view not found");
  });
}

export async function renameSavedView(
  userId: string,
  viewId: string,
  name: string,
): Promise<void> {
  const clean = normalizeSavedViewName(name);
  await withUser(userId, async (client) => {
    const result = await client.query(
      `update saved_views
          set name = $3, updated_at = now()
        where id = $1::uuid and user_id = $2::uuid`,
      [viewId, userId, clean],
    );
    if (result.rowCount !== 1) throw new Error("saved view not found");
  });
}

export async function setSavedViewShared(
  userId: string,
  viewId: string,
  shared: boolean,
): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query(
      `update saved_views
          set query = case
                when $3 then query || jsonb_build_object('shared', '1')
                else query - 'shared'
              end,
              updated_at = now()
        where id = $1::uuid and user_id = $2::uuid`,
      [viewId, userId, shared],
    );
    if (result.rowCount !== 1) throw new Error("saved view not found");
  });
}

export async function duplicateSavedView(
  userId: string,
  viewId: string,
): Promise<SavedView> {
  return withUser(userId, async (client) => {
    const source = await client.query<SavedViewRow>(
      `select id, name, query, pinned
         from saved_views
        where id = $1::uuid and user_id = $2::uuid`,
      [viewId, userId],
    );
    const row = source.rows[0];
    if (!row) throw new Error("saved view not found");

    const base = row.name.trim().slice(0, 60) || "Untitled view";
    for (let attempt = 1; attempt <= 50; attempt += 1) {
      const suffix = attempt === 1 ? " copy" : ` copy ${attempt}`;
      const name = `${base}${suffix}`.slice(0, SAVED_VIEW_NAME_MAX);
      const inserted = await client.query<SavedViewRow>(
        `insert into saved_views (user_id, name, query, pinned)
         values ($1::uuid, $2, $3::jsonb, $4)
         on conflict (user_id, name) do nothing
         returning id, name, query, pinned`,
        [userId, name, JSON.stringify(row.query), row.pinned],
      );
      const copy = inserted.rows[0];
      if (copy) return mapSavedView(copy);
    }
    throw new Error("could not find a free name for the duplicate");
  });
}

export async function deleteSavedView(userId: string, viewId: string): Promise<void> {
  await withUser(userId, async (client) => {
    const result = await client.query(
      "delete from saved_views where id = $1::uuid and user_id = $2::uuid",
      [viewId, userId],
    );
    if (result.rowCount !== 1) throw new Error("saved view not found");
  });
}

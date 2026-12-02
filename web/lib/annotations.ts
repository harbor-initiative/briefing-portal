import type { PoolClient } from "pg";
import { withUser } from "@/lib/db";
import { recordAudit } from "@/lib/audit";
import { ApiError } from "@/lib/http";
import type { Note } from "@/lib/types";

/**
 * Block-level annotations and notes.
 *
 * Annotations exist only on validated semantic documents; legacy HTML and
 * interactive artifacts are rejected here as well as in the reader. Visibility
 * is private by default and `members` is an explicit opt-in. RLS enforces the
 * same boundary, so a member never sees another member's private row.
 *
 * Orphan detection is deliberately computed against the block ids the caller
 * read from the current semantic changeset: an annotation whose block no longer
 * exists is returned with `orphaned: true` and its historical changeset id, not
 * dropped.
 */

export const ANNOTATION_KINDS = ["highlight", "note"] as const;
export type AnnotationKind = (typeof ANNOTATION_KINDS)[number];

export const ANNOTATION_VISIBILITIES = ["private", "members"] as const;
export type AnnotationVisibility = (typeof ANNOTATION_VISIBILITIES)[number];

export type Annotation = {
  id: string;
  userId: string;
  authorName: string | null;
  itemId: string;
  changesetId: string;
  blockId: string;
  kind: AnnotationKind;
  body: string;
  visibility: AnnotationVisibility;
  isOwn: boolean;
  orphaned: boolean | null;
  createdAt: string;
  updatedAt: string;
};

export type AnnotationInput = {
  itemId: string;
  changesetId: string;
  blockId: string;
  kind: AnnotationKind;
  body?: string;
  visibility?: AnnotationVisibility;
};

export type AnnotationPatch = {
  body?: string;
  visibility?: AnnotationVisibility;
};

export type AnnotationListOptions = {
  currentBlockIds?: readonly string[];
  changesetId?: string;
};

/** A visible annotation joined to the item it belongs to, for cross-item
 * surfaces such as Today. Document notes live in `notes` and are not included. */
export type RecentAnnotation = Annotation & {
  itemSlug: string;
  itemTitle: string;
};

export type AnnotationPartition = {
  visible: Annotation[];
  orphaned: Annotation[];
};

const ANNOTATION_BODY_MAX = 10_000;
const ANNOTATION_BLOCK_ID_MAX = 200;
const ANNOTATION_LIST_MAX = 500;
const ANNOTATION_RECENT_DEFAULT = 6;
const ANNOTATION_RECENT_MAX = 50;
const MODERATION_REASON_MAX = 500;

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Timestamp = Date | string | null;

type AnnotationRow = {
  id: string;
  user_id: string;
  author_name: string | null;
  item_id: string;
  changeset_id: string;
  block_id: string;
  kind: string;
  body: string;
  visibility: string;
  created_at: Timestamp;
  updated_at: Timestamp;
  block_present?: boolean | null;
};

type RecentAnnotationRow = AnnotationRow & {
  item_slug: string;
  item_title: string;
};

function invalid(message: string): ApiError {
  return ApiError.fromCode("invalid_request", message);
}

function notFound(message = "Annotation not found."): ApiError {
  return ApiError.fromCode("not_found", message);
}

function iso(value: Timestamp): string {
  if (!value) return "";
  return value instanceof Date ? value.toISOString() : value;
}

function asKind(value: string): AnnotationKind {
  return value === "note" ? "note" : "highlight";
}

function asVisibility(value: string): AnnotationVisibility {
  return value === "members" ? "members" : "private";
}

function normalizeBody(value: string | undefined, required: boolean): string {
  const body = (value ?? "").trim();
  if (required && !body) throw invalid("A note needs a body.");
  if (body.length > ANNOTATION_BODY_MAX) throw invalid("Annotation body is too long.");
  return body;
}

function normalizeBlockId(value: string): string {
  const blockId = value.trim();
  if (!blockId) throw invalid("A block id is required.");
  if (blockId.length > ANNOTATION_BLOCK_ID_MAX) throw invalid("Block id is too long.");
  return blockId;
}

function normalizeVisibility(value: AnnotationVisibility | undefined): AnnotationVisibility {
  if (value === undefined) return "private";
  if (value !== "private" && value !== "members") {
    throw invalid("Annotation visibility must be private or members.");
  }
  return value;
}

function mapAnnotation(
  row: AnnotationRow,
  userId: string,
  currentBlockIds: readonly string[] | undefined,
): Annotation {
  const blockIds = currentBlockIds ? new Set(currentBlockIds) : null;
  const orphaned = blockIds
    ? !blockIds.has(row.block_id)
    : row.block_present === undefined || row.block_present === null
      ? null
      : !row.block_present;
  return {
    id: row.id,
    userId: row.user_id,
    authorName: row.author_name,
    itemId: row.item_id,
    changesetId: row.changeset_id,
    blockId: row.block_id,
    kind: asKind(row.kind),
    body: row.body,
    visibility: asVisibility(row.visibility),
    isOwn: row.user_id === userId,
    orphaned,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

const ANNOTATION_COLUMNS = `
  a.id, a.user_id,
  app_member_display_name(a.user_id) as author_name,
  a.item_id, a.changeset_id, a.block_id, a.kind, a.body, a.visibility,
  a.created_at, a.updated_at,
  case when jsonb_array_length(c.blocks) = 0 then null
       else c.blocks ? a.block_id end as block_present
`;

const ANNOTATION_JOINS = `
  from annotations a
  left join items i on i.id = a.item_id
  left join changesets c on c.id = i.current_changeset_id
`;

const ANNOTATION_SELECT = `select ${ANNOTATION_COLUMNS} ${ANNOTATION_JOINS}`;

/**
 * Visible annotations for one item, newest first. RLS returns the caller's own
 * private rows plus `members` rows from others.
 */
export async function listAnnotations(
  userId: string,
  itemId: string,
  options: AnnotationListOptions = {},
): Promise<Annotation[]> {
  if (!UUID.test(itemId)) throw notFound("Item not found.");
  const changesetId = options.changesetId;
  if (changesetId !== undefined && !UUID.test(changesetId)) {
    throw notFound("Changeset not found.");
  }
  return withUser(userId, async (client) => {
    const result = await client.query<AnnotationRow>(
      `${ANNOTATION_SELECT}
        where a.item_id = $1::uuid
          and ($2::uuid is null or a.changeset_id = $2::uuid)
        order by a.created_at desc, a.id
        limit ${ANNOTATION_LIST_MAX}`,
      [itemId, changesetId ?? null],
    );
    return result.rows.map((row) => mapAnnotation(row, userId, options.currentBlockIds));
  });
}

/**
 * Recent visible annotations across readable semantic items, newest first.
 * RLS still decides visibility: the caller's own rows plus `members` rows from
 * others. The item join drops anything the caller cannot read, and the
 * semantic/tombstone filters keep legacy and interactive items out.
 */
export async function listRecentAnnotations(
  userId: string,
  limit: number = ANNOTATION_RECENT_DEFAULT,
): Promise<RecentAnnotation[]> {
  const bounded = Number.isFinite(limit)
    ? Math.min(ANNOTATION_RECENT_MAX, Math.max(1, Math.trunc(limit)))
    : ANNOTATION_RECENT_DEFAULT;
  return withUser(userId, async (client) => {
    const result = await client.query<RecentAnnotationRow>(
      `select ${ANNOTATION_COLUMNS}, i.slug as item_slug, i.title as item_title
         ${ANNOTATION_JOINS}
        where i.content_kind = 'semantic'
          and i.tombstoned_at is null
        order by a.updated_at desc, a.created_at desc, a.id
        limit $1`,
      [bounded],
    );
    return result.rows.map((row) => ({
      ...mapAnnotation(row, userId, undefined),
      itemSlug: row.item_slug,
      itemTitle: row.item_title,
    }));
  });
}

export async function getAnnotation(
  userId: string,
  annotationId: string,
): Promise<Annotation | null> {
  if (!UUID.test(annotationId)) throw notFound();
  return withUser(userId, async (client) => {
    const result = await client.query<AnnotationRow>(
      `${ANNOTATION_SELECT} where a.id = $1::uuid limit 1`,
      [annotationId],
    );
    const row = result.rows[0];
    return row ? mapAnnotation(row, userId, undefined) : null;
  });
}

/** Split visible annotations into current and orphaned for the notes sheet. */
export function partitionAnnotations(
  annotations: readonly Annotation[],
): AnnotationPartition {
  const visible: Annotation[] = [];
  const orphans: Annotation[] = [];
  for (const annotation of annotations) {
    if (annotation.orphaned) orphans.push(annotation);
    else visible.push(annotation);
  }
  return { visible, orphaned: orphans };
}

export async function createAnnotation(
  userId: string,
  input: AnnotationInput,
): Promise<Annotation> {
  if (!UUID.test(input.itemId)) throw notFound("Item not found.");
  if (!UUID.test(input.changesetId)) throw notFound("Changeset not found.");
  const blockId = normalizeBlockId(input.blockId);
  if (input.kind !== "highlight" && input.kind !== "note") {
    throw invalid("Annotation kind must be highlight or note.");
  }
  const body = normalizeBody(input.body, input.kind === "note");
  const visibility = normalizeVisibility(input.visibility);

  return withUser(userId, async (client) => {
    const document = await client.query<{
      content_kind: string;
      mime: string | null;
      changeset_id: string | null;
      can_annotate: boolean;
    }>(
      `select i.content_kind, i.current_changeset_id as changeset_id,
              app_can_annotate_item(i.id) as can_annotate
         from items i
        where i.id = $1::uuid and i.tombstoned_at is null
        limit 1`,
      [input.itemId],
    );
    const item = document.rows[0];
    if (!item) throw notFound("Item not found.");
    if (item.content_kind !== "semantic" && item.mime !== "application/pdf") {
      throw invalid("Annotations are only available on semantic documents and PDFs.");
    }
    if (item.can_annotate !== true) throw notFound("Item not found.");
    if (item.changeset_id !== input.changesetId) {
      throw invalid("Annotations must anchor to the item's current changeset.");
    }

    const changeset = await client.query<{ id: string }>(
      `select id from changesets
        where id = $1::uuid and item_id = $2::uuid
          and (jsonb_array_length(blocks) = 0 or blocks ? $3)
        limit 1`,
      [input.changesetId, input.itemId, blockId],
    );
    if (!changeset.rows[0]) throw invalid("Block does not exist in this changeset.");

    const result = await client.query<AnnotationRow>(
      `insert into annotations
         (user_id, item_id, changeset_id, block_id, kind, body, visibility)
       values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)
       returning id, user_id, item_id, changeset_id, block_id, kind, body,
                 visibility, created_at, updated_at`,
      [
        userId,
        input.itemId,
        input.changesetId,
        blockId,
        input.kind,
        body,
        visibility,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("annotation insert returned no row");
    row.author_name = await memberDisplayName(client, userId);
    row.block_present = true;
    return mapAnnotation(row, userId, undefined);
  });
}

/** Edit an own annotation. Block anchors are immutable; the anchor moves by
 * creating a new annotation when the content changes that much. */
export async function updateAnnotation(
  userId: string,
  annotationId: string,
  patch: AnnotationPatch,
): Promise<Annotation> {
  if (!UUID.test(annotationId)) throw notFound();
  const hasBody = patch.body !== undefined;
  const body = hasBody ? normalizeBody(patch.body, false) : undefined;
  const visibility =
    patch.visibility === undefined ? undefined : normalizeVisibility(patch.visibility);
  if (body === undefined && visibility === undefined) throw invalid("No changes supplied.");

  return withUser(userId, async (client) => {
    const current = await client.query<{ kind: string }>(
      `select kind from annotations
        where id = $1::uuid and user_id = $2::uuid
        limit 1`,
      [annotationId, userId],
    );
    const annotation = current.rows[0];
    if (!annotation) throw notFound();
    if (annotation.kind === "note" && body !== undefined && !body) {
      throw invalid("A note needs a body.");
    }

    const result = await client.query<AnnotationRow>(
      `update annotations
          set body = case when $3::boolean then $4 else body end,
              visibility = coalesce($5, visibility),
              updated_at = now()
        where id = $1::uuid and user_id = $2::uuid
        returning id, user_id, item_id, changeset_id, block_id, kind, body,
                  visibility, created_at, updated_at`,
      [annotationId, userId, hasBody, body ?? "", visibility ?? null],
    );
    const row = result.rows[0];
    if (!row) throw notFound();
    row.author_name = await memberDisplayName(client, userId);
    return mapAnnotation(row, userId, undefined);
  });
}

export async function deleteAnnotation(
  userId: string,
  annotationId: string,
): Promise<void> {
  if (!UUID.test(annotationId)) throw notFound();
  await withUser(userId, async (client) => {
    const result = await client.query(
      "delete from annotations where id = $1::uuid and user_id = $2::uuid",
      [annotationId, userId],
    );
    if (result.rowCount !== 1) throw notFound();
  });
}

/**
 * Owner moderation for a shared annotation. Private annotations are not
 * moderatable here; the owner removes only what the member chose to share, and
 * the audit row records the key and reason.
 */
export async function moderateSharedAnnotation(
  ownerId: string,
  annotationId: string,
  reason: string,
): Promise<void> {
  if (!UUID.test(annotationId)) throw notFound();
  const cleanReason = reason.trim().slice(0, MODERATION_REASON_MAX);
  if (!cleanReason) throw invalid("A moderation reason is required.");

  await withUser(ownerId, async (client) => {
    const owner = await client.query<{ owner: boolean }>("select app_is_owner() as owner");
    if (owner.rows[0]?.owner !== true) {
      throw ApiError.fromCode("insufficient_scope", "Only the owner can moderate annotations.");
    }
    const result = await client.query<{ user_id: string; item_id: string }>(
      `delete from annotations
        where id = $1::uuid and visibility = 'members'
        returning user_id, item_id`,
      [annotationId],
    );
    const row = result.rows[0];
    if (!row) throw notFound();
    await recordAudit(
      {
        action: "annotation.moderate",
        via: "app",
        item: row.item_id,
        detail: {
          annotation_id: annotationId,
          author_id: row.user_id,
          reason: cleanReason,
        },
      },
      { client, userId: ownerId },
    ).catch((failure) => {
      console.error("annotation moderation audit failed", failure);
    });
  });
}

/**
 * Promote a block note to a document note. The promotion is a move: the block
 * annotation is removed in the same transaction so the note is not double
 * counted in the notes sheet.
 */
export async function promoteBlockNote(
  userId: string,
  annotationId: string,
): Promise<Note> {
  if (!UUID.test(annotationId)) throw notFound();
  return withUser(userId, async (client) => {
    const source = await client.query<{
      id: string;
      item_id: string;
      kind: string;
      body: string;
    }>(
      `select id, item_id, kind, body from annotations
        where id = $1::uuid and user_id = $2::uuid
        limit 1`,
      [annotationId, userId],
    );
    const annotation = source.rows[0];
    if (!annotation) throw notFound();
    if (annotation.kind !== "note" || !annotation.body.trim()) {
      throw invalid("Only a block note can become a document note.");
    }

    const note = await insertDocumentNote(client, userId, annotation.item_id, annotation.body);
    await client.query(
      "delete from annotations where id = $1::uuid and user_id = $2::uuid",
      [annotationId, userId],
    );
    return note;
  });
}

async function memberDisplayName(
  client: PoolClient,
  userId: string,
): Promise<string | null> {
  const result = await client.query<{ name: string | null }>(
    "select app_member_display_name($1::uuid) as name",
    [userId],
  );
  return result.rows[0]?.name ?? null;
}

async function insertDocumentNote(
  client: PoolClient,
  userId: string,
  itemId: string,
  body: string,
): Promise<Note> {
  const result = await client.query<{
    id: string;
    body: string;
    created_at: Timestamp;
    updated_at: Timestamp;
  }>(
    `insert into notes (user_id, item_id, body)
     values ($1::uuid, $2::uuid, $3)
     returning id, body, created_at, updated_at`,
    [userId, itemId, body.slice(0, ANNOTATION_BODY_MAX)],
  );
  const row = result.rows[0];
  if (!row) throw new Error("note insert returned no row");
  return {
    id: row.id,
    body: row.body,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

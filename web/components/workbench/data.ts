import { withUser } from "@/lib/db";
import { diffManifests, type ManifestDiff } from "@/lib/git-projection";
import type { ManifestFile } from "@/lib/types";

/**
 * Server-only Workbench reads. These are deliberately narrow queries against
 * existing tables; the pages keep RLS in force by always going through
 * `withUser`, exactly like the shared query module.
 */

export type DiffFileChange = "added" | "removed" | "modified" | "unchanged";

export type ChangesetDiffView = {
  changesetId: string;
  parentId: string | null;
  slug: string;
  itemId: string;
  title: string;
  message: string | null;
  createdAt: string;
  status: string;
  diff: ManifestDiff;
  sizes: Record<string, { before: number; after: number }>;
};

type Timestamp = Date | string | null;

type ChangesetRow = {
  id: string;
  item_id: string;
  parent_id: string | null;
  slug: string;
  title: string;
  status: string;
  message: string | null;
  created_at: Timestamp;
  files: unknown;
};

function iso(value: Timestamp): string {
  if (!value) return "";
  return value instanceof Date ? value.toISOString() : value;
}

function manifestFiles(value: unknown): ManifestFile[] {
  let entries: unknown = value;
  if (typeof entries === "string") {
    try {
      entries = JSON.parse(entries) as unknown;
    } catch {
      return [];
    }
  }
  if (!Array.isArray(entries)) return [];
  const files: ManifestFile[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const record = entry as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    const blobKey = typeof record.blob_key === "string" ? record.blob_key : "";
    if (!path || !blobKey) continue;
    files.push({
      path,
      blob_key: blobKey,
      sha256: typeof record.sha256 === "string" ? record.sha256 : "",
      bytes: typeof record.bytes === "number" && Number.isFinite(record.bytes) ? record.bytes : 0,
      contentType: typeof record.contentType === "string" ? record.contentType : undefined,
      change: typeof record.change === "string" ? record.change : undefined,
    });
  }
  return files;
}

function sizesFor(
  before: readonly ManifestFile[],
  after: readonly ManifestFile[],
): Record<string, { before: number; after: number }> {
  const previous = new Map(before.map((file) => [file.path, file.bytes] as const));
  const next = new Map(after.map((file) => [file.path, file.bytes] as const));
  const sizes: Record<string, { before: number; after: number }> = {};
  for (const path of new Set([...previous.keys(), ...next.keys()])) {
    sizes[path] = { before: previous.get(path) ?? 0, after: next.get(path) ?? 0 };
  }
  return sizes;
}

/** A changeset compared with its parent manifest; the readable Workbench diff. */
export async function getChangesetDiff(
  userId: string,
  changesetId: string,
): Promise<ChangesetDiffView | null> {
  return withUser(userId, async (client) => {
    const result = await client.query<ChangesetRow>(
      `select c.id, c.item_id, c.parent_id, i.slug, i.title, i.status,
              c.message, c.created_at, c.files
         from changesets c
         join items i on i.id = c.item_id
        where c.id = $1::uuid
        limit 1`,
      [changesetId],
    );
    const row = result.rows[0];
    if (!row) return null;

    const current = manifestFiles(row.files);
    let parent: ManifestFile[] = [];
    if (row.parent_id) {
      const previous = await client.query<{ files: unknown }>(
        "select files from changesets where id = $1::uuid limit 1",
        [row.parent_id],
      );
      parent = manifestFiles(previous.rows[0]?.files);
    }

    return {
      changesetId: row.id,
      parentId: row.parent_id,
      slug: row.slug,
      itemId: row.item_id,
      title: row.title,
      message: row.message,
      createdAt: iso(row.created_at),
      status: row.status,
      diff: diffManifests(parent, current),
      sizes: sizesFor(parent, current),
    };
  });
}

/** Diff for whatever changeset is current on a slug, used by Inbox/draft detail. */
export async function getCurrentDiff(
  userId: string,
  slug: string,
): Promise<ChangesetDiffView | null> {
  const changesetId = await withUser(userId, async (client) => {
    const result = await client.query<{ current_changeset_id: string | null }>(
      `select current_changeset_id
         from items
        where slug = $1 and tombstoned_at is null
        limit 1`,
      [slug],
    );
    return result.rows[0]?.current_changeset_id ?? null;
  });
  return changesetId ? getChangesetDiff(userId, changesetId) : null;
}

export type PatternRegistryRow = {
  id: string;
  slug: string;
  name: string;
  type: string;
  description: string;
  version: number;
  isPublic: boolean;
  updatedAt: string;
  slotCount: number;
};

export async function getPatternRegistry(userId: string): Promise<PatternRegistryRow[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string;
      slug: string;
      name: string;
      type: string;
      description: string;
      version: number | string;
      is_public: boolean;
      created_at: Timestamp;
      slots: number | string | null;
    }>(
      `select id, slug, name, type, description, version, is_public,
              created_at,
              coalesce(jsonb_array_length(manifest->'slots'), 0) as slots
         from patterns
        order by name`,
    );
    return result.rows.map((row) => ({
      id: row.id,
      slug: row.slug,
      name: row.name,
      type: row.type,
      description: row.description,
      version: Number(row.version) || 1,
      isPublic: row.is_public === true,
      updatedAt: iso(row.created_at),
      slotCount: Number(row.slots) || 0,
    }));
  });
}

export type ProjectionSummary = {
  pending: number;
  committed: number;
  failed: number;
  failures: {
    id: string;
    slug: string;
    title: string;
    createdAt: string;
    message: string | null;
  }[];
};

export async function getProjectionSummary(userId: string): Promise<ProjectionSummary> {
  return withUser(userId, async (client) => {
    const counts = await client.query<{ git_status: string; count: string | number }>(
      `select coalesce(git_status, 'pending') as git_status, count(*) as count
         from changesets
        group by coalesce(git_status, 'pending')`,
    );
    const byStatus = new Map(counts.rows.map((row) => [row.git_status, Number(row.count)]));
    const failed = await client.query<{
      id: string;
      slug: string;
      title: string;
      created_at: Timestamp;
      message: string | null;
    }>(
      `select c.id, i.slug, i.title, c.created_at, c.message
         from changesets c
         join items i on i.id = c.item_id
        where c.git_status = 'failed'
        order by c.created_at desc
        limit 12`,
    );
    return {
      pending: byStatus.get("pending") ?? 0,
      committed: byStatus.get("committed") ?? 0,
      failed: byStatus.get("failed") ?? 0,
      failures: failed.rows.map((row) => ({
        id: row.id,
        slug: row.slug,
        title: row.title,
        createdAt: iso(row.created_at),
        message: row.message,
      })),
    };
  });
}

export type IngestSummary = {
  items: number;
  drafts: number;
  published: number;
  lastChangeAt: string | null;
  lastIngestAt: string | null;
};

export async function getIngestSummary(userId: string): Promise<IngestSummary> {
  return withUser(userId, async (client) => {
    const items = await client.query<{
      total: string | number;
      drafts: string | number;
      published: string | number;
      last_change_at: Timestamp;
    }>(
      `select count(*) as total,
              count(*) filter (where status = 'draft') as drafts,
              count(*) filter (where status = 'published') as published,
              max(updated_at) as last_change_at
         from items
        where tombstoned_at is null`,
    );
    const ingest = await client.query<{ created_at: Timestamp }>(
      `select created_at
         from access_log
        where via = 'ingest'
        order by created_at desc
        limit 1`,
    );
    const row = items.rows[0];
    return {
      items: Number(row?.total) || 0,
      drafts: Number(row?.drafts) || 0,
      published: Number(row?.published) || 0,
      lastChangeAt: iso(row?.last_change_at ?? null),
      lastIngestAt: iso(ingest.rows[0]?.created_at ?? null),
    };
  });
}

export type AuditRow = {
  id: string;
  action: string;
  via: string;
  itemSlug: string | null;
  createdAt: string;
  detail: Record<string, unknown>;
};

export async function getRecentAudit(userId: string, limit = 30): Promise<AuditRow[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
      id: string | number;
      action: string;
      via: string;
      slug: string | null;
      created_at: Timestamp;
      detail: unknown;
    }>(
      `select l.id, l.action, l.via, i.slug, l.created_at, l.detail
         from access_log l
         left join items i on i.id = l.item_id
        order by l.created_at desc, l.id desc
        limit $1`,
      [Math.min(100, Math.max(1, limit))],
    );
    return result.rows.map((row) => ({
      id: String(row.id),
      action: row.action,
      via: row.via,
      itemSlug: row.slug,
      createdAt: iso(row.created_at),
      detail:
        row.detail && typeof row.detail === "object" && !Array.isArray(row.detail)
          ? (row.detail as Record<string, unknown>)
          : {},
    }));
  });
}

export type OwnRequest = {
  id: string;
  patternSlug: string | null;
  theme: string | null;
  prompt: string;
  status: string;
  createdAt: string;
};

/** A member's own request history, including terminal replies. RLS scopes it. */
export async function getOwnRequests(userId: string): Promise<OwnRequest[]> {
  return withUser(userId, async (client) => {
    const result = await client.query<{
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
        where r.created_by = $1::uuid
        order by r.created_at desc
        limit 25`,
      [userId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      patternSlug: row.pattern_slug,
      theme: row.theme,
      prompt: row.prompt,
      status: row.status,
      createdAt: iso(row.created_at),
    }));
  });
}

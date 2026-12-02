/**
 * In-app digest events and owner gate records.
 *
 * Two related surfaces live here because both are read-only projections:
 *
 * 1. The digest is an event stream, not a notification counter. Library
 *    events are derived from published items; the cron route may add the same
 *    event ids to `instance_settings.digest_feed`, and duplicate ids are
 *    dropped. Dismiss/snooze state is a per-browser cookie. Nothing here
 *    writes a public "unread" number or invents an activity total.
 *
 * 2. Gate status is read from `instance_settings.gate_records`. A gate is
 *    reported as passed only when a signed record exists with an owner, date,
 *    commit and at least one evidence link. Missing or incomplete records are
 *    shown as "not recorded"; the module never upgrades them to a pass.
 *
 * The database schema is intentionally unchanged. `digest_feed` and
 * `gate_records` are ordinary `instance_settings` rows, so this feature needs
 * no migration and can be removed by deleting those keys.
 */

import { authQuery, withUser } from "@/lib/db";
import { isPlaceholderValue } from "@/lib/env";
import {
  evaluateAgentGateSources,
  parseGateFlag,
  type AgentGateEvaluation,
  type GateEnvSource,
} from "@/lib/gates";
import type { Item } from "@/lib/types";
import { z } from "zod";

// ---------------------------------------------------------------------------
// Digest events
// ---------------------------------------------------------------------------

export const DIGEST_COOKIE = "brief.digest.v1" as const;
export const DIGEST_FEED_KEY = "digest_feed" as const;
export const DIGEST_EVENT_LIMIT = 12 as const;
export const DIGEST_FEED_LIMIT = 60 as const;
export const DIGEST_STATE_LIMIT = 12 as const;
export const DIGEST_DEFAULT_WINDOW_DAYS = 14 as const;

const DAY_MS = 24 * 60 * 60 * 1000;
const ADVISORY_LOCK_KEY = 918273645;

export const DIGEST_EVENT_KINDS = [
  "published",
  "updated",
  "draft",
  "request",
  "share",
  "system",
] as const;

export type DigestEventKind = (typeof DIGEST_EVENT_KINDS)[number];

export const DIGEST_KIND_LABELS: Readonly<Record<DigestEventKind, string>> = {
  published: "New",
  updated: "Updated",
  draft: "Draft",
  request: "Request",
  share: "Share",
  system: "Notice",
};

export type DigestEvent = {
  /** Stable id; the idempotency key for the cron enqueue. */
  id: string;
  kind: DigestEventKind;
  title: string;
  summary: string;
  /** Internal app path only. Null events are rendered without a link. */
  href: string | null;
  /** ISO timestamp. */
  createdAt: string;
  itemId: string | null;
  itemSlug: string | null;
};

export type DigestFeed = {
  events: DigestEvent[];
  /** Last successful email send, used to avoid a second send on retry. */
  lastEmailAt: string | null;
};

export type DigestState = {
  dismissed: string[];
  /** event id -> ISO instant when the snooze ends. */
  snoozed: Record<string, string>;
};

export type SavedDigestSection = {
  id: string;
  kind: "view" | "collection";
  name: string;
  href: string;
  events: DigestEvent[];
};

export type DigestSelectionOptions = {
  since: string | null;
  now?: Date;
  limit?: number;
};

export type DigestItemFacts = {
  id: string;
  slug: string;
  title: string;
  summary: string;
  publishedAt: string | null;
  createdAt: string;
};

export type DigestUpdateFacts = DigestItemFacts & {
  changesetId: string;
  changesetCreatedAt: string;
};

const EMPTY_FEED: DigestFeed = { events: [], lastEmailAt: null };

function jsonValue(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max);
}

function iso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value !== "string") return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function textArray(value: unknown, maxItems = 40): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => text(entry, 500))
    .filter((entry): entry is string => entry !== null)
    .slice(0, maxItems);
}

/** Internal app paths only; event data never supplies a script or open redirect. */
function internalHref(value: unknown): string | null {
  const href = text(value, 500);
  if (!href) return null;
  if (!href.startsWith("/") || href.startsWith("//")) return null;
  return href;
}

const digestEventInput = z.object({
  id: z.string(),
  kind: z.enum(DIGEST_EVENT_KINDS),
  title: z.string(),
  summary: z.string().optional().nullable(),
  href: z.string().optional().nullable(),
  createdAt: z.string(),
  itemId: z.string().optional().nullable(),
  itemSlug: z.string().optional().nullable(),
});

export function normalizeDigestEvent(value: unknown): DigestEvent | null {
  const parsed = digestEventInput.safeParse(value);
  if (!parsed.success) return null;
  const raw = parsed.data;

  const id = text(raw.id, 200);
  const title = text(raw.title, 300);
  const createdAt = iso(raw.createdAt);
  if (!id || !title || !createdAt) return null;

  return {
    id,
    kind: raw.kind,
    title,
    summary: text(raw.summary, 1000) ?? "",
    href: internalHref(raw.href),
    createdAt,
    itemId: text(raw.itemId, 100),
    itemSlug: text(raw.itemSlug, 200),
  };
}

const digestFeedInput = z.object({
  events: z.array(z.unknown()).optional(),
  lastEmailAt: z.unknown().optional(),
});

export function parseDigestFeed(value: unknown): DigestFeed {
  const raw = jsonValue(value);
  let eventsRaw: unknown[] = [];
  let lastEmailAt: string | null = null;

  if (Array.isArray(raw)) {
    eventsRaw = raw;
  } else {
    const parsed = digestFeedInput.safeParse(raw);
    if (!parsed.success) return { ...EMPTY_FEED };
    eventsRaw = parsed.data.events ?? [];
    lastEmailAt = iso(parsed.data.lastEmailAt);
  }

  const events: DigestEvent[] = [];
  const seen = new Set<string>();
  for (const entry of eventsRaw) {
    const event = normalizeDigestEvent(entry);
    if (!event || seen.has(event.id)) continue;
    seen.add(event.id);
    events.push(event);
    if (events.length >= DIGEST_FEED_LIMIT) break;
  }

  return { events, lastEmailAt };
}

/**
 * The stored feed is shared by the instance and is written only by the cron
 * route (or an operator). It is read with the trusted settings pool because
 * `digest_feed` is not one of the public settings keys; the event payload is
 * safe for members by construction (published items and internal links only).
 */
export async function readDigestFeed(): Promise<DigestFeed> {
  try {
    const rows = await authQuery<{ value: unknown }>(
      "select value from instance_settings where key = $1",
      [DIGEST_FEED_KEY],
    );
    return parseDigestFeed(rows[0]?.value);
  } catch {
    // The feed is additive: Today still derives events from library rows when
    // the trusted settings pool is unavailable. Cron writes never take this
    // path and still fail closed.
    return { events: [], lastEmailAt: null };
  }
}

/**
 * The stored feed is shared, so it must not outlive an item's publication
 * state. Keep system notices, but show item events only while the item is
 * currently published and readable by this user. If the check fails, fail
 * closed: drop item events rather than expose stale metadata.
 */
export async function filterVisibleDigestEvents(
  userId: string,
  events: readonly DigestEvent[],
): Promise<DigestEvent[]> {
  const itemIds = [
    ...new Set(
      events
        .map((event) => event.itemId)
        .filter((id): id is string => id !== null && id.length > 0),
    ),
  ];
  if (itemIds.length === 0) return [...events];

  try {
    const visible = await withUser(userId, async (client) => {
      const result = await client.query<{ id: string }>(
        `select id from items
          where id = any($1::uuid[])
            and status = 'published'
            and tombstoned_at is null`,
        [itemIds],
      );
      return new Set(result.rows.map((row) => row.id));
    });
    return events.filter((event) => {
      const itemId = event.itemId;
      return itemId === null || visible.has(itemId);
    });
  } catch {
    return events.filter((event) => event.itemId === null);
  }
}

export function publishedDigestEvent(item: DigestItemFacts): DigestEvent | null {
  const at = iso(item.publishedAt) ?? iso(item.createdAt);
  if (!at) return null;
  const title = text(item.title, 300);
  const slug = text(item.slug, 200);
  const id = text(item.id, 100);
  if (!title || !slug || !id) return null;

  return {
    id: `item:${id}:published:${at}`,
    kind: "published",
    title,
    summary: text(item.summary, 1000) ?? "",
    href: `/b/${slug}`,
    createdAt: at,
    itemId: id,
    itemSlug: slug,
  };
}

export function updatedDigestEvent(item: DigestUpdateFacts): DigestEvent | null {
  const at = iso(item.changesetCreatedAt);
  const publishedAt = iso(item.publishedAt) ?? iso(item.createdAt);
  if (!at || !publishedAt) return null;
  // The first changeset usually lands with publication. Only a later
  // changeset is an update worth announcing.
  if (Date.parse(at) <= Date.parse(publishedAt) + 60_000) return null;

  const title = text(item.title, 300);
  const slug = text(item.slug, 200);
  const id = text(item.id, 100);
  if (!title || !slug || !id) return null;

  return {
    id: `item:${id}:updated:${item.changesetId}`,
    kind: "updated",
    title,
    summary: text(item.summary, 1000) ?? "A newer changeset is available.",
    href: `/b/${slug}`,
    createdAt: at,
    itemId: id,
    itemSlug: slug,
  };
}

export function digestEventsFromItems(items: readonly Item[]): DigestEvent[] {
  return items
    .map((item) => publishedDigestEvent(item))
    .filter((event): event is DigestEvent => event !== null);
}

type SavedDigestItemRow = {
  id: string;
  slug: string;
  title: string;
  summary: string;
  published_at: Date | string | null;
  created_at: Date | string;
};

type SavedViewRow = {
  id: string;
  name: string;
  query: unknown;
};

type CollectionRow = {
  id: string;
  name: string;
  query: unknown;
};

type DigestQueryParams = {
  q?: string;
  category?: string;
  type?: string;
};

function digestQueryParams(value: unknown): DigestQueryParams {
  const record = jsonValue(value);
  if (!record || typeof record !== "object" || Array.isArray(record)) return {};
  const source = record as Record<string, unknown>;
  const q = text(source.q, 200);
  const category = text(source.category, 200);
  const type = text(source.type, 80);
  return {
    ...(q ? { q } : {}),
    ...(category ? { category } : {}),
    ...(type ? { type } : {}),
  };
}

/** A sargable match fragment shared by saved views and collection queries. */
function digestMatchClause(
  query: DigestQueryParams,
  params: unknown[],
  empty: "true" | "false",
): string {
  const clauses: string[] = [];
  if (query.q) {
    params.push(query.q);
    clauses.push(`i.search @@ websearch_to_tsquery('english', $${params.length})`);
  }
  if (query.category) {
    params.push(query.category);
    clauses.push(`i.category = $${params.length}`);
  }
  if (query.type) {
    params.push(query.type);
    clauses.push(`i.type = $${params.length}`);
  }
  return clauses.length ? `(${clauses.join(" and ")})` : empty;
}

function mapSavedDigestEvents(rows: SavedDigestItemRow[]): DigestEvent[] {
  return rows
    .map((row) =>
      publishedDigestEvent({
        id: row.id,
        slug: row.slug,
        title: row.title,
        summary: row.summary,
        publishedAt: iso(row.published_at),
        createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
      }),
    )
    .filter((event): event is DigestEvent => event !== null);
}

/**
 * Personal digest sections for the member's saved views and readable
 * collections. Queries run under the member's RLS session, so a collection
 * shared by another member can only contribute rows the member can read.
 */
export async function savedDigestSections(
  userId: string,
  since: Date,
): Promise<SavedDigestSection[]> {
  return withUser(userId, async (client) => {
    const views = await client.query<SavedViewRow>(
      `select id, name, query
         from saved_views
        where user_id = $1::uuid
        order by pinned desc, updated_at desc
        limit 12`,
      [userId],
    );
    const collections = await client.query<CollectionRow>(
      `select id, name, query
         from collections
        where owner_id = $1::uuid or visibility = 'members'
        order by updated_at desc
        limit 12`,
      [userId],
    );

    const sections: SavedDigestSection[] = [];
    for (const view of views.rows) {
      const query = digestQueryParams(view.query);
      const params: unknown[] = [since];
      const match = digestMatchClause(query, params, "true");
      const result = await client.query<SavedDigestItemRow>(
        `select i.id, i.slug, i.title, i.summary, i.published_at, i.created_at
           from items i
          where i.status = 'published' and i.tombstoned_at is null
            and coalesce(i.published_at, i.created_at) >= $1::timestamptz
            and ${match}
          order by coalesce(i.published_at, i.created_at) desc, i.id
          limit 5`,
        params,
      );
      const events = mapSavedDigestEvents(result.rows);
      if (events.length > 0) {
        const search = new URLSearchParams(query).toString();
        sections.push({
          id: `view:${view.id}`,
          kind: "view",
          name: view.name,
          href: search ? `/search?${search}` : "/search",
          events,
        });
      }
    }

    for (const collection of collections.rows) {
      const query = digestQueryParams(collection.query);
      const params: unknown[] = [collection.id, since];
      const match = digestMatchClause(query, params, "false");
      const result = await client.query<SavedDigestItemRow>(
        `select i.id, i.slug, i.title, i.summary, i.published_at, i.created_at
           from items i
           left join collection_items ci
             on ci.collection_id = $1::uuid and ci.item_id = i.id
          where i.status = 'published' and i.tombstoned_at is null
            and coalesce(i.published_at, i.created_at) >= $2::timestamptz
            and (ci.pinned = true or ${match})
          order by coalesce(i.published_at, i.created_at) desc, i.id
          limit 5`,
        params,
      );
      const events = mapSavedDigestEvents(result.rows);
      if (events.length > 0) {
        sections.push({
          id: `collection:${collection.id}`,
          kind: "collection",
          name: collection.name,
          href: `/collections/${collection.id}`,
          events,
        });
      }
    }

    return sections.slice(0, 12);
  });
}

/** Newest first, deduplicated by stable id, capped. */
export function mergeDigestEvents(
  groups: readonly (readonly DigestEvent[])[],
  limit: number = DIGEST_EVENT_LIMIT,
): DigestEvent[] {
  const byId = new Map<string, DigestEvent>();
  for (const group of groups) {
    for (const event of group) {
      if (!byId.has(event.id)) byId.set(event.id, event);
    }
  }

  return [...byId.values()]
    .sort((a, b) => {
      const delta = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return delta !== 0 ? delta : a.id.localeCompare(b.id);
    })
    .slice(0, Math.max(0, limit));
}

function cutoffFor(since: string | null, now: Date): number {
  const parsed = since ? Date.parse(since) : NaN;
  return Number.isFinite(parsed)
    ? parsed
    : now.getTime() - DIGEST_DEFAULT_WINDOW_DAYS * DAY_MS;
}

export function isDigestEventHidden(
  event: DigestEvent,
  state: DigestState,
  now: Date = new Date(),
): boolean {
  if (state.dismissed.includes(event.id)) return true;
  const until = state.snoozed[event.id];
  if (!until) return false;
  const time = Date.parse(until);
  return Number.isFinite(time) && time > now.getTime();
}

/**
 * Apply the user's since-window and dismiss/snooze choices, then cap. System
 * notices are not tied to a read cursor; their only filters are dismiss and
 * snooze. No unread count is returned or shown.
 */
export function selectDigestEvents(
  events: readonly DigestEvent[],
  state: DigestState,
  options: DigestSelectionOptions,
): DigestEvent[] {
  const now = options.now ?? new Date();
  const cutoff = cutoffFor(options.since, now);
  const limit = options.limit ?? DIGEST_EVENT_LIMIT;

  return events
    .filter((event) => !isDigestEventHidden(event, state, now))
    .filter((event) => {
      if (event.kind === "system") return true;
      const at = Date.parse(event.createdAt);
      return Number.isFinite(at) && at >= cutoff;
    })
    .slice(0, Math.max(0, limit));
}

// ---------------------------------------------------------------------------
// Dismiss and snooze state (per-browser cookie)
// ---------------------------------------------------------------------------

const digestStateInput = z.object({
  dismissed: z.array(z.string()).optional().nullable(),
  snoozed: z.record(z.string(), z.string().nullable()).optional().nullable(),
});

export function parseDigestState(raw: string | null | undefined, now: Date = new Date()): DigestState {
  if (!raw) return { dismissed: [], snoozed: {} };

  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch {
    return { dismissed: [], snoozed: {} };
  }
  const parsed = digestStateInput.safeParse(value);
  if (!parsed.success) return { dismissed: [], snoozed: {} };

  const dismissed = textArray(parsed.data.dismissed, DIGEST_STATE_LIMIT * 2)
    .filter((id, index, list) => list.indexOf(id) === index)
    .slice(-DIGEST_STATE_LIMIT);

  const snoozed: Record<string, string> = {};
  for (const [id, until] of Object.entries(parsed.data.snoozed ?? {})) {
    if (!id || id.length > 200) continue;
    const at = iso(until);
    if (!at || Date.parse(at) <= now.getTime()) continue;
    snoozed[id] = at;
  }

  // Keep the latest expiries if an old cookie grew large.
  const keptSnoozes = Object.entries(snoozed)
    .sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))
    .slice(0, DIGEST_STATE_LIMIT);

  return { dismissed, snoozed: Object.fromEntries(keptSnoozes) };
}

export function serializeDigestState(state: DigestState): string {
  const dismissed = state.dismissed
    .filter((id, index, list) => list.indexOf(id) === index)
    .slice(-DIGEST_STATE_LIMIT);
  const snoozed = Object.entries(state.snoozed)
    .filter(([id, until]) => id.length <= 200 && Number.isFinite(Date.parse(until)))
    .sort(([, a], [, b]) => Date.parse(b) - Date.parse(a))
    .slice(0, DIGEST_STATE_LIMIT);

  return JSON.stringify({ dismissed, snoozed: Object.fromEntries(snoozed) });
}

export function dismissDigestEvent(state: DigestState, eventId: string): DigestState {
  const id = text(eventId, 200);
  if (!id) return state;
  const snoozed = { ...state.snoozed };
  delete snoozed[id];
  return {
    dismissed: [...state.dismissed.filter((entry) => entry !== id), id].slice(-DIGEST_STATE_LIMIT),
    snoozed,
  };
}

export function snoozeDigestEvent(
  state: DigestState,
  eventId: string,
  until: Date,
): DigestState {
  const id = text(eventId, 200);
  if (!id || Number.isNaN(until.getTime())) return state;
  return {
    dismissed: state.dismissed.filter((entry) => entry !== id),
    snoozed: {
      ...state.snoozed,
      [id]: until.toISOString(),
    },
  };
}

// ---------------------------------------------------------------------------
// Cron enqueue
// ---------------------------------------------------------------------------

type DigestItemRow = {
  id: string;
  slug: string;
  title: string;
  summary: string;
  published_at: Date | string | null;
  created_at: Date | string;
  changeset_id: string | null;
  changeset_created_at: Date | string | null;
};

export type DigestEnqueueResult = {
  /** Number of events that did not exist in the stored feed before this run. */
  added: number;
  addedEvents: DigestEvent[];
  feed: DigestFeed;
  sinceDays: number;
};

/**
 * Find the owner without impersonating a request. authQuery is the trusted
 * server-side pool; a missing owner means the instance has not been set up.
 */
export async function findOwnerId(): Promise<string | null> {
  const rows = await authQuery<{ id: string }>(
    `select id from users
      where is_owner = true and status = 'active'
      order by created_at asc
      limit 1`,
  );
  return rows[0]?.id ?? null;
}

/**
 * Append new published/updated events to the shared feed. The transaction
 * takes an advisory lock, reads the current feed, and writes only ids that are
 * not already present. Running it twice is therefore a no-op for the second
 * run, including when the first run crashed after the insert.
 */
export async function enqueueDigestEvents(
  ownerId: string,
  options: { sinceDays?: number } = {},
): Promise<DigestEnqueueResult> {
  const sinceDays = Math.max(1, Math.min(90, Math.trunc(options.sinceDays ?? 30)));

  return withUser(ownerId, async (client) => {
    await client.query("select pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);

    const existing = await client.query<{ value: unknown }>(
      "select value from instance_settings where key = $1 for update",
      [DIGEST_FEED_KEY],
    );
    const feed = parseDigestFeed(existing.rows[0]?.value);

    const rows = await client.query<DigestItemRow>(
      `select i.id, i.slug, i.title, i.summary, i.published_at, i.created_at,
              c.id as changeset_id, c.created_at as changeset_created_at
         from items i
         left join changesets c on c.id = i.current_changeset_id
        where i.status = 'published'
          and i.tombstoned_at is null
          and coalesce(i.published_at, i.created_at) >= now() - make_interval(days => $1::int)
        order by coalesce(i.published_at, i.created_at) desc
        limit 100`,
      [sinceDays],
    );

    const candidates: DigestEvent[] = [];
    for (const row of rows.rows) {
      const facts: DigestItemFacts = {
        id: row.id,
        slug: row.slug,
        title: row.title,
        summary: row.summary,
        publishedAt: iso(row.published_at),
        createdAt: iso(row.created_at) ?? new Date(0).toISOString(),
      };
      const published = publishedDigestEvent(facts);
      if (published) candidates.push(published);

      const changesetAt = iso(row.changeset_created_at);
      if (row.changeset_id && changesetAt) {
        const updated = updatedDigestEvent({
          ...facts,
          changesetId: row.changeset_id,
          changesetCreatedAt: changesetAt,
        });
        if (updated) candidates.push(updated);
      }
    }

    const known = new Set(feed.events.map((event) => event.id));
    const addedEvents = mergeDigestEvents([candidates], DIGEST_FEED_LIMIT).filter(
      (event) => !known.has(event.id),
    );
    const events = mergeDigestEvents([addedEvents, feed.events], DIGEST_FEED_LIMIT);

    if (addedEvents.length > 0) {
      await client.query(
        `insert into instance_settings (key, value, updated_by, updated_at)
         values ($1, $2::jsonb, $3::uuid, now())
         on conflict (key) do update
           set value = excluded.value,
               updated_by = excluded.updated_by,
               updated_at = now()`,
        [DIGEST_FEED_KEY, JSON.stringify({ events, lastEmailAt: feed.lastEmailAt }), ownerId],
      );
    }

    return {
      added: addedEvents.length,
      addedEvents,
      feed: { events, lastEmailAt: feed.lastEmailAt },
      sinceDays,
    };
  });
}

/** Record a successful email send without replacing the event feed. */
export async function markDigestEmailSent(ownerId: string, sentAt: Date): Promise<void> {
  await withUser(ownerId, async (client) => {
    await client.query("select pg_advisory_xact_lock($1)", [ADVISORY_LOCK_KEY]);
    const existing = await client.query<{ value: unknown }>(
      "select value from instance_settings where key = $1 for update",
      [DIGEST_FEED_KEY],
    );
    const feed = parseDigestFeed(existing.rows[0]?.value);
    await client.query(
      `insert into instance_settings (key, value, updated_by, updated_at)
       values ($1, $2::jsonb, $3::uuid, now())
       on conflict (key) do update
         set value = excluded.value,
             updated_by = excluded.updated_by,
             updated_at = now()`,
      [
        DIGEST_FEED_KEY,
        JSON.stringify({ events: feed.events, lastEmailAt: sentAt.toISOString() }),
        ownerId,
      ],
    );
  });
}

// ---------------------------------------------------------------------------
// Email configuration (never sends email without explicit credentials)
// ---------------------------------------------------------------------------

export type DigestEmailConfig = {
  apiKey: string;
  from: string;
};

const PLACEHOLDER_EMAIL_DOMAINS: readonly string[] = [
  "example.com",
  "example.org",
  "example.net",
  "example.test",
  "example.invalid",
  "localhost",
];

function usableEmailFrom(value: string | undefined): string | null {
  const from = value?.trim() ?? "";
  if (!from || isPlaceholderValue(from)) return null;

  // Resend accepts a display-name form, but the address inside it still has to
  // be usable. Reject malformed wrappers and reserved placeholder domains,
  // including their subdomains (`mail.example.com` is still example.com).
  const wrapped = /^[^<>]*<([^<>]+)>$/.exec(from);
  const address = (wrapped?.[1] ?? from).trim();
  if (
    !address ||
    address.includes("<") ||
    address.includes(">") ||
    /\s/.test(address) ||
    address.indexOf("@") !== address.lastIndexOf("@")
  ) {
    return null;
  }
  const at = address.lastIndexOf("@");
  if (at < 1 || at === address.length - 1) return null;
  const domain = address.slice(at + 1).toLowerCase().replace(/\.$/, "");
  if (
    PLACEHOLDER_EMAIL_DOMAINS.some(
      (placeholder) => domain === placeholder || domain.endsWith(`.${placeholder}`),
    )
  ) {
    return null;
  }
  return from;
}

/**
 * Email stays off unless the deploy supplies both Resend values and the
 * explicit enable flag. The in-app feed does not depend on email at all.
 */
export function readDigestEmailConfig(
  env: GateEnvSource = process.env,
): DigestEmailConfig | null {
  const apiKey = env.AUTH_RESEND_KEY?.trim() ?? "";
  const from = usableEmailFrom(env.EMAIL_FROM);
  if (!apiKey || isPlaceholderValue(apiKey) || !from) return null;
  return { apiKey, from };
}

export function digestEmailEnabled(env: GateEnvSource = process.env): boolean {
  return parseGateFlag(env.DIGEST_EMAIL_ENABLED);
}

// ---------------------------------------------------------------------------
// Gate records
// ---------------------------------------------------------------------------

export const GATE_RECORDS_KEY = "gate_records" as const;

export type GateRecordStatus = "passed" | "failed" | "blocked" | "not_recorded";

export type GateRecord = {
  status: GateRecordStatus;
  owner: string | null;
  date: string | null;
  commit: string | null;
  evidence: string[];
  blockers: string[];
};

export type GateStatus = GateRecord & {
  id: "setup" | "security" | "gate_b";
  label: string;
  /** True only for a complete, signed pass record. */
  recorded: boolean;
};

export type GateSetupStatus = {
  complete: boolean;
  completedAt: string | null;
  completedBy: string | null;
  record: GateRecord;
};

export type CredentialBlocker = {
  key: string;
  label: string;
  detail: string;
};

export type GateOverview = {
  setup: GateSetupStatus;
  security: GateStatus;
  gateB: GateStatus;
  agentKeys: AgentGateEvaluation;
  blockers: CredentialBlocker[];
  evaluatedAt: string;
};

const GATE_STATUSES: readonly GateRecordStatus[] = [
  "passed",
  "failed",
  "blocked",
  "not_recorded",
];

function gateStatus(value: unknown): GateRecordStatus {
  return typeof value === "string" && (GATE_STATUSES as readonly string[]).includes(value)
    ? (value as GateRecordStatus)
    : "not_recorded";
}

function gateDate(value: unknown): string | null {
  const raw = text(value, 100);
  if (!raw) return null;
  return Number.isFinite(Date.parse(raw)) ? raw : null;
}

function gateCommit(value: unknown): string | null {
  const raw = text(value, 100);
  if (!raw) return null;
  return raw.length >= 7 ? raw : null;
}

const gateRecordInput = z.object({
  status: z.string().optional().nullable(),
  owner: z.string().optional().nullable(),
  date: z.string().optional().nullable(),
  commit: z.string().optional().nullable(),
  evidence: z.array(z.string()).optional().nullable(),
  blockers: z.array(z.string()).optional().nullable(),
});

export function normalizeGateRecord(value: unknown): GateRecord {
  const parsed = gateRecordInput.safeParse(value);
  const raw = parsed.success ? parsed.data : null;
  let status = gateStatus(raw?.status);

  const owner = text(raw?.owner, 200);
  const date = gateDate(raw?.date);
  const commit = gateCommit(raw?.commit);
  const evidence = [...new Set(textArray(raw?.evidence, 40))];
  const blockers = [...new Set(textArray(raw?.blockers, 20))];

  // A pass needs all four fields. Anything less is not evidence and must not
  // render as "passed" in the owner UI.
  if (status === "passed" && (!owner || !date || !commit || evidence.length === 0)) {
    status = "not_recorded";
    blockers.push(
      "Record incomplete: a passed gate needs owner, date, commit and at least one evidence link.",
    );
  }
  if (status === "passed" && blockers.length > 0) {
    status = "blocked";
    blockers.push("A passed record cannot list unresolved blockers.");
  }

  return { status, owner, date, commit, evidence, blockers };
}

const gateRecordsEnvelope = z.object({ gates: z.unknown().optional() });
const gateRecordsInput = z.object({
  setup: z.unknown().optional(),
  security: z.unknown().optional(),
  gate_b: z.unknown().optional(),
  gateB: z.unknown().optional(),
});

export function parseGateRecords(value: unknown): {
  setup: GateRecord;
  security: GateRecord;
  gateB: GateRecord;
} {
  const raw = jsonValue(value);
  const envelope = gateRecordsEnvelope.safeParse(raw);
  const gatesValue =
    envelope.success && envelope.data.gates !== undefined ? envelope.data.gates : raw;
  const parsed = gateRecordsInput.safeParse(gatesValue);
  const gates = parsed.success ? parsed.data : null;
  return {
    setup: normalizeGateRecord(gates?.setup),
    security: normalizeGateRecord(gates?.security),
    gateB: normalizeGateRecord(gates?.gate_b ?? gates?.gateB),
  };
}

function toGateStatus(
  id: GateStatus["id"],
  label: string,
  record: GateRecord,
): GateStatus {
  return {
    id,
    label,
    ...record,
    recorded: record.status === "passed",
  };
}

/**
 * The running process cannot prove external activation (Vercel login, Neon
 * PITR, Resend domain DNS, content DNS). It can prove which credentials are
 * absent from its own environment, and it reports exactly those.
 */
export function credentialBlockers(env: GateEnvSource = process.env): CredentialBlocker[] {
  const blockers: CredentialBlocker[] = [];
  const missing = (name: string): boolean => {
    const value = env[name]?.trim() ?? "";
    return !value || isPlaceholderValue(value);
  };

  if (missing("AUTH_RESEND_KEY")) {
    blockers.push({
      key: "AUTH_RESEND_KEY",
      label: "Magic-link and digest email",
      detail: "Resend API key is not configured, so no mail is sent.",
    });
  }
  if (!usableEmailFrom(env.EMAIL_FROM)) {
    blockers.push({
      key: "EMAIL_FROM",
      label: "Mail sender",
      detail: "EMAIL_FROM is missing or still a placeholder address.",
    });
  }
  if (missing("CRON_SECRET")) {
    blockers.push({
      key: "CRON_SECRET",
      label: "Digest and cleanup cron",
      detail: "Cron routes fail closed until CRON_SECRET is set.",
    });
  }
  if ((env.STORAGE_DRIVER ?? "local") === "vercel-blob" && missing("BLOB_READ_WRITE_TOKEN")) {
    blockers.push({
      key: "BLOB_READ_WRITE_TOKEN",
      label: "Vercel Blob storage",
      detail: "STORAGE_DRIVER=vercel-blob is set without a Blob token.",
    });
  }

  if (env.NODE_ENV === "production") {
    for (const name of ["APP_ORIGIN", "CONTENT_ORIGIN", "AUTH_URL", "AUTH_SECRET"] as const) {
      if (missing(name)) {
        blockers.push({
          key: name,
          label: "Production origin or secret",
          detail: `${name} is missing or a placeholder; production assertions reject it.`,
        });
      }
    }
  }

  return blockers;
}

type GateOverviewRow = {
  setup_complete: boolean;
  agent_enabled: boolean;
  setup_completed_at: unknown;
  setup_completed_by: unknown;
  gate_records: unknown;
};

/**
 * Read the gates as the owner. The query relies on the owner RLS setting
 * policy, so this must be called only after an owner check; a member would
 * simply see no records.
 */
export async function getGateOverview(
  ownerId: string,
  env: GateEnvSource = process.env,
): Promise<GateOverview> {
  const row = await withUser(ownerId, async (client) => {
    const result = await client.query<GateOverviewRow>(
      `select public.app_setup_completed() as setup_complete,
              public.app_agent_keys_enabled() as agent_enabled,
              (select value from instance_settings where key = 'setup_completed_at') as setup_completed_at,
              (select value from instance_settings where key = 'setup_completed_by') as setup_completed_by,
              (select value from instance_settings where key = $1) as gate_records`,
      [GATE_RECORDS_KEY],
    );
    return result.rows[0] ?? null;
  });

  const records = parseGateRecords(row?.gate_records);
  const setupRecord = { ...records.setup };
  if (setupRecord.status === "passed" && row?.setup_complete !== true) {
    setupRecord.status = "blocked";
    setupRecord.blockers = [...setupRecord.blockers, "Setup is not complete."];
  }

  const security = toGateStatus("security", "Security gate", records.security);
  const gateB = toGateStatus("gate_b", "Gate B (public)", records.gateB);

  // Gate B has a stated prerequisite. A Gate B record cannot pass while the
  // security gate is unrecorded, even if someone writes that status.
  if (gateB.recorded && !security.recorded) {
    gateB.status = "blocked";
    gateB.recorded = false;
    gateB.blockers = [...gateB.blockers, "Security gate is not passed."];
  }

  return {
    setup: {
      complete: row?.setup_complete === true,
      completedAt: iso(row?.setup_completed_at),
      completedBy: text(row?.setup_completed_by, 100),
      record: setupRecord,
    },
    security,
    gateB,
    agentKeys: evaluateAgentGateSources(env, row?.agent_enabled === true),
    blockers: credentialBlockers(env),
    evaluatedAt: new Date().toISOString(),
  };
}

/** Evidence may be a repository path or an https URL; other schemes are text. */
export function evidenceHref(value: string): string | null {
  if (value.startsWith("https://")) return value;
  if (value.startsWith("/") && !value.startsWith("//")) return value;
  return null;
}

/**
 * 0009 modernization data contracts.
 *
 * Collections, annotations, preferences, the per-key approval matrix and item
 * content classification are all exercised through the same request-role
 * boundary as the app: `app_runtime` becomes `authenticated` inside one
 * transaction with the identity GUCs set. Fixture rows are written with the
 * BYPASSRLS `ingest_runtime` worker, because the request roles deliberately
 * cannot create or mutate the setup they are meant to observe.
 *
 * The instance owner and the open agent gate are shared scratch setup. Members,
 * keys, items and approvals are unique per test and removed in afterAll.
 */
import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  withRequestRole,
  withRollback,
} from "../harness/db";
import {
  createAgentKeyFixture,
  deleteItemFixtures,
  ensureOwnerFixture,
  fixtureEmail,
  openAgentGateFixture,
  sha256Hex,
  withIngest,
} from "../harness/fixtures";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let ownerId = "";

const memberIds: string[] = [];
const itemIds: string[] = [];
const agentKeyIds: string[] = [];
const keyCleanups: Array<() => Promise<void>> = [];
const approvalRequestIds: string[] = [];

type ContentKind = "legacy" | "semantic" | "interactive";
type ApprovalAction =
  | "create_draft"
  | "update"
  | "publish"
  | "share"
  | "interactive"
  | "external";
type ApprovalMode = "auto" | "ask" | "blocked";

function asUser<T>(
  userId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRequestRole(appPool, { role: "authenticated", userId }, work);
}

function asAgent<T>(
  agentKeyId: string,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRequestRole(appPool, { role: "authenticated", agentKeyId }, work);
}

async function inRolledBackIngest<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRollback(migratePool, async (client) => {
    await client.query("set local role ingest_runtime");
    return work(client);
  });
}

async function rejection(
  promise: Promise<unknown>,
): Promise<{ code?: string; message: string }> {
  try {
    await promise;
  } catch (error) {
    return error as { code?: string; message: string };
  }
  throw new Error("expected the statement to be rejected");
}

async function createMember(name = "Modernization Member"): Promise<{
  id: string;
  email: string;
  name: string;
}> {
  const email = fixtureEmail("modernization-member");
  const result = await authPool.query<{ id: string; email: string }>(
    `insert into public.users (email, name)
     values ($1, $2) returning id, email`,
    [email, name],
  );
  const member = { ...result.rows[0]!, name };
  memberIds.push(member.id);
  return member;
}

async function createAgent(scopes: string[]): Promise<string> {
  const key = await createAgentKeyFixture(appPool, ownerId, { scopes });
  agentKeyIds.push(key.id);
  keyCleanups.push(key.cleanup);
  return key.id;
}

type ItemOptions = {
  status?: "draft" | "published" | "archived";
  kind?: ContentKind;
  schemaVersion?: number | null;
  interactive?: boolean;
  createdBy?: string | null;
  blocks?: string[];
  title?: string;
};

type ItemFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
  blocks: string[];
};

async function createItem(options: ItemOptions = {}): Promise<ItemFixture> {
  const slug = `modernization-${randomUUID()}`;
  const kind = options.kind ?? "legacy";
  const interactive = options.interactive ?? kind === "interactive";
  const schemaVersion =
    options.schemaVersion === undefined
      ? kind === "semantic"
        ? 1
        : null
      : options.schemaVersion;
  const blocks = options.blocks ?? [];

  const fixture = await withIngest(migratePool, async (client) => {
    const item = await client.query<{ id: string }>(
      `insert into public.items
         (slug, title, type, status, interactive, content_kind,
          schema_version, created_by)
       values ($1, $2, 'report', $3, $4, $5, $6, $7)
       returning id`,
      [
        slug,
        options.title ?? "Modernization Item",
        options.status ?? "draft",
        interactive,
        kind,
        schemaVersion,
        options.createdBy ?? null,
      ],
    );
    const itemId = item.rows[0]!.id;
    const changeset = await client.query<{ id: string }>(
      `insert into public.changesets
         (item_id, actor_id, files, blocks, git_status)
       values ($1, $2, '[]'::jsonb, $3::jsonb, 'committed')
       returning id`,
      [itemId, options.createdBy ?? null, JSON.stringify(blocks)],
    );
    const changesetId = changeset.rows[0]!.id;
    await client.query(
      "update public.items set current_changeset_id = $2 where id = $1",
      [itemId, changesetId],
    );
    return { itemId, changesetId, slug, blocks };
  });
  itemIds.push(fixture.itemId);
  return fixture;
}

async function addChangeset(
  itemId: string,
  blocks: string[],
): Promise<string> {
  return withIngest(migratePool, async (client) => {
    const changeset = await client.query<{ id: string }>(
      `insert into public.changesets (item_id, files, blocks, git_status)
       values ($1, '[]'::jsonb, $2::jsonb, 'committed')
       returning id`,
      [itemId, JSON.stringify(blocks)],
    );
    const changesetId = changeset.rows[0]!.id;
    await client.query(
      "update public.items set current_changeset_id = $2 where id = $1",
      [itemId, changesetId],
    );
    return changesetId;
  });
}

const POLICY_COLUMN: Record<ApprovalAction, string> = {
  create_draft: "create_draft",
  update: '"update"',
  publish: "publish",
  share: "share",
  interactive: "interactive",
  external: "external",
};

async function setPolicy(
  agentKeyId: string,
  action: ApprovalAction,
  mode: ApprovalMode,
): Promise<void> {
  const column = POLICY_COLUMN[action];
  await asUser(ownerId, (client) =>
    client.query(
      `insert into public.agent_key_action_policies (agent_key_id, ${column})
       values ($1, $2)
       on conflict (agent_key_id) do update
         set ${column} = excluded.${column}`,
      [agentKeyId, mode],
    ),
  );
}

async function expectMode(
  agentKeyId: string,
  action: ApprovalAction,
  mode: ApprovalMode,
): Promise<void> {
  const result = await asAgent(agentKeyId, (client) =>
    client.query<{ mode: string; can_act: boolean }>(
      `select public.app_agent_action_policy($1::text) as mode,
              public.app_agent_can_act($1::text) as can_act`,
      [action],
    ),
  );
  expect(result.rows[0]).toEqual({
    mode,
    can_act: mode === "auto",
  });
}

type ApprovalRow = {
  id: string;
  agent_key_id: string;
  action: ApprovalAction;
  resource_id: string;
  payload_hash: string;
  status: string;
};

async function createApprovalRequest(
  agentKeyId: string,
  action: ApprovalAction,
  resourceId: string,
): Promise<ApprovalRow> {
  const payloadHash = sha256Hex(randomUUID());
  const result = await asAgent(agentKeyId, (client) =>
    client.query<ApprovalRow>(
      `select *
         from public.app_create_approval_request(
           $1, 'item', $2::uuid, $3
         ) as request`,
      [action, resourceId, payloadHash],
    ),
  );
  const row = result.rows[0]!;
  approvalRequestIds.push(row.id);
  return row;
}

async function decide(
  requestId: string,
  decision: "approved" | "denied",
): Promise<string> {
  const result = await asUser(ownerId, (client) =>
    client.query<{ status: string }>(
      `select public.app_decide_approval_request(
                $1::uuid, $2, 'reviewed'
              ) as status`,
      [requestId, decision],
    ),
  );
  return result.rows[0]!.status;
}

async function cancel(requestId: string): Promise<string> {
  const result = await asUser(ownerId, (client) =>
    client.query<{ status: string }>(
      `select public.app_cancel_approval_request(
                $1::uuid, 'cancelled by owner'
              ) as status`,
      [requestId],
    ),
  );
  return result.rows[0]!.status;
}

async function consume(agentKeyId: string, requestId: string): Promise<boolean> {
  const result = await asAgent(agentKeyId, (client) =>
    client.query<{ claimed: boolean }>(
      "select public.app_consume_approval_request($1::uuid) as claimed",
      [requestId],
    ),
  );
  return result.rows[0]!.claimed;
}

async function itemStatus(itemId: string): Promise<string> {
  const result = await withIngest(migratePool, (client) =>
    client.query<{ status: string }>(
      "select status from public.items where id = $1",
      [itemId],
    ),
  );
  return result.rows[0]!.status;
}

beforeAll(async () => {
  const owner = await ensureOwnerFixture(authPool);
  ownerId = owner.id;
  await openAgentGateFixture(appPool, ownerId);
});

afterAll(async () => {
  await withIngest(migratePool, async (client) => {
    if (agentKeyIds.length > 0 || approvalRequestIds.length > 0) {
      await client.query(
        `delete from public.access_log
          where agent_key_id = any($1::uuid[])
             or detail->>'approval_request_id' = any($2::text[])`,
        [agentKeyIds, approvalRequestIds],
      );
    }
  });

  await deleteItemFixtures(migratePool, itemIds);

  // Deleting an item cascades annotations, whose audit trigger writes a fresh
  // access_log row during the cascade. Clear those after the items are gone.
  if (itemIds.length > 0) {
    await withIngest(migratePool, async (client) => {
      await client.query(
        `delete from public.access_log
          where action = 'annotation_remove'
            and detail->>'item_id' = any($1::text[])`,
        [itemIds],
      );
    });
  }

  for (const cleanup of keyCleanups) await cleanup();

  if (memberIds.length > 0) {
    await authPool.query("delete from public.users where id = any($1::uuid[])", [
      memberIds,
    ]);
  }

  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
});

describe("collections", () => {
  it("supports owner CRUD and defaults to private", async () => {
    const member = await createMember("Collection Owner");

    const created = await asUser(member.id, async (client) => {
      const result = await client.query<{
        id: string;
        owner_id: string;
        name: string;
        description: string;
        visibility: string;
        query: unknown;
      }>(
        `insert into public.collections (name, description, query)
         values ($1, $2, $3::jsonb)
         returning id, owner_id, name, description, visibility, query`,
        ["Reading list", "Saved query", JSON.stringify({ category: "reports" })],
      );
      return result.rows[0]!;
    });
    expect(created).toMatchObject({
      owner_id: member.id,
      name: "Reading list",
      description: "Saved query",
      visibility: "private",
      query: { category: "reports" },
    });

    const updated = await asUser(member.id, async (client) => {
      const result = await client.query<{
        name: string;
        description: string;
        visibility: string;
      }>(
        `update public.collections
            set name = $2, description = $3, visibility = $4, query = $5::jsonb
          where id = $1
          returning name, description, visibility`,
        [
          created.id,
          "Shared reading",
          "Member reading",
          "members",
          JSON.stringify({ sort: "title" }),
        ],
      );
      return result.rows[0]!;
    });
    expect(updated).toEqual({
      name: "Shared reading",
      description: "Member reading",
      visibility: "members",
    });

    const deleted = await asUser(member.id, (client) =>
      client.query("delete from public.collections where id = $1 returning id", [
        created.id,
      ]),
    );
    expect(deleted.rowCount).toBe(1);

    const remaining = await asUser(member.id, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.collections where id = $1",
        [created.id],
      ),
    );
    expect(remaining.rows[0]!.count).toBe("0");
  });

  it("keeps a private collection invisible and immutable to another member", async () => {
    const owner = await createMember("Private Collection Owner");
    const other = await createMember("Private Collection Reader");
    const item = await createItem({
      status: "published",
      createdBy: owner.id,
    });

    const collectionId = await asUser(owner.id, async (client) => {
      const collection = await client.query<{ id: string }>(
        `insert into public.collections (name)
         values ('Private notes') returning id`,
      );
      const id = collection.rows[0]!.id;
      await client.query(
        `insert into public.collection_items (collection_id, item_id, position)
         values ($1, $2, 0)`,
        [id, item.itemId],
      );
      return id;
    });

    const otherView = await asUser(other.id, async (client) => {
      const collections = await client.query<{ count: string }>(
        "select count(*)::text as count from public.collections where id = $1",
        [collectionId],
      );
      const pins = await client.query<{ count: string }>(
        `select count(*)::text as count
           from public.collection_items where collection_id = $1`,
        [collectionId],
      );
      return {
        collections: collections.rows[0]!.count,
        pins: pins.rows[0]!.count,
      };
    });
    expect(otherView).toEqual({ collections: "0", pins: "0" });

    const otherUpdate = await asUser(other.id, (client) =>
      client.query(
        "update public.collections set name = 'Hijacked' where id = $1 returning id",
        [collectionId],
      ),
    );
    expect(otherUpdate.rowCount).toBe(0);

    const otherDelete = await asUser(other.id, (client) =>
      client.query("delete from public.collections where id = $1 returning id", [
        collectionId,
      ]),
    );
    expect(otherDelete.rowCount).toBe(0);

    const otherPin = await rejection(
      asUser(other.id, (client) =>
        client.query(
          `insert into public.collection_items (collection_id, item_id)
           values ($1, $2)`,
          [collectionId, item.itemId],
        ),
      ),
    );
    expect(otherPin.code).toBe("42501");

    const ownerView = await asUser(owner.id, (client) =>
      client.query<{ name: string }>(
        "select name from public.collections where id = $1",
        [collectionId],
      ),
    );
    expect(ownerView.rows[0]!.name).toBe("Private notes");
  });

  it("exposes a members-visible collection plus only readable pins", async () => {
    const owner = await createMember("Members Collection Owner");
    const other = await createMember("Members Collection Reader");
    const published = await createItem({
      status: "published",
      createdBy: owner.id,
    });
    const draft = await createItem({ status: "draft", createdBy: owner.id });

    const collectionId = await asUser(owner.id, async (client) => {
      const collection = await client.query<{ id: string }>(
        `insert into public.collections (name, visibility)
         values ('Shared reading', 'members') returning id`,
      );
      const id = collection.rows[0]!.id;
      await client.query(
        `insert into public.collection_items (collection_id, item_id, position)
         values ($1, $2, 0), ($1, $3, 1)`,
        [id, published.itemId, draft.itemId],
      );
      return id;
    });

    const otherView = await asUser(other.id, async (client) => {
      const collection = await client.query<{ count: string }>(
        "select count(*)::text as count from public.collections where id = $1",
        [collectionId],
      );
      const pins = await client.query<{ item_id: string }>(
        `select item_id from public.collection_items
          where collection_id = $1 order by position`,
        [collectionId],
      );
      const attribution = await client.query<{ name: string | null }>(
        "select public.app_member_display_name($1::uuid) as name",
        [owner.id],
      );
      return {
        collections: collection.rows[0]!.count,
        pins: pins.rows.map((row) => row.item_id),
        authorName: attribution.rows[0]!.name,
      };
    });
    expect(otherView).toEqual({
      collections: "1",
      pins: [published.itemId],
      authorName: "Members Collection Owner",
    });

    const ownerPins = await asUser(owner.id, (client) =>
      client.query<{ count: string }>(
        `select count(*)::text as count
           from public.collection_items where collection_id = $1`,
        [collectionId],
      ),
    );
    expect(ownerPins.rows[0]!.count).toBe("2");

    const otherUpdate = await asUser(other.id, (client) =>
      client.query(
        "update public.collections set name = 'Hijacked' where id = $1 returning id",
        [collectionId],
      ),
    );
    expect(otherUpdate.rowCount).toBe(0);
  });

  it("orders pins pinned-first and then by position", async () => {
    const member = await createMember("Pin Order Owner");
    const first = await createItem({ status: "published", createdBy: member.id });
    const second = await createItem({ status: "published", createdBy: member.id });
    const third = await createItem({ status: "published", createdBy: member.id });

    const collectionId = await asUser(member.id, async (client) => {
      const collection = await client.query<{ id: string }>(
        "insert into public.collections (name) values ('Ordered') returning id",
      );
      const id = collection.rows[0]!.id;
      await client.query(
        `insert into public.collection_items
           (collection_id, item_id, position, pinned)
         values ($1, $2, 0, true),
                ($1, $3, 2, false),
                ($1, $4, 1, false)`,
        [id, third.itemId, first.itemId, second.itemId],
      );
      return id;
    });

    const initial = await asUser(member.id, (client) =>
      client.query<{ item_id: string }>(
        `select item_id from public.collection_items
          where collection_id = $1
          order by pinned desc, position, created_at`,
        [collectionId],
      ),
    );
    expect(initial.rows.map((row) => row.item_id)).toEqual([
      third.itemId,
      second.itemId,
      first.itemId,
    ]);

    await asUser(member.id, async (client) => {
      await client.query(
        `update public.collection_items
            set position = 0, pinned = true
          where collection_id = $1 and item_id = $2`,
        [collectionId, first.itemId],
      );
      await client.query(
        `update public.collection_items
            set position = 2
          where collection_id = $1 and item_id = $2`,
        [collectionId, third.itemId],
      );
    });

    const reordered = await asUser(member.id, (client) =>
      client.query<{ item_id: string; position: number; pinned: boolean }>(
        `select item_id, position, pinned from public.collection_items
          where collection_id = $1
          order by pinned desc, position, created_at`,
        [collectionId],
      ),
    );
    expect(reordered.rows.map((row) => row.item_id)).toEqual([
      first.itemId,
      third.itemId,
      second.itemId,
    ]);
  });

  it("never deletes items when a collection is deleted", async () => {
    const member = await createMember("Collection Delete Owner");
    const item = await createItem({
      status: "published",
      createdBy: member.id,
    });
    const collectionId = await asUser(member.id, async (client) => {
      const collection = await client.query<{ id: string }>(
        "insert into public.collections (name) values ('Temporary') returning id",
      );
      const id = collection.rows[0]!.id;
      await client.query(
        `insert into public.collection_items (collection_id, item_id)
         values ($1, $2)`,
        [id, item.itemId],
      );
      return id;
    });

    const deleted = await asUser(member.id, (client) =>
      client.query("delete from public.collections where id = $1 returning id", [
        collectionId,
      ]),
    );
    expect(deleted.rowCount).toBe(1);

    const stored = await withIngest(migratePool, async (client) => {
      const items = await client.query<{ count: string }>(
        "select count(*)::text as count from public.items where id = $1",
        [item.itemId],
      );
      const pins = await client.query<{ count: string }>(
        `select count(*)::text as count
           from public.collection_items where collection_id = $1`,
        [collectionId],
      );
      return { items: items.rows[0]!.count, pins: pins.rows[0]!.count };
    });
    expect(stored).toEqual({ items: "1", pins: "0" });
  });
});

describe("annotations", () => {
  const insertAnnotation = (
    authorId: string,
    fixture: ItemFixture,
    options: {
      blockId?: string;
      changesetId?: string;
      kind?: "highlight" | "note";
      body?: string;
      visibility?: "private" | "members";
    } = {},
  ) =>
    asUser(authorId, (client) =>
      client.query<{ id: string }>(
        `insert into public.annotations
           (user_id, item_id, changeset_id, block_id, kind, body, visibility)
         values ($1, $2, $3, $4, $5, $6, $7)
         returning id`,
        [
          authorId,
          fixture.itemId,
          options.changesetId ?? fixture.changesetId,
          options.blockId ?? "intro",
          options.kind ?? "highlight",
          options.body ?? "",
          options.visibility ?? "private",
        ],
      ),
    );

  it("accepts only block-anchored annotations on semantic documents", async () => {
    const author = await createMember("Annotation Author");
    const legacy = await createItem({
      status: "published",
      kind: "legacy",
      createdBy: author.id,
    });
    const interactive = await createItem({
      status: "published",
      kind: "interactive",
      interactive: true,
      createdBy: author.id,
    });
    const semantic = await createItem({
      status: "published",
      kind: "semantic",
      schemaVersion: 1,
      blocks: ["intro", "body"],
      createdBy: author.id,
    });

    const legacyError = await rejection(insertAnnotation(author.id, legacy));
    expect(legacyError.code).toBe("23514");
    expect(legacyError.message).toMatch(/semantic/);

    const interactiveError = await rejection(
      insertAnnotation(author.id, interactive),
    );
    expect(interactiveError.code).toBe("23514");
    expect(interactiveError.message).toMatch(/semantic/);

    const missingBlock = await rejection(
      insertAnnotation(author.id, semantic, { blockId: "missing" }),
    );
    expect(missingBlock.code).toBe("23514");
    expect(missingBlock.message).toMatch(/no block missing/);

    const accepted = await insertAnnotation(author.id, semantic, {
      blockId: "body",
      kind: "note",
      body: "Keep this paragraph.",
    });
    expect(accepted.rows[0]!.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("accepts page-note annotations on a PDF item and rejects the same block on legacy HTML", async () => {
    const author = await createMember("PDF Annotation Author");
    const legacy = await createItem({
      status: "published",
      kind: "legacy",
      createdBy: author.id,
    });
    const pdf = await createItem({
      status: "published",
      kind: "legacy",
      createdBy: author.id,
    });
    await withIngest(migratePool, (client) =>
      client.query(
        `update public.items
            set mime = 'application/pdf', entry_path = 'document.pdf'
          where id = $1`,
        [pdf.itemId],
      ),
    );

    const legacyError = await rejection(
      insertAnnotation(author.id, legacy, { blockId: "pdf-page-1" }),
    );
    expect(legacyError.code).toBe("23514");

    const accepted = await insertAnnotation(author.id, pdf, {
      blockId: "pdf-page-1",
      kind: "note",
      body: "Read this page next.",
    });
    expect(accepted.rows[0]!.id).toMatch(/^[0-9a-f-]{36}$/);

    const visible = await asUser(author.id, (client) =>
      client.query<{ count: string }>(
        `select count(*)::text as count
           from public.annotations
          where item_id = $1 and block_id = 'pdf-page-1'`,
        [pdf.itemId],
      ),
    );
    expect(visible.rows[0]!.count).toBe("1");
  });

  it("keeps private annotations invisible to another member and to the owner", async () => {
    const author = await createMember("Private Annotation Author");
    const other = await createMember("Private Annotation Reader");
    const item = await createItem({
      status: "published",
      kind: "semantic",
      schemaVersion: 1,
      blocks: ["intro"],
      createdBy: author.id,
    });

    const created = await insertAnnotation(author.id, item);
    const annotationId = created.rows[0]!.id;

    const authorCount = await asUser(author.id, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.annotations where id = $1",
        [annotationId],
      ),
    );
    expect(authorCount.rows[0]!.count).toBe("1");

    const otherCount = await asUser(other.id, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.annotations where id = $1",
        [annotationId],
      ),
    );
    expect(otherCount.rows[0]!.count).toBe("0");

    const ownerCount = await asUser(ownerId, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.annotations where id = $1",
        [annotationId],
      ),
    );
    expect(ownerCount.rows[0]!.count).toBe("0");

    const otherUpdate = await asUser(other.id, (client) =>
      client.query(
        `update public.annotations set body = 'Changed'
          where id = $1 returning id`,
        [annotationId],
      ),
    );
    expect(otherUpdate.rowCount).toBe(0);
  });

  it("shows shared annotations to members with author attribution", async () => {
    const author = await createMember("Shared Annotation Author");
    const other = await createMember("Shared Annotation Reader");
    const item = await createItem({
      status: "published",
      kind: "semantic",
      schemaVersion: 1,
      blocks: ["intro"],
      createdBy: author.id,
    });

    const shared = await insertAnnotation(author.id, item, {
      kind: "note",
      body: "A shared note.",
      visibility: "members",
    });
    const annotationId = shared.rows[0]!.id;

    const visible = await asUser(other.id, (client) =>
      client.query<{
        id: string;
        user_id: string;
        visibility: string;
        author_name: string | null;
      }>(
        `select a.id, a.user_id, a.visibility,
                public.app_member_display_name(a.user_id) as author_name
           from public.annotations a
          where a.id = $1`,
        [annotationId],
      ),
    );
    expect(visible.rows[0]).toEqual({
      id: annotationId,
      user_id: author.id,
      visibility: "members",
      author_name: "Shared Annotation Author",
    });

    const otherUpdate = await asUser(other.id, (client) =>
      client.query(
        `update public.annotations set body = 'Changed'
          where id = $1 returning id`,
        [annotationId],
      ),
    );
    expect(otherUpdate.rowCount).toBe(0);

    const authorUpdate = await asUser(author.id, (client) =>
      client.query(
        `update public.annotations set body = 'Edited by author'
          where id = $1 returning id`,
        [annotationId],
      ),
    );
    expect(authorUpdate.rowCount).toBe(1);
  });

  it("lets the owner moderate only shared annotations and records the audit row", async () => {
    const author = await createMember("Moderated Annotation Author");
    const item = await createItem({
      status: "published",
      kind: "semantic",
      schemaVersion: 1,
      blocks: ["intro"],
      createdBy: author.id,
    });

    const privateRow = await insertAnnotation(author.id, item);
    const sharedRow = await insertAnnotation(author.id, item, {
      kind: "note",
      body: "Shared and moderatable.",
      visibility: "members",
    });

    const ownerVisible = await asUser(ownerId, (client) =>
      client.query<{ id: string }>(
        "select id from public.annotations where item_id = $1",
        [item.itemId],
      ),
    );
    expect(ownerVisible.rows.map((row) => row.id)).toEqual([
      sharedRow.rows[0]!.id,
    ]);

    const privateDelete = await asUser(ownerId, (client) =>
      client.query("delete from public.annotations where id = $1 returning id", [
        privateRow.rows[0]!.id,
      ]),
    );
    expect(privateDelete.rowCount).toBe(0);

    const sharedDelete = await asUser(ownerId, (client) =>
      client.query("delete from public.annotations where id = $1 returning id", [
        sharedRow.rows[0]!.id,
      ]),
    );
    expect(sharedDelete.rowCount).toBe(1);

    const audit = await withIngest(migratePool, (client) =>
      client.query<{
        action: string;
        actor_id: string | null;
        annotation_id: string | null;
        author_id: string | null;
        item_id: string | null;
      }>(
        `select action, actor_id,
                detail->>'annotation_id' as annotation_id,
                detail->>'author_id' as author_id,
                detail->>'item_id' as item_id
           from public.access_log
          where action = 'annotation_remove'
            and detail->>'annotation_id' = $1`,
        [sharedRow.rows[0]!.id],
      ),
    );
    expect(audit.rows).toEqual([
      {
        action: "annotation_remove",
        actor_id: ownerId,
        annotation_id: sharedRow.rows[0]!.id,
        author_id: author.id,
        item_id: item.itemId,
      },
    ]);

    const remaining = await asUser(author.id, (client) =>
      client.query<{ id: string }>(
        "select id from public.annotations where item_id = $1",
        [item.itemId],
      ),
    );
    expect(remaining.rows.map((row) => row.id)).toEqual([
      privateRow.rows[0]!.id,
    ]);
  });

  it("detects orphans against the current changeset without deleting the annotation", async () => {
    const author = await createMember("Orphan Annotation Author");
    const item = await createItem({
      status: "published",
      kind: "semantic",
      schemaVersion: 1,
      blocks: ["intro", "body"],
      createdBy: author.id,
    });

    const anchored = await insertAnnotation(author.id, item, {
      blockId: "body",
      kind: "note",
      body: "This block may disappear.",
    });
    const annotationId = anchored.rows[0]!.id;

    const nextChangeset = await addChangeset(item.itemId, ["intro"]);

    const orphan = await asUser(author.id, (client) =>
      client.query<{
        id: string;
        changeset_id: string;
        block_present: boolean | null;
        block_count: number;
      }>(
        `select a.id, a.changeset_id,
                (c.blocks ? a.block_id) as block_present,
                jsonb_array_length(c.blocks) as block_count
           from public.annotations a
           join public.items i on i.id = a.item_id
           join public.changesets c on c.id = i.current_changeset_id
          where a.id = $1`,
        [annotationId],
      ),
    );
    expect(orphan.rows[0]).toMatchObject({
      id: annotationId,
      changeset_id: item.changesetId,
      block_present: false,
      block_count: 1,
    });

    const newAnchor = await insertAnnotation(author.id, item, {
      changesetId: nextChangeset,
      blockId: "intro",
      kind: "note",
      body: "Anchored to the new version.",
    });
    expect(newAnchor.rows[0]!.id).toBeTruthy();

    const stillThere = await asUser(author.id, (client) =>
      client.query<{ count: string }>(
        `select count(*)::text as count from public.annotations
          where item_id = $1`,
        [item.itemId],
      ),
    );
    expect(stillThere.rows[0]!.count).toBe("2");
  });
});

describe("preferences", () => {
  it("creates defaults and upserts exactly one row per member", async () => {
    const member = await createMember("Preferences Owner");

    const defaults = await asUser(member.id, async (client) => {
      const result = await client.query<{
        material: string | null;
        theme: string;
        motion: string;
        index_sort: string;
        reader_scale: number;
        reader_mode: string;
        default_collection_filter: string | null;
      }>(
        `insert into public.user_preferences (user_id)
         values ($1)
         returning material, theme, motion, index_sort, reader_scale,
                   reader_mode, default_collection_filter`,
        [member.id],
      );
      return result.rows[0]!;
    });
    expect(defaults).toMatchObject({
      material: null,
      theme: "system",
      motion: "system",
      index_sort: "newest",
      reader_mode: "original",
      default_collection_filter: null,
    });
    expect(Number(defaults.reader_scale)).toBe(1);

    const upserted = await asUser(member.id, async (client) => {
      const result = await client.query<{
        material: string | null;
        theme: string;
        motion: string;
        index_sort: string;
        reader_scale: number;
        reader_mode: string;
      }>(
        `insert into public.user_preferences
           (user_id, material, theme, motion, index_sort, reader_scale, reader_mode)
         values ($1, 'almanac', 'dark', 'reduced', 'title', 1.25, 'reader')
         on conflict (user_id) do update
           set material = excluded.material,
               theme = excluded.theme,
               motion = excluded.motion,
               index_sort = excluded.index_sort,
               reader_scale = excluded.reader_scale,
               reader_mode = excluded.reader_mode
         returning material, theme, motion, index_sort, reader_scale, reader_mode`,
        [member.id],
      );
      return result.rows[0]!;
    });
    expect(upserted).toMatchObject({
      material: "almanac",
      theme: "dark",
      motion: "reduced",
      index_sort: "title",
      reader_mode: "reader",
    });
    expect(Number(upserted.reader_scale)).toBe(1.25);

    const count = await asUser(member.id, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.user_preferences where user_id = $1",
        [member.id],
      ),
    );
    expect(count.rows[0]!.count).toBe("1");
  });

  it("isolates rows per member and rejects cross-user writes", async () => {
    const first = await createMember("Preferences First");
    const second = await createMember("Preferences Second");
    const third = await createMember("Preferences Third");

    await asUser(first.id, (client) =>
      client.query(
        "insert into public.user_preferences (user_id, theme) values ($1, 'dark')",
        [first.id],
      ),
    );
    await asUser(second.id, (client) =>
      client.query(
        "insert into public.user_preferences (user_id, motion) values ($1, 'full')",
        [second.id],
      ),
    );

    const firstView = await asUser(first.id, (client) =>
      client.query<{ user_id: string; theme: string; motion: string }>(
        `select user_id, theme, motion from public.user_preferences
          where user_id = any($1::uuid[]) order by user_id`,
        [[first.id, second.id, third.id]],
      ),
    );
    expect(firstView.rows).toEqual([
      { user_id: first.id, theme: "dark", motion: "system" },
    ]);

    const secondView = await asUser(second.id, (client) =>
      client.query<{ user_id: string; theme: string; motion: string }>(
        `select user_id, theme, motion from public.user_preferences
          where user_id = any($1::uuid[]) order by user_id`,
        [[first.id, second.id, third.id]],
      ),
    );
    expect(secondView.rows).toEqual([
      { user_id: second.id, theme: "system", motion: "full" },
    ]);

    const ownerView = await asUser(ownerId, (client) =>
      client.query<{ count: string }>(
        `select count(*)::text as count from public.user_preferences
          where user_id = any($1::uuid[])`,
        [[first.id, second.id, third.id]],
      ),
    );
    expect(ownerView.rows[0]!.count).toBe("0");

    const crossUpdate = await asUser(first.id, (client) =>
      client.query(
        "update public.user_preferences set theme = 'light' where user_id = $1 returning user_id",
        [second.id],
      ),
    );
    expect(crossUpdate.rowCount).toBe(0);

    const crossDelete = await asUser(first.id, (client) =>
      client.query(
        "delete from public.user_preferences where user_id = $1 returning user_id",
        [second.id],
      ),
    );
    expect(crossDelete.rowCount).toBe(0);

    const crossInsert = await rejection(
      asUser(first.id, (client) =>
        client.query(
          "insert into public.user_preferences (user_id) values ($1)",
          [third.id],
        ),
      ),
    );
    expect(crossInsert.code).toBe("42501");

    const secondStillThere = await asUser(second.id, (client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.user_preferences where user_id = $1",
        [second.id],
      ),
    );
    expect(secondStillThere.rows[0]!.count).toBe("1");
  });
});

describe("approval matrix", () => {
  it("keeps the old scope-derived behaviour when no policy row exists", async () => {
    const contentKey = await createAgent(["read", "content", "assets"]);
    const publishKey = await createAgent(["publish"]);
    const askKey = await createAgent(["publish"]);

    await expectMode(contentKey, "create_draft", "auto");
    await expectMode(contentKey, "update", "auto");
    await expectMode(contentKey, "publish", "blocked");
    await expectMode(contentKey, "share", "blocked");
    await expectMode(publishKey, "publish", "auto");
    await expectMode(publishKey, "create_draft", "blocked");

    // `auto` is a ceiling on narrowing only: it never adds a missing scope.
    await setPolicy(contentKey, "publish", "auto");
    await expectMode(contentKey, "publish", "blocked");

    // The policy row only narrows: `ask` never adds a scope the key lacks.
    await setPolicy(contentKey, "publish", "ask");
    await expectMode(contentKey, "publish", "blocked");

    // A key that already holds `publish` can require approval for it.
    await setPolicy(askKey, "publish", "ask");
    await expectMode(askKey, "publish", "ask");

    await setPolicy(contentKey, "update", "blocked");
    await expectMode(contentKey, "update", "blocked");

    const noAsk = await rejection(
      asAgent(publishKey, (client) =>
        client.query(
          `select *
             from public.app_create_approval_request(
               'publish', 'item', $1::uuid, $2
             )`,
          [randomUUID(), sha256Hex(randomUUID())],
        ),
      ),
    );
    expect(noAsk.code).toBe("42501");
  });

  it("holds an ask action until the owner approves, then claims once", async () => {
    const key = await createAgent(["publish"]);
    await setPolicy(key, "publish", "ask");
    const item = await createItem({ status: "draft" });

    const pending = await createApprovalRequest(key, "publish", item.itemId);
    expect(pending).toMatchObject({
      agent_key_id: key,
      action: "publish",
      resource_id: item.itemId,
      status: "pending",
    });

    // The same ask is idempotent while pending.
    const replay = await asAgent(key, (client) =>
      client.query<ApprovalRow>(
        `select *
           from public.app_create_approval_request(
             'publish', 'item', $1::uuid, $2
           ) as request`,
        [item.itemId, pending.payload_hash],
      ),
    );
    expect(replay.rows[0]!.id).toBe(pending.id);

    expect(await itemStatus(item.itemId)).toBe("draft");
    await expectMode(key, "publish", "ask");
    expect(await consume(key, pending.id)).toBe(false);

    expect(await decide(pending.id, "approved")).toBe("approved");
    // Terminal requests are returned unchanged, even with another decision.
    expect(await decide(pending.id, "denied")).toBe("approved");

    expect(await consume(key, pending.id)).toBe(true);
    expect(await consume(key, pending.id)).toBe(false);

    const otherKey = await createAgent(["publish"]);
    expect(await consume(otherKey, pending.id)).toBe(false);

    const stored = await withIngest(migratePool, (client) =>
      client.query<{
        status: string;
        consumed_at: Date | null;
        consumed_by: string | null;
      }>(
        `select status, consumed_at, consumed_by
           from public.approval_requests where id = $1`,
        [pending.id],
      ),
    );
    expect(stored.rows[0]).toMatchObject({
      status: "approved",
      consumed_by: key,
    });
    expect(stored.rows[0]!.consumed_at).not.toBeNull();

    expect(await itemStatus(item.itemId)).toBe("draft");
  });

  it("supports deny and cancel transitions that cannot be consumed", async () => {
    const key = await createAgent(["publish"]);
    await setPolicy(key, "publish", "ask");
    const item = await createItem({ status: "draft" });

    const denied = await createApprovalRequest(key, "publish", item.itemId);
    expect(await decide(denied.id, "denied")).toBe("denied");
    expect(await consume(key, denied.id)).toBe(false);
    expect(await decide(denied.id, "approved")).toBe("denied");

    const cancelledByOwner = await createApprovalRequest(
      key,
      "publish",
      item.itemId,
    );
    expect(await cancel(cancelledByOwner.id)).toBe("cancelled");
    expect(await consume(key, cancelledByOwner.id)).toBe(false);
    expect(await decide(cancelledByOwner.id, "approved")).toBe("cancelled");

    const cancelledByAgent = await createApprovalRequest(
      key,
      "publish",
      item.itemId,
    );
    const agentCancel = await asAgent(key, (client) =>
      client.query<{ status: string }>(
        `select public.app_cancel_approval_request(
                  $1::uuid, 'no longer needed'
                ) as status`,
        [cancelledByAgent.id],
      ),
    );
    expect(agentCancel.rows[0]!.status).toBe("cancelled");
    expect(await decide(cancelledByAgent.id, "approved")).toBe("cancelled");
    expect(await consume(key, cancelledByAgent.id)).toBe(false);

    expect(await itemStatus(item.itemId)).toBe("draft");
  });

  it("allows only the owner to decide and never an agent", async () => {
    const key = await createAgent(["publish"]);
    await setPolicy(key, "publish", "ask");
    const member = await createMember("Approval Member");
    const item = await createItem({ status: "draft" });
    const pending = await createApprovalRequest(key, "publish", item.itemId);

    const memberDecide = await rejection(
      asUser(member.id, (client) =>
        client.query(
          `select public.app_decide_approval_request(
                    $1::uuid, 'approved', 'member'
                  )`,
          [pending.id],
        ),
      ),
    );
    expect(memberDecide.code).toBe("42501");

    const agentDecide = await rejection(
      asAgent(key, (client) =>
        client.query(
          `select public.app_decide_approval_request(
                    $1::uuid, 'approved', 'agent'
                  )`,
          [pending.id],
        ),
      ),
    );
    expect(agentDecide.code).toBe("42501");

    expect(await decide(pending.id, "approved")).toBe("approved");
  });
});

describe("content classification", () => {
  it("defaults existing rows to legacy with an empty block inventory", async () => {
    const fixture = await inRolledBackIngest(async (client) => {
      const item = await client.query<{
        id: string;
        content_kind: string;
        schema_version: number | null;
        interactive: boolean;
      }>(
        `insert into public.items (slug, title)
         values ($1, 'Legacy document')
         returning id, content_kind, schema_version, interactive`,
        [`classification-${randomUUID()}`],
      );
      const changeset = await client.query<{ id: string; blocks: unknown }>(
        `insert into public.changesets (item_id, files)
         values ($1, '[]'::jsonb)
         returning id, blocks`,
        [item.rows[0]!.id],
      );
      await client.query(
        "update public.items set current_changeset_id = $2 where id = $1",
        [item.rows[0]!.id, changeset.rows[0]!.id],
      );
      return { item: item.rows[0]!, changeset: changeset.rows[0]! };
    });

    expect(fixture.item).toMatchObject({
      content_kind: "legacy",
      schema_version: null,
      interactive: false,
    });
    expect(fixture.changeset.blocks).toEqual([]);
  });

  it("requires a positive schema version and non-interactive semantic content", async () => {
    const valid = await inRolledBackIngest(async (client) => {
      const result = await client.query<{
        content_kind: string;
        schema_version: number | null;
        interactive: boolean;
      }>(
        `insert into public.items
           (slug, title, content_kind, schema_version, interactive)
         values ($1, 'Semantic document', 'semantic', 2, false)
         returning content_kind, schema_version, interactive`,
        [`classification-${randomUUID()}`],
      );
      return result.rows[0]!;
    });
    expect(valid).toEqual({
      content_kind: "semantic",
      schema_version: 2,
      interactive: false,
    });

    const missingVersion = await rejection(
      inRolledBackIngest((client) =>
        client.query(
          `insert into public.items
             (slug, title, content_kind, schema_version, interactive)
           values ($1, 'Semantic without version', 'semantic', null, false)`,
          [`classification-${randomUUID()}`],
        ),
      ),
    );
    expect(missingVersion.code).toBe("23514");
    expect(missingVersion.message).toMatch(/items_semantic_content_check/);

    const interactiveSemantic = await rejection(
      inRolledBackIngest((client) =>
        client.query(
          `insert into public.items
             (slug, title, content_kind, schema_version, interactive)
           values ($1, 'Semantic but interactive', 'semantic', 1, true)`,
          [`classification-${randomUUID()}`],
        ),
      ),
    );
    expect(interactiveSemantic.code).toBe("23514");
    expect(interactiveSemantic.message).toMatch(
      /items_semantic_content_check/,
    );

    const zeroVersion = await rejection(
      inRolledBackIngest((client) =>
        client.query(
          `insert into public.items
             (slug, title, content_kind, schema_version, interactive)
           values ($1, 'Zero version', 'semantic', 0, false)`,
          [`classification-${randomUUID()}`],
        ),
      ),
    );
    expect(zeroVersion.code).toBe("23514");
    expect(zeroVersion.message).toMatch(/items_schema_version_check/);
  });

  it("requires interactive content to stay on the interactive kind", async () => {
    const valid = await inRolledBackIngest(async (client) => {
      const result = await client.query<{
        content_kind: string;
        schema_version: number | null;
        interactive: boolean;
      }>(
        `insert into public.items
           (slug, title, content_kind, schema_version, interactive)
         values ($1, 'Interactive artifact', 'interactive', null, true)
         returning content_kind, schema_version, interactive`,
        [`classification-${randomUUID()}`],
      );
      return result.rows[0]!;
    });
    expect(valid).toEqual({
      content_kind: "interactive",
      schema_version: null,
      interactive: true,
    });

    const notInteractive = await rejection(
      inRolledBackIngest((client) =>
        client.query(
          `insert into public.items
             (slug, title, content_kind, schema_version, interactive)
           values ($1, 'Interactive without flag', 'interactive', null, false)`,
          [`classification-${randomUUID()}`],
        ),
      ),
    );
    expect(notInteractive.code).toBe("23514");
    expect(notInteractive.message).toMatch(/items_interactive_content_check/);
  });
});

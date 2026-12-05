/**
 * 0002/0003 RLS and privilege contract.
 *
 * Every request-shaped statement runs through `withRequestRole`, so the session
 * is `app_runtime` assuming `anon` or `authenticated` inside one transaction —
 * exactly the boundary web/lib/db.ts enforces. Fixtures are written with the
 * migrator connection assuming the BYPASSRLS `ingest_runtime` role, because the
 * request roles deliberately cannot create the rows under test. Everything this
 * file creates is deleted in afterAll; instance setup (one owner plus the open
 * agent gate) is shared scratch state created idempotently by `ensureOwner`.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  withRequestRole,
  withTransaction,
} from "../harness/db";
import { fixtureEmail, fixtureToken } from "../harness/fixtures";
import { deleteDrafts } from "../../lib/queries";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "db-harness-owner@example.test";

let ownerId = "";

const memberIds: string[] = [];
const agentIds: string[] = [];
const itemIds: string[] = [];
const auditActions: string[] = [];

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Fixture writes as the BYPASSRLS worker role owned by the migrations. */
async function migrateAsIngest<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(migratePool, async (client) => {
    await client.query("set local role ingest_runtime");
    return work(client);
  });
}

/**
 * The instance owner is shared, not per-test: `users_single_owner_idx` permits
 * exactly one owner, and app_complete_setup() is one-shot. The first worker of
 * the run promotes the harness user; later workers reuse it.
 */
async function ensureOwner(): Promise<string> {
  const client = await authPool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [SETUP_LOCK]);
    const existing = await client.query<{ id: string }>(
      "select id from public.users where is_owner order by created_at limit 1",
    );
    let id = existing.rows[0]?.id;
    if (!id) {
      const created = await client.query<{ id: string }>(
        `insert into public.users (email, name)
         values ($1, 'DB Harness Owner') returning id`,
        [HARNESS_OWNER_EMAIL],
      );
      id = created.rows[0]!.id;
      await client.query("select public.app_complete_setup($1)", [id]);
    }
    await client.query("commit");
    return id;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function ensureGate(): Promise<void> {
  // app_agent_keys_enabled() needs both setup (done above) and this row.
  await migrateAsIngest(async (client) => {
    await client.query(
      `insert into public.instance_settings (key, value)
       values ('agent_keys_enabled', 'true'::jsonb)
       on conflict (key) do nothing`,
    );
  });
}

async function createMember(): Promise<{ id: string; email: string }> {
  const email = fixtureEmail("rls-member");
  const result = await authPool.query<{ id: string; email: string }>(
    `insert into public.users (email, name)
     values ($1, 'RLS Member') returning id, email`,
    [email],
  );
  const member = result.rows[0]!;
  memberIds.push(member.id);
  return member;
}

async function createAgent(
  scopes: string[],
  options: { createdBy?: string } = {},
): Promise<string> {
  const keyHash = sha256Hex(fixtureToken());
  const keyName = `rls-key-${randomUUID()}`;
  const createdBy = options.createdBy ?? ownerId;
  // 0019: agent_keys.agent_identity_id is NOT NULL. The identity may belong
  // to a member (createdBy), and the owner session cannot set another user's
  // owner_user_id, so it is written through the BYPASSRLS fixture role.
  const identityId = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.agent_identities (owner_user_id, name)
       values ($1, $2) returning id`,
      [createdBy, keyName],
    );
    return result.rows[0]!.id;
  });
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    (client) =>
      client.query<{ id: string }>(
        `insert into public.agent_keys
           (name, key_hash, scopes, created_by, agent_identity_id)
         values ($1, $2, $3, $4, $5) returning id`,
        [keyName, keyHash, scopes, createdBy, identityId],
      ),
  );
  const id = result.rows[0]!.id;
  agentIds.push(id);
  return id;
}

type ItemOptions = {
  status?: "draft" | "published" | "archived";
  interactive?: boolean;
  createdBy?: string | null;
  createdByAgent?: string | null;
  tombstonedAt?: Date | null;
  title?: string;
};

type ItemFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
};

async function createItem(options: ItemOptions = {}): Promise<ItemFixture> {
  const slug = `rls-${randomUUID()}`;
  const files = [
    {
      path: "index.html",
      blob_key: `items/${slug}/c1/index.html`,
      sha256: "a".repeat(64),
      bytes: 11,
      contentType: "text/html",
      change: "add",
    },
    {
      path: "assets/app.js",
      blob_key: `items/${slug}/c1/assets/app.js`,
      sha256: "b".repeat(64),
      bytes: 22,
      contentType: "text/javascript",
      change: "add",
    },
  ];
  const fixture = await migrateAsIngest(async (client) => {
    const item = await client.query<{ id: string }>(
      `insert into public.items
         (slug, title, type, status, interactive, created_by, created_by_agent, tombstoned_at)
       values ($1, $2, 'report', $3, $4, $5, $6, $7)
       returning id`,
      [
        slug,
        options.title ?? "RLS Item",
        options.status ?? "draft",
        options.interactive ?? false,
        options.createdBy ?? null,
        options.createdByAgent ?? null,
        options.tombstonedAt ?? null,
      ],
    );
    const itemId = item.rows[0]!.id;
    const changeset = await client.query<{ id: string }>(
      `insert into public.changesets
         (item_id, agent_key_id, actor_id, files, git_status)
       values ($1, $2, $3, $4::jsonb, 'committed')
       returning id`,
      [
        itemId,
        options.createdByAgent ?? null,
        options.createdBy ?? null,
        JSON.stringify(files),
      ],
    );
    const changesetId = changeset.rows[0]!.id;
    await client.query(
      "update public.items set current_changeset_id = $2 where id = $1",
      [itemId, changesetId],
    );
    return { itemId, changesetId, slug };
  });
  itemIds.push(fixture.itemId);
  return fixture;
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

beforeAll(async () => {
  ownerId = await ensureOwner();
  await ensureGate();
});

afterAll(async () => {
  // notes/read_state are owned by the member; clear them through the member's
  // own policy before the item rows (which also cascade) are removed.
  for (const memberId of memberIds) {
    await withRequestRole(
      appPool,
      { role: "authenticated", userId: memberId },
      async (client) => {
        await client.query("delete from public.notes where user_id = $1", [memberId]);
        await client.query("delete from public.read_state where user_id = $1", [
          memberId,
        ]);
      },
    );
  }
  await migrateAsIngest(async (client) => {
    if (itemIds.length > 0) {
      await client.query(
        `delete from public.access_log
          where item_id = any($1::uuid[])
             or share_id in (
                  select id from public.share_links where item_id = any($1::uuid[])
                )`,
        [itemIds],
      );
      await client.query(
        "delete from public.items where id = any($1::uuid[])",
        [itemIds],
      );
    }
    if (auditActions.length > 0) {
      await client.query(
        "delete from public.access_log where action = any($1::text[])",
        [auditActions],
      );
    }
    if (agentIds.length > 0) {
      // inbox_events.request_id has no FK; clear children before the keys.
      await client.query(
        "delete from public.inbox_events where agent_key_id = any($1::uuid[])",
        [agentIds],
      );
      await client.query(
        "delete from public.agent_requests where agent_key_id = any($1::uuid[])",
        [agentIds],
      );
    }
  });
  if (ownerId && agentIds.length > 0) {
    await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      (client) =>
        client.query(
          "delete from public.agent_keys where id = any($1::uuid[])",
          [agentIds],
        ),
    );
  }
  if (memberIds.length > 0) {
    await authPool.query(
      "delete from public.users where id = any($1::uuid[])",
      [memberIds],
    );
  }
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
});

describe("anonymous privileges", () => {
  it("cannot execute app_log_access or app_cleanup_expired, while authenticated can", async () => {
    const anon = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ log: boolean; cleanup: boolean }>(
        `select has_function_privilege(
                  current_user,
                  'public.app_log_access(uuid,text,text,jsonb)',
                  'execute') as log,
                has_function_privilege(
                  current_user,
                  'public.app_cleanup_expired()',
                  'execute') as cleanup`,
      );
      return result.rows[0]!;
    });
    expect(anon).toEqual({ log: false, cleanup: false });

    await expect(
      withRequestRole(appPool, { role: "anon" }, (client) =>
        client.query("select public.app_log_access(null, 'rls-denied', 'app', '{}'::jsonb)"),
      ),
    ).rejects.toThrow(/permission denied for function app_log_access/);
    await expect(
      withRequestRole(appPool, { role: "anon" }, (client) =>
        client.query("select * from public.app_cleanup_expired()"),
      ),
    ).rejects.toThrow(/permission denied for function app_cleanup_expired/);

    const member = await createMember();
    const action = `rls-audit-${randomUUID()}`;
    auditActions.push(action);
    const logged = await withRequestRole(
      appPool,
      { role: "authenticated", userId: member.id },
      async (client) => {
        const result = await client.query<{ id: string }>(
          "select public.app_log_access(null, $1, 'app', '{}'::jsonb) as id",
          [action],
        );
        return result.rows[0]!.id;
      },
    );
    expect(logged).toMatch(/^[0-9]+$/);

    const stored = await migrateAsIngest((client) =>
      client.query<{ id: string; actor_id: string; via: string }>(
        "select id::text, actor_id, via from public.access_log where action = $1",
        [action],
      ),
    );
    expect(stored.rows).toEqual([
      { id: logged, actor_id: member.id, via: "app" },
    ]);

    const authenticated = await withRequestRole(
      appPool,
      { role: "authenticated", userId: member.id },
      async (client) => {
        const result = await client.query<{ cleanup: boolean }>(
          `select has_function_privilege(
                    current_user,
                    'public.app_cleanup_expired()',
                    'execute') as cleanup`,
        );
        return result.rows[0]!.cleanup;
      },
    );
    expect(authenticated).toBe(true);
  });
});

describe("agent grants", () => {
  it("confer read access to a draft but never share authority", async () => {
    const k1 = await createAgent(["content", "assets", "share"]);
    const k2 = await createAgent(["content", "assets", "share"]);
    const itemA = await createItem({ status: "draft", createdByAgent: k1 });
    const itemB = await createItem({ status: "draft", createdByAgent: k2 });
    const itemC = await createItem({ status: "draft", createdByAgent: k1 });

    await migrateAsIngest((client) =>
      client.query(
        `insert into public.agent_key_grants (agent_key_id, item_id, created_by)
         values ($1, $2, $3)`,
        [k2, itemA.itemId, ownerId],
      ),
    );

    const granted = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: k2 },
      async (client) => {
        const predicate = await client.query<{ can_read: boolean; can_share: boolean }>(
          `select public.app_can_read_item($1) as can_read,
                  public.app_agent_can_share_item($1) as can_share`,
          [itemA.itemId],
        );
        const visible = await client.query<{ count: string }>(
          "select count(*)::text as count from public.items where id = $1",
          [itemA.itemId],
        );
        return { ...predicate.rows[0]!, visible: visible.rows[0]!.count };
      },
    );
    expect(granted).toEqual({ can_read: true, can_share: false, visible: "1" });

    const ungranted = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: k2 },
      async (client) => {
        const predicate = await client.query<{ can_read: boolean }>(
          "select public.app_can_read_item($1) as can_read",
          [itemC.itemId],
        );
        const visible = await client.query<{ count: string }>(
          "select count(*)::text as count from public.items where id = $1",
          [itemC.itemId],
        );
        return { can_read: predicate.rows[0]!.can_read, visible: visible.rows[0]!.count };
      },
    );
    expect(ungranted).toEqual({ can_read: false, visible: "0" });

    const libraryReader = await createAgent(["read", "library"]);
    const plainReader = await createAgent(["read"]);
    const publishedOther = await createItem({ status: "published", createdByAgent: k1 });
    const draftOther = await createItem({ status: "draft", createdByAgent: k1 });
    const libraryResult = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: libraryReader },
      async (client) => {
        const predicate = await client.query<{ published: boolean; draft: boolean }>(
          `select public.app_can_read_item($1) as published,
                  public.app_can_read_item($2) as draft`,
          [publishedOther.itemId, draftOther.itemId],
        );
        const visible = await client.query<{ count: string }>(
          "select count(*)::text as count from public.items where id = any($1::uuid[])",
          [[publishedOther.itemId, draftOther.itemId]],
        );
        return { ...predicate.rows[0]!, visible: visible.rows[0]!.count };
      },
    );
    expect(libraryResult).toEqual({ published: true, draft: false, visible: "1" });
    const plainResult = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: plainReader },
      (client) =>
        client.query<{ can_read: boolean }>(
          "select public.app_can_read_item($1) as can_read",
          [publishedOther.itemId],
        ),
    );
    expect(plainResult.rows[0]!.can_read).toBe(false);

    const shareTokenHash = sha256Hex(fixtureToken());
    await expect(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: k2 }, (client) =>
        client.query(
          `insert into public.share_links (item_id, token_hash, created_by_agent)
           values ($1, $2, $3)`,
          [itemA.itemId, shareTokenHash, k2],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const notStored = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.share_links where token_hash = $1",
        [shareTokenHash],
      ),
    );
    expect(notStored.rows[0]!.count).toBe("0");

    // The key may share the item it created.
    const ownTokenHash = sha256Hex(fixtureToken());
    await withRequestRole(appPool, { role: "authenticated", agentKeyId: k2 }, (client) =>
      client.query(
        `insert into public.share_links (item_id, token_hash, created_by_agent)
         values ($1, $2, $3)`,
        [itemB.itemId, ownTokenHash, k2],
      ),
    );
    const ownShare = await migrateAsIngest((client) =>
      client.query<{ item_id: string }>(
        "select item_id from public.share_links where token_hash = $1",
        [ownTokenHash],
      ),
    );
    expect(ownShare.rows).toEqual([{ item_id: itemB.itemId }]);
  });
});

describe("agent content-token surface", () => {
  it("cannot insert content_tokens directly but can mint through the definer", async () => {
    const key = await createAgent(["content", "assets"]);
    const item = await createItem({ status: "draft", createdByAgent: key });
    const tokenHash = sha256Hex(fixtureToken());

    const denied = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query(
          `insert into public.content_tokens
             (token_hash, item_id, changeset_id, share_id, mode, expires_at,
              created_by, created_by_agent)
           values ($1, $2, $3, null, 'static', now() + interval '24 hours', null, $4)`,
          [tokenHash, item.itemId, item.changesetId, key],
        ),
      ),
    );
    expect(denied.code).toBe("42501");
    expect(denied.message).toMatch(/permission denied for table content_tokens/);

    const direct = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.content_tokens where token_hash = $1",
        [tokenHash],
      ),
    );
    expect(direct.rows[0]!.count).toBe("0");

    const token = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: key },
      async (client) => {
        const result = await client.query<{ token: string | null }>(
          "select public.app_mint_content_token($1, 'static', null) as token",
          [item.itemId],
        );
        return result.rows[0]!.token;
      },
    );
    expect(token).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    const minted = await migrateAsIngest((client) =>
      client.query<{
        item_id: string;
        changeset_id: string;
        share_id: string | null;
        mode: string;
        created_by_agent: string;
      }>(
        `select item_id, changeset_id, share_id, mode, created_by_agent
           from public.content_tokens where token_hash = $1`,
        [sha256Hex(token!)],
      ),
    );
    expect(minted.rows).toEqual([
      {
        item_id: item.itemId,
        changeset_id: item.changesetId,
        share_id: null,
        mode: "static",
        created_by_agent: key,
      },
    ]);
  });
});

describe("agent share immutability", () => {
  it("cannot un-revoke its own share, while the owner can revoke one", async () => {
    const key = await createAgent(["share", "content"]);
    const item = await createItem({ status: "published", createdByAgent: key });

    const deadHash = sha256Hex(fixtureToken());
    const dead = await migrateAsIngest(async (client) => {
      const result = await client.query<{ id: string }>(
        `insert into public.share_links
           (item_id, token_hash, created_by_agent, revoked_at)
         values ($1, $2, $3, now()) returning id`,
        [item.itemId, deadHash, key],
      );
      return result.rows[0]!.id;
    });

    const denial = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.share_links set revoked_at = null where id = $1", [
          dead,
        ]),
      ),
    );
    expect(denial.code).toBe("42501");
    expect(denial.message).toMatch(/share links are immutable/);

    const stillDead = await migrateAsIngest((client) =>
      client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.share_links where id = $1",
        [dead],
      ),
    );
    expect(stillDead.rows[0]!.revoked_at).not.toBeNull();

    const liveHash = sha256Hex(fixtureToken());
    const live = await migrateAsIngest(async (client) => {
      const result = await client.query<{ id: string }>(
        `insert into public.share_links (item_id, token_hash, created_by_agent)
         values ($1, $2, $3) returning id`,
        [item.itemId, liveHash, key],
      );
      const id = result.rows[0]!.id;
      await client.query(
        `insert into public.content_tokens
           (token_hash, item_id, changeset_id, share_id, mode, expires_at,
            created_by_agent)
         values ($1, $2, $3, $4, 'static', now() + interval '10 minutes', $5)`,
        [sha256Hex(fixtureToken()), item.itemId, item.changesetId, id, key],
      );
      return id;
    });

    const revoked = await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      async (client) => {
        const result = await client.query<{ count: number }>(
          "select public.app_revoke_share($1) as count",
          [live],
        );
        return result.rows[0]!.count;
      },
    );
    expect(revoked).toBe(1);

    const cascade = await migrateAsIngest(async (client) => {
      const share = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.share_links where id = $1",
        [live],
      );
      const tokens = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.content_tokens where share_id = $1",
        [live],
      );
      return { share: share.rows[0]!.revoked_at, tokens: tokens.rows };
    });
    expect(cascade.share).not.toBeNull();
    expect(cascade.tokens).toHaveLength(1);
    expect(cascade.tokens[0]!.revoked_at).not.toBeNull();
  });
});

describe("agent item pins", () => {
  it("cannot clear a tombstone or reassign created_by, but may edit content fields", async () => {
    const key = await createAgent(["content"]);
    const item = await createItem({
      status: "draft",
      createdByAgent: key,
      tombstonedAt: new Date(),
    });

    const tombstone = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.items set tombstoned_at = null where id = $1", [
          item.itemId,
        ]),
      ),
    );
    expect(tombstone.code).toBe("42501");
    expect(tombstone.message).toMatch(/tombstoned_at/);

    const ownership = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.items set created_by = $2 where id = $1", [
          item.itemId,
          ownerId,
        ]),
      ),
    );
    expect(ownership.code).toBe("42501");
    expect(ownership.message).toMatch(/ownership/);

    const pinned = await migrateAsIngest((client) =>
      client.query<{ tombstoned_at: Date | null; created_by: string | null }>(
        "select tombstoned_at, created_by from public.items where id = $1",
        [item.itemId],
      ),
    );
    expect(pinned.rows[0]!.tombstoned_at).not.toBeNull();
    expect(pinned.rows[0]!.created_by).toBeNull();

    await withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
      client.query("update public.items set title = 'Agent edited title' where id = $1", [
        item.itemId,
      ]),
    );
    const edited = await migrateAsIngest((client) =>
      client.query<{ title: string }>("select title from public.items where id = $1", [
        item.itemId,
      ]),
    );
    expect(edited.rows[0]!.title).toBe("Agent edited title");

    // The owner is outside the agent pins and may clear the tombstone.
    await withRequestRole(appPool, { role: "authenticated", userId: ownerId }, (client) =>
      client.query("update public.items set tombstoned_at = null where id = $1", [
        item.itemId,
      ]),
    );
    const cleared = await migrateAsIngest((client) =>
      client.query<{ tombstoned_at: Date | null }>(
        "select tombstoned_at from public.items where id = $1",
        [item.itemId],
      ),
    );
    expect(cleared.rows[0]!.tombstoned_at).toBeNull();
  });

  it("cannot rewrite changeset files but may edit its message", async () => {
    const key = await createAgent(["content"]);
    const item = await createItem({ status: "draft", createdByAgent: key });

    const denial = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.changesets set files = '[]'::jsonb where id = $1", [
          item.changesetId,
        ]),
      ),
    );
    expect(denial.code).toBe("42501");
    expect(denial.message).toMatch(/changeset manifests are immutable/);

    const files = await migrateAsIngest((client) =>
      client.query<{ files: unknown[] }>(
        "select files from public.changesets where id = $1",
        [item.changesetId],
      ),
    );
    expect(files.rows[0]!.files).toHaveLength(2);

    await withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
      client.query("update public.changesets set message = 'agent edit' where id = $1", [
        item.changesetId,
      ]),
    );
    const message = await migrateAsIngest((client) =>
      client.query<{ message: string }>(
        "select message from public.changesets where id = $1",
        [item.changesetId],
      ),
    );
    expect(message.rows[0]!.message).toBe("agent edit");
  });
});

describe("member request and inbox inserts", () => {
  it("are constrained to the member's own request and matching key", async () => {
    const m1 = await createMember();
    const m2 = await createMember();
    const k1 = await createAgent(["inbox"], { createdBy: m1.id });
    const k2 = await createAgent(["inbox"], { createdBy: m2.id });

    const requestId = await withRequestRole(
      appPool,
      { role: "authenticated", userId: m1.id },
      async (client) => {
        const result = await client.query<{ id: string }>(
          `insert into public.agent_requests (agent_key_id, prompt, created_by)
           values ($1, 'summarise this', $2) returning id`,
          [k1, m1.id],
        );
        return result.rows[0]!.id;
      },
    );

    const forgedOwner = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
        client.query(
          `insert into public.agent_requests (agent_key_id, prompt, created_by)
           values ($1, 'forged', $2)`,
          [k1, m2.id],
        ),
      ),
    );
    expect(forgedOwner.code).toBe("42501");

    const foreignKey = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
        client.query(
          `insert into public.agent_requests (agent_key_id, prompt, created_by)
           values ($1, 'foreign key', $2)`,
          [k2, m1.id],
        ),
      ),
    );
    expect(foreignKey.code).toBe("42501");

    await withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
      client.query(
        `insert into public.inbox_events (agent_key_id, kind, request_id)
         values ($1, 'request', $2)`,
        [k1, requestId],
      ),
    );

    const foreignRequest = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
        client.query(
          `insert into public.inbox_events (agent_key_id, kind, request_id)
           values ($1, 'request', $2)`,
          [k1, randomUUID()],
        ),
      ),
    );
    expect(foreignRequest.code).toBe("42501");

    const mismatchedKey = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
        client.query(
          `insert into public.inbox_events (agent_key_id, kind, request_id)
           values ($1, 'request', $2)`,
          [k2, requestId],
        ),
      ),
    );
    expect(mismatchedKey.code).toBe("42501");

    const wrongKind = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: m1.id }, (client) =>
        client.query(
          `insert into public.inbox_events (agent_key_id, kind, request_id)
           values ($1, 'notice', $2)`,
          [k1, requestId],
        ),
      ),
    );
    expect(wrongKind.code).toBe("42501");

    const counts = await migrateAsIngest(async (client) => {
      const requests = await client.query<{ count: string }>(
        "select count(*)::text as count from public.agent_requests where created_by = $1",
        [m1.id],
      );
      const events = await client.query<{ count: string }>(
        "select count(*)::text as count from public.inbox_events where request_id = $1",
        [requestId],
      );
      return {
        requests: requests.rows[0]!.count,
        events: events.rows[0]!.count,
      };
    });
    expect(counts).toEqual({ requests: "1", events: "1" });
  });
});

describe("item UUID oracle", () => {
  it("notes and read_state reject unreadable and absent item ids identically", async () => {
    const member = await createMember();
    const readable = await createItem({ status: "published", createdBy: ownerId });
    const unreadable = await createItem({ status: "draft", createdBy: ownerId });
    const absent = randomUUID();

    await withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
      client.query(
        "insert into public.notes (user_id, item_id, body) values ($1, $2, 'readable')",
        [member.id, readable.itemId],
      ),
    );

    const noteOnDraft = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
        client.query(
          "insert into public.notes (user_id, item_id, body) values ($1, $2, 'draft')",
          [member.id, unreadable.itemId],
        ),
      ),
    );
    const noteOnAbsent = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
        client.query(
          "insert into public.notes (user_id, item_id, body) values ($1, $2, 'absent')",
          [member.id, absent],
        ),
      ),
    );
    expect(noteOnDraft.code).toBe("42501");
    expect(noteOnAbsent.code).toBe(noteOnDraft.code);
    expect(noteOnAbsent.message).toBe(noteOnDraft.message);
    expect(noteOnDraft.message).not.toContain(unreadable.itemId);
    expect(noteOnAbsent.message).not.toContain(absent);

    await withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
      client.query(
        "insert into public.read_state (user_id, item_id, progress) values ($1, $2, 0.5)",
        [member.id, readable.itemId],
      ),
    );

    const readOnDraft = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
        client.query(
          "insert into public.read_state (user_id, item_id, progress) values ($1, $2, 0.5)",
          [member.id, unreadable.itemId],
        ),
      ),
    );
    const readOnAbsent = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
        client.query(
          "insert into public.read_state (user_id, item_id, progress) values ($1, $2, 0.5)",
          [member.id, absent],
        ),
      ),
    );
    expect(readOnDraft.code).toBe("42501");
    expect(readOnAbsent.code).toBe(readOnDraft.code);
    expect(readOnAbsent.message).toBe(readOnDraft.message);

    const counts = await withRequestRole(
      appPool,
      { role: "authenticated", userId: member.id },
      async (client) => {
        const notes = await client.query<{ count: string }>(
          "select count(*)::text as count from public.notes where user_id = $1",
          [member.id],
        );
        const readState = await client.query<{ count: string }>(
          "select count(*)::text as count from public.read_state where user_id = $1",
          [member.id],
        );
        return { notes: notes.rows[0]!.count, readState: readState.rows[0]!.count };
      },
    );
    expect(counts).toEqual({ notes: "1", readState: "1" });
  });
});

describe("owner draft deletion", () => {
  it("removes only selected drafts, cascades changesets, and returns blob keys", async () => {
    const draft = await createItem({ status: "draft", title: "Delete me" });
    const draftToKeep = await createItem({ status: "draft", title: "Keep me" });
    const published = await createItem({ status: "published", title: "Published item" });
    auditActions.push("briefing.delete");

    const result = await deleteDrafts(ownerId, [
      draft.slug,
      published.slug,
      "missing-draft",
    ]);

    expect(result.deleted.map((entry) => entry.slug)).toEqual([draft.slug]);
    expect(result.skipped).toEqual([published.slug, "missing-draft"]);
    expect(result.blobKeys).toContain(`items/${draft.slug}/c1/index.html`);
    expect(result.blobKeys).toContain(`items/${draft.slug}/c1/assets/app.js`);

    const remaining = await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      async (client) => {
        const items = await client.query<{ slug: string }>(
          "select slug from public.items where slug = any($1::text[]) order by slug",
          [[draft.slug, draftToKeep.slug, published.slug]],
        );
        return items.rows.map((row) => row.slug);
      },
    );
    expect(remaining).toEqual([draftToKeep.slug, published.slug].sort());

    const changesets = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.changesets where item_id = $1",
        [draft.itemId],
      ),
    );
    expect(changesets.rows[0]!.count).toBe("0");
  });
});

describe("auth_runtime owner promotion", () => {
  it("cannot promote an owner or insert one outside app_complete_setup", async () => {
    const member = await createMember();

    const denyUpdate = await rejection(
      authPool.query("update public.users set is_owner = true where id = $1", [
        member.id,
      ]),
    );
    expect(denyUpdate.code).toBe("42501");
    expect(denyUpdate.message).toMatch(/permission denied/);

    const denySetup = await rejection(
      authPool.query("select public.app_complete_setup($1)", [member.id]),
    );
    expect(denySetup.code).toBe("42501");
    expect(denySetup.message).toMatch(/setup is already complete/);

    const forgedEmail = fixtureEmail("forged-owner");
    const denyInsert = await rejection(
      authPool.query(
        `insert into public.users (email, name, is_owner)
         values ($1, 'Forged Owner', true)`,
        [forgedEmail],
      ),
    );
    expect(denyInsert.code).toBe("42501");

    const state = await authPool.query<{
      is_owner: boolean;
      forged: string;
    }>(
      `select (select is_owner from public.users where id = $1) as is_owner,
              (select count(*)::text from public.users where email = $2) as forged`,
      [member.id, forgedEmail],
    );
    expect(state.rows[0]).toEqual({ is_owner: false, forged: "0" });
  });
});

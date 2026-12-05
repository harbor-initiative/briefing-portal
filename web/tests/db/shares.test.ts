/**
 * 0002/0004 share contract: key revocation cascades, published-only metadata,
 * single-use spend, proof-of-possession refresh, inert share state, own-item
 * agent shares, and gate-close revocation.
 *
 * Fixtures are committed as the BYPASSRLS worker role so the anonymous
 * request role can be exercised against them; every fixture is removed in
 * afterAll. The instance owner and the open agent gate are shared scratch
 * setup created idempotently by `ensureOwner`. Gate transitions run in a
 * rolled-back transaction so the committed gate stays open for other files.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  withRequestRole,
  withRollback,
  withTransaction,
} from "../harness/db";
import { fixtureToken } from "../harness/fixtures";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "db-harness-owner@example.test";

let ownerId = "";

const memberIds: string[] = [];
const agentIds: string[] = [];
const itemIds: string[] = [];

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

async function migrateAsIngest<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(migratePool, async (client) => {
    await client.query("set local role ingest_runtime");
    return work(client);
  });
}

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
  await migrateAsIngest(async (client) => {
    await client.query(
      `insert into public.instance_settings (key, value)
       values ('agent_keys_enabled', 'true'::jsonb)
       on conflict (key) do nothing`,
    );
  });
}

async function createAgent(scopes: string[]): Promise<string> {
  const keyName = `shares-key-${randomUUID()}`;
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    async (client) => {
      // 0019: agent_keys.agent_identity_id is NOT NULL; the owner creates the
      // identity inline, the same way the key form does.
      const identity = await client.query<{ id: string }>(
        `insert into public.agent_identities (owner_user_id, name)
         values ($1, $2) returning id`,
        [ownerId, keyName],
      );
      return client.query<{ id: string }>(
        `insert into public.agent_keys
           (name, key_hash, scopes, created_by, agent_identity_id)
         values ($1, $2, $3, $4, $5) returning id`,
        [keyName, sha256Hex(fixtureToken()), scopes, ownerId, identity.rows[0]!.id],
      );
    },
  );
  const id = result.rows[0]!.id;
  agentIds.push(id);
  return id;
}

type ItemOptions = {
  status?: "draft" | "published";
  interactive?: boolean;
  createdByAgent?: string | null;
  createdBy?: string | null;
  title?: string;
};

type Files = Array<Record<string, unknown>>;

type ItemFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
};

async function createItem(options: ItemOptions = {}): Promise<ItemFixture> {
  const slug = `share-${randomUUID()}`;
  const files: Files = [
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
         (slug, title, type, status, interactive, created_by, created_by_agent)
       values ($1, $2, 'report', $3, $4, $5, $6)
       returning id`,
      [
        slug,
        options.title ?? "Share Item",
        options.status ?? "published",
        options.interactive ?? false,
        options.createdBy ?? null,
        options.createdByAgent ?? null,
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

type ShareOptions = {
  singleUse?: boolean;
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  usedAt?: Date | null;
  openedAt?: Date | null;
  createdByAgent?: string | null;
  createdBy?: string | null;
};

type ShareFixture = { id: string; token: string; tokenHash: string };

async function createShare(
  itemId: string,
  options: ShareOptions = {},
): Promise<ShareFixture> {
  const token = fixtureToken();
  const tokenHash = sha256Hex(token);
  const id = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.share_links
         (item_id, token_hash, single_use, expires_at, revoked_at, used_at,
          opened_at, created_by_agent, created_by)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id`,
      [
        itemId,
        tokenHash,
        options.singleUse ?? false,
        options.expiresAt ?? null,
        options.revokedAt ?? null,
        options.usedAt ?? null,
        options.openedAt ?? null,
        options.createdByAgent ?? null,
        options.createdBy ?? null,
      ],
    );
    return result.rows[0]!.id;
  });
  return { id, token, tokenHash };
}

async function createLinkedToken(
  item: ItemFixture,
  shareId: string,
  createdByAgent?: string,
): Promise<{ token: string; tokenHash: string }> {
  const token = fixtureToken();
  const tokenHash = sha256Hex(token);
  await migrateAsIngest((client) =>
    client.query(
      `insert into public.content_tokens
         (token_hash, item_id, changeset_id, share_id, mode, expires_at,
          created_by_agent)
       values ($1, $2, $3, $4, 'static', now() + interval '10 minutes', $5)`,
      [tokenHash, item.itemId, item.changesetId, shareId, createdByAgent ?? null],
    ),
  );
  return { token, tokenHash };
}

type ShareState = {
  revoked_at: Date | null;
  used_at: Date | null;
  opened_at: Date | null;
  access_count: number;
  last_access_at: Date | null;
};

async function readShare(id: string): Promise<ShareState> {
  const result = await migrateAsIngest((client) =>
    client.query<ShareState>(
      `select revoked_at, used_at, opened_at, access_count, last_access_at
         from public.share_links where id = $1`,
      [id],
    ),
  );
  return result.rows[0]!;
}

/** Run as the owner in a transaction that is always rolled back. */
async function inRolledBackOwner<T>(
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRollback(appPool, async (client) => {
    await client.query("select set_config('app.user_id', $1, true)", [ownerId]);
    await client.query("select set_config('app.agent_key_id', '', true)");
    await client.query("set local role authenticated");
    return work(client);
  });
}

beforeAll(async () => {
  ownerId = await ensureOwner();
  await ensureGate();
});

afterAll(async () => {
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

describe("key revocation", () => {
  it("revokes the key's shares and content tokens, and every share entry point refuses", async () => {
    const key = await createAgent(["share", "content"]);
    const item = await createItem({
      status: "published",
      createdByAgent: key,
      title: "Revoked key item",
    });
    const share = await createShare(item.itemId, { createdByAgent: key });

    const opened = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ token: string }>(
        "select * from public.app_open_share($1)",
        [share.tokenHash],
      );
      return result.rows;
    });
    expect(opened).toHaveLength(1);
    const minted = opened[0]!.token;
    const mintedHash = sha256Hex(minted);

    const before = await migrateAsIngest(async (client) => {
      const token = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.content_tokens where token_hash = $1",
        [mintedHash],
      );
      return token.rows[0]!.revoked_at;
    });
    expect(before).toBeNull();

    await withRequestRole(appPool, { role: "authenticated", userId: ownerId }, (client) =>
      client.query("update public.agent_keys set revoked_at = now() where id = $1", [
        key,
      ]),
    );

    const after = await migrateAsIngest(async (client) => {
      const link = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.share_links where id = $1",
        [share.id],
      );
      const token = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.content_tokens where token_hash = $1",
        [mintedHash],
      );
      return { share: link.rows[0]!.revoked_at, token: token.rows[0]!.revoked_at };
    });
    expect(after.share).not.toBeNull();
    expect(after.token).not.toBeNull();

    const denied = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const target = await client.query(
        "select * from public.app_share_target($1)",
        [share.tokenHash],
      );
      const files = await client.query<{ files: Files | null }>(
        "select public.app_share_files($1) as files",
        [share.tokenHash],
      );
      const reopen = await client.query(
        "select * from public.app_open_share($1)",
        [share.tokenHash],
      );
      const refresh = await client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2) as token",
        [share.tokenHash, mintedHash],
      );
      const resolved = await client.query(
        "select * from public.app_resolve_content_token($1, 'index.html')",
        [mintedHash],
      );
      return {
        target: target.rows.length,
        files: files.rows[0]!.files,
        reopen: reopen.rows.length,
        refresh: refresh.rows[0]!.token,
        resolved: resolved.rows.length,
      };
    });
    expect(denied).toEqual({
      target: 0,
      files: null,
      reopen: 0,
      refresh: null,
      resolved: 0,
    });
  });
});

describe("share target visibility", () => {
  it("returns metadata and files only for a published item", async () => {
    const item = await createItem({
      status: "draft",
      createdBy: ownerId,
      title: "Draft never leaked",
    });
    const share = await createShare(item.itemId, { createdBy: ownerId });

    const draft = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const target = await client.query(
        "select * from public.app_share_target($1)",
        [share.tokenHash],
      );
      const files = await client.query<{ files: Files | null }>(
        "select public.app_share_files($1) as files",
        [share.tokenHash],
      );
      const opened = await client.query(
        "select * from public.app_open_share($1)",
        [share.tokenHash],
      );
      return {
        target: target.rows.length,
        files: files.rows[0]!.files,
        opened: opened.rows.length,
      };
    });
    expect(draft).toEqual({ target: 0, files: null, opened: 0 });

    await migrateAsIngest((client) =>
      client.query(
        "update public.items set status = 'published', published_at = now() where id = $1",
        [item.itemId],
      ),
    );

    const published = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const target = await client.query<{
        slug: string;
        title: string;
        status: string;
        item_id: string;
      }>("select * from public.app_share_target($1)", [share.tokenHash]);
      const files = await client.query<{ files: Files | null }>(
        "select public.app_share_files($1) as files",
        [share.tokenHash],
      );
      return { target: target.rows, files: files.rows[0]!.files };
    });
    expect(published.target).toHaveLength(1);
    expect(published.target[0]).toMatchObject({
      share_id: share.id,
      item_id: item.itemId,
      slug: item.slug,
      title: "Draft never leaked",
      status: "published",
    });
    expect(published.files).toHaveLength(2);
    expect(published.files?.[0]).toMatchObject({ path: "index.html" });
  });
});

describe("single-use spend", () => {
  it("spends once on open, refuses a second open, and refresh mints without spending", async () => {
    const item = await createItem({ status: "published" });
    const share = await createShare(item.itemId, { singleUse: true });

    const first = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ token: string; expires_at: Date }>(
        "select * from public.app_open_share($1, 'static')",
        [share.tokenHash],
      );
      return result.rows;
    });
    expect(first).toHaveLength(1);
    expect(first[0]!.token).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    const tokenHash = sha256Hex(first[0]!.token);

    const opened = await readShare(share.id);
    expect(opened.used_at).not.toBeNull();
    expect(opened.opened_at).not.toBeNull();
    expect(opened.access_count).toBe(1);

    const resolved = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query<{ storage_key: string; item_id: string; changeset_id: string }>(
        "select * from public.app_resolve_content_token($1, 'index.html')",
        [tokenHash],
      ),
    );
    expect(resolved.rows).toHaveLength(1);
    expect(resolved.rows[0]!.storage_key).toBe(
      `items/${item.slug}/c1/index.html`,
    );
    expect(resolved.rows[0]!.item_id).toBe(item.itemId);

    const second = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query("select * from public.app_open_share($1, 'static')", [
        share.tokenHash,
      ]),
    );
    expect(second.rows).toHaveLength(0);

    const afterSecond = await readShare(share.id);
    expect(afterSecond.used_at?.getTime()).toBe(opened.used_at?.getTime());
    expect(afterSecond.opened_at?.getTime()).toBe(opened.opened_at?.getTime());
    expect(afterSecond.access_count).toBe(1);

    // A forged content hash is not proof: no token is minted and nothing moves.
    const forgedHash = sha256Hex(fixtureToken());
    const forged = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2) as token",
        [share.tokenHash, forgedHash],
      ),
    );
    expect(forged.rows[0]!.token).toBeNull();

    const tokensAfterForged = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.content_tokens where share_id = $1",
        [share.id],
      ),
    );
    expect(tokensAfterForged.rows[0]!.count).toBe("1");

    // The real content-token hash is the proof of the prior open.
    const refreshed = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2) as token",
        [share.tokenHash, tokenHash],
      );
      return result.rows[0]!.token;
    });
    expect(refreshed).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(sha256Hex(refreshed!)).not.toBe(tokenHash);

    // The proof fixes the mode; p_mode may only confirm it.
    const elevated = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2, 'interactive') as token",
        [share.tokenHash, tokenHash],
      ),
    );
    expect(elevated.rows[0]!.token).toBeNull();

    const tokensAfterRefresh = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.content_tokens where share_id = $1",
        [share.id],
      ),
    );
    expect(tokensAfterRefresh.rows[0]!.count).toBe("2");

    // The proof-less entry point is retired for request roles.
    const retired = await withRequestRole(
      appPool,
      { role: "anon" },
      async (client) => {
        const result = await client.query<{ can_refresh: boolean }>(
          `select has_function_privilege(
                    current_user,
                    'public.app_refresh_content_token(text,text)',
                    'execute') as can_refresh`,
        );
        return result.rows[0]!.can_refresh;
      },
    );
    expect(retired).toBe(false);

    const afterRefresh = await readShare(share.id);
    expect(afterRefresh.used_at?.getTime()).toBe(opened.used_at?.getTime());
    expect(afterRefresh.opened_at?.getTime()).toBe(opened.opened_at?.getTime());
    expect(afterRefresh.access_count).toBe(1);

    // A multi-use link is never "spent" and every open mints and counts.
    const multi = await createShare(item.itemId, { singleUse: false });
    const multiOpens = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const one = await client.query("select * from public.app_open_share($1)", [
        multi.tokenHash,
      ]);
      const two = await client.query("select * from public.app_open_share($1)", [
        multi.tokenHash,
      ]);
      return one.rows.length + two.rows.length;
    });
    expect(multiOpens).toBe(2);
    expect((await readShare(multi.id)).used_at).toBeNull();
    expect((await readShare(multi.id)).access_count).toBe(2);
  });

  it("requires a prior open even when a genuine content-token proof exists", async () => {
    const item = await createItem({ status: "published" });
    const share = await createShare(item.itemId, { singleUse: true });
    // A proof row can exist without an open only if it was written directly;
    // the share must still have been opened before refresh may mint.
    const proof = await createLinkedToken(item, share.id);

    const refreshed = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2) as token",
        [share.tokenHash, proof.tokenHash],
      );
      return result.rows[0]!.token;
    });
    expect(refreshed).toBeNull();

    const forged = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ token: string | null }>(
        "select public.app_refresh_share_token($1, $2) as token",
        [share.tokenHash, sha256Hex(fixtureToken())],
      );
      return result.rows[0]!.token;
    });
    expect(forged).toBeNull();

    const state = await readShare(share.id);
    expect(state.used_at).toBeNull();
    expect(state.opened_at).toBeNull();
    expect(state.access_count).toBe(0);
  });
});

describe("revoked and expired shares", () => {
  it("fail uniformly across metadata, open, refresh and token resolution", async () => {
    const item = await createItem({ status: "published" });
    const revoked = await createShare(item.itemId, { revokedAt: new Date() });
    const expired = await createShare(item.itemId, {
      expiresAt: new Date(Date.now() - 60_000),
    });
    const revokedToken = await createLinkedToken(item, revoked.id);
    const expiredToken = await createLinkedToken(item, expired.id);

    const outcomes = await withRequestRole(
      appPool,
      { role: "anon" },
      async (client) => {
        const read = async (share: ShareFixture) => {
          const target = await client.query(
            "select * from public.app_share_target($1)",
            [share.tokenHash],
          );
          const files = await client.query<{ files: Files | null }>(
            "select public.app_share_files($1) as files",
            [share.tokenHash],
          );
          const opened = await client.query(
            "select * from public.app_open_share($1)",
            [share.tokenHash],
          );
          const refresh = await client.query<{ token: string | null }>(
            "select public.app_refresh_share_token($1, $2) as token",
            [share.tokenHash, sha256Hex(fixtureToken())],
          );
          return {
            target: target.rows.length,
            files: files.rows[0]!.files,
            opened: opened.rows.length,
            refresh: refresh.rows[0]!.token,
          };
        };
        const resolveRevoked = await client.query(
          "select * from public.app_resolve_content_token($1, 'index.html')",
          [revokedToken.tokenHash],
        );
        const resolveExpired = await client.query(
          "select * from public.app_resolve_content_token($1, 'index.html')",
          [expiredToken.tokenHash],
        );
        return {
          revoked: await read(revoked),
          expired: await read(expired),
          resolveRevoked: resolveRevoked.rows.length,
          resolveExpired: resolveExpired.rows.length,
        };
      },
    );

    const unavailable = {
      target: 0,
      files: null,
      opened: 0,
      refresh: null,
    };
    expect(outcomes).toEqual({
      revoked: unavailable,
      expired: unavailable,
      resolveRevoked: 0,
      resolveExpired: 0,
    });

    // A live share on the same item still resolves, proving the fixture shape.
    const live = await createShare(item.itemId);
    const liveTarget = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query("select * from public.app_share_target($1)", [live.tokenHash]),
    );
    expect(liveTarget.rows).toHaveLength(1);
  });
});

describe("agent sharing", () => {
  it("is limited to items the key created, even when the key was granted read", async () => {
    const k1 = await createAgent(["share", "content"]);
    const k2 = await createAgent(["share", "content"]);
    const itemA = await createItem({ status: "published", createdByAgent: k1 });
    const itemB = await createItem({ status: "published", createdByAgent: k2 });

    await migrateAsIngest((client) =>
      client.query(
        `insert into public.agent_key_grants (agent_key_id, item_id, created_by)
         values ($1, $2, $3)`,
        [k2, itemA.itemId, ownerId],
      ),
    );

    const readGranted = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: k2 },
      async (client) => {
        const predicate = await client.query<{ can_read: boolean; can_share: boolean }>(
          `select public.app_can_read_item($1) as can_read,
                  public.app_agent_can_share_item($1) as can_share`,
          [itemA.itemId],
        );
        return predicate.rows[0]!;
      },
    );
    expect(readGranted).toEqual({ can_read: true, can_share: false });

    const foreignHash = sha256Hex(fixtureToken());
    await expect(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: k2 }, (client) =>
        client.query(
          `insert into public.share_links (item_id, token_hash, created_by_agent)
           values ($1, $2, $3)`,
          [itemA.itemId, foreignHash, k2],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    await expect(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: k1 }, (client) =>
        client.query(
          `insert into public.share_links (item_id, token_hash, created_by_agent)
           values ($1, $2, $3)`,
          [itemB.itemId, sha256Hex(fixtureToken()), k1],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });

    const ownHash = sha256Hex(fixtureToken());
    await withRequestRole(appPool, { role: "authenticated", agentKeyId: k2 }, (client) =>
      client.query(
        `insert into public.share_links (item_id, token_hash, created_by_agent)
         values ($1, $2, $3)`,
        [itemB.itemId, ownHash, k2],
      ),
    );

    const stored = await migrateAsIngest((client) =>
      client.query<{ item_id: string; created_by_agent: string }>(
        "select item_id, created_by_agent from public.share_links where token_hash = any($1::text[])",
        [[foreignHash, ownHash]],
      ),
    );
    expect(stored.rows).toEqual([{ item_id: itemB.itemId, created_by_agent: k2 }]);
  });
});

describe("reader share state", () => {
  it("reports spend without spending, minting or auditing", async () => {
    const item = await createItem({ status: "published" });
    const share = await createShare(item.itemId, { singleUse: true });

    const snapshot = () =>
      migrateAsIngest(async (client) => {
        const link = await client.query<{
          access_count: number;
          last_access_at: Date | null;
          used_at: Date | null;
          opened_at: Date | null;
        }>(
          `select access_count, last_access_at, used_at, opened_at
             from public.share_links where id = $1`,
          [share.id],
        );
        const tokens = await client.query<{ count: string }>(
          "select count(*)::text as count from public.content_tokens where share_id = $1",
          [share.id],
        );
        const audit = await client.query<{ count: string }>(
          "select count(*)::text as count from public.access_log where share_id = $1",
          [share.id],
        );
        return {
          link: link.rows[0]!,
          tokens: tokens.rows[0]!.count,
          audit: audit.rows[0]!.count,
        };
      });

    const before = await snapshot();
    expect(before.link).toMatchObject({
      access_count: 0,
      last_access_at: null,
      used_at: null,
      opened_at: null,
    });

    const unopened = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query<{
        share_id: string;
        item_id: string;
        single_use: boolean;
        used_at: Date | null;
        opened_at: Date | null;
        live: boolean;
      }>("select * from public.app_share_state($1)", [share.tokenHash]),
    );
    expect(unopened.rows).toEqual([
      {
        share_id: share.id,
        item_id: item.itemId,
        single_use: true,
        used_at: null,
        opened_at: null,
        live: true,
      },
    ]);

    const afterLook = await snapshot();
    expect(afterLook).toEqual(before);

    const unknown = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query("select * from public.app_share_state($1)", [
        sha256Hex(fixtureToken()),
      ]),
    );
    expect(unknown.rows).toHaveLength(0);

    await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query("select * from public.app_open_share($1)", [share.tokenHash]),
    );
    const spent = await snapshot();
    expect(spent.link.used_at).not.toBeNull();
    expect(spent.link.opened_at).not.toBeNull();
    expect(spent.link.access_count).toBe(1);
    expect(spent.tokens).toBe("1");
    expect(spent.audit).toBe("1");

    const afterSpend = await withRequestRole(appPool, { role: "anon" }, (client) =>
      client.query<{
        used_at: Date | null;
        opened_at: Date | null;
        live: boolean;
      }>(
        `select used_at, opened_at, live from public.app_share_state($1)`,
        [share.tokenHash],
      ),
    );
    expect(afterSpend.rows).toHaveLength(1);
    expect(afterSpend.rows[0]!.used_at?.getTime()).toBe(
      spent.link.used_at?.getTime(),
    );
    expect(afterSpend.rows[0]!.opened_at?.getTime()).toBe(
      spent.link.opened_at?.getTime(),
    );
    expect(afterSpend.rows[0]!.live).toBe(true);

    expect(await snapshot()).toEqual(spent);
  });
});

describe("gate close", () => {
  it("revokes every agent share and its tokens, leaving human shares live", async () => {
    const key = await createAgent(["share", "content"]);
    const agentItem = await createItem({
      status: "published",
      createdByAgent: key,
    });
    const agentShare = await createShare(agentItem.itemId, {
      createdByAgent: key,
    });
    const agentToken = await createLinkedToken(agentItem, agentShare.id);
    const bareToken = fixtureToken();
    const bareTokenHash = sha256Hex(bareToken);
    await migrateAsIngest((client) =>
      client.query(
        `insert into public.content_tokens
           (token_hash, item_id, changeset_id, share_id, mode, expires_at,
            created_by_agent)
         values ($1, $2, $3, null, 'static', now() + interval '10 minutes', $4)`,
        [bareTokenHash, agentItem.itemId, agentItem.changesetId, key],
      ),
    );

    const humanItem = await createItem({ status: "published", createdBy: ownerId });
    const humanShare = await createShare(humanItem.itemId, { createdBy: ownerId });
    const humanToken = await createLinkedToken(humanItem, humanShare.id);

    const commit = `shares-gate-close-${randomUUID()}`;
    const observed = await inRolledBackOwner(async (client) => {
      const gate = await client.query<{ enabled: boolean }>(
        "select public.app_set_agent_gate(false, $1) as enabled",
        [commit],
      );
      const shares = await client.query<{ id: string; revoked_at: Date | null }>(
        "select id, revoked_at from public.share_links where id = any($1::uuid[])",
        [[agentShare.id, humanShare.id]],
      );
      const tokens = await client.query<{
        token_hash: string;
        revoked_at: Date | null;
      }>(
        "select token_hash, revoked_at from public.content_tokens where token_hash = any($1::text[])",
        [[agentToken.tokenHash, bareTokenHash, humanToken.tokenHash]],
      );
      const audit = await client.query<{
        action: string;
        actor_id: string;
        revoked_shares: string;
      }>(
        `select action, actor_id,
                detail ->> 'revoked_shares' as revoked_shares
           from public.access_log
          where detail ->> 'gate_commit' = $1`,
        [commit],
      );
      const reopen = await client.query(
        "select * from public.app_open_share($1)",
        [agentShare.tokenHash],
      );
      const agentState = await client.query<{ live: boolean }>(
        "select live from public.app_share_state($1)",
        [agentShare.tokenHash],
      );
      const humanState = await client.query<{ live: boolean }>(
        "select live from public.app_share_state($1)",
        [humanShare.tokenHash],
      );
      return {
        gate: gate.rows[0]!.enabled,
        shares: shares.rows,
        tokens: tokens.rows,
        audit: audit.rows[0]!,
        reopen: reopen.rows.length,
        agentLive: agentState.rows[0]!.live,
        humanLive: humanState.rows[0]!.live,
      };
    });

    expect(observed.gate).toBe(false);
    expect(
      observed.shares.find((row) => row.id === agentShare.id)!.revoked_at,
    ).not.toBeNull();
    expect(
      observed.shares.find((row) => row.id === humanShare.id)!.revoked_at,
    ).toBeNull();
    expect(
      observed.tokens.find((row) => row.token_hash === agentToken.tokenHash)!
        .revoked_at,
    ).not.toBeNull();
    expect(
      observed.tokens.find((row) => row.token_hash === bareTokenHash)!
        .revoked_at,
    ).not.toBeNull();
    expect(
      observed.tokens.find((row) => row.token_hash === humanToken.tokenHash)!
        .revoked_at,
    ).toBeNull();
    expect(observed.audit.action).toBe("agent_gate_close");
    expect(observed.audit.actor_id).toBe(ownerId);
    expect(Number(observed.audit.revoked_shares)).toBeGreaterThanOrEqual(1);
    expect(observed.reopen).toBe(0);
    expect(observed.agentLive).toBe(false);
    expect(observed.humanLive).toBe(true);

    // The whole transition was rolled back with the transaction.
    const committed = await migrateAsIngest(async (client) => {
      const shares = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.share_links where id = any($1::uuid[])",
        [[agentShare.id, humanShare.id]],
      );
      const tokens = await client.query<{ revoked_at: Date | null }>(
        "select revoked_at from public.content_tokens where token_hash = any($1::text[])",
        [[agentToken.tokenHash, humanToken.tokenHash]],
      );
      return { shares: shares.rows, tokens: tokens.rows };
    });
    expect(committed.shares.every((row) => row.revoked_at === null)).toBe(true);
    expect(committed.tokens.every((row) => row.revoked_at === null)).toBe(true);

    const enabled = await withRequestRole(appPool, { role: "anon" }, async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        "select public.app_agent_keys_enabled() as enabled",
      );
      return result.rows[0]!.enabled;
    });
    expect(enabled).toBe(true);
  });
});

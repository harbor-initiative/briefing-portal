/**
 * 0002 capability-token contract: exact manifest paths, mode and current
 * changeset binding, revoked/expired/dead-creator refusals, draft minting for
 * the creator and granted keys, and the closed direct-insert surface.
 *
 * Fixtures are committed as the BYPASSRLS worker role and removed in afterAll.
 * The instance owner and the open agent gate are shared scratch setup created
 * idempotently by `ensureOwner`.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRequestRole, withTransaction } from "../harness/db";
import { fixtureToken } from "../harness/fixtures";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "db-harness-owner@example.test";

let ownerId = "";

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
  const keyName = `tokens-key-${randomUUID()}`;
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

type FileEntry = {
  path: string;
  blob_key: string;
  sha256: string;
  bytes: number;
  contentType: string;
  change: string;
};

type ItemFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
};

async function createItem(options: {
  status?: "draft" | "published";
  interactive?: boolean;
  createdByAgent?: string | null;
  createdBy?: string | null;
} = {}): Promise<ItemFixture> {
  const slug = `token-${randomUUID()}`;
  const files: FileEntry[] = [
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
       values ($1, 'Token Item', 'report', $2, $3, $4, $5)
       returning id`,
      [
        slug,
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

type TokenOptions = {
  mode?: "static" | "interactive";
  expiresAt?: Date | null;
  revokedAt?: Date | null;
  shareId?: string | null;
  createdBy?: string | null;
  createdByAgent?: string | null;
};

type TokenFixture = { token: string; tokenHash: string; id: string };

async function createToken(
  item: ItemFixture,
  options: TokenOptions = {},
): Promise<TokenFixture> {
  const token = fixtureToken();
  const tokenHash = sha256Hex(token);
  const id = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.content_tokens
         (token_hash, item_id, changeset_id, share_id, mode, expires_at,
          revoked_at, created_by, created_by_agent)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id`,
      [
        tokenHash,
        item.itemId,
        item.changesetId,
        options.shareId ?? null,
        options.mode ?? "static",
        options.expiresAt ?? new Date(Date.now() + 10 * 60_000),
        options.revokedAt ?? null,
        options.createdBy ?? null,
        options.createdByAgent ?? null,
      ],
    );
    return result.rows[0]!.id;
  });
  return { token, tokenHash, id };
}

async function createShare(
  itemId: string,
  options: { createdByAgent?: string | null; revokedAt?: Date | null } = {},
): Promise<{ id: string; tokenHash: string }> {
  const token = fixtureToken();
  const tokenHash = sha256Hex(token);
  const id = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.share_links
         (item_id, token_hash, created_by_agent, revoked_at)
       values ($1, $2, $3, $4) returning id`,
      [itemId, tokenHash, options.createdByAgent ?? null, options.revokedAt ?? null],
    );
    return result.rows[0]!.id;
  });
  return { id, tokenHash };
}

/** Add a second changeset and make it current, changing the manifest shape. */
async function advanceChangeset(
  item: ItemFixture,
): Promise<{ changesetId: string; storageKey: string }> {
  const path = `revision-${randomUUID()}.html`;
  const storageKey = `items/${item.slug}/c2/${path}`;
  const changesetId = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.changesets (item_id, files, git_status)
       values ($1, $2::jsonb, 'committed') returning id`,
      [
        item.itemId,
        JSON.stringify([
          {
            path,
            blob_key: storageKey,
            sha256: "c".repeat(64),
            bytes: 33,
            contentType: "text/html",
            change: "add",
          },
        ]),
      ],
    );
    const id = result.rows[0]!.id;
    await client.query(
      "update public.items set current_changeset_id = $2 where id = $1",
      [item.itemId, id],
    );
    return id;
  });
  return { changesetId, storageKey };
}

async function resolve(
  tokenHash: string,
  path: string,
): Promise<
  Array<{
    storage_key: string;
    content_type: string | null;
    size: string | null;
    mode: string;
    item_id: string;
    changeset_id: string;
  }>
> {
  const result = await withRequestRole(appPool, { role: "anon" }, (client) =>
    client.query(
      "select * from public.app_resolve_content_token($1, $2)",
      [tokenHash, path],
    ),
  );
  return result.rows;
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
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
});

describe("manifest paths", () => {
  it("resolves only the exact, normalised relative path", async () => {
    const item = await createItem();
    const token = await createToken(item);

    const index = await resolve(token.tokenHash, "index.html");
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({
      storage_key: `items/${item.slug}/c1/index.html`,
      content_type: "text/html",
      mode: "static",
      item_id: item.itemId,
      changeset_id: item.changesetId,
    });

    const asset = await resolve(token.tokenHash, "assets/app.js");
    expect(asset).toHaveLength(1);
    expect(asset[0]!.storage_key).toBe(`items/${item.slug}/c1/assets/app.js`);

    for (const path of [
      "INDEX.HTML",
      "index.htm",
      "/index.html",
      "../index.html",
      "assets/../index.html",
      "assets//app.js",
      "index.html ",
      "missing.html",
      "",
    ]) {
      expect(await resolve(token.tokenHash, path)).toHaveLength(0);
    }
  });
});

describe("mode binding", () => {
  it("requires the token mode to match the item's interactivity", async () => {
    const staticItem = await createItem({ interactive: false });
    const staticToken = await createToken(staticItem, { mode: "static" });
    const wrongStatic = await createToken(staticItem, { mode: "interactive" });

    expect(await resolve(staticToken.tokenHash, "index.html")).toHaveLength(1);
    expect(await resolve(wrongStatic.tokenHash, "index.html")).toHaveLength(0);

    const interactiveItem = await createItem({ interactive: true });
    const interactiveToken = await createToken(interactiveItem, {
      mode: "interactive",
    });
    const wrongInteractive = await createToken(interactiveItem, { mode: "static" });

    expect(
      await resolve(interactiveToken.tokenHash, "index.html"),
    ).toHaveLength(1);
    expect(
      await resolve(wrongInteractive.tokenHash, "index.html"),
    ).toHaveLength(0);

    const minted = await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      async (client) => {
        const wrong = await client.query<{ token: string | null }>(
          "select public.app_mint_content_token($1, 'interactive', null) as token",
          [staticItem.itemId],
        );
        const right = await client.query<{ token: string | null }>(
          "select public.app_mint_content_token($1, 'static', null) as token",
          [staticItem.itemId],
        );
        return { wrong: wrong.rows[0]!.token, right: right.rows[0]!.token };
      },
    );
    expect(minted.wrong).toBeNull();
    expect(minted.right).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  });
});

describe("current changeset binding", () => {
  it("refuses tokens for a superseded changeset and resolves the new one", async () => {
    const item = await createItem();
    const oldToken = await createToken(item);

    expect(await resolve(oldToken.tokenHash, "index.html")).toHaveLength(1);

    const next = await advanceChangeset(item);

    expect(await resolve(oldToken.tokenHash, "index.html")).toHaveLength(0);

    const fresh = await createToken({ ...item, changesetId: next.changesetId });
    const resolved = await resolve(fresh.tokenHash, next.storageKey.split("/").pop()!);
    expect(resolved).toHaveLength(1);
    expect(resolved[0]!.storage_key).toBe(next.storageKey);
    expect(resolved[0]!.changeset_id).toBe(next.changesetId);
  });
});

describe("dead tokens", () => {
  it("returns no row for revoked, expired, dead-creator, dead-share and dead-share-creator tokens", async () => {
    const key = await createAgent(["content"]);
    const item = await createItem({
      status: "published",
      createdByAgent: key,
      createdBy: null,
    });

    const revoked = await createToken(item, { revokedAt: new Date() });
    const expired = await createToken(item, {
      expiresAt: new Date(Date.now() - 60_000),
    });

    const revokedShare = await createShare(item.itemId, { revokedAt: new Date() });
    const shareToken = await createToken(item, { shareId: revokedShare.id });

    // Revoke the key first, then insert a token that the cascade could not
    // touch, isolating the resolver's own creator-key predicate.
    await withRequestRole(appPool, { role: "authenticated", userId: ownerId }, (client) =>
      client.query("update public.agent_keys set revoked_at = now() where id = $1", [
        key,
      ]),
    );
    const deadCreator = await createToken(item, { createdByAgent: key });

    const deadShareCreator = await createShare(item.itemId, {
      createdByAgent: key,
    });
    const deadShareToken = await createToken(item, {
      shareId: deadShareCreator.id,
    });

    const valid = await createToken(item);

    expect(await resolve(revoked.tokenHash, "index.html")).toHaveLength(0);
    expect(await resolve(expired.tokenHash, "index.html")).toHaveLength(0);
    expect(await resolve(shareToken.tokenHash, "index.html")).toHaveLength(0);
    expect(await resolve(deadCreator.tokenHash, "index.html")).toHaveLength(0);
    expect(await resolve(deadShareToken.tokenHash, "index.html")).toHaveLength(0);
    expect(await resolve(valid.tokenHash, "index.html")).toHaveLength(1);
  });
});

describe("draft minting", () => {
  it("allows the creating key and a granted key, and refuses everyone else", async () => {
    const creator = await createAgent(["content"]);
    const granted = await createAgent(["content"]);
    const stranger = await createAgent(["content"]);
    const item = await createItem({
      status: "draft",
      createdByAgent: creator,
    });

    await migrateAsIngest((client) =>
      client.query(
        `insert into public.agent_key_grants (agent_key_id, item_id, created_by)
         values ($1, $2, $3)`,
        [granted, item.itemId, ownerId],
      ),
    );

    const mint = (agentKeyId?: string) =>
      withRequestRole(
        appPool,
        agentKeyId
          ? ({ role: "authenticated", agentKeyId } as const)
          : ({ role: "anon" } as const),
        async (client) => {
          const result = await client.query<{ token: string | null }>(
            "select public.app_mint_content_token($1, 'static', null) as token",
            [item.itemId],
          );
          return result.rows[0]!.token;
        },
      );

    const creatorToken = await mint(creator);
    expect(creatorToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);
    expect(
      await resolve(sha256Hex(creatorToken!), "index.html"),
    ).toHaveLength(1);

    const grantedToken = await mint(granted);
    expect(grantedToken).toMatch(/^[A-Za-z0-9_-]{40,}$/);

    expect(await mint(stranger)).toBeNull();
    expect(await mint()).toBeNull();

    const stored = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.content_tokens where item_id = $1",
        [item.itemId],
      ),
    );
    expect(stored.rows[0]!.count).toBe("2");
  });
});

describe("direct token writes", () => {
  it("are denied to the authenticated role, including the owner", async () => {
    const item = await createItem({ createdBy: ownerId });
    const tokenHash = sha256Hex(fixtureToken());

    await expect(
      withRequestRole(appPool, { role: "authenticated", userId: ownerId }, (client) =>
        client.query(
          `insert into public.content_tokens
             (token_hash, item_id, changeset_id, share_id, mode, expires_at)
           values ($1, $2, $3, null, 'static', now() + interval '1 hour')`,
          [tokenHash, item.itemId, item.changesetId],
        ),
      ),
    ).rejects.toThrow(/permission denied for table content_tokens/);

    const stored = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.content_tokens where token_hash = $1",
        [tokenHash],
      ),
    );
    expect(stored.rows[0]!.count).toBe("0");
  });
});

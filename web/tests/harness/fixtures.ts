/**
 * Shared test fixtures.
 *
 * Every fixture is unique per run so parallel files can share one database.
 * Rows written through `withRollback` disappear at the end of the transaction;
 * helpers that need a committed row return a matching cleanup function.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withRequestRole, withTransaction } from "./db";

/** A fresh UUID for a user, item, key or request row. */
export function fixtureId(): string {
  return randomUUID();
}

/** A random, URL-safe token that is safe to put in a header or query string. */
export function fixtureToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Unique, non-routable identity: `example.test` can never receive mail. */
export function fixtureEmail(prefix = "harness"): string {
  return `${prefix}-${randomUUID()}@example.test`;
}

export type UserFixture = {
  id: string;
  email: string;
  cleanup: () => Promise<void>;
};

export type CreateUserFixtureOptions = {
  email?: string;
  name?: string;
  isOwner?: boolean;
  status?: "active" | "suspended";
};

/**
 * Insert a user with the migrator role and return a cleanup callback.
 *
 * The first owner is protected by `users_single_owner_idx`, so only pass
 * `isOwner: true` in a database whose owner has been removed, or inside a
 * rolled-back transaction.
 */
export async function createUserFixture(
  pool: Pool,
  options: CreateUserFixtureOptions = {},
): Promise<UserFixture> {
  const id = fixtureId();
  const email = options.email ?? fixtureEmail();
  const name = options.name ?? "Harness User";
  const isOwner = options.isOwner ?? false;
  const status = options.status ?? "active";

  await pool.query(
    `insert into public.users (id, email, name, is_owner, status)
     values ($1, $2, $3, $4, $5)`,
    [id, email, name, isOwner, status],
  );

  return {
    id,
    email,
    cleanup: async () => {
      await pool.query("delete from public.users where id = $1", [id]);
    },
  };
}

/** A fixed origin that is guaranteed not to resolve to a real deployment. */
export const HARNESS_CONTENT_ORIGIN = "https://content.example.test";
export const HARNESS_APP_ORIGIN = "https://app.example.test";

// ---------------------------------------------------------------------------
// HTTP evidence fixtures
//
// The HTTP tests exercise the running app through the request roles. These
// helpers commit the minimum shared setup (one instance owner, an open agent
// gate) and return cleanup callbacks for everything a test creates. Every row
// they create is uniquely named, so parallel test files can share one database.
// ---------------------------------------------------------------------------

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "http-harness-owner@example.test";

/** SHA-256 hex, the same digest the key, token and rate-limit tables store. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export type OwnerFixture = { id: string; email: string };

/**
 * Ensure the scratch instance has one owner and completed setup.
 *
 * Committed setup is global to the database, so this is idempotent and the
 * owner row is shared by every HTTP test file. The advisory lock serialises
 * concurrent first runs. `app_complete_setup` is the only supported promotion
 * path; the fixture never writes `is_owner` directly.
 */
export async function ensureOwnerFixture(authPool: Pool): Promise<OwnerFixture> {
  const client = await authPool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [SETUP_LOCK]);
    const existing = await client.query<{ id: string; email: string }>(
      "select id, email from public.users where is_owner order by created_at limit 1",
    );
    if (existing.rows[0]) {
      await client.query("commit");
      return existing.rows[0];
    }

    const created = await client.query<{ id: string }>(
      `insert into public.users (email, name)
       values ($1, 'HTTP Harness Owner')
       on conflict (email) do update set updated_at = now()
       returning id`,
      [HARNESS_OWNER_EMAIL],
    );
    const id = created.rows[0]!.id;
    await client.query("select public.app_complete_setup($1)", [id]);
    await client.query("commit");
    return { id, email: HARNESS_OWNER_EMAIL };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Open the agent gate through the owner-only function (idempotent). */
export async function openAgentGateFixture(
  appPool: Pool,
  ownerId: string,
): Promise<void> {
  await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    (client) =>
      client.query("select public.app_set_agent_gate(true, 'http-harness')"),
  );
}

export type AgentKeyFixtureOptions = {
  scopes?: string[];
  expiresAt?: Date | null;
};

export type AgentKeyFixture = {
  id: string;
  secret: string;
  keyHash: string;
  cleanup: () => Promise<void>;
};

/**
 * Create an owner-held agent key and return the plaintext secret. The insert
 * runs as the authenticated owner because `agent_keys` is owner-only; the gate
 * must already be open (`openAgentGateFixture`).
 */
export async function createAgentKeyFixture(
  appPool: Pool,
  ownerId: string,
  options: AgentKeyFixtureOptions = {},
): Promise<AgentKeyFixture> {
  const secret = fixtureToken(32);
  const keyHash = sha256Hex(secret);
  const scopes = options.scopes ?? ["read", "content", "assets"];
  const keyName = `http-key-${randomUUID()}`;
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
           (name, key_hash, scopes, created_by, agent_identity_id, expires_at)
         values ($1, $2, $3, $4, $5, $6)
         returning id`,
        [
          keyName,
          keyHash,
          scopes,
          ownerId,
          identity.rows[0]!.id,
          options.expiresAt ?? null,
        ],
      );
    },
  );

  const id = result.rows[0]!.id;
  return {
    id,
    secret,
    keyHash,
    cleanup: async () => {
      await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query("delete from public.agent_keys where id = $1", [id]),
      );
    },
  };
}

/** Run `work` as the BYPASSRLS worker, the role the fixture commits use. */
export async function withIngest<T>(
  migratePool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(migratePool, async (client) => {
    await client.query("set local role ingest_runtime");
    return work(client);
  });
}

export type BundleFileFixture = {
  path: string;
  blobKey: string;
  content: string;
  contentType: string;
  change?: string;
};

export type BundleFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
  files: BundleFileFixture[];
};

export type CreateBundleOptions = {
  slug?: string;
  title?: string;
  status?: "draft" | "published";
  interactive?: boolean;
  createdBy?: string | null;
  createdByAgent?: string | null;
  entryPath?: string;
  mime?: string;
  files?: BundleFileFixture[];
};

/**
 * Insert one item plus its current changeset manifest as the worker role.
 * The bytes are not written to storage; callers that need the content origin
 * write `files[].content` at `STORAGE_LOCAL_ROOT/<blobKey>`.
 */
export async function createBundleFixture(
  migratePool: Pool,
  options: CreateBundleOptions = {},
): Promise<BundleFixture> {
  const slug = options.slug ?? `http-${randomUUID()}`;
  const files = options.files ?? [
    {
      path: "index.html",
      blobKey: `items/${slug}/c1/index.html`,
      content:
        '<!doctype html><html><head><title>Harness</title></head><body><h1>Harness bundle</h1></body></html>',
      contentType: "text/html; charset=utf-8",
    },
    {
      path: "assets/app.js",
      blobKey: `items/${slug}/c1/assets/app.js`,
      content: 'console.log("harness");',
      contentType: "text/javascript; charset=utf-8",
    },
  ];

  const manifest = files.map((file) => ({
    path: file.path,
    blob_key: file.blobKey,
    sha256: sha256Hex(file.content),
    bytes: Buffer.byteLength(file.content, "utf8"),
    contentType: file.contentType,
    change: file.change ?? "added",
  }));

  const fixture = await withIngest(migratePool, async (client) => {
    const item = await client.query<{ id: string }>(
      `insert into public.items
         (slug, title, type, status, interactive, entry_path, mime,
          created_by, created_by_agent)
       values ($1, $2, 'report', $3, $4, $5, $6, $7, $8)
       returning id`,
      [
        slug,
        options.title ?? "HTTP Harness Briefing",
        options.status ?? "draft",
        options.interactive ?? false,
        options.entryPath ?? "index.html",
        options.mime ?? "text/html; charset=utf-8",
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
        JSON.stringify(manifest),
      ],
    );
    const changesetId = changeset.rows[0]!.id;
    await client.query(
      "update public.items set current_changeset_id = $2 where id = $1",
      [itemId, changesetId],
    );
    return { itemId, changesetId, slug, files };
  });

  return fixture;
}

export type ContentTokenFixtureOptions = {
  mode?: "static" | "interactive";
  token?: string;
  shareId?: string | null;
  createdBy?: string | null;
  createdByAgent?: string | null;
  expiresAt?: Date;
  revokedAt?: Date | null;
};

export type ContentTokenFixture = {
  id: string;
  token: string;
  tokenHash: string;
  expiresAt: Date;
};

/** Insert a capability token for an existing item/changeset. */
export async function createContentTokenFixture(
  migratePool: Pool,
  item: Pick<BundleFixture, "itemId" | "changesetId">,
  options: ContentTokenFixtureOptions = {},
): Promise<ContentTokenFixture> {
  const token = options.token ?? fixtureToken(32);
  const expiresAt = options.expiresAt ?? new Date(Date.now() + 10 * 60_000);
  const id = await withIngest(migratePool, async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.content_tokens
         (token_hash, item_id, changeset_id, share_id, mode, expires_at,
          revoked_at, created_by, created_by_agent)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning id`,
      [
        sha256Hex(token),
        item.itemId,
        item.changesetId,
        options.shareId ?? null,
        options.mode ?? "static",
        expiresAt,
        options.revokedAt ?? null,
        options.createdBy ?? null,
        options.createdByAgent ?? null,
      ],
    );
    return result.rows[0]!.id;
  });
  return { id, token, tokenHash: sha256Hex(token), expiresAt };
}

export type ShareFixtureOptions = {
  token?: string;
  singleUse?: boolean;
  expiresAt?: Date | null;
  createdBy?: string | null;
  createdByAgent?: string | null;
  revokedAt?: Date | null;
};

export type ShareFixture = {
  id: string;
  token: string;
  tokenHash: string;
  singleUse: boolean;
};

/** Insert a share link for a published item. */
export async function createShareFixture(
  migratePool: Pool,
  itemId: string,
  options: ShareFixtureOptions = {},
): Promise<ShareFixture> {
  const token = options.token ?? fixtureToken(32);
  const tokenHash = sha256Hex(token);
  const singleUse = options.singleUse ?? false;
  const id = await withIngest(migratePool, async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.share_links
         (item_id, token_hash, single_use, expires_at, revoked_at,
          created_by, created_by_agent)
       values ($1, $2, $3, $4, $5, $6, $7)
       returning id`,
      [
        itemId,
        tokenHash,
        singleUse,
        options.expiresAt ?? null,
        options.revokedAt ?? null,
        options.createdBy ?? null,
        options.createdByAgent ?? null,
      ],
    );
    return result.rows[0]!.id;
  });
  return { id, token, tokenHash, singleUse };
}

/** Delete items and their cascaded rows as the worker role. */
export async function deleteItemFixtures(
  migratePool: Pool,
  itemIds: readonly string[],
): Promise<void> {
  if (itemIds.length === 0) return;
  await withIngest(migratePool, async (client) => {
    await client.query(
      `delete from public.access_log
        where item_id = any($1::uuid[])
           or share_id in (
                select id from public.share_links where item_id = any($1::uuid[])
              )`,
      [itemIds],
    );
    await client.query("delete from public.items where id = any($1::uuid[])", [
      itemIds,
    ]);
  });
}

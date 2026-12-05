/**
 * 0019 agent identity contract (harbor-initiative/briefing-portal#17).
 *
 * Covers the issue's acceptance criteria at the database boundary:
 *
 *  - backfill: down -> seed -> up maps every pre-existing key to exactly one
 *    identity owned by the active owner (created_by null falls back to the
 *    owner and is listed for review; a name collision appends a suffix), and
 *    up -> down -> up keeps every key row;
 *  - RLS: owner, agent key (through the definer policy, with no owner session),
 *    member and anonymous read row sets;
 *  - the delete trigger soft-lands items and collections in one transaction,
 *    cascades the key rows, and the display layer renders "Deleted agent" for
 *    both a backfilled item and one written through the newest agent path;
 *  - createAgentKey attaches an identity end to end and listAgentKeys reports
 *    identityId/identityName against real rows;
 *  - the attribution guard: an agent session cannot rewrite the durable
 *    attribution columns on its own rows; the owner and the definer delete
 *    path still write them;
 *  - createKeyAction drives the key form's identity branches end to end:
 *    select, inline create, duplicate name, missing id and malformed id;
 *  - the definer functions run as ingest_runtime — a bounded role, not the
 *    table owner and not a superuser.
 *
 * Every request-shaped statement runs through `withRequestRole`, the same
 * boundary web/lib/db.ts enforces. Fixtures the request roles cannot write go
 * through the BYPASSRLS `ingest_runtime` role on the migrator pool, exactly
 * like rls.test.ts. Everything this file creates is deleted in afterAll; the
 * instance owner and the open gate are shared scratch state created
 * idempotently.
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient, QueryResultRow } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createPool, withRequestRole, withTransaction } from "../harness/db";
import { fixtureEmail, fixtureToken } from "../harness/fixtures";
import { createAgentKey, listAgentKeys } from "../../lib/agent-keys";
import { getItem } from "../../lib/queries";

// The createKeyAction tests drive the real server action against the real
// database. Only its Next.js edges are mocked at the module boundary: the
// session is the harness owner, the revalidate call is a no-op, and the auth
// and session modules never load. The mock holder is filled in the action
// describe's beforeAll; nothing else in this file imports these modules.
const actionSession: {
  user: { id: string; email: string; name: string; isOwner: boolean } | null;
} = { user: null };

vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined }),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/auth", () => ({ signOut: async () => undefined }));
vi.mock("@/lib/session", () => ({
  getSessionUser: async () => actionSession.user,
}));

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const MIGRATIONS_DIR = path.resolve(WEB_ROOT, "../db/migrations");
const UP_SQL = path.join(MIGRATIONS_DIR, "0019_agent_identities.sql");
const DOWN_SQL = path.join(MIGRATIONS_DIR, "0019_agent_identities_down.sql");

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const SETUP_LOCK = 731_112_046;
const HARNESS_OWNER_EMAIL = "db-identities-owner@example.test";

let ownerId = "";

const memberIds: string[] = [];
const keyIds: string[] = [];
const identityIds: string[] = [];
const itemIds: string[] = [];
const collectionIds: string[] = [];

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
 * Assertion reads run as the BYPASSRLS worker. agent_identities and the
 * pre-existing tables are FORCE RLS and the migration role owns them, so a
 * migrator read would be blind (the 0017 trap); the worker sees every row.
 */
function ingestQuery<T extends QueryResultRow>(sql: string, params: unknown[] = []) {
  return migrateAsIngest((client) => client.query<T>(sql, params));
}

/**
 * The instance owner is shared, not per-test (users_single_owner_idx permits
 * one owner and app_complete_setup is one-shot). First worker promotes the
 * harness user; later workers reuse it — same contract as rls.test.ts.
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
         values ($1, 'Identities Harness Owner') returning id`,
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

/** app_agent_keys_enabled() needs setup (above) plus this JSON boolean row. */
async function ensureGate(): Promise<void> {
  await migrateAsIngest(async (client) => {
    await client.query(
      `insert into public.instance_settings (key, value)
       values ('agent_keys_enabled', 'true'::jsonb)
       on conflict (key) do nothing`,
    );
  });
}

async function createMember(): Promise<string> {
  const email = fixtureEmail("identities-member");
  const result = await authPool.query<{ id: string }>(
    `insert into public.users (email, name)
     values ($1, 'Identities Member') returning id`,
    [email],
  );
  const id = result.rows[0]!.id;
  memberIds.push(id);
  return id;
}

async function createIdentityAsOwner(name: string): Promise<string> {
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    (client) =>
      client.query<{ id: string }>(
        `insert into public.agent_identities (owner_user_id, name)
         values ($1, $2) returning id`,
        [ownerId, name],
      ),
  );
  const id = result.rows[0]!.id;
  identityIds.push(id);
  return id;
}

async function createKeyAsOwner(
  name: string,
  scopes: string[],
  identityId: string,
  createdBy: string | null = ownerId,
): Promise<string> {
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    (client) =>
      client.query<{ id: string }>(
        `insert into public.agent_keys
           (name, key_hash, scopes, created_by, agent_identity_id)
         values ($1, $2, $3, $4, $5) returning id`,
        [name, sha256Hex(fixtureToken()), scopes, createdBy, identityId],
      ),
  );
  const id = result.rows[0]!.id;
  keyIds.push(id);
  return id;
}

async function insertItemAsIngest(options: {
  createdByAgent?: string | null;
}): Promise<{ id: string; slug: string }> {
  const slug = `identities-item-${randomUUID()}`;
  const id = await migrateAsIngest(async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into public.items (slug, title, created_by, created_by_agent)
       values ($1, $2, $3, $4) returning id`,
      [slug, "Identities Evidence Item", ownerId, options.createdByAgent ?? null],
    );
    return result.rows[0]!.id;
  });
  itemIds.push(id);
  return { id, slug };
}

async function seedCollection(
  name: string,
  pinnedItemIds: string[],
  agentIdentityId?: string,
): Promise<string> {
  const id = await migrateAsIngest(async (client) => {
    const collection = await client.query<{ id: string }>(
      "insert into public.collections (name, owner_id, agent_identity_id) values ($1, $2, $3) returning id",
      [name, ownerId, agentIdentityId ?? null],
    );
    const collectionId = collection.rows[0]!.id;
    for (const itemId of pinnedItemIds) {
      await client.query(
        "insert into public.collection_items (collection_id, item_id) values ($1, $2)",
        [collectionId, itemId],
      );
    }
    return collectionId;
  });
  collectionIds.push(id);
  return id;
}

beforeAll(async () => {
  ownerId = await ensureOwner();
  // The agent_keys insert trigger requires an open gate; the backfill seed and
  // every key fixture in this file insert keys.
  await ensureGate();
}, 60_000);

afterAll(async () => {
  // Keys go first, through the owner session: ingest_runtime holds select and
  // update on agent_keys but not delete (0001), and an identity delete would
  // otherwise cascade into a table the worker cannot write.
  if (keyIds.length > 0 && ownerId) {
    await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      (client) =>
        client.query("delete from public.agent_keys where id = any($1::uuid[])", [keyIds]),
    );
  }
  await migrateAsIngest(async (client) => {
    if (collectionIds.length > 0) {
      await client.query(
        "delete from public.collection_items where collection_id = any($1::uuid[])",
        [collectionIds],
      );
      await client.query("delete from public.collections where id = any($1::uuid[])", [
        collectionIds,
      ]);
    }
    if (itemIds.length > 0) {
      await client.query("delete from public.items where id = any($1::uuid[])", [itemIds]);
    }
    if (identityIds.length > 0) {
      await client.query(
        "delete from public.agent_identities where id = any($1::uuid[])",
        [identityIds],
      );
    }
  });
  for (const memberId of memberIds) {
    await authPool.query("delete from public.users where id = $1", [memberId]);
  }
  await appPool.end();
  await authPool.end();
  await migratePool.end();
});

// ---------------------------------------------------------------------------
// Backfill and reversibility (criteria 2, 3, 4, 9 and the re-run half of 1)
// ---------------------------------------------------------------------------

describe("0019 backfill and reversibility", () => {
  it(
    "maps every pre-existing key to one identity and survives up-down-up",
    async () => {
      const downSql = await readFile(DOWN_SQL, "utf8");
      const upSql = await readFile(UP_SQL, "utf8");

      // The whole lifecycle runs inside one transaction that always rolls
      // back. `down` drops the 0019 objects and `up` rebuilds them; a
      // committed run would leave the shared suite DB in whatever state the
      // last step ended on, and a mid-test failure would leave it DOWN for
      // every later file. DDL runs as the migration role (the connection's
      // session user); seeds and reads switch to the BYPASSRLS worker, which
      // sees every row under FORCE RLS (the 0017 trap).
      const client = await migratePool.connect();
      try {
        await client.query("begin");

        // Pre-0019 shape: no agent_identities, no agent_identity_id column.
        await client.query(downSql);

        // Seed as the migration role with the FORCE filter lifted for the
        // seed window: the worker role holds no INSERT on agent_keys (0001
        // grants select and update only), and the owner request session lives
        // on a different connection. With force off, the table owner bypasses
        // RLS; the gate trigger reads through its definer function (0002), so
        // the open gate from beforeAll is what it sees.
        await client.query(
          `alter table public.agent_keys no force row level security;
           alter table public.items no force row level security;
           alter table public.collections no force row level security;
           alter table public.collection_items no force row level security;`,
        );

        // Two keys share a name (collision suffix path), one has no
        // created_by (active-owner fallback path).
        const keysBefore = await client.query<{ count: string }>(
          "select count(*)::text as count from public.agent_keys",
        );
        const keysBeforeCount = Number(keysBefore.rows[0]!.count);

        const scoutName = `identities-scout-${randomUUID()}`;
        const orphanName = `identities-orphan-${randomUUID()}`;
        const hashA = sha256Hex(fixtureToken());
        const hashB = sha256Hex(fixtureToken());
        const hashC = sha256Hex(fixtureToken());
        const seeded = await client.query<{
          key_a: string;
          key_b: string;
          key_c: string;
        }>(
          `with inserted as (
             insert into public.agent_keys (name, key_hash, scopes, created_by)
             values ($1, $2, '{read}', $3),
                    ($1, $4, '{read}', $3),
                    ($5, $6, '{read}', null)
             returning id, key_hash
           )
           select (select id from inserted where key_hash = $2)::text as key_a,
                  (select id from inserted where key_hash = $4)::text as key_b,
                  (select id from inserted where key_hash = $6)::text as key_c`,
          [scoutName, hashA, ownerId, hashB, orphanName, hashC],
        );
        const keyA = seeded.rows[0]!.key_a;
        const keyB = seeded.rows[0]!.key_b;
        const keyC = seeded.rows[0]!.key_c;

        const itemMapped = await client.query<{ id: string }>(
          `insert into public.items (slug, title, created_by, created_by_agent)
           values ($1, 'Identities Evidence Item', $2, $3)
           returning id`,
          [`identities-item-${randomUUID()}`, ownerId, keyA],
        );
        await client.query(
          `insert into public.items (slug, title, created_by)
           values ($1, 'Identities Evidence Item Plain', $2)`,
          [`identities-item-${randomUUID()}`, ownerId],
        );
        const collectionName = `identities-collection-${randomUUID()}`;
        const collection = await client.query<{ id: string }>(
          "insert into public.collections (name, owner_id) values ($1, $2) returning id",
          [collectionName, ownerId],
        );
        await client.query(
          "insert into public.collection_items (collection_id, item_id) values ($1, $2)",
          [collection.rows[0]!.id, itemMapped.rows[0]!.id],
        );

        await client.query(
          `alter table public.agent_keys force row level security;
           alter table public.items force row level security;
           alter table public.collections force row level security;
           alter table public.collection_items force row level security;`,
        );

        // The backfill itself, as the migration role.
        await client.query(upSql);

        // Criterion 2: every key has exactly one identity (the card's own
        // query), read as the worker so FORCE RLS cannot hide a row.
        await client.query("set local role ingest_runtime");
        const unmapped = await client.query<{ count: string }>(
          `select count(*)::text as count
             from public.agent_keys k
             left join public.agent_identities i on i.id = k.agent_identity_id
            where i.id is null`,
        );
        expect(unmapped.rows[0]!.count).toBe("0");

        // Criterion 2: name = key name; the collision gets the suffix.
        const names = await client.query<{ key_name: string; identity_name: string }>(
          `select k.name as key_name, i.name as identity_name
             from public.agent_keys k
             join public.agent_identities i on i.id = k.agent_identity_id
            where k.id = any($1::uuid[])
            order by k.name`,
          [[keyA, keyB, keyC]],
        );
        const byKey = new Map(names.rows.map((row) => [row.key_name, row.identity_name]));
        expect(byKey.get(scoutName)).toBeTruthy();
        const suffixCount = names.rows.filter(
          (row) => row.identity_name === `${scoutName} (1)`,
        ).length;
        expect(suffixCount).toBe(1);
        expect(byKey.get(orphanName)).toBe(orphanName);

        // Criterion 9 support: remember what key A's identity is named after
        // the first up. The two same-name keys share created_at, so which of
        // them keeps the unsuffixed name is decided by the backfill's
        // (created_at, id) order over random UUIDs — arbitrary per seed, but
        // stable across the rebuild below (same rows, same order). The
        // rebuild assertion compares against this value, never against a
        // fixed winner.
        const firstUpForKeyA = await client.query<{ identity_name: string }>(
          `select i.name as identity_name
             from public.agent_keys k
             join public.agent_identities i on i.id = k.agent_identity_id
            where k.id = $1`,
          [keyA],
        );
        expect(firstUpForKeyA.rows).toHaveLength(1);
        const nameAfterFirstUpForKeyA = firstUpForKeyA.rows[0]!.identity_name;

        // Criterion 3: every identity's owner is the active owner — the two
        // owner keys and the fallback key alike. Proven by query, not by the
        // migration log.
        const wrongOwner = await client.query<{ count: string }>(
          `select count(*)::text as count
             from public.agent_identities i
            where i.owner_user_id <> (
              select id from public.users
               where is_owner and status = 'active'
               order by created_at limit 1)`,
        );
        expect(wrongOwner.rows[0]!.count).toBe("0");
        const fallbackOwner = await client.query<{ owner_is_active: boolean }>(
          `select (i.owner_user_id = (
                   select id from public.users
                    where is_owner and status = 'active'
                    order by created_at limit 1)) as owner_is_active
             from public.agent_keys k
             join public.agent_identities i on i.id = k.agent_identity_id
            where k.id = $1`,
          [keyC],
        );
        expect(fallbackOwner.rows[0]!.owner_is_active).toBe(true);

        // Criterion 4: created_by_agent still exists and populated rows map
        // through the key to an identity.
        const columnPresent = await client.query<{ present: boolean }>(
          `select count(*) > 0 as present
             from information_schema.columns
            where table_schema = 'public' and table_name = 'items'
              and column_name = 'created_by_agent'`,
        );
        expect(columnPresent.rows[0]!.present).toBe(true);
        const itemMapping = await client.query<{ mapped: boolean }>(
          `select (i.agent_identity_id = k.agent_identity_id) as mapped
             from public.items i
             join public.agent_keys k on k.id = i.created_by_agent
            where i.id = $1`,
          [itemMapped.rows[0]!.id],
        );
        expect(itemMapping.rows[0]!.mapped).toBe(true);
        const unmappedItems = await client.query<{ count: string }>(
          `select count(*)::text as count
             from public.items i
            where i.created_by_agent is not null
              and i.agent_identity_id is null`,
        );
        expect(unmappedItems.rows[0]!.count).toBe("0");

        // The collection maps through its single-identity pins.
        const collectionMapping = await client.query<{ identity: string | null }>(
          `select agent_identity_id::text as identity
             from public.collections where name = $1`,
          [collectionName],
        );
        expect(collectionMapping.rows[0]!.identity).toBeTruthy();

        // Criterion 1 (re-run half): a second application is a clean no-op and
        // duplicates no identity.
        await client.query("reset role");
        await client.query(upSql);
        await client.query("set local role ingest_runtime");
        const duplicates = await client.query<{ count: string }>(
          `select count(*)::text as count
             from public.agent_identities
            where owner_user_id = $1
              and (name = $2 or name = $3)`,
          [ownerId, scoutName, `${scoutName} (1)`],
        );
        expect(duplicates.rows[0]!.count).toBe("2");

        // Criterion 9: up -> down -> up keeps every key row and rebuilds the
        // identities.
        const keysAfterFirstUp = await client.query<{ count: string }>(
          "select count(*)::text as count from public.agent_keys",
        );
        expect(Number(keysAfterFirstUp.rows[0]!.count)).toBe(keysBeforeCount + 3);

        await client.query("reset role");
        await client.query(downSql);
        await client.query("set local role ingest_runtime");
        const keysAfterDown = await client.query<{ count: string }>(
          "select count(*)::text as count from public.agent_keys",
        );
        expect(Number(keysAfterDown.rows[0]!.count)).toBe(keysBeforeCount + 3);

        await client.query("reset role");
        await client.query(upSql);
        await client.query("set local role ingest_runtime");
        const keysAfterSecondUp = await client.query<{ count: string }>(
          "select count(*)::text as count from public.agent_keys",
        );
        expect(Number(keysAfterSecondUp.rows[0]!.count)).toBe(keysBeforeCount + 3);

        const rebuilt = await client.query<{ identity_name: string }>(
          `select i.name as identity_name
             from public.agent_keys k
             join public.agent_identities i on i.id = k.agent_identity_id
            where k.id = $1`,
          [keyA],
        );
        expect(rebuilt.rows).toHaveLength(1);
        expect(rebuilt.rows[0]!.identity_name).toBe(nameAfterFirstUpForKeyA);
      } finally {
        // Always restore the migrated state test-db.sh built, whatever the
        // assertions did above.
        await client.query("rollback").catch(() => undefined);
        client.release();
      }
    },
    180_000,
  );
});

// ---------------------------------------------------------------------------
// RLS row sets (criterion 6)
// ---------------------------------------------------------------------------

describe("0019 RLS row sets", () => {
  it(
    "owner, agent key, member and anonymous each see only their rows",
    async () => {
      await ensureGate();

      // Two identities for the owner; one key pointing at the first. The key
      // session must see exactly its own identity, never the second.
      const identityA = await createIdentityAsOwner(`identities-a-${randomUUID()}`);
      const identityB = await createIdentityAsOwner(`identities-b-${randomUUID()}`);
      const keyId = await createKeyAsOwner(
        `identities-key-${randomUUID()}`,
        ["read", "content"],
        identityA,
      );
      const member = await createMember();

      // Owner: every row owned by the owner, and nothing foreign.
      const ownerRows = await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query<{ id: string }>(
            "select id from public.agent_identities order by id",
          ),
      );
      const ownerIds = ownerRows.rows.map((row) => row.id);
      expect(ownerIds).toContain(identityA);
      expect(ownerIds).toContain(identityB);

      // Agent key: through the definer policy with NO owner session (userId
      // is null). Exactly the key's own identity — identityB stays hidden.
      const agentRows = await withRequestRole(
        appPool,
        { role: "authenticated", agentKeyId: keyId },
        (client) =>
          client.query<{ id: string }>(
            "select id from public.agent_identities order by id",
          ),
      );
      expect(agentRows.rows.map((row) => row.id)).toEqual([identityA]);

      // A revoked key sees nothing: the definer function checks liveness.
      await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query("update public.agent_keys set revoked_at = now() where id = $1", [
            keyId,
          ]),
      );
      const revokedRows = await withRequestRole(
        appPool,
        { role: "authenticated", agentKeyId: keyId },
        (client) =>
          client.query<{ id: string }>(
            "select id from public.agent_identities order by id",
          ),
      );
      expect(revokedRows.rows).toHaveLength(0);

      // Member with no identity of their own: empty set.
      const memberRows = await withRequestRole(
        appPool,
        { role: "authenticated", userId: member },
        (client) =>
          client.query<{ id: string }>(
            "select id from public.agent_identities order by id",
          ),
      );
      expect(memberRows.rows).toHaveLength(0);

      // Anonymous: the query answers, the row set is empty.
      const anonRows = await withRequestRole(
        appPool,
        { role: "anon" },
        (client) =>
          client.query<{ id: string }>(
            "select id from public.agent_identities order by id",
          ),
      );
      expect(anonRows.rows).toHaveLength(0);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// Delete trigger and display (criterion 5)
// ---------------------------------------------------------------------------

describe("0019 delete trigger and display", () => {
  it(
    "soft-lands items and collections, cascades keys, renders Deleted agent",
    async () => {
      const identityName = `identities-delete-${randomUUID()}`;
      const identityId = await createIdentityAsOwner(identityName);
      const keyId = await createKeyAsOwner(
        `identities-delete-key-${randomUUID()}`,
        ["read", "content"],
        identityId,
      );

      // Old path: a row written before the identity existed (ingest shape).
      const itemOld = await insertItemAsIngest({ createdByAgent: keyId });
      // Newest write path: the agent-key insert policy, the path live agents
      // use today. The attach trigger must give it the key's identity.
      const newestSlug = `identities-item-new-${randomUUID()}`;
      const itemNew = await withRequestRole(
        appPool,
        { role: "authenticated", agentKeyId: keyId },
        async (client) => {
          const result = await client.query<{ id: string; agent_identity_id: string }>(
            `insert into public.items (slug, title, created_by_agent)
             values ($1, $2, $3)
             returning id, agent_identity_id::text as agent_identity_id`,
            [newestSlug, "Identities Newest Path Item", keyId],
          );
          return result.rows[0]!;
        },
      );
      itemIds.push(itemNew.id);
      // The attach trigger: the newest row carries the identity at insert.
      expect(itemNew.agent_identity_id).toBe(identityId);

      const collectionId = await seedCollection(
        `identities-delete-collection-${randomUUID()}`,
        [itemNew.id],
        identityId,
      );

      // Delete the identity as the owner. The trigger, the flag updates and
      // the key cascade all happen inside this one statement's transaction.
      await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query("delete from public.agent_identities where id = $1", [identityId]),
      );

      // Items: reference nulled, deleted flag raised — both write paths.
      const itemsAfter = await migrateAsIngest((client) =>
        client.query<{ agent_identity_id: string | null; agent_identity_deleted: boolean }>(
          `select agent_identity_id::text as agent_identity_id, agent_identity_deleted
             from public.items where id = any($1::uuid[]) order by id`,
          [[itemOld.id, itemNew.id]],
        ),
      );
      expect(itemsAfter.rows).toHaveLength(2);
      for (const row of itemsAfter.rows) {
        expect(row.agent_identity_id).toBeNull();
        expect(row.agent_identity_deleted).toBe(true);
      }

      // Collections: same soft landing.
      const collectionAfter = await migrateAsIngest((client) =>
        client.query<{ agent_identity_id: string | null; agent_identity_deleted: boolean }>(
          `select agent_identity_id::text as agent_identity_id, agent_identity_deleted
             from public.collections where id = $1`,
          [collectionId],
        ),
      );
      expect(collectionAfter.rows[0]!.agent_identity_id).toBeNull();
      expect(collectionAfter.rows[0]!.agent_identity_deleted).toBe(true);

      // Key rows cascaded with the identity.
      const keysAfter = await migrateAsIngest((client) =>
        client.query<{ count: string }>(
          "select count(*)::text as count from public.agent_keys where agent_identity_id = $1",
          [identityId],
        ),
      );
      expect(keysAfter.rows[0]!.count).toBe("0");

      // No orphan reference survives in either table.
      const orphanItems = await migrateAsIngest((client) =>
        client.query<{ count: string }>(
          `select count(*)::text as count
             from public.items i
            where i.agent_identity_id is not null
              and not exists (
                select 1 from public.agent_identities ai where ai.id = i.agent_identity_id)`,
        ),
      );
      expect(orphanItems.rows[0]!.count).toBe("0");
      const orphanCollections = await migrateAsIngest((client) =>
        client.query<{ count: string }>(
          `select count(*)::text as count
             from public.collections c
            where c.agent_identity_id is not null
              and not exists (
                select 1 from public.agent_identities ai where ai.id = c.agent_identity_id)`,
        ),
      );
      expect(orphanCollections.rows[0]!.count).toBe("0");

      // Display layer: the reader renders "Deleted agent", and the old name
      // is gone from both write paths.
      const oldDisplay = await getItem(ownerId, itemOld.slug);
      const newDisplay = await getItem(ownerId, newestSlug);
      expect(oldDisplay?.agentName).toBe("Deleted agent");
      expect(newDisplay?.agentName).toBe("Deleted agent");
      expect(oldDisplay?.agentName).not.toBe(identityName);
      expect(newDisplay?.agentName).not.toBe(identityName);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// Attribution guard: an agent session cannot rewrite the durable attribution
// on its own rows. Before the guard existed, a content-scoped key could
// repoint or null items.agent_identity_id and set agent_identity_deleted
// (measured UPDATE 1 at 55466a4). The owner and the definer delete path still
// write both columns.
// ---------------------------------------------------------------------------

describe("0019 agent attribution guard", () => {
  it(
    "an agent session cannot rewrite its own attribution; the owner can",
    async () => {
      const ownIdentity = await createIdentityAsOwner(
        `identities-guard-own-${randomUUID()}`,
      );
      const otherIdentity = await createIdentityAsOwner(
        `identities-guard-other-${randomUUID()}`,
      );
      const keyId = await createKeyAsOwner(
        `identities-guard-key-${randomUUID()}`,
        ["content"],
        ownIdentity,
      );

      // The agent's own row, written through the newest agent path.
      const item = await withRequestRole(
        appPool,
        { role: "authenticated", agentKeyId: keyId },
        async (client) => {
          const result = await client.query<{ id: string; agent_identity_id: string }>(
            `insert into public.items (slug, title, created_by_agent)
             values ($1, $2, $3)
             returning id, agent_identity_id::text as agent_identity_id`,
            [`identities-guard-item-${randomUUID()}`, "Identities Guard Item", keyId],
          );
          return result.rows[0]!;
        },
      );
      itemIds.push(item.id);
      expect(item.agent_identity_id).toBe(ownIdentity);

      // Repoint at another identity: rejected.
      await expect(
        withRequestRole(
          appPool,
          { role: "authenticated", agentKeyId: keyId },
          (client) =>
            client.query(
              "update public.items set agent_identity_id = $2 where id = $1",
              [item.id, otherIdentity],
            ),
        ),
      ).rejects.toThrow(/an agent may not change the item agent identity/);

      // Null the reference and raise the deleted flag: rejected.
      await expect(
        withRequestRole(
          appPool,
          { role: "authenticated", agentKeyId: keyId },
          (client) =>
            client.query(
              "update public.items set agent_identity_id = null, agent_identity_deleted = true where id = $1",
              [item.id],
            ),
        ),
      ).rejects.toThrow(/an agent may not change the item agent identity/);

      // A normal content update still works for the acting agent.
      await withRequestRole(
        appPool,
        { role: "authenticated", agentKeyId: keyId },
        (client) =>
          client.query(
            "update public.items set title = 'Identities Guard Item v2' where id = $1",
            [item.id],
          ),
      );

      // The attribution is untouched; the content update landed.
      const afterAgent = await migrateAsIngest((client) =>
        client.query<{
          agent_identity_id: string | null;
          agent_identity_deleted: boolean;
          title: string;
        }>(
          `select agent_identity_id::text as agent_identity_id,
                  agent_identity_deleted,
                  title
             from public.items where id = $1`,
          [item.id],
        ),
      );
      expect(afterAgent.rows[0]!.agent_identity_id).toBe(ownIdentity);
      expect(afterAgent.rows[0]!.agent_identity_deleted).toBe(false);
      expect(afterAgent.rows[0]!.title).toBe("Identities Guard Item v2");

      // The owner is not blocked: the same update succeeds.
      await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query(
            "update public.items set agent_identity_id = $2, agent_identity_deleted = true where id = $1",
            [item.id, otherIdentity],
          ),
      );
      const afterOwner = await migrateAsIngest((client) =>
        client.query<{ agent_identity_id: string | null; agent_identity_deleted: boolean }>(
          `select agent_identity_id::text as agent_identity_id, agent_identity_deleted
             from public.items where id = $1`,
          [item.id],
        ),
      );
      expect(afterOwner.rows[0]!.agent_identity_id).toBe(otherIdentity);
      expect(afterOwner.rows[0]!.agent_identity_deleted).toBe(true);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// createAgentKey end to end and the management view (criteria 7, 8)
// ---------------------------------------------------------------------------

describe("0019 createAgentKey end to end", () => {
  const previousEnv = process.env.AGENT_KEYS_ALLOWED;

  beforeAll(() => {
    process.env.AGENT_KEYS_ALLOWED = "true";
  });

  afterAll(() => {
    if (previousEnv === undefined) delete process.env.AGENT_KEYS_ALLOWED;
    else process.env.AGENT_KEYS_ALLOWED = previousEnv;
  });

  it(
    "creates a key attached to an identity and lists identityId/identityName",
    async () => {
      await ensureGate();
      const identityName = `identities-e2e-${randomUUID()}`;
      const identityId = await createIdentityAsOwner(identityName);
      const keyName = `identities-e2e-key-${randomUUID()}`;

      // The lib path the key form calls, against the migrated tree.
      const created = await createAgentKey(ownerId, keyName, ["read", "content"], identityId);
      expect(created.id).toBeTruthy();
      expect(created.secret.startsWith("bp_")).toBe(true);
      keyIds.push(created.id);

      // The stored row carries the identity.
      const row = await withRequestRole(
        appPool,
        { role: "authenticated", userId: ownerId },
        (client) =>
          client.query<{ agent_identity_id: string }>(
            "select agent_identity_id::text as agent_identity_id from public.agent_keys where id = $1",
            [created.id],
          ),
      );
      expect(row.rows[0]!.agent_identity_id).toBe(identityId);

      // Criterion 8: listAgentKeys reports the identity for real rows — the
      // new key and every backfilled key of this owner.
      const keys = await listAgentKeys(ownerId);
      const listed = keys.find((key) => key.id === created.id);
      expect(listed?.identityId).toBe(identityId);
      expect(listed?.identityName).toBe(identityName);

      const ownerCreated = keys.filter((key) => key.name.startsWith("identities-"));
      expect(ownerCreated.length).toBeGreaterThan(0);
      for (const key of ownerCreated) {
        expect(key.identityId).toBeTruthy();
        expect(key.identityName).toBeTruthy();
      }

      // A key cannot point at an identity the owner does not hold.
      await expect(
        createAgentKey(ownerId, `identities-bad-${randomUUID()}`, ["read"], randomUUID()),
      ).rejects.toThrow(/identity not found/);

      // A nonexistent UUID is one half of that claim; the other half is a
      // real identity the owner does not hold. CreateAgentKey filters on
      // owner_user_id, so a member-owned identity is rejected the same way.
      const foreignMember = await createMember();
      const foreignIdentity = await migrateAsIngest(async (client) => {
        const result = await client.query<{ id: string }>(
          "insert into public.agent_identities (owner_user_id, name) values ($1, $2) returning id",
          [foreignMember, `identities-foreign-${randomUUID()}`],
        );
        return result.rows[0]!.id;
      });
      identityIds.push(foreignIdentity);
      await expect(
        createAgentKey(ownerId, `identities-bad-${randomUUID()}`, ["read"], foreignIdentity),
      ).rejects.toThrow(/identity not found/);
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// createKeyAction identity branches (criterion 7, end to end): the action the
// key form calls, driven with real form data against the real database. The
// test above calls createAgentKey directly, so the action's inline-identity,
// name-taken and missing-identity branches had no coverage. Only the Next.js
// edges are mocked (see the vi.mock calls at the top of the file).
// ---------------------------------------------------------------------------

describe("0019 createKeyAction identity branches", () => {
  const previousEnv = process.env.AGENT_KEYS_ALLOWED;
  let createKeyAction: typeof import("../../app/actions").createKeyAction;

  beforeAll(async () => {
    process.env.AGENT_KEYS_ALLOWED = "true";
    actionSession.user = {
      id: ownerId,
      email: HARNESS_OWNER_EMAIL,
      name: "Identities Harness Owner",
      isOwner: true,
    };
    ({ createKeyAction } = await import("../../app/actions"));
    await ensureGate();
  });

  afterAll(() => {
    actionSession.user = null;
    if (previousEnv === undefined) delete process.env.AGENT_KEYS_ALLOWED;
    else process.env.AGENT_KEYS_ALLOWED = previousEnv;
  });

  function keyFormData(fields: Record<string, string | string[]>): FormData {
    const formData = new FormData();
    for (const [name, value] of Object.entries(fields)) {
      if (Array.isArray(value)) {
        for (const entry of value) formData.append(name, entry);
      } else {
        formData.append(name, value);
      }
    }
    return formData;
  }

  async function queryOneAsOwner<T extends QueryResultRow>(
    sql: string,
    params: unknown[],
  ): Promise<T> {
    const result = await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      (client) => client.query<T>(sql, params),
    );
    return result.rows[0]!;
  }

  it(
    "selects an identity, creates one inline, and maps every failure branch",
    async () => {
      // Existing identity selected: the key points at it.
      const existingIdentity = await createIdentityAsOwner(
        `identities-action-${randomUUID()}`,
      );
      const selectedName = `identities-action-key-${randomUUID()}`;
      const selected = await createKeyAction(
        {},
        keyFormData({
          name: selectedName,
          expiryDays: "30",
          scopes: ["read", "content"],
          identityId: existingIdentity,
        }),
      );
      expect(selected.error).toBeUndefined();
      expect(selected.secret?.startsWith("bp_")).toBe(true);
      const selectedRow = await queryOneAsOwner<{ id: string; agent_identity_id: string }>(
        `select id, agent_identity_id::text as agent_identity_id
           from public.agent_keys where name = $1`,
        [selectedName],
      );
      expect(selectedRow.agent_identity_id).toBe(existingIdentity);
      keyIds.push(selectedRow.id);

      // New name created inline: the identity exists and the key points at it.
      const inlineIdentityName = `identities-action-inline-${randomUUID()}`;
      const inlineName = `identities-action-key-${randomUUID()}`;
      const inline = await createKeyAction(
        {},
        keyFormData({
          name: inlineName,
          expiryDays: "30",
          scopes: ["read"],
          identityName: inlineIdentityName,
        }),
      );
      expect(inline.error).toBeUndefined();
      expect(inline.secret?.startsWith("bp_")).toBe(true);
      const inlineIdentityRow = await queryOneAsOwner<{ id: string }>(
        "select id from public.agent_identities where owner_user_id = $1 and name = $2",
        [ownerId, inlineIdentityName],
      );
      identityIds.push(inlineIdentityRow.id);
      const inlineRow = await queryOneAsOwner<{ id: string; agent_identity_id: string }>(
        `select id, agent_identity_id::text as agent_identity_id
           from public.agent_keys where name = $1`,
        [inlineName],
      );
      expect(inlineRow.agent_identity_id).toBe(inlineIdentityRow.id);
      keyIds.push(inlineRow.id);

      // Duplicate name returns the select-it error, and creates nothing.
      const duplicate = await createKeyAction(
        {},
        keyFormData({
          name: `identities-action-key-${randomUUID()}`,
          expiryDays: "30",
          scopes: ["read"],
          identityName: inlineIdentityName,
        }),
      );
      expect(duplicate.error).toBe(
        "An identity with that name already exists. Select it, or choose another name.",
      );
      expect(duplicate.secret).toBeUndefined();

      // Missing identity id returns the no-longer-exists error.
      const missing = await createKeyAction(
        {},
        keyFormData({
          name: `identities-action-key-${randomUUID()}`,
          expiryDays: "30",
          scopes: ["read"],
          identityId: randomUUID(),
        }),
      );
      expect(missing.error).toBe("That identity no longer exists. Choose another.");

      // Malformed identity id returns the same error instead of throwing the
      // raw 22P02 cast failure out of the action.
      const malformed = await createKeyAction(
        {},
        keyFormData({
          name: `identities-action-key-${randomUUID()}`,
          expiryDays: "30",
          scopes: ["read"],
          identityId: "not-a-uuid",
        }),
      );
      expect(malformed.error).toBe("That identity no longer exists. Choose another.");
    },
    60_000,
  );
});

// ---------------------------------------------------------------------------
// Bounded definer role (criterion 10)
// ---------------------------------------------------------------------------

describe("0019 bounded definer role", () => {
  it(
    "the definer functions run as ingest_runtime, not the owner or a superuser",
    async () => {
      const rows = await ingestQuery<{
        proname: string;
        owner: string;
        rolsuper: boolean;
      }>(
        `select p.proname,
                r.rolname as owner,
                r.rolsuper
           from pg_proc p
           join pg_roles r on r.oid = p.proowner
          where p.proname in (
            'app_agent_identity_id_for_key',
            'agent_identities_soft_delete_refs',
            'items_agent_identity_attach',
            'items_agent_identity_guard',
            'collections_agent_identity_guard')
          order by p.proname`,
      );
      expect(rows.rows).toHaveLength(5);
      for (const row of rows.rows) {
        expect(row.owner).toBe("ingest_runtime");
        expect(row.rolsuper).toBe(false);
      }

      // The table owner is the migration role, not the definer role and not
      // a superuser: runtime never touches the owner identity.
      const tableOwner = await ingestQuery<{ tableowner: string }>(
        `select tableowner from pg_tables
          where schemaname = 'public' and tablename = 'agent_identities'`,
      );
      expect(tableOwner.rows[0]!.tableowner).toBe("migrator");
      expect(tableOwner.rows[0]!.tableowner).not.toBe("ingest_runtime");
    },
    30_000,
  );
});
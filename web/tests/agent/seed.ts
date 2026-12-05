/**
 * Fixtures and gate handling for the agent end-to-end flow.
 *
 * The flow under test is HTTP-only: every action an agent takes goes through
 * `app/api/v1/**`. This module only prepares and removes state around it:
 *
 * - a seeded owner plus the `app_complete_setup()` markers,
 * - a snapshot of the agent-key gate so the test can restore it exactly,
 * - owner-created agent keys (the owner UI is a server action, not a route),
 * - an owner-created human request and its inbox event,
 * - fixture removal as the BYPASSRLS worker role.
 *
 * Nothing here reimplements a route. `revokeAgentKey` mirrors the owner action
 * (update + audit row); the share cascade is the database trigger's job.
 */
import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { createPool, withRequestRole, withTransaction } from "../harness/db";
import { fixtureToken } from "../harness/fixtures";

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "agent-flow-owner@example.test";

export type OwnerFixture = {
  id: string;
  email: string;
  created: boolean;
};

export type GateSnapshot = {
  value: unknown;
  updatedBy: string | null;
  updatedAt: string | null;
} | null;

export type AgentKeyFixture = {
  id: string;
  secret: string;
  scopes: string[];
};

export type HumanRequestFixture = {
  requestId: string;
  eventId: string;
};

export async function asIngest<T>(
  migratePool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withTransaction(migratePool, async (client) => {
    await client.query("set local role ingest_runtime");
    return work(client);
  });
}

/**
 * Promote or reuse the instance owner and write the setup markers. Setup is
 * one-shot, so a database that already has an owner keeps it.
 */
export async function ensureOwner(authPool: Pool): Promise<OwnerFixture> {
  const client = await authPool.connect();
  try {
    await client.query("begin");
    await client.query("select pg_advisory_xact_lock($1)", [SETUP_LOCK]);
    const existing = await client.query<{ id: string; email: string }>(
      "select id, email from public.users where is_owner order by created_at limit 1",
    );
    let owner = existing.rows[0];
    let created = false;
    if (!owner) {
      const inserted = await client.query<{ id: string; email: string }>(
        `insert into public.users (id, email, name)
         values ($1, $2, 'Agent Flow Owner')
         returning id, email`,
        [randomUUID(), HARNESS_OWNER_EMAIL],
      );
      owner = inserted.rows[0]!;
      await client.query("select public.app_complete_setup($1, $2::jsonb)", [
        owner.id,
        JSON.stringify({ owner_email: owner.email, source: "agent-flow-test" }),
      ]);
      created = true;
    }
    await client.query("commit");
    return { id: owner.id, email: owner.email, created };
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Read the raw gate row, so an absent row can be restored as absent. */
export async function readGate(migratePool: Pool): Promise<GateSnapshot> {
  return asIngest(migratePool, async (client) => {
    const result = await client.query<{
      value: unknown;
      updated_by: string | null;
      updated_at: Date | null;
    }>(
      `select value, updated_by, updated_at
         from public.instance_settings
        where key = 'agent_keys_enabled'`,
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      value: row.value,
      updatedBy: row.updated_by,
      updatedAt: row.updated_at?.toISOString() ?? null,
    };
  });
}

/** Open the gate through the owner-only definer, exactly as the UI does. */
export async function openGate(
  appPool: Pool,
  ownerId: string,
  commit: string,
): Promise<void> {
  const enabled = await withRequestRole(
    appPool,
    { role: "authenticated", userId: ownerId },
    async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        "select public.app_set_agent_gate(true, $1) as enabled",
        [commit],
      );
      return result.rows[0]?.enabled === true;
    },
  );
  if (!enabled) throw new Error("the agent-key gate did not open");
}

/** Restore the exact prior gate row (or remove the row if there was none). */
export async function restoreGate(
  migratePool: Pool,
  snapshot: GateSnapshot,
): Promise<void> {
  await asIngest(migratePool, async (client) => {
    if (!snapshot) {
      await client.query(
        "delete from public.instance_settings where key = 'agent_keys_enabled'",
      );
      return;
    }
    await client.query(
      `insert into public.instance_settings (key, value, updated_by, updated_at)
       values ('agent_keys_enabled', $1::jsonb, $2, coalesce($3::timestamptz, now()))
       on conflict (key) do update
         set value = excluded.value,
             updated_by = excluded.updated_by,
             updated_at = excluded.updated_at`,
      [
        JSON.stringify(snapshot.value),
        snapshot.updatedBy,
        snapshot.updatedAt,
      ],
    );
  });
}

/**
 * Create an owner key directly, with the same hash the API stores. The owner
 * UI (`createKeyAction`) has no HTTP route, so this is fixture setup; the key
 * is then used only through the authenticated HTTP API.
 */
export async function createAgentKey(
  appPool: Pool,
  ownerId: string,
  name: string,
  scopes: string[],
): Promise<AgentKeyFixture> {
  const secret = `bp_${fixtureToken(32)}`;
  const keyHash = createHash("sha256").update(secret, "utf8").digest("hex");
  const keyName = `${name}-${randomUUID().slice(0, 8)}`;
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
         values ($1, $2, $3::text[], $4, $5)
         returning id`,
        [keyName, keyHash, scopes, ownerId, identity.rows[0]!.id],
      );
    },
  );
  const id = result.rows[0]?.id;
  if (!id) throw new Error("agent key was not created");
  return { id, secret, scopes };
}

/**
 * Revoke a key as the owner would. The `agent_keys_revoke_assets` trigger
 * revokes every share and content token the key created.
 */
export async function revokeAgentKey(
  appPool: Pool,
  ownerId: string,
  keyId: string,
): Promise<void> {
  await withRequestRole(appPool, { role: "authenticated", userId: ownerId }, async (client) => {
    await client.query(
      "update public.agent_keys set revoked_at = now() where id = $1 and revoked_at is null",
      [keyId],
    );
    await client.query(
      "select public.app_log_access(null::uuid, 'agent_key.revoke', 'app', $1::jsonb)",
      [JSON.stringify({ key: keyId })],
    );
  });
}

/** Owner-created human request plus the inbox event an agent reads and acks. */
export async function createHumanRequest(
  appPool: Pool,
  ownerId: string,
  agentKeyId: string,
  prompt: string,
): Promise<HumanRequestFixture> {
  return withRequestRole(appPool, { role: "authenticated", userId: ownerId }, async (client) => {
    const request = await client.query<{ id: string }>(
      `insert into public.agent_requests
         (pattern_id, theme, prompt, status, created_by, agent_key_id)
       values (null, 'quarterly', $1, 'open', $2, $3)
       returning id`,
      [prompt, ownerId, agentKeyId],
    );
    const requestId = request.rows[0]?.id;
    if (!requestId) throw new Error("human request was not created");
    const event = await client.query<{ id: string }>(
      `insert into public.inbox_events (kind, request_id, agent_key_id, payload)
       values ('request', $1, $2, $3::jsonb)
       returning id`,
      [requestId, agentKeyId, JSON.stringify({ patternId: null, theme: "quarterly", prompt })],
    );
    const eventId = event.rows[0]?.id;
    if (!eventId) throw new Error("inbox event was not created");
    return { requestId, eventId };
  });
}

export type FixtureCleanup = {
  ownerId: string | null;
  keyIds: string[];
  itemIds: string[];
  gateCommit: string;
  priorGate: GateSnapshot;
};

/**
 * Remove every row this test wrote and restore the gate as found. The owner
 * and setup markers are installation state, not per-test fixtures, so they
 * stay. Audit rows created by the test are deleted after the assertions have
 * read them.
 */
export async function cleanupFixtures(
  migratePool: Pool,
  fixtures: FixtureCleanup,
): Promise<void> {
  const { ownerId, keyIds, itemIds, gateCommit } = fixtures;
  try {
    await asIngest(migratePool, async (client) => {
      if (keyIds.length > 0 || itemIds.length > 0) {
        await client.query(
          `delete from public.access_log
            where agent_key_id = any($1::uuid[])
               or item_id = any($2::uuid[])
               or (action = 'agent_key.revoke' and actor_id = $3
                   and detail ->> 'key' = any($5::text[]))
               or (action in ('agent_gate_open', 'agent_gate_close')
                   and detail ->> 'gate_commit' = $4)`,
          [keyIds, itemIds, ownerId, gateCommit, keyIds],
        );
      }
      if (keyIds.length > 0) {
        await client.query(
          "delete from public.idempotency_keys where agent_key_id = any($1::uuid[])",
          [keyIds],
        );
        await client.query(
          "delete from public.inbox_events where agent_key_id = any($1::uuid[])",
          [keyIds],
        );
        await client.query(
          "delete from public.agent_requests where agent_key_id = any($1::uuid[])",
          [keyIds],
        );
      }
    });

    // agent_keys and items are owner-managed under RLS, not worker tables.
    if (ownerId && (keyIds.length > 0 || itemIds.length > 0)) {
      const appPool = createPool("app");
      try {
        await withRequestRole(
          appPool,
          { role: "authenticated", userId: ownerId },
          async (client) => {
            if (keyIds.length > 0) {
              await client.query(
                "delete from public.agent_keys where id = any($1::uuid[])",
                [keyIds],
              );
            }
            if (itemIds.length > 0) {
              await client.query("delete from public.items where id = any($1::uuid[])", [
                itemIds,
              ]);
            }
          },
        );
      } finally {
        await appPool.end();
      }
    }
  } finally {
    await restoreGate(migratePool, fixtures.priorGate);
  }
}

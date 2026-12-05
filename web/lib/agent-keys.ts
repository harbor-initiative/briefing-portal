import { createHash, randomBytes } from "node:crypto";
import { withUser } from "@/lib/db";
import {
  GateClosedError,
  evaluateAgentGate,
  evaluateAgentGateSources,
  readAgentKeysEnv,
} from "@/lib/gates";
import { normalizeScopes } from "@/lib/scopes";
import { recordAudit } from "@/lib/audit";

export { normalizeScopes };

export type AgentKeySummary = {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string | null;
  revokedAt: string | null;
  /** 0019: the durable identity this key points at. */
  identityId: string | null;
  identityName: string | null;
};

export async function listAgentKeys(
  ownerId: string,
  activeOnly = false,
): Promise<AgentKeySummary[]> {
  return withUser(ownerId, async (client) => {
    const result = await client.query<{
      id: string;
      name: string;
      scopes: string[] | null;
      created_at: Date;
      last_used_at: Date | null;
      expires_at: Date | null;
      revoked_at: Date | null;
      agent_identity_id: string | null;
      identity_name: string | null;
    }>(
      `select k.id, k.name, k.scopes, k.created_at, k.last_used_at,
              k.expires_at, k.revoked_at,
              k.agent_identity_id, ai.name as identity_name
         from agent_keys k
         left join agent_identities ai on ai.id = k.agent_identity_id
        where (not $1::boolean)
           or (k.revoked_at is null and (k.expires_at is null or k.expires_at > now()))
        order by k.created_at desc`,
      [activeOnly],
    );
    return result.rows.map((row) => ({
      id: row.id,
      name: row.name,
      scopes: row.scopes ?? [],
      createdAt: row.created_at.toISOString(),
      lastUsedAt: row.last_used_at?.toISOString() ?? null,
      expiresAt: row.expires_at?.toISOString() ?? null,
      revokedAt: row.revoked_at?.toISOString() ?? null,
      identityId: row.agent_identity_id,
      identityName: row.identity_name,
    }));
  });
}

/**
 * Create an owner key. The gate is checked in code (uniform `GateClosedError`)
 * and again by the database insert trigger, so neither half can be bypassed
 * (security).
 *
 * 0019: `agent_keys.agent_identity_id` is NOT NULL, so every key is created
 * against a durable identity the owner already holds. The identity is resolved
 * first: a missing or foreign id fails here with a clear error instead of an
 * FK violation at insert time.
 */
export async function createAgentKey(
  ownerId: string,
  name: string,
  scopes: string[],
  agentIdentityId: string,
  expiresAt?: Date,
): Promise<{ id: string; secret: string; scopes: string[] }> {
  if (!readAgentKeysEnv()) {
    throw new GateClosedError(
      evaluateAgentGate({ envAllowed: false, instanceEnabled: false }),
    );
  }

  const enabled = await withUser(ownerId, async (client) => {
    const result = await client.query<{ enabled: boolean }>(
      "select app_agent_keys_enabled() as enabled",
    );
    return result.rows[0]?.enabled === true;
  });
  const evaluation = evaluateAgentGateSources(process.env, enabled);
  if (!evaluation.open) throw new GateClosedError(evaluation);

  const identity = await withUser(ownerId, async (client) => {
    const result = await client.query<{ id: string }>(
      `select id from agent_identities
        where id = $1::uuid and owner_user_id = $2`,
      [agentIdentityId, ownerId],
    );
    return result.rows[0]?.id ?? null;
  });
  if (!identity) throw new Error("agent identity not found for this owner");

  const secret = `bp_${randomBytes(32).toString("base64url")}`;
  const keyHash = createHash("sha256").update(secret, "utf8").digest("hex");
  const normalized = normalizeScopes(scopes);

  const rows = await withUser(ownerId, async (client) => {
    const result = await client.query<{ id: string }>(
      `insert into agent_keys (name, key_hash, scopes, created_by, agent_identity_id, expires_at)
       values ($1,$2,$3::text[],$4,$5,$6)
       returning id`,
      [name.trim(), keyHash, normalized, ownerId, identity, expiresAt ?? null],
    );
    const row = result.rows[0];
    if (!row) throw new Error("agent key was not created");
    await recordAudit(
      {
        action: "agent_key.create",
        via: "app",
        key: row.id,
        detail: { name: name.trim(), scopes: normalized },
      },
      { client, userId: ownerId },
    ).catch((failure) => {
      console.error("agent key create audit failed", failure);
    });
    return result.rows;
  });

  if (!rows[0]) throw new Error("agent key was not created");
  return { id: rows[0].id, secret, scopes: normalized };
}

export async function revokeAgentKey(ownerId: string, id: string): Promise<void> {
  await withUser(ownerId, async (client) => {
    await client.query(
      `update agent_keys set revoked_at = now()
        where id = $1 and revoked_at is null`,
      [id],
    );
    await recordAudit(
      { action: "agent_key.revoke", via: "app", key: id },
      { client, userId: ownerId },
    ).catch((failure) => {
      console.error("agent key revoke audit failed", failure);
    });
  });
}

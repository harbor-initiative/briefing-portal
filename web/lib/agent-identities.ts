import { withUser } from "@/lib/db";

export type AgentIdentitySummary = {
  id: string;
  name: string;
};

/**
 * Thrown when an inline identity name collides with the owner's unique name
 * index (0019: unique per owner on lower(btrim(name))). The key form maps it
 * to "select the existing identity or choose another name".
 */
export class AgentIdentityNameTakenError extends Error {
  constructor(public readonly name: string) {
    super(`agent identity name already exists: ${name}`);
    this.name = "AgentIdentityNameTakenError";
  }
}

/** The owner's identities, for the key form's selector. */
export async function listAgentIdentities(
  ownerId: string,
): Promise<AgentIdentitySummary[]> {
  return withUser(ownerId, async (client) => {
    const result = await client.query<{ id: string; name: string }>(
      `select id, name
         from agent_identities
        where owner_user_id = $1
        order by lower(btrim(name)), name`,
      [ownerId],
    );
    return result.rows;
  });
}

/** One identity by id, scoped to the owner. Null when absent or foreign. */
export async function findAgentIdentity(
  ownerId: string,
  identityId: string,
): Promise<AgentIdentitySummary | null> {
  return withUser(ownerId, async (client) => {
    const result = await client.query<{ id: string; name: string }>(
      `select id, name
         from agent_identities
        where id = $1::uuid and owner_user_id = $2`,
      [identityId, ownerId],
    );
    return result.rows[0] ?? null;
  });
}

/**
 * Create an identity inline (the key form's "name a new identity" path).
 * The name is unique per owner; a collision throws AgentIdentityNameTakenError
 * so the form can point at the existing row instead of duplicating it.
 */
export async function createAgentIdentity(
  ownerId: string,
  name: string,
): Promise<AgentIdentitySummary> {
  const trimmed = name.trim();
  return withUser(ownerId, async (client) => {
    try {
      const result = await client.query<{ id: string; name: string }>(
        `insert into agent_identities (owner_user_id, name)
         values ($1, $2)
         returning id, name`,
        [ownerId, trimmed],
      );
      const row = result.rows[0];
      if (!row) throw new Error("agent identity was not created");
      return row;
    } catch (error) {
      // withUser rolls the transaction back when this re-throws; never return
      // a value from a catch inside an aborted transaction.
      if (
        typeof error === "object" &&
        error !== null &&
        (error as { code?: string }).code === "23505"
      ) {
        throw new AgentIdentityNameTakenError(trimmed);
      }
      throw error;
    }
  });
}
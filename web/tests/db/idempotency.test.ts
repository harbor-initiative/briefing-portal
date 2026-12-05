/**
 * 0002 idempotency contract: insert-first reservation, in-progress lease,
 * replay of a redacted body, request mismatch, retryable failure, lease and
 * retention expiry, and the unauthenticated state.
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
  const keyName = `idem-key-${randomUUID()}`;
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

type Reservation = {
  state: string;
  response_status: number | null;
  response_body: unknown;
  reservation_expires_at: Date | null;
  expires_at: Date | null;
};

async function reserve(
  agentKeyId: string,
  key: string,
  requestHash: string,
): Promise<Reservation> {
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", agentKeyId },
    (client) =>
      client.query<Reservation>(
        "select * from public.app_idempotency_reserve($1, $2)",
        [key, requestHash],
      ),
  );
  return result.rows[0]!;
}

async function complete(
  agentKeyId: string,
  key: string,
  requestHash: string,
  status: number,
  body: unknown,
): Promise<boolean> {
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", agentKeyId },
    (client) =>
      client.query<{ completed: boolean }>(
        "select public.app_idempotency_complete($1, $2, $3, $4::jsonb) as completed",
        [key, requestHash, status, JSON.stringify(body)],
      ),
  );
  return result.rows[0]!.completed;
}

async function fail(
  agentKeyId: string,
  key: string,
  requestHash: string,
): Promise<boolean> {
  const result = await withRequestRole(
    appPool,
    { role: "authenticated", agentKeyId },
    (client) =>
      client.query<{ failed: boolean }>(
        "select public.app_idempotency_fail($1, $2) as failed",
        [key, requestHash],
      ),
  );
  return result.rows[0]!.failed;
}

async function insertRow(options: {
  agentKeyId: string;
  key: string;
  requestHash: string;
  status: "reserved" | "completed" | "failed";
  reservationExpiresAt: Date | null;
  completedAt?: Date | null;
  expiresAt: Date;
}): Promise<void> {
  await migrateAsIngest((client) =>
    client.query(
      `insert into public.idempotency_keys
         (agent_key_id, key, request_hash, status, reservation_expires_at,
          response_status, response_body, completed_at, expires_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        options.agentKeyId,
        options.key,
        options.requestHash,
        options.status,
        options.reservationExpiresAt,
        options.status === "completed" ? 201 : null,
        options.status === "completed" ? JSON.stringify({ ok: true }) : null,
        options.completedAt ?? null,
        options.expiresAt,
      ],
    ),
  );
}

beforeAll(async () => {
  ownerId = await ensureOwner();
  await ensureGate();
});

afterAll(async () => {
  // idempotency_keys cascades from agent_keys, but the request role may not
  // delete them; clear them with the worker role first.
  if (agentIds.length > 0) {
    await migrateAsIngest((client) =>
      client.query(
        "delete from public.idempotency_keys where agent_key_id = any($1::uuid[])",
        [agentIds],
      ),
    );
  }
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

describe("reservation lifecycle", () => {
  it("reserves, reports in_progress, completes, replays and reports a mismatch", async () => {
    const key = await createAgent(["content"]);
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/briefings body");

    const reserved = await reserve(key, idemKey, requestHash);
    expect(reserved.state).toBe("reserved");
    expect(reserved.response_status).toBeNull();
    expect(reserved.response_body).toBeNull();
    expect(reserved.reservation_expires_at!.getTime()).toBeGreaterThan(Date.now());
    expect(reserved.expires_at!.getTime()).toBeGreaterThan(
      reserved.reservation_expires_at!.getTime(),
    );

    const inProgress = await reserve(key, idemKey, requestHash);
    expect(inProgress.state).toBe("in_progress");
    expect(inProgress.reservation_expires_at?.getTime()).toBe(
      reserved.reservation_expires_at?.getTime(),
    );

    // Redaction is the application's contract; the database only stores the
    // body it is handed, so a body without a plaintext token is valid.
    const redacted = {
      share_id: randomUUID(),
      url: "/a/redacted-link",
      expires_at: new Date(Date.now() + 60_000).toISOString(),
    };
    expect(await complete(key, idemKey, requestHash, 201, redacted)).toBe(true);
    expect(await complete(key, idemKey, requestHash, 500, {})).toBe(false);

    const replay = await reserve(key, idemKey, requestHash);
    expect(replay.state).toBe("replay");
    expect(replay.response_status).toBe(201);
    expect(replay.response_body).toEqual(redacted);

    const mismatch = await reserve(key, idemKey, sha256Hex("PUT /other"));
    expect(mismatch.state).toBe("mismatch");
    expect(mismatch.response_status).toBe(201);
    expect(mismatch.response_body).toEqual(redacted);

    const stored = await migrateAsIngest((client) =>
      client.query<{
        status: string;
        response_status: number;
        response_body: unknown;
        reservation_expires_at: Date | null;
        completed_at: Date | null;
        expires_at: Date;
      }>(
        `select status, response_status, response_body,
                reservation_expires_at, completed_at, expires_at
           from public.idempotency_keys
          where agent_key_id = $1 and key = $2`,
        [key, idemKey],
      ),
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.status).toBe("completed");
    expect(stored.rows[0]!.response_status).toBe(201);
    expect(stored.rows[0]!.response_body).toEqual(redacted);
    expect(stored.rows[0]!.reservation_expires_at).toBeNull();
    expect(stored.rows[0]!.completed_at).not.toBeNull();
    const retention = stored.rows[0]!.expires_at.getTime() - Date.now();
    expect(retention).toBeGreaterThan(23 * 60 * 60_000);
    expect(retention).toBeLessThanOrEqual(24 * 60 * 60_000 + 5_000);
  });

  it("stores a redacted body without requiring token-shaped fields", async () => {
    const key = await createAgent(["content"]);
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/briefings/example/share");
    const body = { share_id: randomUUID(), url: "/a/opaque" };

    expect(await reserve(key, idemKey, requestHash)).toMatchObject({
      state: "reserved",
    });
    expect(await complete(key, idemKey, requestHash, 201, body)).toBe(true);

    const replay = await reserve(key, idemKey, requestHash);
    expect(replay.state).toBe("replay");
    expect(replay.response_body).toEqual(body);
    expect(replay.response_body).not.toHaveProperty("token");
  });
});

describe("failure and expiry", () => {
  it("releases a failed reservation for a fresh attempt", async () => {
    const key = await createAgent(["content"]);
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/requests body");

    expect((await reserve(key, idemKey, requestHash)).state).toBe("reserved");
    expect(await fail(key, idemKey, requestHash)).toBe(true);
    expect(await fail(key, idemKey, sha256Hex("different"))).toBe(false);

    const failed = await migrateAsIngest((client) =>
      client.query<{ status: string; reservation_expires_at: Date | null }>(
        "select status, reservation_expires_at from public.idempotency_keys where agent_key_id = $1 and key = $2",
        [key, idemKey],
      ),
    );
    expect(failed.rows).toEqual([
      { status: "failed", reservation_expires_at: null },
    ]);

    const retried = await reserve(key, idemKey, requestHash);
    expect(retried.state).toBe("reserved");
    expect(await complete(key, idemKey, requestHash, 200, { ok: true })).toBe(
      true,
    );
    expect((await reserve(key, idemKey, requestHash)).state).toBe("replay");
  });

  it("reclaims an expired reservation lease", async () => {
    const key = await createAgent(["content"]);
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/briefings/slow");

    await insertRow({
      agentKeyId: key,
      key: idemKey,
      requestHash,
      status: "reserved",
      reservationExpiresAt: new Date(Date.now() - 60_000),
      expiresAt: new Date(Date.now() + 60 * 60_000),
    });

    const reclaimed = await reserve(key, idemKey, requestHash);
    expect(reclaimed.state).toBe("reserved");
    expect(reclaimed.reservation_expires_at!.getTime()).toBeGreaterThan(
      Date.now(),
    );

    const stored = await migrateAsIngest((client) =>
      client.query<{ status: string; reservation_expires_at: Date }>(
        "select status, reservation_expires_at from public.idempotency_keys where agent_key_id = $1 and key = $2",
        [key, idemKey],
      ),
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.status).toBe("reserved");
    expect(stored.rows[0]!.reservation_expires_at.getTime()).toBeGreaterThan(
      Date.now(),
    );
  });

  it("replaces a row past its retention deadline", async () => {
    const key = await createAgent(["content"]);
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/briefings/expired");

    await insertRow({
      agentKeyId: key,
      key: idemKey,
      requestHash,
      status: "completed",
      reservationExpiresAt: null,
      completedAt: new Date(Date.now() - 25 * 60 * 60_000),
      expiresAt: new Date(Date.now() - 60_000),
    });

    const reserved = await reserve(key, idemKey, requestHash);
    expect(reserved.state).toBe("reserved");

    const stored = await migrateAsIngest((client) =>
      client.query<{ status: string; expires_at: Date }>(
        "select status, expires_at from public.idempotency_keys where agent_key_id = $1 and key = $2",
        [key, idemKey],
      ),
    );
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]!.status).toBe("reserved");
    expect(stored.rows[0]!.expires_at.getTime()).toBeGreaterThan(Date.now());
  });
});

describe("authorisation", () => {
  it("returns unauthorized for an authenticated session with no agent key", async () => {
    const idemKey = `idem-${randomUUID()}`;
    const requestHash = sha256Hex("POST /api/v1/briefings");
    const result = await withRequestRole(
      appPool,
      { role: "authenticated", userId: ownerId },
      (client) =>
        client.query<Reservation>(
          "select * from public.app_idempotency_reserve($1, $2)",
          [idemKey, requestHash],
        ),
    );
    expect(result.rows[0]!.state).toBe("unauthorized");
    expect(result.rows[0]!.response_status).toBeNull();

    const stored = await migrateAsIngest((client) =>
      client.query<{ count: string }>(
        "select count(*)::text as count from public.idempotency_keys where key = $1",
        [idemKey],
      ),
    );
    expect(stored.rows[0]!.count).toBe("0");
  });

  it("denies direct writes to the reservation table", async () => {
    const key = await createAgent(["content"]);
    await expect(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query(
          `insert into public.idempotency_keys
             (agent_key_id, key, request_hash, status, expires_at)
           values ($1, $2, $3, 'completed', now() + interval '1 hour')`,
          [key, `idem-${randomUUID()}`, sha256Hex("forged")],
        ),
      ),
    ).rejects.toThrow(/permission denied for table idempotency_keys/);
  });
});

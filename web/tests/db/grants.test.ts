/**
 * 0002/0003 setup, gate, rate-limit and publish-only contracts.
 *
 * Setup is a one-shot instance state, so the harness owner is shared scratch
 * setup created idempotently. Tests that must observe a closed gate or a gate
 * transition do it in a transaction that is always rolled back, which keeps
 * the committed gate open for parallel test files. Rate-limit fixtures use
 * unique buckets and are deleted in afterAll.
 */
import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createPool,
  withRequestRole,
  withRollback,
  withTransaction,
  type RequestIdentity,
} from "../harness/db";
import { fixtureEmail, fixtureToken } from "../harness/fixtures";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

const SETUP_LOCK = 731_112_045;
const HARNESS_OWNER_EMAIL = "db-harness-owner@example.test";

let ownerId = "";

const memberIds: string[] = [];
const agentIds: string[] = [];
const itemIds: string[] = [];
const buckets: string[] = [];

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

/** Run as a request role inside a transaction that is always rolled back. */
async function inRolledBackRole<T>(
  identity: RequestIdentity,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return withRollback(appPool, async (client) => {
    await client.query("select set_config('app.user_id', $1, true)", [
      identity.userId ?? "",
    ]);
    await client.query("select set_config('app.agent_key_id', $1, true)", [
      identity.agentKeyId ?? "",
    ]);
    await client.query(`set local role ${identity.role}`);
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

async function createMember(): Promise<{ id: string; email: string }> {
  const email = fixtureEmail("gate-member");
  const result = await authPool.query<{ id: string; email: string }>(
    `insert into public.users (email, name)
     values ($1, 'Gate Member') returning id, email`,
    [email],
  );
  const member = result.rows[0]!;
  memberIds.push(member.id);
  return member;
}

async function createAgent(scopes: string[]): Promise<string> {
  const keyName = `gate-key-${randomUUID()}`;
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

type ItemFixture = {
  itemId: string;
  changesetId: string;
  slug: string;
};

async function createItem(
  options: {
    status?: "draft" | "published";
    createdByAgent?: string | null;
    createdBy?: string | null;
    title?: string;
    summary?: string;
  } = {},
): Promise<ItemFixture> {
  const slug = `gate-${randomUUID()}`;
  const fixture = await migrateAsIngest(async (client) => {
    const item = await client.query<{ id: string }>(
      `insert into public.items
         (slug, title, summary, type, status, created_by, created_by_agent)
       values ($1, $2, $3, 'report', $4, $5, $6)
       returning id`,
      [
        slug,
        options.title ?? "Gate Item",
        options.summary ?? "Summary",
        options.status ?? "draft",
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
        JSON.stringify([
          {
            path: "index.html",
            blob_key: `items/${slug}/c1/index.html`,
            sha256: "a".repeat(64),
            bytes: 11,
            contentType: "text/html",
            change: "add",
          },
        ]),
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

type GateState = { setup: boolean; enabled: boolean };

async function gateState(): Promise<GateState> {
  const result = await authPool.query<GateState>(
    `select public.app_setup_completed() as setup,
            public.app_agent_keys_enabled() as enabled`,
  );
  return result.rows[0]!;
}

type Consume = {
  allowed: boolean;
  remaining: number;
  retry_after_seconds: number;
  reset_at: Date;
};

async function consume(
  bucket: string,
  rawKey: string,
  limit: number,
  window: string,
): Promise<Consume> {
  const result = await withRequestRole(appPool, { role: "anon" }, (client) =>
    client.query<Consume>(
      "select * from public.app_rate_limit_consume($1, $2, $3, $4::interval)",
      [bucket, rawKey, limit, window],
    ),
  );
  return result.rows[0]!;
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
    if (buckets.length > 0) {
      await client.query(
        "delete from public.rate_limits where bucket = any($1::text[])",
        [buckets],
      );
    }
    if (agentIds.length > 0) {
      // The request role cannot delete these; clear them before the keys go.
      await client.query(
        "delete from public.idempotency_keys where agent_key_id = any($1::uuid[])",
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

describe("setup completion", () => {
  it("records the owner and refuses a second promotion or setup write", async () => {
    expect(await gateState()).toEqual({ setup: true, enabled: true });

    const before = await authPool.query<{
      completed_by: string;
      completed_at: string;
    }>(
      `select value #>> '{}' as completed_by,
              (select value #>> '{}' from public.instance_settings
                where key = 'setup_completed_at') as completed_at
         from public.instance_settings where key = 'setup_completed_by'`,
    );
    expect(before.rows[0]!.completed_by).toBe(ownerId);
    expect(Number.isNaN(Date.parse(before.rows[0]!.completed_at))).toBe(false);

    const member = await createMember();
    const denied = await rejection(
      authPool.query("select public.app_complete_setup($1)", [member.id]),
    );
    expect(denied.code).toBe("42501");
    expect(denied.message).toMatch(/setup is already complete/);

    const state = await authPool.query<{ is_owner: boolean; setup: boolean }>(
      `select (select is_owner from public.users where id = $1) as is_owner,
              public.app_setup_completed() as setup`,
      [member.id],
    );
    expect(state.rows[0]).toEqual({ is_owner: false, setup: true });

    const after = await authPool.query<{ completed_at: string }>(
      `select value #>> '{}' as completed_at from public.instance_settings
        where key = 'setup_completed_at'`,
    );
    expect(after.rows[0]!.completed_at).toBe(before.rows[0]!.completed_at);
  });
});

describe("auth_runtime user columns", () => {
  it("may update the adapter's columns but never is_owner or status", async () => {
    const member = await createMember();
    const newEmail = fixtureEmail("adapter-updated");

    const allowed = await authPool.query(
      `update public.users
          set name = 'Adapter Name',
              email = $2,
              "emailVerified" = now(),
              image = 'https://example.test/avatar.png'
        where id = $1`,
      [member.id, newEmail],
    );
    expect(allowed.rowCount).toBe(1);

    const updated = await authPool.query<{
      name: string;
      email: string;
      verified: boolean;
      image: string;
    }>(
      `select name, email, "emailVerified" is not null as verified, image
         from public.users where id = $1`,
      [member.id],
    );
    expect(updated.rows[0]).toEqual({
      name: "Adapter Name",
      email: newEmail,
      verified: true,
      image: "https://example.test/avatar.png",
    });

    const promote = await rejection(
      authPool.query("update public.users set is_owner = true where id = $1", [
        member.id,
      ]),
    );
    expect(promote.code).toBe("42501");
    expect(promote.message).toMatch(/permission denied/);

    const suspend = await rejection(
      authPool.query(
        "update public.users set status = 'suspended' where id = $1",
        [member.id],
      ),
    );
    expect(suspend.code).toBe("42501");
    expect(suspend.message).toMatch(/permission denied/);

    const mixed = await rejection(
      authPool.query(
        `update public.users set name = 'Mixed Update', is_owner = true where id = $1`,
        [member.id],
      ),
    );
    expect(mixed.code).toBe("42501");

    const untouched = await authPool.query<{ name: string; is_owner: boolean; status: string }>(
      "select name, is_owner, status from public.users where id = $1",
      [member.id],
    );
    expect(untouched.rows[0]).toEqual({
      name: "Adapter Name",
      is_owner: false,
      status: "active",
    });

    const forgedEmail = fixtureEmail("adapter-forged-owner");
    const insertOwner = await rejection(
      authPool.query(
        `insert into public.users (email, name, is_owner)
         values ($1, 'Forged', true)`,
        [forgedEmail],
      ),
    );
    expect(insertOwner.code).toBe("42501");
    const forged = await authPool.query<{ count: string }>(
      "select count(*)::text as count from public.users where email = $1",
      [forgedEmail],
    );
    expect(forged.rows[0]!.count).toBe("0");
  });
});

describe("agent gate conditions", () => {
  it("is false unless setup and agent_keys_enabled are both true", async () => {
    await withRollback(migratePool, async (client) => {
      await client.query("set local role ingest_runtime");

      const read = async (): Promise<GateState> => {
        const result = await client.query<GateState>(
          `select public.app_setup_completed() as setup,
                  public.app_agent_keys_enabled() as enabled`,
        );
        return result.rows[0]!;
      };

      expect(await read()).toEqual({ setup: true, enabled: true });

      await client.query(
        `delete from public.instance_settings
          where key in ('setup_complete', 'setup_completed_at', 'agent_keys_enabled')`,
      );
      expect(await read()).toEqual({ setup: false, enabled: false });

      await client.query(
        `insert into public.instance_settings (key, value)
         values ('setup_complete', 'true'::jsonb)`,
      );
      expect(await read()).toEqual({ setup: true, enabled: false });

      await client.query(
        `insert into public.instance_settings (key, value)
         values ('agent_keys_enabled', 'false'::jsonb)`,
      );
      expect(await read()).toEqual({ setup: true, enabled: false });

      await client.query(
        `update public.instance_settings set value = 'true'::jsonb
          where key = 'agent_keys_enabled'`,
      );
      expect(await read()).toEqual({ setup: true, enabled: true });

      await client.query(
        `delete from public.instance_settings
          where key in ('setup_complete', 'setup_completed_at')`,
      );
      // The gate row is still true, but setup is gone: the gate stays closed.
      expect(await read()).toEqual({ setup: false, enabled: false });
    });

    expect(await gateState()).toEqual({ setup: true, enabled: true });
  });
});

describe("app_set_agent_gate", () => {
  it("is owner-only and records the transition in the audit log", async () => {
    const closeCommit = `gate-close-${randomUUID()}`;
    const openCommit = `gate-open-${randomUUID()}`;

    const observed = await inRolledBackRole(
      { role: "authenticated", userId: ownerId },
      async (client) => {
        const closed = await client.query<{ enabled: boolean }>(
          "select public.app_set_agent_gate(false, $1) as enabled",
          [closeCommit],
        );
        const afterClose = await client.query<{ enabled: boolean }>(
          "select public.app_agent_keys_enabled() as enabled",
        );
        const setting = await client.query<{ value: boolean }>(
          "select value::text::boolean as value from public.instance_settings where key = 'agent_keys_enabled'",
        );
        const opened = await client.query<{ enabled: boolean }>(
          "select public.app_set_agent_gate(true, $1) as enabled",
          [openCommit],
        );
        const audit = await client.query<{
          action: string;
          actor_id: string;
          via: string;
          gate_commit: string;
        }>(
          `select action, actor_id, via, detail ->> 'gate_commit' as gate_commit
             from public.access_log
            where detail ->> 'gate_commit' = any($1::text[])
            order by id`,
          [[closeCommit, openCommit]],
        );
        return {
          closed: closed.rows[0]!.enabled,
          afterClose: afterClose.rows[0]!.enabled,
          setting: setting.rows[0]!.value,
          opened: opened.rows[0]!.enabled,
          audit: audit.rows,
        };
      },
    );

    expect(observed.closed).toBe(false);
    expect(observed.afterClose).toBe(false);
    expect(observed.setting).toBe(false);
    expect(observed.opened).toBe(true);
    expect(observed.audit).toEqual([
      {
        action: "agent_gate_close",
        actor_id: ownerId,
        via: "app",
        gate_commit: closeCommit,
      },
      {
        action: "agent_gate_open",
        actor_id: ownerId,
        via: "app",
        gate_commit: openCommit,
      },
    ]);

    // Rolled back: the committed gate is still open for the other files.
    expect(await gateState()).toEqual({ setup: true, enabled: true });

    const member = await createMember();
    const memberDenied = await rejection(
      withRequestRole(appPool, { role: "authenticated", userId: member.id }, (client) =>
        client.query("select public.app_set_agent_gate(false, 'member-close')"),
      ),
    );
    expect(memberDenied.code).toBe("42501");
    expect(memberDenied.message).toMatch(/not permitted/);

    const anonDenied = await rejection(
      withRequestRole(appPool, { role: "anon" }, (client) =>
        client.query("select public.app_set_agent_gate(false, 'anon-close')"),
      ),
    );
    expect(anonDenied.code).toBe("42501");
    expect(anonDenied.message).toMatch(/permission denied for function app_set_agent_gate/);

    expect(await gateState()).toEqual({ setup: true, enabled: true });
  });
});

describe("rate limits", () => {
  it("allows up to the limit, denies beyond it and reports retry data", async () => {
    const bucket = `login_address_${randomUUID().slice(0, 8)}`;
    const rawKey = `reader-${randomUUID()}@example.test`;
    buckets.push(bucket);

    const first = await consume(bucket, rawKey, 3, "1 day");
    const second = await consume(bucket, rawKey, 3, "1 day");
    const third = await consume(bucket, rawKey, 3, "1 day");
    const fourth = await consume(bucket, rawKey, 3, "1 day");

    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(2);
    expect(second).toMatchObject({ allowed: true, remaining: 1 });
    expect(third).toMatchObject({ allowed: true, remaining: 0 });
    expect(fourth.allowed).toBe(false);
    expect(fourth.remaining).toBe(0);
    expect(fourth.retry_after_seconds).toBeGreaterThanOrEqual(1);
    expect(fourth.retry_after_seconds).toBeLessThanOrEqual(86_400);
    expect(fourth.reset_at).toBeInstanceOf(Date);
    expect(fourth.reset_at.getTime()).toBe(first.reset_at.getTime());
    expect(fourth.reset_at.getTime()).toBe(second.reset_at.getTime());

    // A separate raw identifier has its own counter in the same bucket.
    const otherKey = `other-${randomUUID()}@example.test`;
    const other = await consume(bucket, otherKey, 1, "1 day");
    expect(other).toMatchObject({ allowed: true, remaining: 0 });

    const stored = await migrateAsIngest(async (client) => {
      const rows = await client.query<{ key_hash: string; count: number }>(
        "select key_hash, count from public.rate_limits where bucket = $1 order by key_hash",
        [bucket],
      );
      const raw = await client.query<{ count: string }>(
        "select count(*)::text as count from public.rate_limits where key_hash = $1",
        [rawKey],
      );
      return { rows: rows.rows, raw: raw.rows[0]!.count };
    });
    expect(stored.rows).toHaveLength(2);
    expect(stored.rows.map((row) => row.key_hash).sort()).toEqual(
      [sha256Hex(rawKey), sha256Hex(otherKey)].sort(),
    );
    expect(stored.rows.find((row) => row.key_hash === sha256Hex(rawKey))!.count).toBe(4);
    expect(stored.rows.find((row) => row.key_hash === sha256Hex(otherKey))!.count).toBe(1);
    expect(stored.raw).toBe("0");
  });

  it("consumes atomically under concurrent callers", async () => {
    const bucket = `agent_key_${randomUUID().slice(0, 8)}`;
    const rawKey = `key-${randomUUID()}`;
    buckets.push(bucket);
    const concurrentPool = createPool("app", 6);

    try {
      const attempts = await Promise.all(
        Array.from({ length: 6 }, () =>
          withRequestRole(concurrentPool, { role: "anon" }, async (client) => {
            const result = await client.query<Consume>(
              "select * from public.app_rate_limit_consume($1, $2, $3, $4::interval)",
              [bucket, rawKey, 4, "7 days"],
            );
            return result.rows[0]!;
          }),
        ),
      );

      expect(attempts.filter((attempt) => attempt.allowed)).toHaveLength(4);
      expect(attempts.filter((attempt) => !attempt.allowed)).toHaveLength(2);

      const stored = await migrateAsIngest(async (client) => {
        const rows = await client.query<{ count: number }>(
          "select count from public.rate_limits where bucket = $1 and key_hash = $2",
          [bucket, sha256Hex(rawKey)],
        );
        return rows.rows[0]!.count;
      });
      expect(stored).toBe(6);
    } finally {
      await concurrentPool.end();
    }
  });

  it("deletes expired rate-limit and idempotency rows during cleanup", async () => {
    const liveBucket = `cleanup_live_${randomUUID().slice(0, 8)}`;
    const deadBucket = `cleanup_dead_${randomUUID().slice(0, 8)}`;
    buckets.push(liveBucket, deadBucket);
    const key = await createAgent(["content"]);
    const liveKey = `idem-live-${randomUUID()}`;
    const deadKey = `idem-dead-${randomUUID()}`;

    await migrateAsIngest(async (client) => {
      await client.query(
        `insert into public.rate_limits (bucket, key_hash, window_start, count, expires_at)
         values ($1, $2, now() - interval '2 hours', 1, now() - interval '1 hour'),
                ($3, $2, now() - interval '1 hour', 1, now() + interval '1 hour')`,
        [deadBucket, sha256Hex(fixtureToken()), liveBucket],
      );
      await client.query(
        `insert into public.idempotency_keys
           (agent_key_id, key, request_hash, status, expires_at)
         values ($1, $2, $3, 'completed', now() - interval '1 hour'),
                ($1, $4, $3, 'completed', now() + interval '1 hour')`,
        [key, deadKey, sha256Hex("cleanup"), liveKey],
      );
    });

    await withRollback(migratePool, async (client) => {
      await client.query("set local role ingest_runtime");
      await client.query("select * from public.app_cleanup_expired()");

      const rates = await client.query<{ bucket: string }>(
        "select bucket from public.rate_limits where bucket = any($1::text[]) order by bucket",
        [[liveBucket, deadBucket]],
      );
      expect(rates.rows).toEqual([{ bucket: liveBucket }]);

      const idempotency = await client.query<{ key: string }>(
        "select key from public.idempotency_keys where agent_key_id = $1 order by key",
        [key],
      );
      expect(idempotency.rows).toEqual([{ key: liveKey }]);
    });

    // Cleanup was rolled back, so the expired rows still need deleting.
    await migrateAsIngest(async (client) => {
      await client.query(
        "delete from public.idempotency_keys where agent_key_id = $1",
        [key],
      );
    });
  });
});

describe("publish-only agent", () => {
  it("may change lifecycle fields but not content metadata or ownership", async () => {
    const key = await createAgent(["publish"]);
    const item = await createItem({
      status: "draft",
      createdByAgent: key,
      title: "Original title",
      summary: "Original summary",
    });

    const published = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: key },
      async (client) => {
        const result = await client.query(
          `update public.items
              set status = 'published', published_at = now()
            where id = $1`,
          [item.itemId],
        );
        return result.rowCount;
      },
    );
    expect(published).toBe(1);

    const afterPublish = await migrateAsIngest((client) =>
      client.query<{ status: string; published_at: Date | null }>(
        "select status, published_at from public.items where id = $1",
        [item.itemId],
      ),
    );
    expect(afterPublish.rows[0]!.status).toBe("published");
    expect(afterPublish.rows[0]!.published_at).not.toBeNull();

    const title = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.items set title = 'Hacked' where id = $1", [
          item.itemId,
        ]),
      ),
    );
    expect(title.code).toBe("42501");
    expect(title.message).toMatch(/publish-only keys may change only lifecycle fields/);

    const summary = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.items set summary = 'Hacked' where id = $1", [
          item.itemId,
        ]),
      ),
    );
    expect(summary.code).toBe("42501");
    expect(summary.message).toMatch(/publish-only keys may change only lifecycle fields/);

    const pointer = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query(
          "update public.items set current_changeset_id = null where id = $1",
          [item.itemId],
        ),
      ),
    );
    expect(pointer.code).toBe("42501");
    expect(pointer.message).toMatch(/publish-only keys may change only lifecycle fields/);

    const ownership = await rejection(
      withRequestRole(appPool, { role: "authenticated", agentKeyId: key }, (client) =>
        client.query("update public.items set created_by = $2 where id = $1", [
          item.itemId,
          ownerId,
        ]),
      ),
    );
    expect(ownership.code).toBe("42501");
    expect(ownership.message).toMatch(/ownership|publish-only/);

    const stored = await migrateAsIngest((client) =>
      client.query<{
        title: string;
        summary: string;
        current_changeset_id: string;
        created_by: string | null;
      }>(
        `select title, summary, current_changeset_id, created_by
           from public.items where id = $1`,
        [item.itemId],
      ),
    );
    expect(stored.rows[0]).toEqual({
      title: "Original title",
      summary: "Original summary",
      current_changeset_id: item.changesetId,
      created_by: null,
    });

    // Lifecycle changes stay allowed after publication.
    const archived = await withRequestRole(
      appPool,
      { role: "authenticated", agentKeyId: key },
      async (client) => {
        const result = await client.query(
          "update public.items set status = 'archived' where id = $1",
          [item.itemId],
        );
        return result.rowCount;
      },
    );
    expect(archived).toBe(1);
    const finalStatus = await migrateAsIngest((client) =>
      client.query<{ status: string }>(
        "select status from public.items where id = $1",
        [item.itemId],
      ),
    );
    expect(finalStatus.rows[0]!.status).toBe("archived");
  });
});

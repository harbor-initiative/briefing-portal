/**
 * Agent API HTTP evidence: a live key reads its own draft, a second key cannot
 * see it, and an oversized body is refused before it is buffered.
 *
 * Runs against a local `next dev` from the HTTP harness and the Docker
 * Postgres from `web/scripts/test-db.sh`.
 */
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { JSON_BODY_LIMIT_BYTES } from "../../lib/http";
import { createPool } from "../harness/db";
import {
  createAgentKeyFixture,
  createBundleFixture,
  deleteItemFixtures,
  ensureOwnerFixture,
  openAgentGateFixture,
  withIngest,
  type OwnerFixture,
} from "../harness/fixtures";
import {
  appRequest,
  startNextServer,
  type NextServer,
} from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_DIR = ".next-http-agent";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let owner: OwnerFixture;
let server: NextServer | undefined;
const itemIds: string[] = [];
const keyCleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  owner = await ensureOwnerFixture(authPool);
  await openAgentGateFixture(appPool, owner.id);
  server = await startNextServer({
    timeoutMs: 180_000,
    env: { AGENT_KEYS_ALLOWED: "true", NEXT_DIST_DIR: DIST_DIR },
  });
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
  process.env.CONTENT_ORIGIN = `http://content.localhost:${new URL(server.baseUrl).port}`;
  process.env.CONTENT_TEST_URL = server.baseUrl;
}, 240_000);

afterAll(async () => {
  await server?.stop();
  await deleteItemFixtures(migratePool, itemIds);
  for (const cleanup of keyCleanups) await cleanup();
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("agent item reach", () => {
  it("lets a key read its own draft but not another key's draft", async () => {
    const keyA = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read", "content"],
    });
    const keyB = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read"],
    });
    keyCleanups.push(keyA.cleanup, keyB.cleanup);

    const draft = await createBundleFixture(migratePool, {
      status: "draft",
      title: "Private draft",
      createdByAgent: keyA.id,
    });
    itemIds.push(draft.itemId);

    const own = await appRequest(`/api/v1/briefings/${draft.slug}`, {
      headers: { authorization: `Bearer ${keyA.secret}` },
    });
    expect(own.status).toBe(200);
    expect(JSON.parse(own.body).data.slug).toBe(draft.slug);
    expect(JSON.parse(own.body).data.title).toBe("Private draft");

    const other = await appRequest(`/api/v1/briefings/${draft.slug}`, {
      headers: { authorization: `Bearer ${keyB.secret}` },
    });
    expect(other.status).toBe(404);
    expect(JSON.parse(other.body).error.code).toBe("not_found");
    expect(other.body).not.toContain("Private draft");

    const otherList = await appRequest("/api/v1/briefings?limit=100", {
      headers: { authorization: `Bearer ${keyB.secret}` },
    });
    expect(otherList.status).toBe(200);
    const visible = JSON.parse(otherList.body).data as Array<{ slug: string }>;
    expect(visible.some((item) => item.slug === draft.slug)).toBe(false);
  }, 60_000);

  it("refuses an oversized agent body with 413 before reading it", async () => {
    const key = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read", "content"],
    });
    keyCleanups.push(key.cleanup);

    const response = await appRequest("/api/v1/briefings", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.secret}`,
        "content-type": "application/json",
      },
      // A real over-cap body proves the server rejects it rather than hanging
      // on a declared length that never arrives.
      body: Buffer.alloc(JSON_BODY_LIMIT_BYTES + 1, 0x20),
    });

    expect(response.status).toBe(413);
    expect(JSON.parse(response.body).error.code).toBe("payload_too_large");
    expect(response.headers["set-cookie"]).toBeUndefined();
  }, 60_000);

  it("admits a body at the cap and fails it as invalid JSON, not 413", async () => {
    const key = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read", "content"],
    });
    keyCleanups.push(key.cleanup);

    // Exactly at JSON_BODY_LIMIT_BYTES: the bounded reader admits the body, so
    // the framework cap is a boundary above the API cap, not a blanket refusal.
    const response = await appRequest("/api/v1/briefings", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.secret}`,
        "content-type": "application/json",
      },
      body: Buffer.alloc(JSON_BODY_LIMIT_BYTES, 0x20),
    });

    expect(response.status).toBe(400);
    expect(JSON.parse(response.body).error.code).toBe("invalid_request");
  }, 60_000);
});

describe("agent create-only source-date field", () => {
  it("carries honorSourceDate on create and ignores it on update", async () => {
    const key = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read", "content"],
    });
    keyCleanups.push(key.cleanup);

    const slug = `source-date-${randomUUID().slice(0, 8)}`;
    const created = await appRequest("/api/v1/briefings", {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        slug,
        title: "Source-date create",
        html: "<h1>Source-date create</h1><p>Migration 0020 evidence.</p>",
        honorSourceDate: true,
      }),
    });
    expect(created.status).toBe(201);
    const body = JSON.parse(created.body) as {
      data: {
        id: string;
        slug: string;
        honorSourceDate: boolean;
        sourceDate: string | null;
        activityAt: string | null;
      };
    };
    itemIds.push(body.data.id);
    expect(body.data.honorSourceDate).toBe(true);
    // The API create path has no source file: the switch records nothing and
    // the item starts at arrival.
    expect(body.data.sourceDate).toBeNull();
    expect(body.data.activityAt).toBeTruthy();

    const stored = await withIngest(migratePool, (client) =>
      client.query<{
        honor_source_date: boolean;
        source_date: Date | null;
        activity_at: Date;
        created_at: Date;
      }>(
        "select honor_source_date, source_date, activity_at, created_at from public.items where id = $1::uuid",
        [body.data.id],
      ),
    );
    const row = stored.rows[0]!;
    expect(row.honor_source_date).toBe(true);
    expect(row.source_date).toBeNull();
    // The create path inserts and then sets current_changeset_id in the same
    // transaction; the unchanged changeset rule moves the key a few
    // milliseconds past created_at. Both are arrival: the item did not start
    // at a source date (there is none) and nothing retime it.
    const driftMs = row.activity_at.getTime() - row.created_at.getTime();
    expect(Math.abs(driftMs)).toBeLessThan(60_000);

    // Create-only: the update schema does not accept honorSourceDate, so a
    // PUT that carries the field cannot flip the stored switch.
    const updated = await appRequest(`/api/v1/briefings/${slug}`, {
      method: "PUT",
      headers: {
        authorization: `Bearer ${key.secret}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Source-date create renamed",
        html: "<h1>Source-date create renamed</h1><p>Migration 0020 evidence.</p>",
        honorSourceDate: false,
      }),
    });
    expect(updated.status).toBe(200);

    const after = await withIngest(migratePool, (client) =>
      client.query<{ honor_source_date: boolean; source_date: Date | null }>(
        "select honor_source_date, source_date from public.items where id = $1::uuid",
        [body.data.id],
      ),
    );
    expect(after.rows[0]!.honor_source_date).toBe(true);
    expect(after.rows[0]!.source_date).toBeNull();
  }, 60_000);
});

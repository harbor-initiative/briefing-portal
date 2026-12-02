/**
 * Agent API HTTP evidence: a live key reads its own draft, a second key cannot
 * see it, and an oversized body is refused before it is buffered.
 *
 * Runs against a local `next dev` from the HTTP harness and the Docker
 * Postgres from `web/scripts/test-db.sh`.
 */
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
    expect(response.headers["set-cookie"]).toBeUndefined();
  }, 60_000);
});

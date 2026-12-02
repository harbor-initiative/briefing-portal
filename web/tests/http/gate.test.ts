/**
 * HTTP containment evidence for the agent-key gate (requirement).
 *
 * An existing, otherwise-valid key must return the same uniform 401 as an
 * unknown key when either half of the gate is closed:
 *
 *   1. the deploy flag `AGENT_KEYS_ALLOWED` is false, while the database gate
 *      is open;
 *   2. the database gate is closed, while the deploy flag is true.
 *
 * Two servers are needed because the deploy flag is a process-level value. The
 * scratch owner, the key and the open database gate are shared fixtures and are
 * removed in `afterAll`; the gate is reopened before the key is deleted.
 */
import { randomInt } from "node:crypto";
import path from "node:path";
import { rm } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool, withRequestRole } from "../harness/db";
import {
  createAgentKeyFixture,
  ensureOwnerFixture,
  fixtureToken,
  type AgentKeyFixture,
  type OwnerFixture,
} from "../harness/fixtures";
import {
  appRequest,
  startNextServer,
  type HttpResponse,
  type NextServer,
} from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** Both servers run sequentially, so one isolated dist directory is enough. */
const DIST_DIR = ".next-http-gate";

const appPool = createPool("app");
const authPool = createPool("auth");

let owner: OwnerFixture | undefined;
let existingKey: AgentKeyFixture | undefined;
let envClosedServer: NextServer | undefined;
let dbClosedServer: NextServer | undefined;

/** Non-routable source addresses so bearer-failure budgets never interfere. */
function uniqueAddress(): string {
  return `198.18.${randomInt(0, 255)}.${randomInt(1, 255)}`;
}

async function setGateOpen(open: boolean): Promise<void> {
  if (!owner) throw new Error("owner fixture is not ready");
  await withRequestRole(
    appPool,
    { role: "authenticated", userId: owner.id },
    (client) => client.query("select public.app_set_agent_gate($1, $2)", [open, "http-gate"]),
  );
}

function useServer(server: NextServer): void {
  const port = new URL(server.baseUrl).port;
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
  process.env.CONTENT_ORIGIN = `http://content.localhost:${port}`;
  process.env.CONTENT_TEST_URL = server.baseUrl;
}

function existingSecret(): string {
  if (!existingKey) throw new Error("agent key fixture is not ready");
  return existingKey.secret;
}

async function requestWithSecret(secret: string): Promise<HttpResponse> {
  return appRequest("/api/v1/briefings", {
    headers: {
      authorization: `Bearer ${secret}`,
      "x-forwarded-for": uniqueAddress(),
    },
  });
}

function expectUniformUnauthorized(response: HttpResponse, reference: HttpResponse): void {
  expect(response.status).toBe(401);
  expect(response.body).toBe(reference.body);
  expect(response.headers["www-authenticate"]).toBe('Bearer realm="agent"');
  expect(response.headers["content-type"]).toContain("application/json");
}

beforeAll(async () => {
  const fixture = await ensureOwnerFixture(authPool);
  owner = fixture;
  await setGateOpen(true);
  existingKey = await createAgentKeyFixture(appPool, fixture.id, { scopes: ["read"] });
  envClosedServer = await startNextServer({
    timeoutMs: 180_000,
    env: { AGENT_KEYS_ALLOWED: "false", NEXT_DIST_DIR: DIST_DIR },
  });
  useServer(envClosedServer);
}, 240_000);

afterAll(async () => {
  if (owner) await setGateOpen(true).catch(() => undefined);
  await envClosedServer?.stop();
  await dbClosedServer?.stop();
  await existingKey?.cleanup().catch(() => undefined);
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end()]);
}, 60_000);

describe("agent gate closed by the deploy environment", () => {
  it("returns the same 401 for an existing key and an unknown key", async () => {
    expect(envClosedServer, "env-closed server started").toBeDefined();
    // Keep the database half open: this test must isolate the deploy flag.
    await setGateOpen(true);

    const unknown = await requestWithSecret(fixtureToken(32));
    const existing = await requestWithSecret(existingSecret());

    expectUniformUnauthorized(unknown, existing);
    expect(existing.body).toBe(unknown.body);
    expect(JSON.parse(existing.body)).toEqual({
      error: { code: "unauthorized", message: "A valid agent key is required." },
    });
  }, 60_000);
});

describe("agent gate closed by the instance setting", () => {
  it("returns the same 401 for an existing key and an unknown key", async () => {
    await envClosedServer?.stop();
    envClosedServer = undefined;

    dbClosedServer = await startNextServer({
      timeoutMs: 180_000,
      env: { AGENT_KEYS_ALLOWED: "true", NEXT_DIST_DIR: DIST_DIR },
    });
    useServer(dbClosedServer);

    // Prove the key is valid with the gate open, so the 401 below is caused by
    // the closed database half and not by a broken fixture.
    const withGateOpen = await requestWithSecret(existingSecret());
    expect(withGateOpen.status, "key works while the gate is open").toBe(200);

    await setGateOpen(false);
    try {
      const unknown = await requestWithSecret(fixtureToken(32));
      const existing = await requestWithSecret(existingSecret());

      expectUniformUnauthorized(unknown, existing);
      expect(existing.body).toBe(unknown.body);
    } finally {
      await setGateOpen(true);
    }
  }, 240_000);
});

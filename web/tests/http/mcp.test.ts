import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../harness/db";
import {
  createAgentKeyFixture,
  ensureOwnerFixture,
  openAgentGateFixture,
  type OwnerFixture,
} from "../harness/fixtures";
import { appRequest, startNextServer, type NextServer } from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_DIR = ".next-http-mcp";
const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");
let owner: OwnerFixture;
let server: NextServer | undefined;
const cleanups: Array<() => Promise<void>> = [];

beforeAll(async () => {
  owner = await ensureOwnerFixture(authPool);
  await openAgentGateFixture(appPool, owner.id);
  server = await startNextServer({
    timeoutMs: 180_000,
    env: { AGENT_KEYS_ALLOWED: "true", NEXT_DIST_DIR: DIST_DIR },
  });
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
}, 240_000);

afterAll(async () => {
  await server?.stop();
  for (const cleanup of cleanups) await cleanup();
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

async function rpc(secret: string, body: unknown) {
  return appRequest("/api/mcp", {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify(body),
  });
}

describe("MCP streamable HTTP", () => {
  it("negotiates tools and serves an authenticated tool call", async () => {
    const key = await createAgentKeyFixture(appPool, owner.id, {
      scopes: ["read", "inbox", "content"],
    });
    cleanups.push(key.cleanup);

    const init = await rpc(key.secret, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "mcp-test", version: "1.0.0" },
      },
    });
    expect(init.status).toBe(200);
    const initialized = JSON.parse(init.body) as {
      result?: { serverInfo?: { name?: string } };
    };
    expect(initialized.result?.serverInfo?.name).toContain("brief");

    const list = await rpc(key.secret, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
      params: {},
    });
    expect(list.status).toBe(200);
    const tools = JSON.parse(list.body) as {
      result?: { tools?: Array<{ name: string }> };
    };
    const names = tools.result?.tools?.map((tool) => tool.name) ?? [];
    expect(names).toEqual(
      expect.arrayContaining([
        "list_briefings",
        "get_briefing",
        "create_briefing",
        "mint_share",
        "send_request",
      ]),
    );

    const call = await rpc(key.secret, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "list_briefings", arguments: { limit: 5 } },
    });
    expect(call.status).toBe(200);
    const called = JSON.parse(call.body) as {
      result?: { content?: Array<{ type: string; text?: string }> };
    };
    expect(called.result?.content?.[0]?.type).toBe("text");
    expect(called.result?.content?.[0]?.text).toBeTruthy();
  }, 60_000);

  it("rejects an unauthenticated MCP request", async () => {
    const response = await appRequest("/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
    });
    expect([401, 406]).toContain(response.status);
  });
});

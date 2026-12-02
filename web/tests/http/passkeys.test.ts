/**
 * Passkey HTTP surface: challenge issuance works without a session, while
 * registration and credential management stay behind the app session.
 */
import { rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../harness/db";
import { appRequest, startNextServer, type NextServer } from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_DIR = ".next-http-passkeys";
const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");
let server: NextServer | undefined;

beforeAll(async () => {
  server = await startNextServer({
    timeoutMs: 180_000,
    env: { NEXT_DIST_DIR: DIST_DIR },
  });
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
}, 240_000);

afterAll(async () => {
  await server?.stop();
  await authPool.query("delete from passkey_challenges where expires_at <= now()").catch(() => undefined);
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("passkey routes", () => {
  it("issues a discoverable authentication challenge without a session", async () => {
    const response = await appRequest("/api/passkeys/authenticate/options", {
      headers: { accept: "application/json" },
    });
    expect(response.status).toBe(200);
    const body = JSON.parse(response.body) as {
      data?: { challengeId?: string; options?: { challenge?: string; rpId?: string } };
    };
    expect(body.data?.challengeId).toMatch(/^[0-9a-f-]{36}$/i);
    expect(body.data?.options?.challenge).toBeTruthy();
    expect(body.data?.options?.rpId).toBeTruthy();
  });

  it("keeps registration and credential management behind a session", async () => {
    for (const pathname of ["/api/passkeys/register/options", "/api/passkeys"]) {
      const response = await appRequest(pathname, { headers: { accept: "application/json" } });
      expect(response.status, pathname).toBe(401);
    }
  });
});

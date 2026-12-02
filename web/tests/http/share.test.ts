/**
 * Share-link HTTP evidence: previews never spend, only the explicit POST open
 * does, a reload re-reads the proof cookie, and refresh requires the exact
 * server-issued token rather than a cookie-shaped forgery.
 *
 * Runs against a local `next dev` from the HTTP harness and the Docker
 * Postgres from `web/scripts/test-db.sh`.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../harness/db";
import {
  createBundleFixture,
  createShareFixture,
  deleteItemFixtures,
  ensureOwnerFixture,
  fixtureToken,
  openAgentGateFixture,
  sha256Hex,
  withIngest,
  type BundleFileFixture,
  type BundleFixture,
  type OwnerFixture,
} from "../harness/fixtures";
import {
  appRequest,
  contentOrigin,
  startNextServer,
  type HttpResponse,
  type NextServer,
} from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_DIR = ".next-http-share";
const STORAGE_PREFIX = "bp-http-share-";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let owner: OwnerFixture;
let server: NextServer | undefined;
let storageRoot = "";
let item: BundleFixture;
const itemIds: string[] = [];

async function writeStorageFile(
  root: string,
  file: BundleFileFixture,
): Promise<void> {
  const target = path.resolve(root, file.blobKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, file.content);
}

type ShareState = {
  used_at: Date | null;
  opened_at: Date | null;
  access_count: number;
};

async function readShareState(id: string): Promise<ShareState> {
  return withIngest(migratePool, async (client) => {
    const result = await client.query<ShareState>(
      `select used_at, opened_at, access_count
         from public.share_links where id = $1`,
      [id],
    );
    return result.rows[0]!;
  });
}

function responseCookies(response: HttpResponse): string[] {
  const value = response.headers["set-cookie"];
  if (Array.isArray(value)) return value;
  return value ? [value] : [];
}

beforeAll(async () => {
  owner = await ensureOwnerFixture(authPool);
  await openAgentGateFixture(appPool, owner.id);
  storageRoot = await mkdtemp(path.join(tmpdir(), STORAGE_PREFIX));
  server = await startNextServer({
    timeoutMs: 180_000,
    env: {
      AGENT_KEYS_ALLOWED: "true",
      NEXT_DIST_DIR: DIST_DIR,
      STORAGE_DRIVER: "local",
      STORAGE_LOCAL_ROOT: storageRoot,
    },
  });
  process.env.APP_ORIGIN = server.baseUrl;
  process.env.APP_TEST_URL = server.baseUrl;
  process.env.CONTENT_ORIGIN = `http://content.localhost:${new URL(server.baseUrl).port}`;
  process.env.CONTENT_TEST_URL = server.baseUrl;

  item = await createBundleFixture(migratePool, {
    status: "published",
    title: "Shared harness briefing",
    createdBy: owner.id,
  });
  itemIds.push(item.itemId);
  await Promise.all(item.files.map((file) => writeStorageFile(storageRoot, file)));
}, 240_000);

afterAll(async () => {
  await server?.stop();
  await deleteItemFixtures(migratePool, itemIds);
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("share link opening", () => {
  it("never spends on GET or HEAD previews", async () => {
    const share = await createShareFixture(migratePool, item.itemId, {
      singleUse: true,
      createdBy: owner.id,
    });
    const before = await readShareState(share.id);

    const preview = await appRequest(`/a/${share.token}`);
    expect(preview.status).toBe(200);
    expect(preview.body).toContain("Shared harness briefing");
    expect(preview.body).toContain("Open briefing");
    expect(preview.headers["set-cookie"]).toBeUndefined();

    const head = await appRequest(`/a/${share.token}`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(head.headers["set-cookie"]).toBeUndefined();

    const after = await readShareState(share.id);
    expect(after).toEqual(before);
    expect(after.used_at).toBeNull();
    expect(after.opened_at).toBeNull();
    expect(after.access_count).toBe(0);
  }, 60_000);

  it("opens on POST, reloads from the cookie, and refreshes only with the issued proof", async () => {
    const share = await createShareFixture(migratePool, item.itemId, {
      singleUse: true,
      createdBy: owner.id,
    });
    const cookieName = `bp_content_${sha256Hex(share.token).slice(0, 16)}`;

    const opened = await appRequest(`/api/share/${share.token}/open`, {
      method: "POST",
    });
    expect(opened.status).toBe(303);
    expect(opened.headers.location).toBe(`/a/${share.token}`);

    const openedCookies = responseCookies(opened);
    expect(openedCookies).toHaveLength(1);
    const cookie = openedCookies[0]!;
    expect(cookie).toContain(`${cookieName}=v1.`);
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Max-Age=");
    expect(cookie).not.toContain("Domain=");
    const proofPair = cookie.split(";", 1)[0]!;

    const spent = await readShareState(share.id);
    expect(spent.used_at).not.toBeNull();
    expect(spent.opened_at).not.toBeNull();
    expect(spent.access_count).toBe(1);

    const reload = await appRequest(`/a/${share.token}`, {
      headers: { cookie: proofPair },
    });
    expect(reload.status).toBe(200);
    expect(reload.body).not.toContain("This link is not available");
    expect(reload.body).toContain("Shared harness briefing");
    expect(reload.body).toContain(contentOrigin().origin);
    expect(reload.body).toContain("/c/");
    expect(reload.headers["set-cookie"]).toBeUndefined();

    const afterReload = await readShareState(share.id);
    expect(afterReload).toEqual(spent);

    const refreshed = await appRequest(`/api/share/${share.token}/refresh`, {
      method: "POST",
      headers: { cookie: proofPair },
    });
    expect(refreshed.status).toBe(200);
    expect(JSON.parse(refreshed.body).ok).toBe(true);
    const refreshedCookies = responseCookies(refreshed);
    expect(refreshedCookies).toHaveLength(1);
    expect(refreshedCookies[0]).toContain("HttpOnly");
    expect(refreshedCookies[0]!.split(";", 1)[0]).not.toBe(proofPair);

    const forgedPair = `${cookieName}=v1.${Math.floor(Date.now() / 1000) + 600}.${fixtureToken(32)}`;
    const forged = await appRequest(`/api/share/${share.token}/refresh`, {
      method: "POST",
      headers: { cookie: forgedPair },
    });
    expect(forged.status).toBe(404);
    expect(JSON.parse(forged.body).error.code).toBe("not_found");
    const forgedCookies = responseCookies(forged);
    expect(forgedCookies).toHaveLength(1);
    expect(forgedCookies[0]).toContain("Max-Age=0");

    const anonymous = await appRequest(`/api/share/${share.token}/refresh`, {
      method: "POST",
    });
    expect(anonymous.status).toBe(404);

    const afterRefresh = await readShareState(share.id);
    expect(afterRefresh).toEqual(spent);
  }, 90_000);
});

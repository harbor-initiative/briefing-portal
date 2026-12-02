/**
 * HTTP containment and authentication evidence.
 *
 * Runs against a local `next dev` started by the HTTP harness and the Docker
 * Postgres from `web/scripts/test-db.sh`. The fixtures commit one shared
 * scratch owner and open the agent gate; every item, key and token this file
 * creates is unique and removed in `afterAll`.
 */
import { randomInt, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPool } from "../harness/db";
import {
  createAgentKeyFixture,
  createBundleFixture,
  createContentTokenFixture,
  deleteItemFixtures,
  ensureOwnerFixture,
  fixtureToken,
  openAgentGateFixture,
  type BundleFileFixture,
  type OwnerFixture,
} from "../harness/fixtures";
import {
  appRequest,
  contentOrigin,
  contentRequest,
  startNextServer,
  type HttpResponse,
  type NextServer,
} from "../harness/http";

const WEB_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIST_DIR = ".next-http-security";
const STORAGE_PREFIX = "bp-http-security-";

const appPool = createPool("app");
const authPool = createPool("auth");
const migratePool = createPool("migrate");

let owner: OwnerFixture;
let server: NextServer | undefined;
let storageRoot = "";
const itemIds: string[] = [];
const keyCleanups: Array<() => Promise<void>> = [];

function parseCsp(value: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const part of value.split(";")) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) directives.set(name, values);
  }
  return directives;
}

async function writeStorageFile(
  root: string,
  file: BundleFileFixture,
): Promise<void> {
  const target = path.resolve(root, file.blobKey);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, file.content);
}

function uniqueAddress(): string {
  return `198.18.${randomInt(0, 255)}.${randomInt(1, 255)}`;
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
}, 240_000);

afterAll(async () => {
  await server?.stop();
  await deleteItemFixtures(migratePool, itemIds);
  for (const cleanup of keyCleanups) await cleanup();
  if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
  await rm(path.join(WEB_ROOT, DIST_DIR), { recursive: true, force: true });
  await Promise.all([appPool.end(), authPool.end(), migratePool.end()]);
}, 60_000);

describe("app security headers", () => {
  it("puts the response nonce on Next's script tags", async () => {
    const response = await appRequest("/login");
    expect(response.status).toBe(200);
    const csp = String(response.headers["content-security-policy"]);
    const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    expect(response.body).toContain(`nonce="${nonce}"`);
  }, 60_000);

  it("spends the per-IP login budget on direct Auth.js resend POSTs", async () => {
    const ip = uniqueAddress();
    const headers = {
      "x-forwarded-for": ip,
      "content-type": "application/x-www-form-urlencoded",
    };
    for (let attempt = 0; attempt < 21; attempt += 1) {
      const response = await appRequest("/api/auth/signin/resend", {
        method: "POST",
        headers,
        body: "email=user%40brief-portal.test&csrfToken=invalid",
      });
      if (attempt < 20) expect(response.status, `attempt ${attempt}`).not.toBe(429);
      else expect(response.status, "rate limited").toBe(429);
    }
  }, 60_000);
});

describe("content host containment", () => {
  it("answers every app path with the uniform 404 and no cookie", async () => {
    const paths = [
      "/login",
      "/setup",
      "/api/auth/session",
      "/api/auth/providers",
      "/api/v1/briefings",
      "/api/healthz",
      "/_next/static",
      "/_next/static/",
      "/_next/static/chunks/app.js",
    ];

    for (const requestPath of paths) {
      const response = await contentRequest(requestPath);
      expect(response.status, requestPath).toBe(404);
      expect(response.body, requestPath).toBe("Not Found\n");
      expect(response.headers["content-type"], requestPath).toBe(
        "text/plain; charset=utf-8",
      );
      expect(response.headers["cache-control"], requestPath).toBe(
        "private, no-store",
      );
      expect(response.headers["set-cookie"], requestPath).toBeUndefined();
    }
  }, 60_000);

  it("never serves app bundle paths from the app host", async () => {
    for (const requestPath of ["/c", "/c/", "/c/abc", "/c/abc/index.html"]) {
      const response = await appRequest(requestPath);
      expect(response.status, requestPath).toBe(404);
      expect(response.body, requestPath).toBe("Not Found\n");
      expect(response.headers["set-cookie"], requestPath).toBeUndefined();
      expect(response.headers["cache-control"], requestPath).toBe(
        "private, no-store",
      );
    }
  }, 60_000);

  it("never serves the app shell for token-only content-host URLs", async () => {
    const token = "A".repeat(32);
    for (const requestPath of ["/c", "/c/", `/c/${token}`, `/c/${token}/`]) {
      const response = await contentRequest(requestPath);
      expect(response.status, requestPath).toBe(404);
      expect(response.body, requestPath).toBe("Not Found\n");
      expect(response.headers["content-type"], requestPath).toBe(
        "text/plain; charset=utf-8",
      );
      expect(response.headers["set-cookie"], requestPath).toBeUndefined();
    }
  }, 60_000);

  it("rewrites root-absolute document and stylesheet URLs into the bundle", async () => {
    const html = [
      "<!doctype html><html><head>",
      '<link rel="stylesheet" href="/assets/root.css">',
      "</head><body>",
      '<img src="/assets/pixel.png" srcset="/assets/pixel.png 1x">',
      '<div style="background:url(\'/assets/pixel.png\')">x</div>',
      "</body></html>",
    ].join("");
    const slug = `http-${randomUUID()}`;
    const item = await createBundleFixture(migratePool, {
      slug,
      status: "published",
      files: [
        {
          path: "index.html",
          blobKey: `items/${slug}/c1/index.html`,
          content: html,
          contentType: "text/html; charset=utf-8",
        },
        {
          path: "assets/root.css",
          blobKey: `items/${slug}/c1/assets/root.css`,
          content: 'body{background:url("/assets/pixel.png")}',
          contentType: "text/css; charset=utf-8",
        },
        {
          path: "assets/pixel.png",
          blobKey: `items/${slug}/c1/assets/pixel.png`,
          content: "png-bytes",
          contentType: "image/png",
        },
      ],
    });
    itemIds.push(item.itemId);
    await Promise.all(item.files.map((file) => writeStorageFile(storageRoot, file)));
    const token = await createContentTokenFixture(migratePool, item);
    const bundle = `/c/${token.token}`;

    const document = await contentRequest(`${bundle}/index.html`);
    expect(document.status).toBe(200);
    expect(document.body).toContain(`href="${bundle}/assets/root.css"`);
    expect(document.body).toContain(`src="${bundle}/assets/pixel.png"`);
    expect(document.body).toContain(`srcset="${bundle}/assets/pixel.png 1x"`);
    expect(document.body).toContain(`url(&#39;${bundle}/assets/pixel.png&#39;)`);

    const stylesheet = await contentRequest(`${bundle}/assets/root.css`);
    expect(stylesheet.status).toBe(200);
    expect(stylesheet.body).toContain(`url("${bundle}/assets/pixel.png")`);

    const image = await contentRequest(`${bundle}/assets/pixel.png`);
    expect(image.status).toBe(200);
    expect(image.body).toBe("png-bytes");
  }, 60_000);

  it("serves a content token with the sandboxed CSP, no-store and no cookies", async () => {
    const item = await createBundleFixture(migratePool, { status: "published" });
    itemIds.push(item.itemId);
    await Promise.all(item.files.map((file) => writeStorageFile(storageRoot, file)));
    const token = await createContentTokenFixture(migratePool, item);

    const response = await contentRequest(`/c/${token.token}/index.html`);
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("Harness bundle");

    const csp = String(response.headers["content-security-policy"]);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("sandbox");
    expect(csp).not.toContain("allow-scripts");
    expect(csp).toContain("script-src 'none'");
    expect(csp).toContain(`img-src ${contentOrigin().origin} data:`);
    expect(csp).toContain(`media-src ${contentOrigin().origin}`);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();

    const head = await contentRequest(`/c/${token.token}/index.html`, {
      method: "HEAD",
    });
    expect(head.status).toBe(200);
    expect(head.body).toBe("");
    expect(head.headers["set-cookie"]).toBeUndefined();
    expect(head.headers["cache-control"]).toBe("private, no-store");

    const asset = await contentRequest(`/c/${token.token}/assets/app.js`);
    expect(asset.status).toBe(200);
    expect(asset.headers["access-control-allow-origin"]).toBe("*");
    expect(asset.headers["set-cookie"]).toBeUndefined();
  }, 60_000);
});

describe("agent authentication", () => {
  it("returns one identical 401 for missing, bad and expired bearer keys", async () => {
    const missing = await appRequest("/api/v1/briefings", {
      headers: { "x-forwarded-for": uniqueAddress() },
    });
    const bad = await appRequest("/api/v1/briefings", {
      headers: {
        authorization: `Bearer ${fixtureToken(32)}`,
        "x-forwarded-for": uniqueAddress(),
      },
    });

    const expiredKey = await createAgentKeyFixture(appPool, owner.id, {
      expiresAt: new Date(Date.now() - 3_600_000),
    });
    keyCleanups.push(expiredKey.cleanup);
    const expired = await appRequest("/api/v1/briefings", {
      headers: {
        authorization: `Bearer ${expiredKey.secret}`,
        "x-forwarded-for": uniqueAddress(),
      },
    });

    for (const response of [missing, bad, expired]) {
      expect(response.status).toBe(401);
      expect(response.body).toBe(missing.body);
      expect(response.headers["www-authenticate"]).toBe('Bearer realm="agent"');
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.headers["cache-control"]).toBe("no-store");
    }
    expect(JSON.parse(missing.body)).toEqual({
      error: {
        code: "unauthorized",
        message: "A valid agent key is required.",
      },
    });
  }, 60_000);

  it("throttles repeated bearer failures with 429 and Retry-After", async () => {
    const address = uniqueAddress();
    const responses: HttpResponse[] = [];
    let limited: HttpResponse | undefined;

    for (let attempt = 0; attempt < 25; attempt += 1) {
      const response = await appRequest("/api/v1/briefings", {
        headers: {
          authorization: `Bearer ${fixtureToken(32)}`,
          "x-forwarded-for": address,
        },
      });
      responses.push(response);
      if (response.status !== 401) {
        limited = response;
        break;
      }
    }

    expect(limited, "bearer failures never reached the rate limit").toBeDefined();
    for (const response of responses.slice(0, -1)) {
      expect(response.status).toBe(401);
      expect(response.body).toBe(responses[0]!.body);
    }

    expect(limited!.status).toBe(429);
    expect(limited!.headers["retry-after"]).toMatch(/^\d+$/);
    expect(Number(limited!.headers["retry-after"])).toBeGreaterThan(0);
    expect(JSON.parse(limited!.body).error.code).toBe("rate_limited");
  }, 60_000);
});

describe("app response policy", () => {
  it("names the content origin in img-src, media-src and frame-src", async () => {
    const response = await appRequest("/login");
    expect(response.status).toBe(200);

    const csp = String(response.headers["content-security-policy"]);
    const directives = parseCsp(csp);

    expect(directives.get("default-src")).toEqual(["'none'"]);
    expect(directives.get("img-src")).toContain(contentOrigin().origin);
    expect(directives.get("media-src")).toContain(contentOrigin().origin);
    expect(directives.get("frame-src")).toEqual([contentOrigin().origin]);
    expect(csp).not.toContain("frame-src 'self'");
  }, 60_000);
});


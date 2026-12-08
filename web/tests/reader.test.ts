/**
 * The Briefing Portal reader v0 vertical slice.
 *
 * One fixture artifact travels the whole path:
 *
 *   Tier 1 fixture brief -> verified artifact bundle -> qm Files stub
 *     -> qm session stub -> reader page + framed content -> tenant refusal
 *
 * The suite proves four things the reader wave claims:
 *
 * 1. the Tier 1 artifact layout round-trips as a directory and as a bundle,
 *    and a bundle that does not recompute is refused;
 * 2. the viewer renders a fixture brief on the fixture bytes, and the content
 *    route returns exactly the declared files under a sandbox CSP;
 * 3. the session mapping asks qm `/me` with the viewer's own portal cookie and
 *    maps `{user, org, displayName}` to one tenant-bound session, refusing an
 *    unauthenticated, unconfigured or foreign-tenant session;
 * 4. every reader entry carries a tenant and a qm scope, and an entry from
 *    another tenant is refused before any bytes are rendered.
 *
 * No qm, no host and no network beyond loopback fixtures.
 */
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  buildManifest,
  packArtifactTar,
  sha256Hex,
  writeArtifact,
  type ArtifactManifest,
  type ArtifactSource,
  type PortalChangesetFile,
} from "../lib/briefing-artifact";
import { ReaderArtifactError, loadArtifactBundle, loadArtifactDirectory } from "../lib/reader/artifact";
import {
  authorizeArtifact,
  listReaderArtifacts,
  ReaderTenantError,
  type ReaderArtifactEntry,
} from "../lib/reader/library";
import { createReaderServer, type ReaderConfig } from "../lib/reader/server";
import type { ReaderSession } from "../lib/reader/session";

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/briefing-artifact");

type FixtureExport = {
  item: {
    slug: string;
    title: string;
    summary: string;
    type: string;
    category: string;
    tags: string[];
    theme: string | null;
    interactive: boolean;
    status: string;
    contentKind: string;
    schemaVersion: number | null;
    entryPath: string | null;
    publishedAt: string | null;
    createdAt: string | null;
  };
  changeset: {
    id: string;
    createdAt: string | null;
    provenance: {
      runId: string | null;
      model: string | null;
      promptHash: string | null;
      patternSlug: string | null;
      patternVersion: number | null;
    };
    files: Array<{
      path: string;
      blob_key: string;
      sha256: string;
      bytes: number;
      contentType: string;
      change: string;
    }>;
  };
};

async function loadFixture(): Promise<{ source: ArtifactSource; export: FixtureExport; blobs: Map<string, Uint8Array> }> {
  const raw = JSON.parse(await readFile(join(FIXTURE_DIR, "portal-export.json"), "utf8")) as FixtureExport;
  const blobs = new Map<string, Uint8Array>();
  const files: PortalChangesetFile[] = [];
  for (const file of raw.changeset.files) {
    const bytes = new Uint8Array(await readFile(join(FIXTURE_DIR, "content", file.path)));
    blobs.set(file.path, bytes);
    files.push({
      path: file.path,
      blobKey: file.blob_key,
      sha256: file.sha256,
      bytes: file.bytes,
      contentType: file.contentType,
      change: file.change,
    });
  }
  return {
    export: raw,
    source: {
      item: { ...raw.item },
      changeset: {
        id: raw.changeset.id,
        createdAt: raw.changeset.createdAt,
        provenance: { ...raw.changeset.provenance },
        files,
      },
    },
    blobs,
  };
}

async function fixtureBundle(): Promise<{ tar: Uint8Array; manifest: ArtifactManifest; source: ArtifactSource; blobs: Map<string, Uint8Array> }> {
  const { source, blobs } = await loadFixture();
  const manifest = buildManifest(source);
  return { tar: packArtifactTar({ manifest, files: blobs }), manifest, source, blobs };
}

/* ------------------------------------------------------------------------- */
/* A loopback qm stub: /me, /api/files, /api/files/:id/content                */
/* ------------------------------------------------------------------------- */

interface FakeQm {
  server: Server;
  port: number;
  requests: Array<{ method: string; path: string; cookie: string | undefined }>;
  files: Array<Record<string, unknown>>;
  bundles: Map<string, Uint8Array>;
  /** Mutate before a request to change the /me answer. */
  me: { status: number; body: unknown };
}

function listen(server: Server): Promise<number> {
  return new Promise((resolvePort, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return reject(new Error("no address"));
      resolvePort(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolveClose) => server.close(() => resolveClose()));
}

async function fakeQm(): Promise<FakeQm> {
  const state: FakeQm = {
    server: createServer(),
    port: 0,
    requests: [],
    files: [],
    bundles: new Map(),
    me: {
      status: 200,
      body: { user: "principal-1", displayName: "Amyn", companyName: "HARBOR", org: "harbor" },
    },
  };
  state.server.on("request", (req, res) => {
    const url = new URL(req.url ?? "/", "http://qm.invalid");
    state.requests.push({ method: req.method ?? "GET", path: url.pathname, cookie: req.headers.cookie });
    const cookie = (req.headers.cookie ?? "").includes("portal_session=good");
    const json = (status: number, body: unknown): void => {
      const text = JSON.stringify(body);
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
      res.end(text);
    };
    if (url.pathname === "/me") {
      if (!cookie) return json(401, { error: "unauthorized" });
      return json(state.me.status, state.me.body);
    }
    if (url.pathname === "/api/files") {
      if (!cookie) return json(401, { error: "unauthorized" });
      return json(200, { owned: state.files, shared: [], nextCursor: null });
    }
    const content = /^\/api\/files\/([^/]+)\/content$/.exec(url.pathname);
    if (content !== null) {
      if (!cookie) return json(401, { error: "unauthorized" });
      const bytes = state.bundles.get(decodeURIComponent(content[1]));
      if (bytes === undefined) return json(404, { error: "not_found" });
      res.writeHead(200, { "content-type": "application/x-tar", "content-length": bytes.byteLength });
      res.end(Buffer.from(bytes));
      return;
    }
    return json(404, { error: "not_found" });
  });
  state.port = await listen(state.server);
  return state;
}

function fileRow(input: { id: string; name: string; scope: string; createdAt: number; sizeBytes: number }): Record<string, unknown> {
  return {
    id: input.id,
    name: input.name,
    mimetype: "application/x-tar",
    sizeBytes: input.sizeBytes,
    createdAt: input.createdAt,
    ownerScopeId: input.scope,
    createdInScope: input.scope,
    openable: true,
  };
}

interface StartedReader {
  port: number;
  close: () => Promise<void>;
  logs: string[];
}

async function startReader(config: ReaderConfig): Promise<StartedReader> {
  const logs: string[] = [];
  const { server } = createReaderServer({ ...config, logger: (line) => logs.push(line) });
  const port = await listen(server);
  return { port, close: () => close(server), logs };
}

function readerConfig(port: number, overrides: Partial<ReaderConfig> = {}): ReaderConfig {
  return {
    basePath: "/reader",
    qmOrigin: `http://127.0.0.1:${port}`,
    publicOrigin: "https://helm-test.porb.dev",
    loginPath: "/auth/login",
    tenantId: "harbor",
    expectedOrgId: "harbor",
    assetsDir: resolve(dirname(fileURLToPath(import.meta.url)), "../reader/assets"),
    ...overrides,
  };
}

async function get(
  port: number,
  path: string,
  init: { cookie?: string; method?: string } = {},
): Promise<Response> {
  const headers = new Headers();
  if (init.cookie !== undefined) headers.set("cookie", init.cookie);
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: init.method ?? "GET",
    headers,
    redirect: "manual",
  });
}

const COOKIE = "portal_session=good";

/* ------------------------------------------------------------------------- */

describe("the Tier 1 artifact layout round-trips", () => {
  it("verifies one bundle and exposes the fixture's declared entry", async () => {
    const { tar, manifest } = await fixtureBundle();
    const artifact = loadArtifactBundle(tar);
    expect(artifact.manifest).toEqual(manifest);
    expect(artifact.source).toBe("bundle");
    expect([...artifact.files.keys()].sort()).toEqual(["artifact.css", "assets/scorecard.svg", "document.html"]);
    expect(new TextDecoder().decode(artifact.files.get("document.html"))).toContain("Control readiness");
  });

  it("verifies the same artifact as a directory without a bundle", async () => {
    const { source, blobs } = await loadFixture();
    const root = await mkdtemp(join(tmpdir(), "reader-artifact-"));
    try {
      const written = await writeArtifact({ source, outDir: root, blobs });
      const artifact = await loadArtifactDirectory(written.dir);
      expect(artifact.manifest.artifact_id).toBe(written.manifest.artifact_id);
      expect(artifact.source).toBe("dir");
      expect(artifact.manifest.digest).toBe(written.manifest.digest);
      expect([...artifact.files.keys()].sort()).toEqual(
        written.manifest.files.map((file) => file.path).sort(),
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses an empty bundle and a bundle whose manifest is truncated", async () => {
    expect(() => loadArtifactBundle(new Uint8Array(0))).toThrow(ReaderArtifactError);
    const { tar } = await fixtureBundle();
    expect(() => loadArtifactBundle(tar.subarray(0, 512))).toThrow(/does not verify/);
  });
});

describe("the viewer renders the fixture brief", () => {
  let qm: FakeQm;
  let reader: StartedReader;
  let manifest: ArtifactManifest;
  let blobs: Map<string, Uint8Array>;

  beforeAll(async () => {
    const built = await fixtureBundle();
    manifest = built.manifest;
    blobs = built.blobs;
    qm = await fakeQm();
    qm.files = [
      fileRow({
        id: "file-1",
        name: `${manifest.artifact_id}.briefing.tar`,
        scope: "scope:org:harbor",
        createdAt: Date.UTC(2026, 11, 7, 14, 3, 11),
        sizeBytes: built.tar.byteLength,
      }),
    ];
    qm.bundles.set("file-1", built.tar);
    reader = await startReader(readerConfig(qm.port));
  });

  afterAll(async () => {
    await reader.close();
    await close(qm.server);
  });

  it("lists the artifact for a signed-in viewer", async () => {
    const response = await get(reader.port, "/reader/", { cookie: COOKIE });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-robots-tag")).toContain("noindex");
    expect(response.headers.get("set-cookie")).toBeNull();
    const html = await response.text();
    expect(html).toContain(manifest.artifact_id);
    expect(html).toContain("scope:org:harbor");
    expect(html).toContain(`/reader/b/${manifest.artifact_id}`);
  });

  it("renders the fixture brief and frames its declared entry file", async () => {
    const response = await get(reader.port, `/reader/b/${manifest.artifact_id}`, { cookie: COOKIE });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain("Control readiness sample: synthetic vendor review");
    expect(html).toContain("A synthetic review sample used to prove the briefing artifact export");
    expect(html).toContain(manifest.artifact_id);
    expect(html).toContain(manifest.digest);
    expect(html).toContain("document.html (entry)");
    expect(html).toContain('sandbox=""');
    expect(html).toContain(`/reader/b/${manifest.artifact_id}/content/document.html`);
  });

  it("serves the entry and every declared file byte for byte under a sandbox CSP", async () => {
    const entry = await get(reader.port, `/reader/b/${manifest.artifact_id}/content/document.html`, { cookie: COOKIE });
    expect(entry.status).toBe(200);
    expect(entry.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(entry.headers.get("content-security-policy")).toContain("sandbox");
    const entryBytes = new Uint8Array(await entry.arrayBuffer());
    expect(entryBytes).toEqual(blobs.get("document.html"));
    expect(sha256Hex(entryBytes)).toBe(manifest.files.find((file) => file.path === "document.html")?.sha256);

    const asset = await get(reader.port, `/reader/b/${manifest.artifact_id}/content/assets/scorecard.svg`, {
      cookie: COOKIE,
    });
    expect(asset.status).toBe(200);
    expect(asset.headers.get("content-type")).toBe("image/svg+xml");
    expect(new Uint8Array(await asset.arrayBuffer())).toEqual(blobs.get("assets/scorecard.svg"));
  });

  it("refuses an undeclared path inside the artifact and an unknown artifact", async () => {
    const undeclared = await get(reader.port, `/reader/b/${manifest.artifact_id}/content/passwd`, { cookie: COOKIE });
    expect(undeclared.status).toBe(404);
    const unknown = await get(reader.port, `/reader/b/bf-${"0".repeat(32)}`, { cookie: COOKIE });
    expect(unknown.status).toBe(404);
    for (const response of [undeclared, unknown]) await response.body?.cancel();
  });

  it("reports content-free liveness without a session", async () => {
    const response = await get(reader.port, "/reader/healthz");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "ok", service: "briefing-reader" });
    expect(response.headers.get("set-cookie")).toBeNull();
  });

  it("forwards only qm's session cookie upstream", async () => {
    qm.requests.length = 0;
    const response = await get(reader.port, "/reader/", {
      cookie: `${COOKIE}; portal_impersonate=admin; other=1`,
    });
    expect(response.status).toBe(200);
    const me = qm.requests.find((request) => request.path === "/me");
    expect(me).toBeDefined();
    expect(me?.cookie).toBe("portal_session=good; portal_impersonate=admin");
  });
});

describe("the qm session mapping is a stub, and it fails closed", () => {
  let qm: FakeQm;
  let reader: StartedReader;

  beforeAll(async () => {
    qm = await fakeQm();
    const built = await fixtureBundle();
    qm.files = [
      fileRow({
        id: "file-1",
        name: `${built.manifest.artifact_id}.briefing.tar`,
        scope: "scope:org:harbor",
        createdAt: 1_766_000_000_000,
        sizeBytes: built.tar.byteLength,
      }),
    ];
    qm.bundles.set("file-1", built.tar);
    reader = await startReader(readerConfig(qm.port));
  });

  afterAll(async () => {
    await reader.close();
    await close(qm.server);
  });

  it("redirects an unsigned request to qm's own sign-in with a return path", async () => {
    qm.requests.length = 0;
    const response = await get(reader.port, "/reader/");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/auth/login?returnTo=%2Freader%2F");
    expect(qm.requests).toHaveLength(0);
    await response.body?.cancel();
  });

  it("treats a qm 401 and a qm 500 differently: one is signed out, one is an outage", async () => {
    const signedOut = await get(reader.port, "/reader/", { cookie: "portal_session=stale" });
    expect(signedOut.status).toBe(303);
    await signedOut.body?.cancel();

    const previous = qm.me;
    qm.me = { status: 500, body: null };
    try {
      const outage = await get(reader.port, "/reader/", { cookie: COOKIE });
      expect(outage.status).toBe(503);
      expect(await outage.text()).toContain("qm is unavailable");
    } finally {
      qm.me = previous;
    }
  });

  it("refuses a qm /me answer without a user", async () => {
    const previous = qm.me;
    qm.me = { status: 200, body: { displayName: "no principal" } };
    try {
      const response = await get(reader.port, "/reader/", { cookie: COOKIE });
      expect(response.status).toBe(503);
      await response.body?.cancel();
    } finally {
      qm.me = previous;
    }
  });

  it("refuses a session that belongs to another org before rendering anything", async () => {
    const previous = qm.me;
    qm.me = { status: 200, body: { user: "principal-2", displayName: "Other", companyName: "Acme", org: "acme" } };
    try {
      const response = await get(reader.port, "/reader/", { cookie: COOKIE });
      expect(response.status).toBe(403);
      const html = await response.text();
      expect(html).toContain("Not available in this tenant");
      expect(html).not.toContain("Control readiness sample");
    } finally {
      qm.me = previous;
    }
  });

  it("refuses to start serving without a tenant binding", async () => {
    const responsePromise = startReader(readerConfig(qm.port, { tenantId: "" })).then(async (started) => {
      const response = await get(started.port, "/reader/", { cookie: COOKIE });
      const html = await response.text();
      await started.close();
      return { status: response.status, html };
    });
    const { status, html } = await responsePromise;
    expect(status).toBe(503);
    expect(html).toContain("Reader is not configured");
  });
});

describe("tenant scoping", () => {
  it("carries the session tenant and the qm scope on every entry", async () => {
    const qm = await fakeQm();
    const built = await fixtureBundle();
    qm.files = [
      fileRow({
        id: "file-1",
        name: `${built.manifest.artifact_id}.briefing.tar`,
        scope: "scope:org:harbor",
        createdAt: 1_766_000_000_000,
        sizeBytes: built.tar.byteLength,
      }),
      fileRow({
        id: "file-2",
        name: "notes.pdf",
        scope: "scope:org:harbor",
        createdAt: 1_766_000_000_001,
        sizeBytes: 10,
      }),
    ];
    try {
      const session: ReaderSession = {
        viewerId: "principal-1",
        displayName: "Amyn",
        companyName: "HARBOR",
        orgId: "harbor",
        tenantId: "harbor",
      };
      const entries = await listReaderArtifacts({
        client: { origin: `http://127.0.0.1:${qm.port}` },
        cookie: COOKIE,
        session,
      });
      expect(entries).toHaveLength(1);
      expect(entries[0]?.tenantId).toBe("harbor");
      expect(entries[0]?.scopeId).toBe("scope:org:harbor");
      expect(entries[0]?.artifactId).toBe(built.manifest.artifact_id);
    } finally {
      await close(qm.server);
    }
  });

  it("refuses an entry from another tenant and an entry with no scope", () => {
    const session: ReaderSession = {
      viewerId: "principal-1",
      displayName: null,
      companyName: null,
      orgId: "harbor",
      tenantId: "harbor",
    };
    const entry = (overrides: Partial<ReaderArtifactEntry>): ReaderArtifactEntry => ({
      artifactId: `bf-${"a".repeat(32)}`,
      qmFileId: "file-1",
      fileName: `bf-${"a".repeat(32)}.briefing.tar`,
      tenantId: "harbor",
      scopeId: "scope:org:harbor",
      createdAt: 1,
      sizeBytes: 1,
      ...overrides,
    });
    expect(authorizeArtifact(session, entry({}))).toBe(true);
    expect(authorizeArtifact(session, entry({ tenantId: "acme" }))).toBe(false);
    expect(authorizeArtifact(session, entry({ scopeId: "" }))).toBe(false);
    expect(authorizeArtifact({ ...session, tenantId: "" }, entry({}))).toBe(false);
  });

  it("fails the whole list when an entry cannot be scoped, instead of dropping it", async () => {
    const qm = await fakeQm();
    const built = await fixtureBundle();
    qm.files = [
      fileRow({
        id: "file-1",
        name: `${built.manifest.artifact_id}.briefing.tar`,
        scope: "scope:org:harbor",
        createdAt: 1,
        sizeBytes: built.tar.byteLength,
      }),
    ];
    try {
      const session: ReaderSession = {
        viewerId: "principal-1",
        displayName: null,
        companyName: null,
        orgId: "harbor",
        tenantId: "",
      };
      await expect(
        listReaderArtifacts({ client: { origin: `http://127.0.0.1:${qm.port}` }, cookie: COOKIE, session }),
      ).rejects.toBeInstanceOf(ReaderTenantError);
    } finally {
      await close(qm.server);
    }
  });

});

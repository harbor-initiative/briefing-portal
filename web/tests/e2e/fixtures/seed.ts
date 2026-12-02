/**
 * Browser-evidence fixtures.
 *
 * Seeds one published item per content shape (static HTML, interactive HTML,
 * PDF) into the scratch database and the local storage driver the Playwright
 * webserver uses. Nothing here needs a production credential: the defaults are
 * the local scratch roles from `db/bootstrap.sql`, and every token is random
 * per run. Values stored in the database are SHA-256 hashes only, matching the
 * application contract.
 *
 * Each call owns a unique run id, so Playwright projects and workers can seed
 * in parallel. `cleanup()` removes the rows, the audit entries and the storage
 * directory it wrote; it is safe to call twice.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
} from "node:http";
import { request as httpsRequest } from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type QueryResultRow } from "pg";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(MODULE_DIR, "../../..");
const PDF_FIXTURE = path.join(MODULE_DIR, "portal-fixture.pdf");

const LOCAL_AUTH_URL = "postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal";
const LOCAL_MIGRATE_URL = "postgres://migrator:migrate@127.0.0.1:5432/brief_portal";

const CONTENT_COOKIE_PREFIX = "bp_content_";
const SHARE_TTL = "1 hour";
/** Serializes the shared setup marker across parallel Playwright projects. */
const SETUP_LOCK_KEY = 7_642_071_500_002;

export type SeedFile = {
  path: string;
  body: Buffer;
  contentType: string;
};

export type SeededItem = {
  id: string;
  slug: string;
  title: string;
  shareId: string;
  /** Plaintext share token; only its SHA-256 is stored. */
  shareToken: string;
};

export type ShareSnapshot = {
  usedAt: string | null;
  openedAt: string | null;
  accessCount: number;
  tokenCount: number;
  openLogCount: number;
};

export type PortalSeed = {
  runId: string;
  userId: string;
  userEmail: string;
  sessionToken: string;
  sessionCookieName: string;
  staticItem: SeededItem;
  interactiveItem: SeededItem;
  pdfItem: SeededItem;
  /** A live static content token for direct content-origin assertions. */
  staticContentToken: string;
  query: <T extends QueryResultRow = QueryResultRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<T[]>;
  cleanup: () => Promise<void>;
};

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** The Playwright-configured app URL (`use.baseURL`). */
export function appBaseUrl(): string {
  const configured = process.env.PLAYWRIGHT_BASE_URL?.trim();
  if (configured) return configured.replace(/\/+$/, "");
  const port = process.env.PLAYWRIGHT_PORT?.trim() || "3100";
  return `http://127.0.0.1:${port}`;
}

/** The content origin the webserver was started with, not the app origin. */
export function contentOriginUrl(): string {
  const configured = process.env.CONTENT_ORIGIN?.trim();
  if (configured) return configured.replace(/\/+$/, "");

  const app = new URL(appBaseUrl());
  if (app.protocol !== "http:" && app.protocol !== "https:") {
    throw new Error("App origin must be http or https");
  }
  if (app.protocol === "https:") {
    throw new Error(
      "Set CONTENT_ORIGIN when PLAYWRIGHT_BASE_URL is https; local defaults cannot derive it",
    );
  }
  // playwright.config.ts derives the local content origin from PLAYWRIGHT_PORT,
  // not from a custom PLAYWRIGHT_BASE_URL. External servers must set
  // CONTENT_ORIGIN explicitly.
  const port = process.env.PLAYWRIGHT_PORT?.trim() || "3100";
  return `http://content.localhost:${port}`;
}

/** Auth.js uses the __Host- prefix only when the app origin is HTTPS. */
export function sessionCookieName(): string {
  return appBaseUrl().startsWith("https:")
    ? "__Host-authjs.session-token"
    : "authjs.session-token";
}

/** The cookie name shared by the open route, the reader and the refresh route. */
export function shareCookieName(shareToken: string): string {
  return `${CONTENT_COOKIE_PREFIX}${sha256Hex(shareToken).slice(0, 16)}`;
}

export type ContentFetchResult = {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
};

/**
 * Fetch the content origin with an explicit Host header.
 *
 * The local content origin is `content.localhost`, which resolves to `::1`
 * before `127.0.0.1` on macOS while the Playwright webserver binds IPv4 only.
 * Browsers retry the second address; Node's request client does not, and the
 * Playwright request fixture does not guarantee a Host override. Connecting to
 * the app target and presenting the content Host is the same thing
 * `tests/harness/http.ts` does for the HTTP evidence suite.
 */
export async function contentFetch(
  pathname: string,
  init: { method?: string; headers?: Record<string, string> } = {},
): Promise<ContentFetchResult> {
  const target = new URL(process.env.CONTENT_TEST_URL?.trim() || appBaseUrl());
  const pathValue = pathname.startsWith("/") ? pathname : `/${pathname}`;
  const options = {
    // Prefer the IPv4 literal for the local dev server; `localhost` can resolve
    // to ::1 first while the Next server binds 127.0.0.1.
    hostname: target.hostname === "localhost" ? "127.0.0.1" : target.hostname,
    port: target.port || (target.protocol === "https:" ? "443" : "80"),
    method: init.method ?? "GET",
    path: pathValue,
    headers: {
      accept: "*/*",
      "accept-encoding": "identity",
      ...init.headers,
      host: new URL(contentOriginUrl()).host,
    },
  };

  return new Promise<ContentFetchResult>((resolve, reject) => {
    const onResponse = (response: IncomingMessage) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("error", reject);
      response.on("end", () =>
        resolve({
          status: response.statusCode ?? 0,
          headers: response.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    };
    const request =
      target.protocol === "https:"
        ? httpsRequest(options, onResponse)
        : httpRequest(options, onResponse);
    request.setTimeout(15_000, () => {
      request.destroy(new Error(`content request timed out: ${pathValue}`));
    });
    request.on("error", reject);
    request.end();
  });
}

function storageRoot(): string {
  const configured = process.env.STORAGE_LOCAL_ROOT?.trim() || "./.data/e2e-content";
  return path.resolve(WEB_ROOT, configured);
}

function staticDocument(): string {
  const refreshTarget = `${contentOriginUrl()}/meta-refresh-target`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <base href="https://evil.example/author-base/">
  <meta http-equiv="refresh" content="0;url=${refreshTarget}">
  <title>Static fixture</title>
</head>
<body>
  <h1 id="static-title">Static fixture</h1>
  <p id="base-probe">The injected token base is the only base.</p>
  <img id="static-image" src="assets/pixel.png" alt="Fixture pixel">
  <script>document.documentElement.dataset.scriptRan = "yes";</script>
  <svg/onload="document.documentElement.dataset.svgRan='yes'"></svg>
</body>
</html>`;
}

function interactiveDocument(): string {
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>Interactive fixture</title></head>
<body>
  <h1 id="interactive-title">Interactive fixture</h1>
  <p>The inline script below is allowed only in an opaque sandbox.</p>
  <script>
    (function () {
      var root = document.documentElement;
      root.dataset.scriptRan = "yes";
      root.dataset.origin = String(window.origin);
      try {
        localStorage.setItem("e2e", "1");
        root.dataset.storageAccess = "allowed";
      } catch (error) {
        root.dataset.storageAccess = "denied";
      }
      try {
        void window.parent.document.documentElement;
        root.dataset.parentAccess = "allowed";
      } catch (error) {
        root.dataset.parentAccess = "denied";
      }
      try {
        root.dataset.cookieAccess = document.cookie || "empty";
      } catch (error) {
        root.dataset.cookieAccess = "denied";
      }
    })();
  </script>
</body>
</html>`;
}

/** A 1x1 PNG. Kept as a literal so the seed never reaches the network. */
const PIXEL_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

type ItemDefinition = {
  id: string;
  slug: string;
  title: string;
  interactive: boolean;
  entryPath: string;
  mime: string;
  files: SeedFile[];
  shareToken: string;
  shareId: string;
  changesetId: string;
};

function itemDefinition(
  slugPrefix: string,
  title: string,
  interactive: boolean,
  entryPath: string,
  mime: string,
  files: SeedFile[],
): ItemDefinition {
  return {
    id: randomUUID(),
    slug: `${slugPrefix}-${randomUUID().replaceAll("-", "").slice(0, 12)}`,
    title,
    interactive,
    entryPath,
    mime,
    files,
    shareToken: randomToken(),
    shareId: randomUUID(),
    changesetId: randomUUID(),
  };
}

async function writeSeedFiles(
  root: string,
  prefix: string,
  slug: string,
  files: SeedFile[],
): Promise<void> {
  for (const file of files) {
    const key = `${prefix}/${slug}/${file.path}`;
    const target = path.resolve(root, key);
    if (!target.startsWith(root + path.sep)) {
      throw new Error(`seed storage key escapes root: ${key}`);
    }
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, file.body);
  }
}

function manifest(files: SeedFile[], prefix: string, slug: string) {
  return files.map((file) => ({
    path: file.path,
    blob_key: `${prefix}/${slug}/${file.path}`,
    sha256: sha256Hex(file.body),
    bytes: file.body.byteLength,
    contentType: file.contentType,
    change: "added",
  }));
}

type SeedQuery = <R extends QueryResultRow>(
  sql: string,
  params?: unknown[],
) => Promise<R[]>;

type SetupMarker = {
  runs: string[];
  hadSetup: boolean;
  setupPrior: unknown;
};

function parseSetupMarker(value: unknown): SetupMarker {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { runs: [], hadSetup: false, setupPrior: null };
  }
  const record = value as Record<string, unknown>;
  return {
    runs: Array.isArray(record.runs)
      ? record.runs.filter((entry): entry is string => typeof entry === "string")
      : [],
    hadSetup: record.hadSetup === true,
    setupPrior: record.setupPrior ?? null,
  };
}

/**
 * `/b` redirects to `/setup` until `setup_complete` is true. Parallel projects
 * share one database, so a marker row holds the run ids and the prior setting;
 * the last run to leave restores what it found. The marker key is not read by
 * the application (both settings readers select named keys only).
 */
async function claimSetup(query: SeedQuery, runId: string): Promise<void> {
  await query("select pg_advisory_xact_lock($1)", [SETUP_LOCK_KEY]);
  const existing = await query<{ value: unknown }>(
    "select value from public.instance_settings where key = 'e2e_seed_marker' for update",
  );
  let marker: SetupMarker;
  if (existing[0]) {
    marker = parseSetupMarker(existing[0].value);
    if (!marker.runs.includes(runId)) marker.runs.push(runId);
  } else {
    const prior = await query<{ value: unknown }>(
      "select value from public.instance_settings where key = 'setup_complete'",
    );
    marker = {
      runs: [runId],
      hadSetup: prior.length > 0,
      setupPrior: prior[0]?.value ?? null,
    };
  }

  await query(
    `insert into public.instance_settings (key, value, updated_at)
     values ('e2e_seed_marker', $1::jsonb, now())
     on conflict (key) do update set value = excluded.value, updated_at = now()`,
    [JSON.stringify(marker)],
  );
  await query(
    `insert into public.instance_settings (key, value, updated_at)
     values ('setup_complete', 'true'::jsonb, now())
     on conflict (key) do update set value = 'true'::jsonb, updated_at = now()`,
  );
}

async function releaseSetup(query: SeedQuery, runId: string): Promise<void> {
  await query("select pg_advisory_xact_lock($1)", [SETUP_LOCK_KEY]);
  const rows = await query<{ value: unknown }>(
    "select value from public.instance_settings where key = 'e2e_seed_marker' for update",
  );
  if (!rows[0]) return;
  const marker = parseSetupMarker(rows[0].value);
  const runs = marker.runs.filter((entry) => entry !== runId);

  if (runs.length > 0) {
    await query(
      `update public.instance_settings
          set value = $1::jsonb, updated_at = now()
        where key = 'e2e_seed_marker'`,
      [JSON.stringify({ ...marker, runs })],
    );
    return;
  }

  await query("delete from public.instance_settings where key = 'e2e_seed_marker'");
  if (marker.hadSetup) {
    await query(
      `insert into public.instance_settings (key, value, updated_at)
       values ('setup_complete', $1::jsonb, now())
       on conflict (key) do update set value = excluded.value, updated_at = now()`,
      [JSON.stringify(marker.setupPrior)],
    );
  } else {
    await query("delete from public.instance_settings where key = 'setup_complete'");
  }
}

async function withTransaction<T>(
  pool: Pool,
  work: (query: SeedQuery) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    const query = async <R extends QueryResultRow>(sql: string, params: unknown[] = []) => {
      const result = await client.query<R>(sql, params);
      return result.rows;
    };
    const result = await work(query);
    await client.query("commit");
    return result;
  } catch (error) {
    await client.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

/** Run a statement as the BYPASSRLS ingest worker, like the fixture producer. */
function ingestQuery<T extends QueryResultRow = QueryResultRow>(
  pool: Pool,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  return withTransaction(pool, async (query) => {
    await query("set local role ingest_runtime");
    return query<T>(sql, params);
  });
}

export async function seedPortal(): Promise<PortalSeed> {
  if ((process.env.STORAGE_DRIVER?.trim() || "local") !== "local") {
    throw new Error("seedPortal writes local storage; set STORAGE_DRIVER=local for e2e");
  }

  const pdfBytes = await readFile(PDF_FIXTURE);
  if (!pdfBytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new Error(`invalid PDF fixture: ${PDF_FIXTURE}`);
  }

  const runId = randomUUID().replaceAll("-", "").slice(0, 16);
  const prefix = `e2e/${runId}`;
  const root = storageRoot();
  const userId = randomUUID();
  const userEmail = `e2e-${runId}@example.test`;
  const sessionToken = randomToken(48);
  const staticContentToken = randomToken();
  const staticContentExpiresAt = Date.now() + 10 * 60 * 1000;

  const staticItem = itemDefinition(
    "e2e-static",
    "Static HTML fixture",
    false,
    "index.html",
    "text/html; charset=utf-8",
    [
      { path: "index.html", body: Buffer.from(staticDocument()), contentType: "text/html; charset=utf-8" },
      { path: "assets/pixel.png", body: PIXEL_PNG, contentType: "image/png" },
    ],
  );
  const interactiveItem = itemDefinition(
    "e2e-interactive",
    "Interactive HTML fixture",
    true,
    "index.html",
    "text/html; charset=utf-8",
    [
      {
        path: "index.html",
        body: Buffer.from(interactiveDocument()),
        contentType: "text/html; charset=utf-8",
      },
    ],
  );
  const pdfItem = itemDefinition(
    "e2e-pdf",
    "PDF fixture",
    false,
    "report.pdf",
    "application/pdf",
    [{ path: "report.pdf", body: pdfBytes, contentType: "application/pdf" }],
  );
  const items = [staticItem, interactiveItem, pdfItem];

  const ingestPool = new Pool({
    connectionString: process.env.MIGRATE_DATABASE_URL?.trim() || LOCAL_MIGRATE_URL,
    max: 2,
    idleTimeoutMillis: 2_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });
  const authPool = new Pool({
    connectionString: process.env.AUTH_DATABASE_URL?.trim() || LOCAL_AUTH_URL,
    max: 1,
    idleTimeoutMillis: 2_000,
    connectionTimeoutMillis: 5_000,
    allowExitOnIdle: true,
  });

  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    const itemIds = items.map((item) => item.id);
    try {
      await ingestQuery(
        ingestPool,
        `delete from public.access_log
          where item_id = any($1::uuid[])
             or actor_id = $2
             or share_id in (select id from public.share_links where item_id = any($1::uuid[]))`,
        [itemIds, userId],
      );
      await ingestQuery(
        ingestPool,
        "update public.items set current_changeset_id = null where id = any($1::uuid[])",
        [itemIds],
      );
      await ingestQuery(ingestPool, "delete from public.items where id = any($1::uuid[])", [
        itemIds,
      ]);
    } finally {
      await withTransaction(ingestPool, async (query) => {
        await query("set local role ingest_runtime");
        await releaseSetup(query, runId);
      }).catch(() => undefined);
      await withTransaction(authPool, async (query) => {
        await query('delete from public.sessions where "userId" = $1', [userId]);
        await query("delete from public.users where id = $1", [userId]);
      }).catch(() => undefined);
      await rm(path.join(root, prefix), { recursive: true, force: true }).catch(() => undefined);
      await Promise.all([
        ingestPool.end().catch(() => undefined),
        authPool.end().catch(() => undefined),
      ]);
    }
  };

  const query = <T extends QueryResultRow = QueryResultRow>(sql: string, params: unknown[] = []) =>
    ingestQuery<T>(ingestPool, sql, params);

  try {
    await mkdir(path.join(root, prefix), { recursive: true });
    for (const item of items) {
      await writeSeedFiles(root, prefix, item.slug, item.files);
    }

    await withTransaction(authPool, async (tx) => {
      await tx(
        `insert into public.users (id, email, name, is_owner, status)
         values ($1, $2, $3, false, 'active')`,
        [userId, userEmail, "E2E reader"],
      );
      await tx(
        `insert into public.sessions ("sessionToken", "userId", expires)
         values ($1, $2, now() + interval '1 day')`,
        [sessionToken, userId],
      );
    });

    await withTransaction(ingestPool, async (tx) => {
      await tx("set local role ingest_runtime");
      await claimSetup(tx, runId);
      for (const item of items) {
        const files = JSON.stringify(manifest(item.files, prefix, item.slug));
        await tx(
          `insert into public.items (
             id, slug, title, summary, type, category, tags, interactive, status,
             published_at, entry_path, mime, created_by
           ) values (
             $1, $2, $3, $4, 'report', 'e2e', '["e2e"]'::jsonb, $5, 'published',
             now(), $6, $7, $8
           )`,
          [
            item.id,
            item.slug,
            item.title,
            "Seeded browser evidence fixture",
            item.interactive,
            item.entryPath,
            item.mime,
            userId,
          ],
        );
        await tx(
          `insert into public.changesets (id, item_id, actor_id, message, files)
           values ($1, $2, $3, $4, $5::jsonb)`,
          [item.changesetId, item.id, userId, "e2e seed", files],
        );
        await tx("update public.items set current_changeset_id = $2 where id = $1", [
          item.id,
          item.changesetId,
        ]);
        await tx(
          `insert into public.share_links (
             id, item_id, token_hash, scope, expires_at, single_use, created_by
           ) values ($1, $2, $3, 'item', now() + interval '${SHARE_TTL}', true, $4)`,
          [item.shareId, item.id, sha256Hex(item.shareToken), userId],
        );
      }

      await tx(
        `insert into public.content_tokens (
           token_hash, item_id, changeset_id, mode, expires_at, created_by
         ) values ($1, $2, $3, 'static', $4, $5)`,
        [
          sha256Hex(staticContentToken),
          staticItem.id,
          staticItem.changesetId,
          new Date(staticContentExpiresAt),
          userId,
        ],
      );
    });
  } catch (error) {
    await cleanup();
    throw error;
  }

  return {
    runId,
    userId,
    userEmail,
    sessionToken,
    sessionCookieName: sessionCookieName(),
    staticItem: {
      id: staticItem.id,
      slug: staticItem.slug,
      title: staticItem.title,
      shareId: staticItem.shareId,
      shareToken: staticItem.shareToken,
    },
    interactiveItem: {
      id: interactiveItem.id,
      slug: interactiveItem.slug,
      title: interactiveItem.title,
      shareId: interactiveItem.shareId,
      shareToken: interactiveItem.shareToken,
    },
    pdfItem: {
      id: pdfItem.id,
      slug: pdfItem.slug,
      title: pdfItem.title,
      shareId: pdfItem.shareId,
      shareToken: pdfItem.shareToken,
    },
    staticContentToken,
    query,
    cleanup,
  };
}

export async function readShareState(seed: PortalSeed, shareId: string): Promise<ShareSnapshot> {
  const rows = (await seed.query(
    `select s.used_at,
            s.opened_at,
            s.access_count,
            (select count(*) from public.content_tokens ct where ct.share_id = s.id) as token_count,
            (select count(*) from public.access_log a
              where a.share_id = s.id and a.action = 'open') as open_log_count
       from public.share_links s
      where s.id = $1`,
    [shareId],
  )) as Array<{
    used_at: Date | string | null;
    opened_at: Date | string | null;
    access_count: number;
    token_count: string | number;
    open_log_count: string | number;
  }>;
  const row = rows[0];
  if (!row) throw new Error(`share ${shareId} not found`);
  const iso = (value: Date | string | null) =>
    value === null ? null : value instanceof Date ? value.toISOString() : value;
  return {
    usedAt: iso(row.used_at),
    openedAt: iso(row.opened_at),
    accessCount: Number(row.access_count),
    tokenCount: Number(row.token_count),
    openLogCount: Number(row.open_log_count),
  };
}

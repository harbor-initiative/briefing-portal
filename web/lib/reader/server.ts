/**
 * The reader HTTP surface.
 *
 * This is the v0 vertical slice: a deployment-owned reader process that serves
 * the Tier 1 artifact layout behind qm's front door. It is reached on the qm
 * origin under one path prefix (`/reader` by default), so the browser's
 * host-only `portal_session` cookie reaches it and qm stays the only login.
 *
 *   GET  /reader                308 to /reader/
 *   GET  /reader/               the published briefing library (qm session)
 *   GET  /reader/b/:artifactId  one verified artifact, rendered (qm session)
 *   GET  /reader/b/:artifactId/content/<path>
 *                               one declared artifact file (qm session)
 *   GET  /reader/reader.css     the reader stylesheet
 *   GET  /reader/healthz        content-free liveness
 *
 * Every page response is no-store, noindex and strict-CSP. No response carries
 * a cookie, a token or an upstream body. The artifact bytes come from qm Files
 * on every read; the reader stores nothing across requests.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { ReaderArtifactError, loadArtifactBundle, type ReaderArtifact } from "./artifact.ts";
import { findReaderArtifact, listReaderArtifacts, ReaderTenantError, type ReaderArtifactEntry } from "./library.ts";
import { QmUnavailableError, fetchFileBytes, portalCookie } from "./qm.ts";
import { contentHeaders, renderArtifact, renderError, renderLibrary } from "./render.ts";
import { ReaderSessionError, resolveReaderSession, type ReaderSession } from "./session.ts";

export interface ReaderConfig {
  /** Path prefix the edge routes here, e.g. `/reader`. No trailing slash. */
  basePath: string;
  /** qm public front door on loopback, e.g. `http://127.0.0.1:8182`. */
  qmOrigin: string;
  /** Public origin of the qm deployment, used for the sign-in return path. */
  publicOrigin: string;
  /** qm's own sign-in route (`/auth/login`; a Helm door uses `/signin`). */
  loginPath: string;
  /** The tenant this reader serves. Required; empty fails closed. */
  tenantId: string;
  /** When set, qm's reported org must equal it. */
  expectedOrgId?: string | null;
  /** Directory holding `reader.css`. */
  assetsDir: string;
  sessionTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  logger?: (line: string) => void;
}

export interface ReaderServer {
  server: Server;
  config: ReaderConfig;
}

const PAGE_CSP = [
  "default-src 'none'",
  "style-src 'self'",
  "img-src 'self' data:",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

function baseHeaders(res: ServerResponse): void {
  res.setHeader("content-security-policy", PAGE_CSP);
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("cross-origin-opener-policy", "same-origin");
  res.setHeader("x-robots-tag", "noindex, nofollow");
  res.setHeader("cache-control", "no-store");
}

function sendHtml(res: ServerResponse, status: number, html: string, head = false): void {
  baseHeaders(res);
  res.statusCode = status;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(html)));
  res.end(head ? undefined : html);
}

function sendJson(res: ServerResponse, status: number, value: unknown, head = false): void {
  const body = JSON.stringify(value);
  baseHeaders(res);
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(body)));
  res.end(head ? undefined : body);
}

function redirect(res: ServerResponse, location: string): void {
  baseHeaders(res);
  res.statusCode = 303;
  res.setHeader("location", location);
  res.setHeader("content-length", "0");
  res.end();
}

/** The sign-in URL qm already serves, with a path back to the reader. */
export function loginRedirect(config: ReaderConfig, returnTo: string): string {
  const loginPath = config.loginPath.startsWith("/") ? config.loginPath : `/${config.loginPath}`;
  const url = new URL(loginPath, config.publicOrigin);
  url.searchParams.set("returnTo", returnTo);
  return `${url.pathname}${url.search}`;
}

function normalizeBasePath(value: string): string {
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "/") return "";
  const withSlash = trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
  return withSlash.replace(/\/+$/, "");
}

export function createReaderServer(config: ReaderConfig): ReaderServer {
  const basePath = normalizeBasePath(config.basePath);
  const logger = config.logger ?? (() => undefined);
  const client = {
    origin: config.qmOrigin,
    fetchImpl: config.fetchImpl,
    timeoutMs: config.sessionTimeoutMs,
  };

  async function sessionFor(req: IncomingMessage): Promise<ReaderSession> {
    return resolveReaderSession({
      client,
      cookie: portalCookie(req.headers.cookie),
      tenantId: config.tenantId,
      expectedOrgId: config.expectedOrgId,
    });
  }

  async function artifactFor(
    session: ReaderSession,
    cookie: string,
    artifactId: string,
  ): Promise<{ entry: ReaderArtifactEntry; artifact: ReaderArtifact } | null> {
    const entry = await findReaderArtifact({ client, cookie, session, artifactId });
    if (entry === null) return null;
    const bytes = await fetchFileBytes(client, cookie, entry.qmFileId);
    if (bytes.byteLength === 0) return null;
    const artifact = loadArtifactBundle(bytes);
    if (artifact.manifest.artifact_id !== entry.artifactId) {
      throw new ReaderArtifactError("artifact id does not match the qm file name");
    }
    return { entry, artifact };
  }

  function refusal(res: ServerResponse, error: unknown, head: boolean): void {
    if (error instanceof ReaderSessionError) {
      if (error.kind === "unauthenticated") {
        redirect(res, loginRedirect(config, `${basePath}/`));
        return;
      }
      if (error.kind === "tenant_mismatch") {
        sendHtml(
          res,
          403,
          renderError({
            status: 403,
            title: "Not available in this tenant",
            message: "This reader serves one tenant. The signed-in session belongs to another one.",
            basePath,
          }),
          head,
        );
        return;
      }
      sendHtml(
        res,
        503,
        renderError({
          status: 503,
          title: "Reader is not configured",
          message: "The reader has no tenant binding. The deployment must set READER_TENANT_ID.",
          basePath,
        }),
        head,
      );
      return;
    }
    if (error instanceof QmUnavailableError) {
      logger(`reader: qm unavailable (${error.message})`);
      sendHtml(
        res,
        503,
        renderError({
          status: 503,
          title: "qm is unavailable",
          message: "The reader could not reach qm's front door. Try again in a moment.",
          basePath,
        }),
        head,
      );
      return;
    }
    if (error instanceof ReaderTenantError) {
      sendHtml(
        res,
        404,
        renderError({ status: 404, title: "Not found", message: "That briefing is not available.", basePath }),
        head,
      );
      return;
    }
    if (error instanceof ReaderArtifactError) {
      logger(`reader: artifact refused (${error.problems.length} problem(s): ${error.problems.join("; ")})`);
      sendHtml(
        res,
        502,
        renderError({
          status: 502,
          title: "Artifact failed verification",
          message: "The bytes qm returned do not recompute as a briefing artifact. Nothing was rendered.",
          basePath,
        }),
        head,
      );
      return;
    }
    logger(`reader: unexpected failure (${(error as Error).name})`);
    sendHtml(
      res,
      500,
      renderError({ status: 500, title: "Reader error", message: "The reader failed to answer.", basePath }),
      head,
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = req.method ?? "GET";
    const head = method === "HEAD";
    const url = new URL(req.url ?? "/", "http://reader.invalid");
    const pathname = url.pathname;
    if (!pathname.startsWith(basePath === "" ? "/" : `${basePath}/`)) {
      sendJson(res, 404, { error: "not_found" }, head);
      return;
    }
    if (method !== "GET" && method !== "HEAD") {
      baseHeaders(res);
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.setHeader("content-length", "0");
      res.end();
      return;
    }
    const relative = pathname.slice(basePath.length);
    const cookie = portalCookie(req.headers.cookie);

    if (relative === "/healthz") {
      sendJson(res, 200, { status: "ok", service: "briefing-reader" }, head);
      return;
    }
    if (relative === "/reader.css") {
      try {
        const css = await readFile(join(config.assetsDir, "reader.css"), "utf8");
        baseHeaders(res);
        res.statusCode = 200;
        res.setHeader("content-type", "text/css; charset=utf-8");
        res.setHeader("content-length", String(Buffer.byteLength(css)));
        res.end(head ? undefined : css);
      } catch {
        sendJson(res, 404, { error: "not_found" }, head);
      }
      return;
    }
    if (relative === "" || relative === "/") {
      try {
        const session = await sessionFor(req);
        const entries = await listReaderArtifacts({ client, cookie: cookie ?? "", session });
        sendHtml(res, 200, renderLibrary({ entries, session, basePath }), head);
      } catch (error) {
        refusal(res, error, head);
      }
      return;
    }

    const artifactMatch = /^\/b\/(bf-[0-9a-f]{32})(\/content\/.*)?$/.exec(relative);
    if (artifactMatch !== null) {
      const artifactId = artifactMatch[1];
      const contentPath = artifactMatch[2] === undefined ? null : artifactMatch[2].slice("/content/".length);
      if (contentPath === null) {
        try {
          const session = await sessionFor(req);
          const found = await artifactFor(session, cookie ?? "", artifactId);
          if (found === null) {
            sendHtml(
              res,
              404,
              renderError({ status: 404, title: "Not found", message: "That briefing is not available.", basePath }),
              head,
            );
            return;
          }
          sendHtml(res, 200, renderArtifact({ artifact: found.artifact, entry: found.entry, session, basePath }), head);
        } catch (error) {
          refusal(res, error, head);
        }
        return;
      }
      try {
        const session = await sessionFor(req);
        const found = await artifactFor(session, cookie ?? "", artifactId);
        if (found === null) {
          sendJson(res, 404, { error: "not_found" }, head);
          return;
        }
        const bytes = found.artifact.files.get(contentPath);
        const headers = contentHeaders(found.artifact.manifest, contentPath);
        if (bytes === undefined || headers === null) {
          sendJson(res, 404, { error: "not_found" }, head);
          return;
        }
        for (const [name, value] of Object.entries(headers)) res.setHeader(name, value);
        res.setHeader("x-robots-tag", "noindex, nofollow");
        res.statusCode = 200;
        res.setHeader("content-length", String(bytes.byteLength));
        res.end(head ? undefined : Buffer.from(bytes));
      } catch (error) {
        if (error instanceof ReaderSessionError && error.kind === "unauthenticated") {
          baseHeaders(res);
          res.statusCode = 401;
          res.setHeader("content-length", "0");
          res.end();
          return;
        }
        refusal(res, error, head);
      }
      return;
    }

    sendHtml(
      res,
      404,
      renderError({ status: 404, title: "Not found", message: "No such reader page.", basePath }),
      head,
    );
  }

  const server = createServer((req, res) => {
    const started = performance.now();
    res.once("finish", () => {
      logger(`${req.method ?? "?"} ${new URL(req.url ?? "/", "http://reader.invalid").pathname} ${res.statusCode} ${Math.round(performance.now() - started)}ms`);
    });
    void handle(req, res).catch((error: unknown) => {
      logger(`reader: unhandled failure (${(error as Error).name})`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal_error" });
      else res.end();
    });
  });
  return { server, config };
}

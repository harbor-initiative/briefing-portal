/**
 * qm Files client for the reader.
 *
 * The reader is a deployment-owned service behind qm's front door. It owns no
 * storage and no token: it forwards the browser's own `portal_session` cookie
 * to qm and lets qm answer two questions:
 *
 *   GET  <qm>/me                         who is signed in? (browser alias of
 *                                        GET /v1/web/me; `src/api/browser-session.ts:114`)
 *   GET  <qm>/api/files?...              which artifacts may this viewer read?
 *   GET  <qm>/api/files/:id/content      the artifact bundle bytes
 *
 * The last two are browser-enabled qm routes at the pin
 * (`src/api/routes/surface.ts:1519`, `src/api/routes/file-content.ts:107`; the
 * `/api` aliases are in `src/api/browser-session.ts:38` and `:96`). qm applies
 * its own tenant binding and its artifact share grants, so a viewer cannot read
 * an artifact they were not granted, and the reader never needs a qm token.
 *
 * Only qm's session cookies are forwarded. Every other cookie stays with the
 * browser. Nothing here logs, echoes or stores a cookie or a body.
 */
import { createHash } from "node:crypto";

/** A failure to reach qm or read its answer. Loud, never a silent 404. */
export class QmUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QmUnavailableError";
  }
}

/** The signed-in person qm reports. The reader adds only the tenant it serves. */
export interface QmViewer {
  /** Stable principal id (`user` in qm's /me payload). */
  user: string;
  displayName: string | null;
  companyName: string | null;
  /** The deployment org qm resolved (`org` in the /me payload). */
  org: string | null;
}

/** One qm Files row. The shape is qm's `FileListItem` at the pin. */
export interface QmFileItem {
  id: string;
  name: string;
  mimetype: string | null;
  sizeBytes: number;
  createdAt: number;
  ownerScopeId: string | null;
  createdInScope: string | null;
  openable: boolean;
}

export interface QmClient {
  /** qm public front door on loopback, e.g. `http://127.0.0.1:8182`. */
  origin: string;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** The qm session cookies the reader forwards. Nothing else is sent upstream. */
export function portalCookie(header: string | undefined): string | undefined {
  if (!header) return undefined;
  const parts = header
    .split(";")
    .map((part) => part.trim())
    .filter((part) => /^portal_(session|impersonate|x)=/.test(part));
  return parts.length > 0 ? parts.join("; ") : undefined;
}

interface MePayload {
  user?: unknown;
  displayName?: unknown;
  companyName?: unknown;
  org?: unknown;
}

async function getJson(client: QmClient, cookie: string, path: string): Promise<{ status: number; body: unknown }> {
  const base = client.origin.replace(/\/$/, "");
  const fetchImpl = client.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${base}${path}`, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/json", cookie },
      signal: AbortSignal.timeout(client.timeoutMs ?? 8_000),
    });
  } catch (error) {
    throw new QmUnavailableError(`qm request failed: ${(error as Error).name}`);
  }
  if (!response.ok) {
    // Drain the body so the connection is reusable, but never read or log it.
    await response.arrayBuffer().catch(() => undefined);
    return { status: response.status, body: null };
  }
  try {
    return { status: response.status, body: (await response.json()) as unknown };
  } catch {
    throw new QmUnavailableError("qm returned a non-JSON answer");
  }
}

/** Resolve the signed-in person, or `null` when qm says "not signed in". */
export async function fetchViewer(client: QmClient, cookie: string | undefined): Promise<QmViewer | null> {
  if (!cookie || cookie.trim() === "") return null;
  const answer = await getJson(client, cookie, "/me");
  if (answer.status === 401 || answer.status === 403) return null;
  if (answer.status >= 300 && answer.status < 400) return null;
  if (answer.status !== 200) throw new QmUnavailableError(`qm /me returned HTTP ${answer.status}`);
  const payload = answer.body as MePayload | null;
  if (payload === null || typeof payload !== "object" || typeof payload.user !== "string" || payload.user === "") {
    throw new QmUnavailableError("qm /me carried no user");
  }
  return {
    user: payload.user,
    displayName:
      typeof payload.displayName === "string" && payload.displayName.trim() !== ""
        ? payload.displayName.trim()
        : null,
    companyName:
      typeof payload.companyName === "string" && payload.companyName.trim() !== ""
        ? payload.companyName.trim()
        : null,
    org: typeof payload.org === "string" && payload.org.trim() !== "" ? payload.org.trim() : null,
  };
}

interface FilesPage {
  owned?: unknown;
  shared?: unknown;
  nextCursor?: unknown;
}

function fileItem(raw: unknown): QmFileItem | null {
  if (raw === null || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.id !== "string" || row.id === "") return null;
  if (typeof row.name !== "string" || row.name === "") return null;
  if (typeof row.sizeBytes !== "number" || !Number.isFinite(row.sizeBytes)) return null;
  if (typeof row.createdAt !== "number" || !Number.isFinite(row.createdAt)) return null;
  return {
    id: row.id,
    name: row.name,
    mimetype: typeof row.mimetype === "string" ? row.mimetype : null,
    sizeBytes: row.sizeBytes,
    createdAt: row.createdAt,
    ownerScopeId: typeof row.ownerScopeId === "string" ? row.ownerScopeId : null,
    createdInScope: typeof row.createdInScope === "string" ? row.createdInScope : null,
    openable: row.openable === true,
  };
}

const ARTIFACT_BUNDLE_SUFFIX = ".briefing.tar";

/** One artifact id from a qm file name, or `null` for any other file. */
export function artifactIdFromFileName(name: string): string | null {
  const match = /^(bf-[0-9a-f]{32})\.briefing\.tar$/.exec(name);
  return match === null ? null : match[1];
}

/**
 * List every artifact bundle qm says this viewer may read. qm scopes the list
 * to the viewer's tenant and share grants; the reader adds no second index.
 */
export async function listArtifactFiles(client: QmClient, cookie: string): Promise<QmFileItem[]> {
  const base = client.origin.replace(/\/$/, "");
  const fetchImpl = client.fetchImpl ?? fetch;
  const out: QmFileItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < 20; page += 1) {
    const query = new URLSearchParams({ q: ARTIFACT_BUNDLE_SUFFIX, limit: "200" });
    if (cursor !== null) query.set("cursor", cursor);
    let response: Response;
    try {
      response = await fetchImpl(`${base}/api/files?${query.toString()}`, {
        method: "GET",
        redirect: "manual",
        headers: { accept: "application/json", cookie },
        signal: AbortSignal.timeout(client.timeoutMs ?? 8_000),
      });
    } catch (error) {
      throw new QmUnavailableError(`qm file list failed: ${(error as Error).name}`);
    }
    if (response.status === 401 || response.status === 403) return [];
    if (!response.ok) {
      await response.arrayBuffer().catch(() => undefined);
      throw new QmUnavailableError(`qm file list returned HTTP ${response.status}`);
    }
    const payload = (await response.json().catch(() => null)) as FilesPage | null;
    if (payload === null || typeof payload !== "object") throw new QmUnavailableError("qm file list was not an object");
    const rows = [payload.owned, payload.shared].flatMap((value) => (Array.isArray(value) ? value : []));
    for (const raw of rows) {
      const item = fileItem(raw);
      if (item !== null && item.openable && artifactIdFromFileName(item.name) !== null) out.push(item);
    }
    cursor = typeof payload.nextCursor === "string" && payload.nextCursor !== "" ? payload.nextCursor : null;
    if (cursor === null) break;
  }
  return out;
}

/** Read one artifact bundle's bytes as the viewer. qm enforces the grant. */
export async function fetchFileBytes(client: QmClient, cookie: string, fileId: string): Promise<Uint8Array> {
  const base = client.origin.replace(/\/$/, "");
  const fetchImpl = client.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(`${base}/api/files/${encodeURIComponent(fileId)}/content`, {
      method: "GET",
      redirect: "manual",
      headers: { accept: "application/octet-stream", cookie },
      signal: AbortSignal.timeout(client.timeoutMs ?? 15_000),
    });
  } catch (error) {
    throw new QmUnavailableError(`qm file read failed: ${(error as Error).name}`);
  }
  if (response.status === 404) return new Uint8Array(0);
  if (!response.ok) {
    await response.arrayBuffer().catch(() => undefined);
    throw new QmUnavailableError(`qm file read returned HTTP ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes;
}

/** A content-free key for an artifact read, for a small in-process cache. */
export function bytesKey(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

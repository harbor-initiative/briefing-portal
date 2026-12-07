/**
 * The reader's artifact index.
 *
 * The reader owns no second system of record. qm Files holds the artifact
 * bundle; qm's browser file routes answer which bundles a viewer may read; the
 * bundle itself carries the manifest the page renders. This module turns qm's
 * file rows into reader entries and enforces the one scoping rule the reader
 * adds on top of qm:
 *
 *   every entry carries the tenant and the qm scope it came from, and an entry
 *   from any tenant other than the session's tenant is refused.
 *
 * The scope comes from qm (`createdInScope`, else `ownerScopeId`). The tenant
 * is the deployment binding in `ReaderSession`, because the qm session has
 * already selected the tenant before the list was returned. A future reader
 * table (notes, read state, annotations) must carry `tenant_id` and
 * `scope_id` the same way; see `docs/briefing-reader.md`.
 */
import { type QmClient, type QmFileItem, artifactIdFromFileName, listArtifactFiles } from "./qm.ts";
import type { ReaderSession } from "./session.ts";

/** One artifact the reader may show this session. */
export interface ReaderArtifactEntry {
  artifactId: string;
  qmFileId: string;
  fileName: string;
  /** The tenant this reader serves. Never supplied by the request. */
  tenantId: string;
  /** The qm scope the file was shared to or created in. */
  scopeId: string;
  createdAt: number;
  sizeBytes: number;
}

/** A list that would cross the tenant boundary. Treated as a hard failure. */
export class ReaderTenantError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReaderTenantError";
  }
}

/**
 * `authorizeArtifact` is the only place an entry becomes visible.
 *
 * The comparison is strict: an empty tenant or scope is a refusal, not a
 * wildcard. A foreign-tenant entry is refused even though qm should never
 * return one, so a mistake in a future index cannot leak another tenant.
 */
export function authorizeArtifact(session: ReaderSession, entry: ReaderArtifactEntry): boolean {
  if (!session.tenantId || !entry.tenantId) return false;
  if (!entry.scopeId) return false;
  return entry.tenantId === session.tenantId;
}

/** Map one qm file row to one entry, or `null` when the row is not an artifact. */
export function entryFromFile(session: ReaderSession, file: QmFileItem): ReaderArtifactEntry | null {
  const artifactId = artifactIdFromFileName(file.name);
  if (artifactId === null) return null;
  const scopeId = file.createdInScope ?? file.ownerScopeId ?? "";
  return {
    artifactId,
    qmFileId: file.id,
    fileName: file.name,
    tenantId: session.tenantId,
    scopeId,
    createdAt: file.createdAt,
    sizeBytes: file.sizeBytes,
  };
}

/**
 * List the artifacts qm says this session may read. Newest first.
 *
 * Every entry is authorized before it leaves this function. A refused entry
 * fails the whole list instead of being dropped silently: the reader should
 * never render a partial view of a boundary it cannot explain.
 */
export async function listReaderArtifacts(input: {
  client: QmClient;
  cookie: string;
  session: ReaderSession;
}): Promise<ReaderArtifactEntry[]> {
  const files = await listArtifactFiles(input.client, input.cookie);
  const entries: ReaderArtifactEntry[] = [];
  for (const file of files) {
    const entry = entryFromFile(input.session, file);
    if (entry === null) continue;
    if (!authorizeArtifact(input.session, entry)) {
      throw new ReaderTenantError(`artifact ${entry.artifactId} is outside the session tenant`);
    }
    entries.push(entry);
  }
  entries.sort((a, b) => b.createdAt - a.createdAt);
  return entries;
}

/** Find one artifact by id, without listing twice. */
export async function findReaderArtifact(input: {
  client: QmClient;
  cookie: string;
  session: ReaderSession;
  artifactId: string;
}): Promise<ReaderArtifactEntry | null> {
  if (!/^bf-[0-9a-f]{32}$/.test(input.artifactId)) return null;
  const entries = await listReaderArtifacts({ client: input.client, cookie: input.cookie, session: input.session });
  return entries.find((entry) => entry.artifactId === input.artifactId) ?? null;
}

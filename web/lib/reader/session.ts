/**
 * Reader session mapping.
 *
 * The reader does not have its own login. It shares qm's public origin, so the
 * browser sends qm's `portal_session` cookie to the reader; the reader forwards
 * only that cookie to qm and asks who it belongs to. qm decodes the cookie, the
 * core browser lane binds the tenant, and `/me` answers with the signed-in
 * person (`src/api/routes/web-me.ts:86`, alias `src/api/browser-session.ts:114`).
 *
 * qm's built-in sign-in broker (`plugins/auth`) is a **single-client** OIDC
 * authorization server at the pin: `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET` and
 * `AUTH_REDIRECT_URI` are one set, `/authorize` refuses any other `client_id`
 * (`plugins/auth/src/server.ts:82-84`) and `/token` authenticates that one
 * client (`:500-501`). A second OIDC client for the reader is a qm change, not
 * a deployment option. v0 therefore reuses the portal session and documents
 * the second-client path as a host-wave item instead of claiming live SSO
 * beyond what the pin supports.
 *
 * The tenant the reader serves is a deployment binding (`READER_TENANT_ID`),
 * not a value the reader accepts from the browser. The qm session's tenant
 * claim is the authoritative binding; the reader additionally checks the org
 * qm reports, so a session for another org is refused rather than rendered.
 */
import { type QmClient, type QmViewer, fetchViewer } from "./qm.ts";

/** A resolved, tenant-bound viewer. */
export interface ReaderSession {
  /** qm principal id. Never an email. */
  viewerId: string;
  displayName: string | null;
  companyName: string | null;
  /** Deployment org qm reported. `null` when qm did not report one. */
  orgId: string | null;
  /** The tenant this reader deployment serves. */
  tenantId: string;
}

export type SessionFailureKind = "unauthenticated" | "tenant_mismatch" | "unconfigured";

/** A refused session. The server maps each kind to one status, never a body detail. */
export class ReaderSessionError extends Error {
  readonly kind: SessionFailureKind;

  constructor(kind: SessionFailureKind, message: string) {
    super(message);
    this.name = "ReaderSessionError";
    this.kind = kind;
  }
}

export interface SessionInput {
  client: QmClient;
  /** The browser's raw Cookie header. Only qm's session cookies are forwarded. */
  cookie: string | undefined;
  /** The tenant this reader deployment serves. Required; empty fails closed. */
  tenantId: string;
  /** When set, qm's reported org must equal it or the session is refused. */
  expectedOrgId?: string | null;
}

/**
 * Map one request's cookies to one tenant-bound session, or refuse.
 *
 * `QmUnavailableError` from the client propagates: an upstream outage must not
 * become a signed-out page.
 */
export async function resolveReaderSession(input: SessionInput): Promise<ReaderSession> {
  const tenantId = input.tenantId.trim();
  if (tenantId === "") throw new ReaderSessionError("unconfigured", "READER_TENANT_ID is required");
  const viewer: QmViewer | null = await fetchViewer(input.client, input.cookie);
  if (viewer === null) throw new ReaderSessionError("unauthenticated", "no qm session");
  const expected = (input.expectedOrgId ?? "").trim();
  if (expected !== "" && viewer.org !== null && viewer.org !== expected) {
    throw new ReaderSessionError("tenant_mismatch", "the qm session belongs to another org");
  }
  return {
    viewerId: viewer.user,
    displayName: viewer.displayName,
    companyName: viewer.companyName,
    orgId: viewer.org,
    tenantId,
  };
}

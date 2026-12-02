import type { PoolClient } from "pg";
import { withAgent, withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";

/**
 * Audit helper (security).
 *
 * Rows go through the `app_log_access` definer, so the actor and agent key are
 * taken from the transaction GUCs set by `withUser`/`withAgent`, never from a
 * caller-supplied string. Detail is bounded and redacted: tokens, secrets,
 * bodies and share URLs never reach `access_log`.
 */

export const AUDIT_DETAIL_MAX_BYTES = 4096;

export const AUDIT_VIA = ["app", "share", "agent", "ingest", "content"] as const;
export type AuditVia = (typeof AUDIT_VIA)[number];

const VIA_SET: Readonly<Record<string, true>> = {
  app: true,
  share: true,
  agent: true,
  ingest: true,
  content: true,
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENSITIVE_KEY =
  /token|secret|password|passwd|authorization|bearer|cookie|credential|body|html|base64|payload|api[_-]?key/i;
const SHARE_PATH = /\/(a|c)\/[A-Za-z0-9_-]{32,}/g;
const SENSITIVE_QUERY = /([?&#](?:token|secret|key|access_token|id_token)=)[^&#\s]+/gi;

export type AuditEntry = {
  readonly action: string;
  readonly via?: AuditVia;
  readonly itemId?: string | null;
  /** Alias for `itemId`; both are accepted for call-site convenience. */
  readonly item?: string | null;
  /** Agent key id. Also recorded in `detail.agent_key_id` for route audits. */
  readonly key?: string | null;
  /** Normalised route path; any query string is discarded. */
  readonly route?: string;
  readonly status?: number;
  readonly detail?: Readonly<Record<string, unknown>>;
};

export type AuditOptions = {
  /** Reuse the caller's transaction, as returned by the with* helpers. */
  readonly client?: PoolClient;
  readonly keyId?: string | null;
  readonly userId?: string | null;
};

function normaliseUuid(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

function redactString(value: string): string {
  return value
    .replace(SENSITIVE_QUERY, "$1[redacted]")
    .replace(SHARE_PATH, "/$1/[redacted]")
    .slice(0, 512);
}

function sanitiseValue(value: unknown, depth: number): unknown {
  if (depth > 4) return "[truncated]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((entry) => sanitiseValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 32) break;
      count += 1;
      out[key] = SENSITIVE_KEY.test(key) ? "[redacted]" : sanitiseValue(entry, depth + 1);
    }
    return out;
  }
  return null;
}

function normaliseRoute(route: string): string {
  let path = route;
  try {
    path = new URL(route).pathname;
  } catch {
    path = route.split(/[?#]/)[0] ?? "/";
  }
  const collapsed = path.replace(/\/{2,}/g, "/");
  const clean = (collapsed.length > 1 ? collapsed.replace(/\/+$/, "") : collapsed).slice(0, 200);
  return redactString(clean || "/");
}

/** Redact and bound a detail object before it reaches the audit row. */
export function sanitiseAuditDetail(
  detail: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  const safe = sanitiseValue(detail ?? {}, 0);
  return safe && typeof safe === "object" && !Array.isArray(safe)
    ? (safe as Record<string, unknown>)
    : {};
}

/**
 * Build the row detail. Key, route and status are metadata and survive the
 * size cap; only caller detail is ever dropped.
 */
export function buildAuditDetail(entry: AuditEntry): Record<string, unknown> {
  const key = normaliseUuid(entry.key);
  const meta: Record<string, unknown> = {};
  if (key) meta.agent_key_id = key;
  if (entry.route) meta.route = normaliseRoute(entry.route);
  if (typeof entry.status === "number") meta.status = entry.status;

  const detail = { ...sanitiseAuditDetail(entry.detail), ...meta };
  if (Buffer.byteLength(JSON.stringify(detail), "utf8") <= AUDIT_DETAIL_MAX_BYTES) return detail;
  return { truncated: true, ...meta };
}

function statusFromError(error: unknown): number {
  if (error instanceof ApiError) return error.status;
  return 500;
}

/**
 * Write one audit row inside the caller's transaction when a client is given,
 * otherwise in a fresh transaction for the supplied agent key or user.
 */
export async function recordAudit(
  entry: AuditEntry,
  options: AuditOptions = {},
): Promise<number | null> {
  const action = redactString(entry.action.trim()).slice(0, 120) || "unknown";
  const via: AuditVia = entry.via && VIA_SET[entry.via] ? entry.via : "app";
  const itemId = normaliseUuid(entry.itemId ?? entry.item);
  const keyId = normaliseUuid(options.keyId ?? entry.key);
  const detail = buildAuditDetail({ ...entry, key: keyId });

  const insert = async (client: PoolClient): Promise<number | null> => {
    const result = await client.query<{ id: string | number | null }>(
      "select app_log_access($1::uuid, $2, $3, $4::jsonb) as id",
      [itemId, action, via, JSON.stringify(detail)],
    );
    const id = result.rows[0]?.id;
    return id === undefined || id === null ? null : Number(id);
  };

  if (options.client) return insert(options.client);
  if (keyId) return withAgent(keyId, insert);
  return withUser(options.userId ?? null, insert);
}

/**
 * Run `work` and record success or failure. With `options.client` the audit row
 * joins the same transaction; otherwise the work and the success row share one
 * new transaction. A failure row uses a separate transaction because the work
 * transaction rolls back.
 */
export async function withAudit<T>(
  entry: AuditEntry,
  work: (client: PoolClient) => Promise<T>,
  options: AuditOptions = {},
): Promise<T> {
  const keyId = normaliseUuid(options.keyId ?? entry.key);
  const userId = options.userId ?? null;

  const run = async (client: PoolClient): Promise<T> => {
    const result = await work(client);
    const status =
      entry.status ?? (result instanceof Response ? result.status : undefined);
    await recordAudit({ ...entry, key: keyId, status }, { ...options, client });
    return result;
  };

  try {
    if (options.client) return await run(options.client);
    if (keyId) return await withAgent(keyId, run);
    return await withUser(userId, run);
  } catch (error) {
    await recordAudit(
      {
        ...entry,
        key: keyId,
        status: entry.status ?? statusFromError(error),
        detail: { ...(entry.detail ?? {}), outcome: "error" },
      },
      { keyId, userId },
    ).catch((failure) => {
      console.error("audit failure row was not recorded", failure);
    });
    throw error;
  }
}

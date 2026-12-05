import { createHash, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z, type ZodType } from "zod";
import { authenticateAgent } from "@/lib/agent";
import {
  claimApprovalByPayloadWithClient,
  evaluateAction,
  hashApprovalPayload,
  type ApprovalAction,
} from "@/lib/approvals";
import {
  CONTENT_CONTRACT_SCHEMA_VERSION,
  contentKind,
  extractBlocks,
  extractOutline,
  validateSemanticDocument,
  type ContentKind,
  type ExtractedBlock,
  type ExtractedOutlineEntry,
} from "@/lib/content-contract";
import { withAgent, withUser } from "@/lib/db";
import { ApiError, jsonResponse, readBoundedText } from "@/lib/http";
import {
  authorizeOperation,
  type AgentOperation,
  type OperationInput,
  type Scope,
} from "@/lib/scopes";
import { officeDerivative } from "@/lib/office";
import { snapshotHtmlAssets, type SnapshotFile } from "@/lib/snapshot";
import { contentTypeForKey, storageDelete, storagePut } from "@/lib/storage";
import type {
  AgentIdentity,
  ItemType,
  ManifestFile,
  ShareSummary,
} from "@/lib/types";

/**
 * Briefing writes and the agent HTTP contract.
 *
 * Review gaps implemented here:
 * - requirement: an insert-first idempotency reservation wraps the domain write in
 *   the same transaction, hashes method + path + body, and stores a bounded,
 *   redacted response body.
 * - requirement: every write locks the item row, compares `base_changeset_id`,
 *   never silently unpublishes a live item, and supports rollback, unpublish
 *   and archive with token revocation.
 * - requirement: route authorization comes from `scopes.ts`, while item-level
 *   checks stay here and in RLS.
 * - requirement: expected agent actions and owner actions write `access_log` rows
 *   and changesets persist supplied provenance.
 */

export type Actor = {
  kind: "agent" | "user";
  id: string;
  scopes?: string[];
};

export type Provenance = {
  run_id?: string | null;
  model?: string | null;
  prompt_hash?: string | null;
  pattern_slug?: string | null;
  pattern_version?: number | null;
};

/** Shared request fields for changeset provenance (requirement). */
export const provenanceFields = {
  run_id: z.string().min(1).max(200).optional(),
  model: z.string().min(1).max(120).optional(),
  prompt_hash: z.string().min(1).max(128).optional(),
  pattern_slug: z.string().min(1).max(120).optional(),
  pattern_version: z.number().int().min(0).max(1_000_000).optional(),
};

export const provenanceSchema = z.object(provenanceFields);

export const baseChangesetIdSchema = z.string().uuid().nullable().optional();

export type BriefingInput = Provenance & {
  slug?: string;
  title: string;
  summary?: string;
  type?: ItemType;
  category?: string;
  tags?: string[];
  theme?: string | null;
  interactive?: boolean;
  html: string;
  publish?: boolean;
  /**
   * Per-item source-date switch (0020). Create-only: the field rides on POST
   * and is not accepted on updates until a follow-up route exists (mercer's
   * decision on briefing-portal#20). Without a source time the switch records
   * nothing; the item simply starts at its arrival time.
   */
  honorSourceDate?: boolean;
  /** Optional optimistic-concurrency guard for PUT. */
  base_changeset_id?: string | null;
};

export type AssetInput = Provenance & {
  base_changeset_id?: string | null;
};

export type RollbackInput = Provenance & {
  /** Optional optimistic-concurrency guard for the rollback write. */
  base_changeset_id?: string | null;
};

type BriefingErrorCode =
  | "conflict"
  | "not_found"
  | "insufficient_scope"
  | "invalid_request";

/** A client-safe briefing failure, including a stable reason and detail. */
export class BriefingError extends Error {
  readonly status: number;
  readonly code: BriefingErrorCode;
  readonly reason?: string;
  readonly extra?: Record<string, unknown>;

  constructor(
    status: number,
    code: BriefingErrorCode,
    message: string,
    options: { reason?: string; extra?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = "BriefingError";
    this.status = status;
    this.code = code;
    this.reason = options.reason;
    this.extra = options.extra;
  }
}

export function briefingErrorResponse(error: BriefingError): Response {
  const body: Record<string, unknown> = {
    error: {
      code: error.code,
      message: error.message,
      ...(error.reason ? { reason: error.reason } : {}),
    },
  };
  if (error.reason) body.reason = error.reason;
  if (error.extra) Object.assign(body, error.extra);
  return jsonResponse(body, error.status);
}

function conflict(
  reason: string,
  message: string,
  extra?: Record<string, unknown>,
): BriefingError {
  return new BriefingError(409, "conflict", message, { reason, extra });
}

function notFound(message = "Briefing not found."): BriefingError {
  return new BriefingError(404, "not_found", message);
}

function forbidden(message = "This key does not have the required scope."): BriefingError {
  return new BriefingError(403, "insufficient_scope", message);
}

function invalid(message: string): BriefingError {
  return new BriefingError(400, "invalid_request", message);
}

function pgCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Translate expected Postgres policy/unique failures; never leak internals. */
export function translateBriefingError(error: unknown): unknown {
  if (error instanceof BriefingError) return error;
  if (pgCode(error) === "42501") {
    return forbidden("The item or key is not permitted to perform this action.");
  }
  return error;
}

const ITEM_TYPES: Record<string, ItemType> = {
  report: "report",
  deck: "deck",
  diagram: "diagram",
  tool: "tool",
  "code-review": "code-review",
  "design-system": "design-system",
  explainer: "explainer",
  data: "data",
  letter: "letter",
  answer: "answer",
  other: "other",
};

export function itemType(value: string | undefined): ItemType {
  return (value && ITEM_TYPES[value]) || "report";
}

export function slugify(value: string): string {
  const base = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return base || "briefing";
}

export function stripMarkup(value: string): string {
  return value
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function runAs<T>(actor: Actor, work: (client: PoolClient) => Promise<T>): Promise<T> {
  return actor.kind === "agent" ? withAgent(actor.id, work) : withUser(actor.id, work);
}

function manifestFor(
  html: string,
  blobKey: string,
  snapshotFiles: SnapshotFile[] = [],
): ManifestFile[] {
  const bytes = Buffer.byteLength(html, "utf8");
  return [
    {
      path: "index.html",
      blob_key: blobKey,
      sha256: createHash("sha256").update(html, "utf8").digest("hex"),
      bytes,
      contentType: "text/html; charset=utf-8",
      change: "added",
    },
    ...snapshotFiles.map((file) => ({
      ...file,
      change: "added",
    })),
  ];
}

/**
 * Keep files from the locked manifest that this write did not regenerate.
 * This is what lets a PUT and an asset upload race without one reverting the
 * other (requirement).
 */
function mergeLockedAssets(current: ManifestFile[], next: ManifestFile[]): ManifestFile[] {
  const paths = new Set(next.map((file) => file.path));
  const kept: ManifestFile[] = [];
  for (const file of current) {
    if (file.path === "index.html" || paths.has(file.path)) continue;
    kept.push(file);
    paths.add(file.path);
  }
  return [...next, ...kept];
}

type ItemRow = {
  id: string;
  slug: string;
  rel_path: string | null;
  title: string;
  summary: string;
  type: string;
  category: string;
  tags: unknown;
  theme: string | null;
  interactive: boolean;
  status: string;
  current_changeset_id: string | null;
  published_at: Date | null;
  activity_at: Date | null;
  source_date: Date | null;
  honor_source_date: boolean;
  tombstoned_at: Date | null;
  created_at: Date;
  updated_at: Date;
  entry_path: string | null;
  mime: string | null;
  files: unknown;
  content_kind: string;
  schema_version: number | string | null;
  agent_name: string | null;
};

type LockedItemRow = {
  id: string;
  slug: string;
  created_by: string | null;
  created_by_agent: string | null;
  interactive: boolean;
  status: string;
  current_changeset_id: string | null;
  published_at: Date | null;
  tombstoned_at: Date | null;
  entry_path: string | null;
  content_kind: string;
  schema_version: number | string | null;
  is_owner: boolean;
};

function asDate(value: Date | string | null): string | null {
  return value ? new Date(value).toISOString() : null;
}

function asFiles(value: unknown): ManifestFile[] {
  if (Array.isArray(value)) return value as ManifestFile[];
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? (parsed as ManifestFile[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

function normalizedContentKind(value: unknown): ContentKind {
  return value === "semantic" || value === "interactive" ? value : "legacy";
}

function normalizedSchemaVersion(value: unknown): number | null {
  const version = Number(value);
  return Number.isInteger(version) && version > 0 ? version : null;
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export type BriefingRecord = {
  id: string;
  slug: string;
  relPath: string | null;
  title: string;
  summary: string;
  type: ItemType;
  category: string;
  tags: string[];
  theme: string | null;
  interactive: boolean;
  status: string;
  currentChangesetId: string | null;
  publishedAt: string | null;
  /** Latest activity key (0017), read-exposed per the 0020 contract. */
  activityAt: string | null;
  /**
   * Source write time recorded when the source-date switch was honoured
   * (0020). Null when the switch is off or the item has no source time.
   */
  sourceDate: string | null;
  /** Per-item source-date switch (0020); create-only from the agent side. */
  honorSourceDate: boolean;
  tombstonedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  entryPath: string | null;
  mime: string | null;
  files: ManifestFile[];
  contentKind: ContentKind;
  schemaVersion: number | null;
  agentName: string | null;
};

function mapItem(row: ItemRow): BriefingRecord {
  return {
    id: row.id,
    slug: row.slug,
    relPath: row.rel_path,
    title: row.title,
    summary: row.summary,
    type: itemType(row.type),
    category: row.category,
    tags: asStringArray(row.tags),
    theme: row.theme,
    interactive: row.interactive,
    status: row.status,
    currentChangesetId: row.current_changeset_id,
    publishedAt: asDate(row.published_at),
    activityAt: asDate(row.activity_at),
    sourceDate: asDate(row.source_date),
    honorSourceDate: row.honor_source_date === true,
    tombstonedAt: asDate(row.tombstoned_at),
    createdAt: asDate(row.created_at),
    updatedAt: asDate(row.updated_at),
    entryPath: row.entry_path,
    mime: row.mime,
    files: asFiles(row.files),
    contentKind: normalizedContentKind(row.content_kind),
    schemaVersion: normalizedSchemaVersion(row.schema_version),
    agentName: row.agent_name,
  };
}

const ITEM_SELECT = `
  select i.id, i.slug, i.rel_path, i.title, i.summary, i.type, i.category,
         i.tags, i.theme, i.interactive, i.status, i.current_changeset_id,
         i.published_at, i.activity_at, i.source_date, i.honor_source_date,
         i.tombstoned_at, i.created_at, i.updated_at,
         i.entry_path, i.mime, i.content_kind, i.schema_version, c.files,
         case when i.agent_identity_deleted then 'Deleted agent'
              else ai.name end as agent_name
    from items i
    left join changesets c on c.id = i.current_changeset_id
    left join agent_identities ai on ai.id = i.agent_identity_id
`;

async function readBriefingWithClient(
  client: PoolClient,
  slug: string,
): Promise<BriefingRecord | null> {
  const result = await client.query<ItemRow>(
    `${ITEM_SELECT} where i.slug = $1 and i.tombstoned_at is null limit 1`,
    [slug],
  );
  const row = result.rows[0];
  return row ? mapItem(row) : null;
}

export async function listBriefings(
  actor: Actor,
  options: { q?: string; limit?: number; cursor?: string } = {},
) {
  return runAs(actor, async (client) => {
    const limit = Math.max(1, Math.min(options.limit ?? 30, 100));
    const params: unknown[] = [];
    const clauses = ["i.tombstoned_at is null", "i.status <> 'archived'"];
    if (options.q?.trim()) {
      params.push(options.q.trim());
      clauses.push(`i.search @@ websearch_to_tsquery('english', $${params.length})`);
    }
    if (options.cursor) {
      params.push(options.cursor);
      clauses.push(`i.updated_at < $${params.length}::timestamptz`);
    }
    params.push(limit + 1);
    const result = await client.query<ItemRow>(
      `${ITEM_SELECT}
       where ${clauses.join(" and ")}
       order by i.updated_at desc
       limit $${params.length}`,
      params,
    );
    const rows = result.rows.slice(0, limit);
    return {
      items: rows.map(mapItem),
      nextCursor:
        result.rows.length > limit ? asDate(rows[rows.length - 1]?.updated_at ?? null) : null,
    };
  });
}

export async function getBriefing(actor: Actor, slug: string) {
  return runAs(actor, (client) => readBriefingWithClient(client, slug));
}

// ---------------------------------------------------------------------------
// Agent request authorization, audit and idempotency (requirement, requirement, requirement)
// ---------------------------------------------------------------------------

export async function agentFromRequest(request: Request): Promise<AgentIdentity> {
  const agent = await authenticateAgent(request);
  if (!agent) {
    throw new ApiError(401, "unauthorized", undefined, {
      "WWW-Authenticate": 'Bearer realm="agent"',
    });
  }
  return agent;
}

/** Route-level scope check. Item-level access is enforced by RLS and helpers. */
export function assertOperationScopes(
  agent: AgentIdentity,
  operation: AgentOperation,
  input: OperationInput = {},
): readonly Scope[] {
  const authorization = authorizeOperation(agent.scopes, operation, input);
  if (!authorization.allowed) {
    throw new ApiError(
      403,
      "insufficient_scope",
      `This key does not have the required scope: ${authorization.missing.join(", ")}.`,
    );
  }
  return authorization.required;
}

const AUDIT_DETAIL_MAX = 2000;

function boundedJson(value: unknown, max = AUDIT_DETAIL_MAX): unknown {
  try {
    const text = JSON.stringify(value);
    if (text.length <= max) return value;
    return { truncated: true, bytes: Buffer.byteLength(text, "utf8") };
  } catch {
    return {};
  }
}

function provenanceDetail(input: Provenance): Record<string, unknown> {
  const detail: Record<string, unknown> = {};
  if (input.run_id) detail.run_id = String(input.run_id).slice(0, 200);
  if (input.model) detail.model = String(input.model).slice(0, 120);
  if (input.prompt_hash) detail.prompt_hash = String(input.prompt_hash).slice(0, 128);
  if (input.pattern_slug) detail.pattern_slug = String(input.pattern_slug).slice(0, 120);
  if (typeof input.pattern_version === "number") {
    detail.pattern_version = input.pattern_version;
  }
  return detail;
}

async function logAccess(
  client: PoolClient,
  actor: Actor,
  itemId: string | null,
  action: string,
  detail: Record<string, unknown> = {},
): Promise<void> {
  const via = actor.kind === "agent" ? "agent" : "app";
  await client.query("select app_log_access($1::uuid,$2,$3,$4::jsonb)", [
    itemId,
    action,
    via,
    JSON.stringify(boundedJson(detail)),
  ]);
}

/** Best-effort agent audit row; audit failure never changes the API result. */
export async function recordAgentAudit(
  agent: AgentIdentity,
  request: Request,
  action: string,
  status: number,
  options: { itemId?: string | null; detail?: Record<string, unknown> } = {},
): Promise<void> {
  try {
    const url = new URL(request.url);
    const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    const detail = boundedJson({
      method: request.method,
      path: url.pathname,
      status,
      ...(forwarded
        ? { ip_hash: createHash("sha256").update(forwarded, "utf8").digest("hex") }
        : {}),
      ...(options.detail ?? {}),
    });
    await withAgent(agent.id, (client) =>
      client.query("select app_log_access($1::uuid,$2,'agent',$3::jsonb)", [
        options.itemId ?? null,
        action,
        JSON.stringify(detail),
      ]),
    );
  } catch (error) {
    console.error("agent audit failed", error);
  }
}

/**
 * Route action to owner approval matrix. Read-only routes are absent, so the
 * policy can only narrow the scope check a route already performs, never widen
 * it. `publish` owns the publish-state transitions (publish, unpublish,
 * archive); `update` owns content rewrites (update, assets, rollback).
 */
const APPROVAL_ACTION_BY_ROUTE: Readonly<Partial<Record<string, ApprovalAction>>> = {
  "briefings.create": "create_draft",
  "briefings.update": "update",
  "briefings.assets": "update",
  "briefings.rollback": "update",
  "briefings.publish": "publish",
  "briefings.unpublish": "publish",
  "briefings.archive": "publish",
  "briefings.share": "share",
  "briefings.shares.revoke": "share",
  "patterns.create": "create_draft",
  "requests.reply": "external",
};

/**
 * The scope each approval action has always required, mirroring
 * `ACTION_SCOPE` in `lib/approvals`. `evaluateAction` reports `blocked` for a
 * key without that scope, so the gate checks it first: a key that was never
 * able to perform the action keeps the route's own scope error, and the owner
 * policy can only narrow a capability the key actually holds.
 */
const APPROVAL_ACTION_SCOPE: Readonly<Partial<Record<ApprovalAction, Scope>>> = {
  create_draft: "content",
  update: "content",
  publish: "publish",
  share: "share",
  external: "share",
};

const APPROVAL_BLOCKED_MESSAGE =
  "This action is blocked for this key by the owner's approval policy.";
const APPROVAL_ASK_MESSAGE =
  "Owner approval is required. Create a request with POST /api/v1/approvals, " +
  "wait for the owner to approve it, then retry with the matching approval header.";

type ApprovalContext = {
  id: string;
  action: ApprovalAction;
  payloadHash: string;
};

const approvalContexts = new WeakMap<Request, Map<ApprovalAction, ApprovalContext>>();
const primaryApprovalAction = new WeakMap<Request, ApprovalAction>();
const requestBodyHashes = new WeakMap<Request, Promise<string>>();

function approvalRequired(): ApiError {
  return ApiError.fromCode("approval_required", APPROVAL_ASK_MESSAGE);
}

function bodyHash(request: Request): Promise<string> {
  let pending = requestBodyHashes.get(request);
  if (!pending) {
    pending = (async () => {
      const bytes = new Uint8Array(await request.clone().arrayBuffer());
      return hashApprovalPayload(request.method, new URL(request.url).pathname, bytes);
    })();
    requestBodyHashes.set(request, pending);
  }
  return pending;
}

async function rememberApproval(
  request: Request,
  action: ApprovalAction,
  id: string,
  primary: ApprovalAction | null,
): Promise<void> {
  const contexts = approvalContexts.get(request) ?? new Map<ApprovalAction, ApprovalContext>();
  contexts.set(action, { id, action, payloadHash: await bodyHash(request) });
  approvalContexts.set(request, contexts);
  if (primary === action) primaryApprovalAction.set(request, action);
}

/**
 * Claim the approval in the same transaction as the write. The claim is
 * single-use and rolls back with the write, so a failed write does not burn the
 * owner's approval.
 */
export async function claimAgentApprovalForRequest(
  client: PoolClient,
  agent: Pick<AgentIdentity, "id">,
  request: Request,
  action?: ApprovalAction,
): Promise<void> {
  const target = action ?? primaryApprovalAction.get(request);
  if (!target) return;
  const context = approvalContexts.get(request)?.get(target);
  if (!context) return;

  const claimed = await claimApprovalByPayloadWithClient(
    client,
    agent.id,
    context.id,
    target,
    context.payloadHash,
  );
  if (!claimed) {
    throw ApiError.fromCode(
      "approval_required",
      `No approved ${target.replaceAll("_", " ")} request matches this method, path and body.`,
    );
  }
  approvalContexts.get(request)?.delete(target);
}

/**
 * Body-dependent actions (publishing or making a briefing interactive in the
 * create/update body) are evaluated inside the write transaction. The agent
 * supplies a dedicated approval header for each extra action:
 * `x-approval-publish-id` and `x-approval-interactive-id`.
 */
async function assertClientActionAllowed(
  client: PoolClient,
  actor: Actor,
  request: Request | null,
  action: ApprovalAction,
): Promise<void> {
  const result = await client.query<{ mode: string | null }>(
    "select app_agent_action_policy($1) as mode",
    [action],
  );
  const mode = result.rows[0]?.mode ?? null;
  if (mode === "auto") return;
  if (mode !== "ask") {
    throw ApiError.fromCode("insufficient_scope", APPROVAL_BLOCKED_MESSAGE);
  }
  if (!request || !approvalContexts.get(request)?.has(action)) throw approvalRequired();
  await claimAgentApprovalForRequest(client, actor, request, action);
}

/**
 * The route-level ask gate. `auto` passes; `blocked` fails closed; `ask`
 * requires `x-approval-id`, but the single-use claim happens inside the write
 * transaction so a replay or a failed write cannot burn it early.
 */
async function assertApprovalAllowed(
  agent: AgentIdentity,
  request: Request,
  action: string,
): Promise<void> {
  const approvalAction = APPROVAL_ACTION_BY_ROUTE[action];
  if (!approvalAction) return;

  const requiredScope = APPROVAL_ACTION_SCOPE[approvalAction];
  if (requiredScope && !agent.scopes.includes(requiredScope)) return;

  const mode = await evaluateAction(agent.id, approvalAction);
  if (mode === "auto") return;
  if (mode !== "ask") {
    throw ApiError.fromCode("insufficient_scope", APPROVAL_BLOCKED_MESSAGE);
  }

  const id = request.headers.get("x-approval-id")?.trim() ?? "";
  if (!id) throw approvalRequired();
  await rememberApproval(request, approvalAction, id, approvalAction);

  // A create/update body may also publish or enable interactive mode. These
  // headers are optional; if the policy asks, the write transaction claims them
  // before the write and returns approval_required when they are absent.
  for (const extra of ["publish", "interactive"] as const) {
    if (extra === approvalAction) continue;
    const extraId = request.headers.get(`x-approval-${extra}-id`)?.trim() ?? "";
    if (extraId) await rememberApproval(request, extra, extraId, approvalAction);
  }
}

/**
 * Wrap an authenticated route: enforce the key's approval policy, log success
 * and expected failures, and convert `BriefingError` into the stable JSON body.
 */
export async function runAgentRoute(
  agent: AgentIdentity,
  request: Request,
  action: string,
  work: () => Promise<Response>,
  options: { itemId?: string | null; detail?: Record<string, unknown> } = {},
): Promise<Response> {
  try {
    await assertApprovalAllowed(agent, request, action);
    const response = await work();
    await recordAgentAudit(agent, request, action, response.status, options);
    return response;
  } catch (caught) {
    const error = translateBriefingError(caught);
    if (error instanceof BriefingError) {
      await recordAgentAudit(agent, request, action, error.status, {
        ...options,
        detail: { ...(options.detail ?? {}), reason: error.reason, code: error.code },
      });
      return briefingErrorResponse(error);
    }
    const status = error instanceof ApiError ? error.status : 500;
    const code = error instanceof ApiError ? error.code : "internal_error";
    await recordAgentAudit(agent, request, action, status, {
      ...options,
      detail: { ...(options.detail ?? {}), code },
    });
    throw error;
  }
}

export type IdempotentOutcome = {
  status: number;
  body: unknown;
  /** Redacted body stored for replay. Defaults to `body`. */
  storedBody?: unknown;
};

const STORED_BODY_MAX_BYTES = 256 * 1024;

const REPLAY_SENSITIVE_KEY = /token|secret|password|passwd|authorization|bearer|cookie|api[_-]?key/i;
const REPLAY_SHARE_PATH = /\/(a|c)\/[A-Za-z0-9_-]{32,}/g;
const REPLAY_SENSITIVE_QUERY = /([?&#](?:token|secret|key|access_token|id_token)=)[^&#\s]+/gi;

function redactReplayString(value: string): string {
  return value
    .replace(REPLAY_SENSITIVE_QUERY, "$1[redacted]")
    .replace(REPLAY_SHARE_PATH, "/$1/[redacted]");
}

/**
 * Defensive redaction for the body persisted in `idempotency_keys` (requirement).
 * A stored body must never hold a plaintext share token or `/a/<token>` URL,
 * even if a caller forgets to pass `storedBody`; replays return metadata only.
 */
function redactReplayBody(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[truncated]";
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return redactReplayString(value);
  if (Array.isArray(value)) {
    return value.slice(0, 100).map((entry) => redactReplayBody(entry, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 100) break;
      count += 1;
      out[key] = REPLAY_SENSITIVE_KEY.test(key)
        ? "[redacted]"
        : redactReplayBody(entry, depth + 1);
    }
    return out;
  }
  return null;
}

function replaySafeBody(value: unknown): unknown {
  try {
    const redacted = redactReplayBody(value);
    const text = JSON.stringify(redacted);
    if (Buffer.byteLength(text, "utf8") <= STORED_BODY_MAX_BYTES) return redacted;
    return { truncated: true, bytes: Buffer.byteLength(text, "utf8") };
  } catch {
    return null;
  }
}

/** Method + normalised path + request body, so one key cannot span routes. */
export function hashAgentRequest(request: Request, payload: unknown): string {
  const path = new URL(request.url).pathname;
  return createHash("sha256")
    .update(`${request.method.toUpperCase()}\n${path}\n${JSON.stringify(payload ?? null)}`, "utf8")
    .digest("hex");
}

type ReservationRow = {
  state: string;
  response_status: number | null;
  response_body: unknown;
};

/**
 * Execute a write under an atomic idempotency reservation.
 *
 * The reservation, domain write and stored response share one transaction, so
 * a crash or error rolls all three back and a retry is safe. A replay returns
 * the stored (redacted) body and performs no domain work.
 */
export async function idempotentAgentRequest(
  agent: AgentIdentity,
  request: Request,
  payload: unknown,
  work: (client: PoolClient) => Promise<IdempotentOutcome>,
): Promise<IdempotentOutcome & { replayed: boolean }> {
  const rawKey = request.headers.get("idempotency-key")?.trim() ?? "";
  if (rawKey.length > 200) {
    throw new ApiError(400, "invalid_request", "The idempotency key is too long.");
  }
  const requestHash = hashAgentRequest(request, payload);

  return withAgent(agent.id, async (client) => {
    if (!rawKey) {
      await claimAgentApprovalForRequest(client, agent, request);
      return { ...(await work(client)), replayed: false };
    }

    let reservation: ReservationRow;
    try {
      const result = await client.query<ReservationRow>(
        "select state, response_status, response_body from app_idempotency_reserve($1,$2)",
        [rawKey, requestHash],
      );
      reservation = result.rows[0] ?? {
        state: "in_progress",
        response_status: null,
        response_body: null,
      };
    } catch (error) {
      if (pgCode(error) === "22023" || pgCode(error) === "22P02") {
        throw new ApiError(400, "invalid_request", "The idempotency key is not valid.");
      }
      throw error;
    }

    if (reservation.state === "unauthorized") {
      throw new ApiError(401, "unauthorized");
    }
    if (reservation.state === "mismatch") {
      throw new ApiError(
        409,
        "conflict",
        "That idempotency key was already used for a different request.",
      );
    }
    if (reservation.state === "in_progress") {
      throw new ApiError(409, "conflict", "That idempotency key is still being processed.");
    }
    if (reservation.state === "replay") {
      // Re-redact on the way out too, so a row written before this guard
      // cannot replay a stale plaintext token or /a/<token> URL.
      return {
        status: reservation.response_status ?? 200,
        body: replaySafeBody(reservation.response_body),
        replayed: true,
      };
    }
    if (reservation.state !== "reserved") {
      throw new ApiError(409, "conflict", "The idempotency reservation is not usable.");
    }

    await claimAgentApprovalForRequest(client, agent, request);
    const outcome = await work(client);
    const stored = replaySafeBody(outcome.storedBody ?? outcome.body);
    const completed = await client.query<{ ok: boolean }>(
      "select app_idempotency_complete($1,$2,$3,$4::jsonb) as ok",
      [rawKey, requestHash, outcome.status, JSON.stringify(stored)],
    );
    if (!completed.rows[0]?.ok) {
      throw new ApiError(409, "conflict", "The idempotency reservation was lost.");
    }
    return { ...outcome, replayed: false };
  });
}

// ---------------------------------------------------------------------------
// Item locking, CAS and write helpers (requirement)
// ---------------------------------------------------------------------------

async function lockItem(client: PoolClient, actor: Actor, slug: string): Promise<LockedItemRow> {
  const result = await client.query<LockedItemRow>(
    `select i.id, i.slug, i.created_by, i.created_by_agent, i.interactive,
            i.status, i.current_changeset_id, i.published_at, i.tombstoned_at,
            i.entry_path, i.content_kind, i.schema_version,
            public.app_is_owner() as is_owner
       from items i
      where i.slug = $1
      for update`,
    [slug],
  );
  const row = result.rows[0];
  if (!row || row.tombstoned_at) throw notFound();
  if (actor.kind === "agent") {
    if (row.created_by_agent !== actor.id) throw notFound();
  } else if (!row.is_owner) {
    throw forbidden("Only the owner may write briefing metadata.");
  }
  if (row.status === "archived") {
    throw conflict("archived", "An archived briefing is read-only.");
  }
  return row;
}

function assertBase(row: LockedItemRow, base: string | null | undefined): void {
  if (base === undefined) return;
  const expected = row.current_changeset_id;
  if ((base ?? null) !== expected && (base ?? "").toLowerCase() !== (expected ?? "").toLowerCase()) {
    throw conflict("base_mismatch", "The base changeset is stale.", {
      current: { changesetId: row.current_changeset_id },
      current_changeset_id: row.current_changeset_id,
    });
  }
}

/**
 * A published item may only be rewritten by a publisher. Content-only keys get
 * 409 publish_required instead of silently removing the item from the library.
 */
function assertPublishedWriteAllowed(actor: Actor, row: LockedItemRow): void {
  if (row.status !== "published") return;
  if (actor.kind === "agent" && !(actor.scopes ?? []).includes("publish")) {
    throw conflict(
      "publish_required",
      "This briefing is published. The key needs the publish scope to change it, or call /unpublish first.",
      {
        current: { changesetId: row.current_changeset_id },
        current_changeset_id: row.current_changeset_id,
      },
    );
  }
}

async function lockedFiles(client: PoolClient, row: LockedItemRow): Promise<ManifestFile[]> {
  if (!row.current_changeset_id) return [];
  const result = await client.query<{ files: unknown }>(
    "select files from changesets where id = $1",
    [row.current_changeset_id],
  );
  return asFiles(result.rows[0]?.files);
}

async function lockedBlocks(client: PoolClient, row: LockedItemRow): Promise<string[]> {
  if (!row.current_changeset_id) return [];
  const result = await client.query<{ blocks: unknown }>(
    "select blocks from changesets where id = $1",
    [row.current_changeset_id],
  );
  return asStringArray(result.rows[0]?.blocks);
}

async function insertChangeset(
  client: PoolClient,
  actor: Actor,
  args: {
    id: string;
    itemId: string;
    parentId: string | null;
    message: string;
    files: ManifestFile[];
    blocks?: string[];
    contentKind?: ContentKind;
    schemaVersion?: number | null;
    provenance?: Provenance;
    isFork?: boolean;
  },
): Promise<void> {
  const provenance = args.provenance ?? {};
  await client.query(
    `insert into changesets
       (id, item_id, parent_id, agent_key_id, actor_id, run_id, model, prompt_hash,
        message, pattern_slug, pattern_version, files, blocks, content_kind,
        schema_version, is_fork)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14,$15,$16)`,
    [
      args.id,
      args.itemId,
      args.parentId,
      actor.kind === "agent" ? actor.id : null,
      actor.kind === "user" ? actor.id : null,
      provenance.run_id ? String(provenance.run_id).slice(0, 200) : null,
      provenance.model ? String(provenance.model).slice(0, 120) : null,
      provenance.prompt_hash ? String(provenance.prompt_hash).slice(0, 128) : null,
      args.message.slice(0, 2000),
      provenance.pattern_slug ? String(provenance.pattern_slug).slice(0, 120) : null,
      typeof provenance.pattern_version === "number" ? provenance.pattern_version : null,
      JSON.stringify(args.files),
      JSON.stringify(args.blocks ?? []),
      normalizedContentKind(args.contentKind),
      normalizedSchemaVersion(args.schemaVersion),
      args.isFork === true,
    ],
  );
}

async function revokeContentTokens(client: PoolClient, itemId: string): Promise<void> {
  try {
    await client.query("select app_revoke_item_tokens($1::uuid)", [itemId]);
  } catch (error) {
    // A publish-only key cannot execute the content-scoped definer function.
    // The status change still stops published-only serving; no 500.
    if (pgCode(error) !== "42501") throw error;
  }
}

async function revokeItemAccess(client: PoolClient, itemId: string): Promise<void> {
  await revokeContentTokens(client, itemId);
  // `app_revoke_share` is the definer path: it also revokes the share's
  // content tokens and bypasses the agent immutability guard. RLS limits the
  // scan to the owner's shares or the key's own shares; owner-created shares
  // on an agent publish stop serving because the item leaves `published`.
  await client.query(
    "select app_revoke_share(id) from share_links where item_id = $1 and revoked_at is null",
    [itemId],
  );
}

function validateHtml(html: string): void {
  if (!html.trim()) throw invalid("html is required");
  if (Buffer.byteLength(html, "utf8") > 8 * 1024 * 1024) {
    throw invalid("html is too large (8 MiB maximum)");
  }
}

function requireAgentScopes(actor: Actor, scopes: readonly string[]): void {
  if (actor.kind !== "agent") return;
  const granted = new Set(actor.scopes ?? []);
  const missing = scopes.filter((scope) => !granted.has(scope));
  if (missing.length) throw forbidden(`This key lacks the ${missing.join(", ")} scope.`);
}

/**
 * The API accepts one HTML document, not a package manifest. A semantic
 * document therefore gets the equivalent manifest derived from the request and
 * the stored bundle; a legacy document is never promoted by inference.
 */
const SEMANTIC_LICENSE_PLACEHOLDER = "unknown";
const SEMANTIC_ROOT_PATTERN = /<[a-z][^>]*\bdata-(?:schema|briefing-type)\s*=/i;

type PreparedBriefingContent = {
  contentKind: ContentKind;
  schemaVersion: number | null;
  blocks: string[];
};

function contractManifestFiles(files: ManifestFile[]) {
  return files.map((file) => {
    const mime = file.contentType || contentTypeForKey(file.path);
    return {
      path: file.path,
      sha256: file.sha256,
      bytes: file.bytes,
      mime,
      role:
        file.path === "index.html"
          ? "document"
          : mime.toLowerCase().startsWith("text/css")
            ? "stylesheet"
            : "asset",
    };
  });
}

function semanticManifestFor(
  input: BriefingInput,
  summary: string,
  files: ManifestFile[],
  blocks: ExtractedBlock[],
  headings: ExtractedOutlineEntry[],
): Record<string, unknown> {
  const outline = headings.flatMap((entry) =>
    entry.id === null || entry.text.trim().length === 0
      ? []
      : [{ id: entry.id, level: entry.level, text: entry.text.slice(0, 300) }],
  );
  return {
    schemaVersion: CONTENT_CONTRACT_SCHEMA_VERSION,
    title: input.title,
    summary: summary.trim() || input.title,
    type: itemType(input.type),
    category: input.category ?? "",
    tags: input.tags ?? [],
    theme: input.theme ?? null,
    interactive: false,
    entryPath: "index.html",
    files: contractManifestFiles(files),
    ...(blocks.length
      ? {
          blocks: blocks.map((block) => ({
            id: block.id,
            ...(block.heading ? { heading: block.heading.slice(0, 200) } : {}),
          })),
        }
      : {}),
    ...(outline.length ? { outline } : {}),
    capabilities: {
      scripts: false,
      forms: false,
      externalNavigation: false,
      network: false,
      annotations: true,
    },
    // The single-document API has no license field to carry. Mark it unknown
    // instead of inventing a license the caller did not grant.
    license: SEMANTIC_LICENSE_PLACEHOLDER,
  };
}

function prepareBriefingContent(
  input: BriefingInput,
  html: string,
  summary: string,
  files: ManifestFile[],
): PreparedBriefingContent {
  const kind = contentKind({ html, interactive: input.interactive });
  if (kind === "interactive") {
    return { contentKind: "interactive", schemaVersion: null, blocks: [] };
  }
  if (kind !== "semantic" && !SEMANTIC_ROOT_PATTERN.test(html)) {
    return { contentKind: "legacy", schemaVersion: null, blocks: [] };
  }

  const blocks = extractBlocks(html);
  const manifest = semanticManifestFor(
    input,
    summary,
    files,
    blocks,
    extractOutline(html),
  );
  const validation = validateSemanticDocument({ manifest, html });
  if (!validation.ok) {
    throw new BriefingError(
      400,
      "invalid_request",
      "The semantic document does not satisfy the content contract.",
      {
        reason: "content_contract_invalid",
        extra: { errors: validation.errors },
      },
    );
  }

  return {
    contentKind: "semantic",
    schemaVersion: CONTENT_CONTRACT_SCHEMA_VERSION,
    blocks: [...new Set(blocks.map((block) => block.id))],
  };
}

// ---------------------------------------------------------------------------
// Create
// ---------------------------------------------------------------------------

export async function createBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  input: BriefingInput,
  request: Request | null = null,
) {
  validateHtml(input.html);
  requireAgentScopes(actor, [
    ...(input.interactive ? ["interactive"] : []),
    ...(input.publish ? ["publish"] : []),
  ]);
  if (actor.kind === "agent") {
    if (input.publish) await assertClientActionAllowed(client, actor, request, "publish");
    if (input.interactive) {
      await assertClientActionAllowed(client, actor, request, "interactive");
    }
  }

  const snapshot = await snapshotHtmlAssets({ html: input.html });
  const html = snapshot.html;
  const snapshotNote = snapshot.warnings.length
    ? ` [${snapshot.warnings.length} snapshot warning(s): ${snapshot.warnings.slice(0, 3).join("; ")}]`
    : "";
  const slug = input.slug ? slugify(input.slug) : `${slugify(input.title)}-${randomUUID().slice(0, 6)}`;
  const itemId = randomUUID();
  const changesetId = randomUUID();
  const blobKey = `items/${slug}/${changesetId}/index.html`;
  const summary = input.summary ?? stripMarkup(html).slice(0, 240);
  const files = manifestFor(html, blobKey, snapshot.files);
  const prepared = prepareBriefingContent(input, html, summary, files);
  await storagePut(blobKey, html, "text/html; charset=utf-8");

  try {
    const published = Boolean(input.publish);
    try {
      await client.query(
        `insert into items
           (id, slug, title, summary, type, category, tags, theme, interactive,
            status, published_at, created_by, created_by_agent, entry_path, mime,
            content_kind, schema_version, search_text, honor_source_date)
         values ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,'index.html',
                 'text/html; charset=utf-8',$14,$15,$16,$17::boolean)`,
        [
          itemId,
          slug,
          input.title,
          summary,
          itemType(input.type),
          input.category ?? "",
          JSON.stringify(input.tags ?? []),
          input.theme ?? null,
          Boolean(input.interactive),
          published ? "published" : "draft",
          published ? new Date() : null,
          actor.kind === "user" ? actor.id : null,
          actor.kind === "agent" ? actor.id : null,
          prepared.contentKind,
          prepared.schemaVersion,
          `${input.title} ${summary} ${stripMarkup(html)}`.slice(0, 20_000),
          input.honorSourceDate === true,
        ],
      );
    } catch (error) {
      // The lookup is deliberately not preflighted: a hidden draft and a
      // visible item must return the identical conflict body (requirement).
      if (pgCode(error) === "23505") {
        throw conflict("slug_conflict", "A briefing with that slug already exists.");
      }
      throw error;
    }

    await insertChangeset(client, actor, {
      id: changesetId,
      itemId,
      parentId: null,
      message: `Create briefing${snapshotNote}`,
      files,
      blocks: prepared.blocks,
      contentKind: prepared.contentKind,
      schemaVersion: prepared.schemaVersion,
      provenance: input,
    });
    await client.query("update items set current_changeset_id = $1 where id = $2", [
      changesetId,
      itemId,
    ]);
    await logAccess(client, actor, itemId, "briefing.create", {
      slug,
      ...provenanceDetail(input),
    });
  } catch (error) {
    await storageDelete(blobKey).catch(() => undefined);
    throw translateBriefingError(error);
  }

  const created = await readBriefingWithClient(client, slug);
  if (!created) throw new Error("briefing was written but could not be read back");
  return created;
}

export async function createBriefing(actor: Actor, input: BriefingInput) {
  return runAs(actor, (client) => createBriefingWithClient(client, actor, input));
}

// ---------------------------------------------------------------------------
// Content update
// ---------------------------------------------------------------------------

export async function updateBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
  input: BriefingInput,
  request: Request | null = null,
) {
  validateHtml(input.html);
  requireAgentScopes(actor, [
    ...(input.interactive ? ["interactive"] : []),
    ...(input.publish ? ["publish"] : []),
  ]);
  if (actor.kind === "agent") {
    if (input.publish) await assertClientActionAllowed(client, actor, request, "publish");
    if (input.interactive) {
      await assertClientActionAllowed(client, actor, request, "interactive");
    }
  }

  const snapshot = await snapshotHtmlAssets({ html: input.html });
  const html = snapshot.html;
  const snapshotNote = snapshot.warnings.length
    ? ` [${snapshot.warnings.length} snapshot warning(s): ${snapshot.warnings.slice(0, 3).join("; ")}]`
    : "";
  const changesetId = randomUUID();
  const blobKey = `items/${slug}/${changesetId}/index.html`;
  const summary = input.summary ?? stripMarkup(html).slice(0, 240);
  const incomingFiles = manifestFor(html, blobKey, snapshot.files);

  try {
    const row = await lockItem(client, actor, slug);
    assertBase(row, input.base_changeset_id);
    assertPublishedWriteAllowed(actor, row);

    const current = await lockedFiles(client, row);
    const files = mergeLockedAssets(current, incomingFiles);
    const prepared = prepareBriefingContent(input, html, summary, incomingFiles);
    await storagePut(blobKey, html, "text/html; charset=utf-8");
    const keepPublished = row.status === "published";
    const published = keepPublished || Boolean(input.publish);
    const message = keepPublished
      ? `Update published briefing${snapshotNote}`
      : published
        ? `Update and publish briefing${snapshotNote}`
        : `Update briefing${snapshotNote}`;

    await insertChangeset(client, actor, {
      id: changesetId,
      itemId: row.id,
      parentId: row.current_changeset_id,
      message,
      files,
      blocks: prepared.blocks,
      contentKind: prepared.contentKind,
      schemaVersion: prepared.schemaVersion,
      provenance: input,
    });
    await client.query(
      `update items
          set title = $2, summary = $3, type = $4, category = $5,
              tags = $6::jsonb, theme = $7, interactive = $8,
              content_kind = $9, schema_version = $10,
              status = $11::text,
              published_at = case when $11::text = 'published'
                                  then coalesce(published_at, now())
                                  else null end,
              current_changeset_id = $12,
              search_text = $13, updated_at = now()
        where id = $1`,
      [
        row.id,
        input.title,
        summary,
        itemType(input.type),
        input.category ?? "",
        JSON.stringify(input.tags ?? []),
        input.theme ?? null,
        Boolean(input.interactive),
        prepared.contentKind,
        prepared.schemaVersion,
        published ? "published" : "draft",
        changesetId,
        `${input.title} ${summary} ${stripMarkup(html)}`.slice(0, 20_000),
      ],
    );
    await logAccess(client, actor, row.id, "briefing.update", {
      slug,
      changeset_id: changesetId,
      ...provenanceDetail(input),
    });
  } catch (error) {
    await storageDelete(blobKey).catch(() => undefined);
    throw translateBriefingError(error);
  }

  const updated = await readBriefingWithClient(client, slug);
  if (!updated) throw new Error("briefing was written but could not be read back");
  return updated;
}

export async function updateBriefing(actor: Actor, slug: string, input: BriefingInput) {
  return runAs(actor, (client) => updateBriefingWithClient(client, actor, slug, input));
}

// ---------------------------------------------------------------------------
// Assets
// ---------------------------------------------------------------------------

function validateBundlePath(bundlePath: string): void {
  if (
    !bundlePath ||
    bundlePath.length > 500 ||
    bundlePath.startsWith("/") ||
    bundlePath.includes("\\") ||
    bundlePath.includes("\0") ||
    bundlePath.split("/").some((part) => !part || part === "." || part === "..")
  ) {
    throw invalid("invalid bundle path");
  }
}

export async function addAssetWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
  bundlePath: string,
  data: Uint8Array,
  contentType?: string,
  options: AssetInput = {},
) {
  if (data.byteLength > 8 * 1024 * 1024) throw invalid("asset is too large (8 MiB maximum)");
  validateBundlePath(bundlePath);

  const row = await lockItem(client, actor, slug);
  assertBase(row, options.base_changeset_id);
  assertPublishedWriteAllowed(actor, row);

  // Asset writes never pass through semantic content validation, so they must
  // not replace the entry document or introduce HTML/CSS after validation.
  const requestedType = (contentType || contentTypeForKey(bundlePath))
    .split(";", 1)[0]
    .trim()
    .toLowerCase();
  const entryPath = row.entry_path ?? "index.html";
  if (
    bundlePath === entryPath ||
    bundlePath.toLowerCase() === "index.html" ||
    /\.(?:html?|xhtml)$/i.test(bundlePath) ||
    /\.css$/i.test(bundlePath) ||
    /^(?:text\/html|application\/xhtml\+xml|text\/css)$/.test(requestedType)
  ) {
    throw invalid(
      "HTML and CSS assets cannot be uploaded directly; use the validated content update.",
    );
  }

  const current = await lockedFiles(client, row);
  if (!current.length) throw conflict("no_changeset", "This briefing has no changeset.");
  if (!current.some((file) => file.path === "index.html")) {
    throw conflict("no_entry", "This briefing has no index.html.");
  }
  const blocks = await lockedBlocks(client, row);

  const changesetId = randomUUID();
  const blobKey = `items/${slug}/${changesetId}/${bundlePath}`;
  const sha256 = createHash("sha256").update(data).digest("hex");
  const file: ManifestFile = {
    path: bundlePath,
    blob_key: blobKey,
    sha256,
    bytes: data.byteLength,
    contentType: contentType || contentTypeForKey(bundlePath),
    change: current.some((existing) => existing.path === bundlePath) ? "modified" : "added",
  };
  const files = [...current.filter((existing) => existing.path !== bundlePath), file];
  await storagePut(blobKey, data, file.contentType);

  let derivativeBlobKey: string | null = null;
  try {
    const derivative = await officeDerivative(bundlePath, data);
    if (derivative) {
      derivativeBlobKey = `items/${slug}/${changesetId}/${derivative.path}`;
      const derivativeFile: ManifestFile = {
        path: derivative.path,
        blob_key: derivativeBlobKey,
        sha256: derivative.sha256,
        bytes: derivative.data.byteLength,
        contentType: derivative.contentType,
        change: current.some((existing) => existing.path === derivative.path)
          ? "modified"
          : "added",
      };
      const derivativeIndex = files.findIndex(
        (existing) => existing.path === derivative.path,
      );
      if (derivativeIndex >= 0) files.splice(derivativeIndex, 1);
      files.push(derivativeFile);
      await storagePut(derivativeBlobKey, derivative.data, derivative.contentType);
    }
  } catch (error) {
    await storageDelete(blobKey).catch(() => undefined);
    throw translateBriefingError(error);
  }

  try {
    await insertChangeset(client, actor, {
      id: changesetId,
      itemId: row.id,
      parentId: row.current_changeset_id,
      message: `Add asset ${bundlePath}${derivativeBlobKey ? " + PDF derivative" : ""}`,
      files,
      blocks,
      contentKind: normalizedContentKind(row.content_kind),
      schemaVersion: normalizedSchemaVersion(row.schema_version),
      provenance: options,
    });
    // Status and published_at are deliberately untouched: an asset upload
    // never publishes or unpublishes an item.
    await client.query(
      "update items set current_changeset_id = $2, updated_at = now() where id = $1",
      [row.id, changesetId],
    );
    await logAccess(client, actor, row.id, "briefing.asset", {
      slug,
      path: bundlePath,
      changeset_id: changesetId,
      ...provenanceDetail(options),
    });
  } catch (error) {
    await storageDelete(blobKey).catch(() => undefined);
    if (derivativeBlobKey) await storageDelete(derivativeBlobKey).catch(() => undefined);
    throw translateBriefingError(error);
  }

  return { changesetId, file };
}

export async function addAsset(
  actor: Actor,
  slug: string,
  bundlePath: string,
  data: Uint8Array,
  contentType?: string,
  options: AssetInput = {},
) {
  return runAs(actor, (client) =>
    addAssetWithClient(client, actor, slug, bundlePath, data, contentType, options),
  );
}

// ---------------------------------------------------------------------------
// Publish, unpublish, archive
// ---------------------------------------------------------------------------

export async function publishBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
) {
  const row = await lockItem(client, actor, slug);
  if (!row.current_changeset_id) {
    throw conflict("no_changeset", "This briefing has no changeset to publish.");
  }
  if (row.status !== "published") {
    await client.query(
      `update items
          set status = 'published', published_at = coalesce(published_at, now()),
              updated_at = now()
        where id = $1`,
      [row.id],
    );
    await logAccess(client, actor, row.id, "briefing.publish", { slug });
  }
  return { slug, status: "published" as const };
}

export async function publishBriefing(actor: Actor, slug: string) {
  return runAs(actor, (client) => publishBriefingWithClient(client, actor, slug));
}

export async function unpublishBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
) {
  const row = await lockItem(client, actor, slug);
  await revokeItemAccess(client, row.id);
  await client.query(
    `update items
        set status = 'draft', published_at = null, updated_at = now()
      where id = $1`,
    [row.id],
  );
  await logAccess(client, actor, row.id, "briefing.unpublish", { slug });
  return { slug, status: "draft" as const };
}

export async function unpublishBriefing(actor: Actor, slug: string) {
  return runAs(actor, (client) => unpublishBriefingWithClient(client, actor, slug));
}

export async function archiveBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
) {
  const row = await lockItem(client, actor, slug);
  await revokeItemAccess(client, row.id);
  await client.query(
    `update items
        set status = 'archived', published_at = null, updated_at = now()
      where id = $1`,
    [row.id],
  );
  await logAccess(client, actor, row.id, "briefing.archive", { slug });
  return { slug, status: "archived" as const };
}

export async function archiveBriefing(actor: Actor, slug: string) {
  return runAs(actor, (client) => archiveBriefingWithClient(client, actor, slug));
}

// ---------------------------------------------------------------------------
// Rollback
// ---------------------------------------------------------------------------

export async function rollbackBriefingWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
  targetChangesetId: string,
  input: RollbackInput = {},
) {
  const row = await lockItem(client, actor, slug);
  assertBase(row, input.base_changeset_id);
  assertPublishedWriteAllowed(actor, row);

  const target = await client.query<{
    id: string;
    item_id: string;
    files: unknown;
    blocks: unknown;
    content_kind: string;
    schema_version: number | string | null;
  }>(
    `select id, item_id, files, blocks, content_kind, schema_version
       from changesets where id = $1`,
    [targetChangesetId],
  );
  const source = target.rows[0];
  if (!source || source.item_id !== row.id) {
    throw notFound("Changeset not found.");
  }

  const changesetId = randomUUID();
  const files = asFiles(source.files);
  if (!files.length) throw conflict("no_changeset", "The target changeset has no files.");

  const contentKind = normalizedContentKind(source.content_kind);
  const schemaVersion = normalizedSchemaVersion(source.schema_version);
  await insertChangeset(client, actor, {
    id: changesetId,
    itemId: row.id,
    parentId: row.current_changeset_id,
    message: `Rollback to ${targetChangesetId}`,
    files,
    blocks: asStringArray(source.blocks),
    contentKind,
    schemaVersion,
    provenance: input,
  });
  await revokeContentTokens(client, row.id);
  await client.query(
    `update items
        set current_changeset_id = $2,
            content_kind = $3::text,
            schema_version = $4::integer,
            interactive = case
              when $3::text = 'semantic' then false
              when $3::text = 'interactive' then true
              else interactive
            end,
            updated_at = now()
      where id = $1`,
    [row.id, changesetId, contentKind, schemaVersion],
  );
  await logAccess(client, actor, row.id, "briefing.rollback", {
    slug,
    changeset_id: changesetId,
    target_changeset_id: targetChangesetId,
  });
  return { changesetId, slug };
}

export async function rollbackBriefing(
  actor: Actor,
  slug: string,
  targetChangesetId: string,
  input: RollbackInput = {},
) {
  return runAs(actor, (client) =>
    rollbackBriefingWithClient(client, actor, slug, targetChangesetId, input),
  );
}

// ---------------------------------------------------------------------------
// Shares
// ---------------------------------------------------------------------------

export async function mintShareWithClient(
  client: PoolClient,
  actor: Actor,
  slug: string,
  days = 14,
) {
  const row = await lockItem(client, actor, slug);
  if (actor.kind === "agent") {
    // The locked policy is route-level `share` plus an own item; SQL
    // `app_agent_can_share_item` no longer requires the content predicate.
    requireAgentScopes(actor, ["share"]);
    if (row.created_by_agent !== actor.id) throw notFound();
  }
  const boundedDays = Math.max(1, Math.min(Math.trunc(days) || 14, 90));
  const token = randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
  const tokenHash = createHash("sha256").update(token, "utf8").digest("hex");
  const inserted = await client.query<{ id: string; expires_at: Date }>(
    `insert into share_links
       (item_id, token_hash, scope, expires_at, created_by, created_by_agent)
     values ($1,$2,'item', now() + make_interval(days => $3::int), $4, $5)
     returning id, expires_at`,
    [
      row.id,
      tokenHash,
      String(boundedDays),
      actor.kind === "user" ? actor.id : null,
      actor.kind === "agent" ? actor.id : null,
    ],
  );
  const share = inserted.rows[0];
  if (!share) throw new Error("share insert returned no row");
  await logAccess(client, actor, row.id, "share.mint", {
    slug,
    share_id: share.id,
    days: boundedDays,
  });
  return {
    shareId: share.id,
    itemId: row.id,
    token,
    url: `/a/${token}`,
    expiresAt: share.expires_at.toISOString(),
  };
}

export async function mintShare(actor: Actor, slug: string, days = 14) {
  return runAs(actor, (client) => mintShareWithClient(client, actor, slug, days));
}

type ShareRow = {
  id: string;
  item_id: string;
  created_by: string | null;
  created_by_agent: string | null;
  created_at: Date;
  expires_at: Date | null;
  single_use: boolean;
  used_at: Date | null;
  opened_at: Date | null;
  access_count: number;
  last_access_at: Date | null;
  revoked_at: Date | null;
};

function mapShare(row: ShareRow, slug: string, title: string, keyName: string | null): ShareSummary {
  return {
    id: row.id,
    itemId: row.item_id,
    itemSlug: slug,
    itemTitle: title,
    creatorAgentKeyId: row.created_by_agent,
    creatorName: keyName,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    expiresAt: asDate(row.expires_at),
    singleUse: row.single_use,
    usedAt: asDate(row.used_at),
    openedAt: asDate(row.opened_at),
    accessCount: row.access_count,
    lastAccessAt: asDate(row.last_access_at),
    revokedAt: asDate(row.revoked_at),
  };
}

export async function listSharesForActor(
  actor: Actor,
  slug: string,
): Promise<ShareSummary[]> {
  return runAs(actor, async (client) => {
    const row = await lockForRead(client, actor, slug);
    if (!row) throw notFound();
    if (actor.kind === "agent" && row.created_by_agent !== actor.id) throw notFound();
    const result = await client.query<
      ShareRow & { slug: string; title: string; key_name: string | null }
    >(
      `select s.id, s.item_id, s.created_by, s.created_by_agent, s.created_at,
              s.expires_at, s.single_use, s.used_at, s.opened_at, s.access_count,
              s.last_access_at, s.revoked_at, i.slug, i.title, k.name as key_name
         from share_links s
         join items i on i.id = s.item_id
         left join agent_keys k on k.id = s.created_by_agent
        where s.item_id = $1
          and ($2::uuid is null or s.created_by_agent = $2::uuid)
        order by s.created_at desc
        limit 100`,
      [row.id, actor.kind === "agent" ? actor.id : null],
    );
    return result.rows.map((share) =>
      mapShare(share, share.slug, share.title, share.key_name),
    );
  });
}

async function lockForRead(
  client: PoolClient,
  actor: Actor,
  slug: string,
): Promise<{ id: string; created_by_agent: string | null } | null> {
  const result = await client.query<{
    id: string;
    created_by_agent: string | null;
  }>(
    `select i.id, i.created_by_agent
       from items i
      where i.slug = $1 and i.tombstoned_at is null and i.status <> 'archived'
      limit 1`,
    [slug],
  );
  const row = result.rows[0];
  if (!row) return null;
  if (actor.kind === "agent" && row.created_by_agent !== actor.id) return null;
  return row;
}

export async function revokeShareForActor(
  actor: Actor,
  slug: string,
  shareId: string,
  request: Request | null = null,
): Promise<{ shareId: string; revoked: true }> {
  return runAs(actor, async (client) => {
    if (actor.kind === "agent" && request) {
      await claimAgentApprovalForRequest(client, actor, request, "share");
    }
    const item = await lockForRead(client, actor, slug);
    if (!item) throw notFound();
    const share = await client.query<{ id: string }>(
      "select id from share_links where id = $1 and item_id = $2",
      [shareId, item.id],
    );
    if (!share.rows[0]) throw notFound("Share not found.");
    await client.query("select app_revoke_share($1::uuid)", [shareId]);
    await logAccess(client, actor, item.id, "share.revoke", {
      slug,
      share_id: shareId,
    });
    return { shareId, revoked: true as const };
  });
}

// ---------------------------------------------------------------------------
// Changeset read
// ---------------------------------------------------------------------------

export async function getChangeset(actor: Actor, id: string) {
  return runAs(actor, async (client) => {
    const result = await client.query(
      `select c.id, c.item_id, c.parent_id, c.agent_key_id, c.actor_id, c.message,
              c.files, c.blocks, c.git_commit, c.git_status, c.run_id, c.model,
              c.prompt_hash, c.pattern_slug, c.pattern_version, c.created_at, i.slug
         from changesets c join items i on i.id = c.item_id
        where c.id = $1`,
      [id],
    );
    const row = result.rows[0];
    if (!row) return null;
    return {
      id: row.id,
      itemId: row.item_id,
      slug: row.slug,
      parentId: row.parent_id,
      agentKeyId: row.agent_key_id,
      message: row.message,
      files: asFiles(row.files),
      blocks: asStringArray(row.blocks),
      gitCommit: row.git_commit,
      gitStatus: row.git_status,
      runId: row.run_id,
      model: row.model,
      promptHash: row.prompt_hash,
      patternSlug: row.pattern_slug,
      patternVersion: row.pattern_version,
      createdAt: asDate(row.created_at),
    };
  });
}

export function actorFromAgent(agent: AgentIdentity): Actor {
  return { kind: "agent", id: agent.id, scopes: agent.scopes };
}

// ---------------------------------------------------------------------------
// Route helpers
// ---------------------------------------------------------------------------

/** Parse an optional JSON body; an absent body uses the schema's empty object. */
export async function readOptionalJson<T>(
  request: Request,
  schema: ZodType<T>,
  maxBytes?: number,
): Promise<T> {
  const text = await readBoundedText(request, maxBytes);
  if (text.trim() === "") {
    const parsed = schema.safeParse({});
    if (!parsed.success) {
      throw new ApiError(400, "invalid_request", "A JSON request body is required.");
    }
    return parsed.data;
  }
  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(400, "invalid_request", "The request body is not valid JSON.");
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "invalid_request",
      parsed.error.issues.map((issue) => issue.message).join("; ").slice(0, 1000),
    );
  }
  return parsed.data;
}

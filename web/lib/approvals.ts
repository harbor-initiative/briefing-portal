import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import { withAgent, withUser } from "@/lib/db";
import { recordAudit } from "@/lib/audit";
import { ApiError } from "@/lib/http";

/**
 * Per-agent-key action policy and approval requests.
 *
 * Policy values are `auto`, `ask` or `blocked`. An `ask` action must create a
 * pending request and perform no side effect until the owner approves it. The
 * decision transition is atomic (`pending` -> terminal), so two owners or a
 * replayed request cannot decide twice. `claimApproval` is the single-consumer
 * handoff and can succeed only once for an approved request.
 */

export const APPROVAL_ACTIONS = [
  "create_draft",
  "update",
  "publish",
  "share",
  "interactive",
  "external",
] as const;
export type ApprovalAction = (typeof APPROVAL_ACTIONS)[number];

export const APPROVAL_MODES = ["auto", "ask", "blocked"] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

export const APPROVAL_STATUSES = [
  "pending",
  "approved",
  "denied",
  "cancelled",
  "expired",
] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

export type ActionPolicy = Record<ApprovalAction, ApprovalMode>;

export type AgentActionPolicy = {
  agentKeyId: string;
  policy: ActionPolicy;
  updatedAt: string | null;
};

export type ActionPolicyPatch = Partial<ActionPolicy>;

export type ApprovalRequest = {
  id: string;
  agentKeyId: string;
  action: ApprovalAction;
  resourceType: string;
  resourceId: string;
  payloadHash: string;
  status: ApprovalStatus;
  requestedAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  reason: string | null;
  expiresAt: string | null;
  consumedAt: string | null;
  consumedBy: string | null;
};

export type ApprovalRequestInput = {
  action: ApprovalAction;
  resourceType: string;
  resourceId: string;
  payload?: string | Record<string, unknown> | unknown[];
  payloadHash?: string;
  expiresInSeconds?: number;
};

export type ApprovalDecision = "approve" | "deny" | "cancel";

export type ApprovalListOptions = {
  status?: ApprovalStatus;
  limit?: number;
};

const ACTION_SET: Readonly<Record<string, ApprovalAction>> = {
  create_draft: "create_draft",
  update: "update",
  publish: "publish",
  share: "share",
  interactive: "interactive",
  external: "external",
};

const MODE_SET: Readonly<Record<string, ApprovalMode>> = {
  auto: "auto",
  ask: "ask",
  blocked: "blocked",
};

const STATUS_SET: Readonly<Record<string, ApprovalStatus>> = {
  pending: "pending",
  approved: "approved",
  denied: "denied",
  cancelled: "cancelled",
  expired: "expired",
};

const DECISION_STATUS: Readonly<Record<ApprovalDecision, ApprovalStatus>> = {
  approve: "approved",
  deny: "denied",
  cancel: "cancelled",
};

/** `auto` still requires the scope the action has always required. */
const ACTION_SCOPE: Readonly<Record<ApprovalAction, string | null>> = {
  create_draft: "content",
  update: "content",
  publish: "publish",
  share: "share",
  interactive: "interactive",
  external: "share",
};

/** The scope an action has always required; `null` means no extra scope. */
export function approvalActionScope(action: ApprovalAction): string | null {
  return ACTION_SCOPE[action];
}

/**
 * Approval payloads are bound to the exact method, pathname and raw body that
 * will execute. The agent submits this hash when it creates the request; the
 * same hash is recomputed from the retried request before the single-use claim.
 */
export function hashApprovalPayload(
  method: string,
  pathname: string,
  body: string | Uint8Array,
): string {
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body);
  return createHash("sha256")
    .update(method.toUpperCase(), "utf8")
    .update("\n", "utf8")
    .update(pathname, "utf8")
    .update("\n", "utf8")
    .update(bytes)
    .digest("hex");
}

const RESOURCE_TYPE = /^[a-z][a-z0-9_-]{0,63}$/;
const HASH = /^[0-9a-f]{64}$/i;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const REASON_MAX = 1000;
const PAYLOAD_MAX_BYTES = 64 * 1024;
const APPROVAL_LIST_MAX = 200;
const DEFAULT_EXPIRY_SECONDS = 7 * 24 * 60 * 60;
const MIN_EXPIRY_SECONDS = 60;
const MAX_EXPIRY_SECONDS = 30 * 24 * 60 * 60;

type Timestamp = Date | string | null;

type PolicyRow = {
  scopes: string[] | null;
  create_draft: string | null;
  update: string | null;
  publish: string | null;
  share: string | null;
  interactive: string | null;
  external: string | null;
  updated_at: Timestamp;
};

type ApprovalRow = {
  id: string;
  agent_key_id: string;
  action: string;
  resource_type: string;
  resource_id: string;
  payload_hash: string;
  status: string;
  requested_at: Timestamp;
  decided_at: Timestamp;
  decided_by: string | null;
  reason: string | null;
  expires_at: Timestamp;
  consumed_at: Timestamp;
  consumed_by: string | null;
};

function invalid(message: string): ApiError {
  return ApiError.fromCode("invalid_request", message);
}

function notFound(message = "Approval request not found."): ApiError {
  return ApiError.fromCode("not_found", message);
}

function conflict(message: string): ApiError {
  return ApiError.fromCode("conflict", message);
}

function iso(value: Timestamp): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function asAction(value: string): ApprovalAction {
  return ACTION_SET[value] ?? "update";
}

function asMode(value: string | null | undefined): ApprovalMode | null {
  return value && MODE_SET[value] ? MODE_SET[value] : null;
}

function asStatus(value: string): ApprovalStatus {
  return STATUS_SET[value] ?? "pending";
}

/**
 * Safe fallback for keys without an explicit row. It mirrors the existing
 * scope behavior: content scope covers drafts/updates, publish and interactive
 * need their own scopes, and share/external need `share`.
 */
export function defaultActionPolicy(scopes: readonly string[]): ActionPolicy {
  const has = (scope: string) => scopes.includes(scope);
  return {
    create_draft: has("content") ? "auto" : "blocked",
    update: has("content") ? "auto" : "blocked",
    publish: has("publish") ? "auto" : "blocked",
    share: has("share") ? "auto" : "blocked",
    interactive: has("interactive") ? "auto" : "blocked",
    external: has("share") ? "auto" : "blocked",
  };
}

function policyFromRow(row: PolicyRow): ActionPolicy {
  const fallback = defaultActionPolicy(row.scopes ?? []);
  return {
    create_draft: asMode(row.create_draft) ?? fallback.create_draft,
    update: asMode(row.update) ?? fallback.update,
    publish: asMode(row.publish) ?? fallback.publish,
    share: asMode(row.share) ?? fallback.share,
    interactive: asMode(row.interactive) ?? fallback.interactive,
    external: asMode(row.external) ?? fallback.external,
  };
}

function effectiveMode(
  mode: ApprovalMode,
  action: ApprovalAction,
  scopes: readonly string[],
): ApprovalMode {
  if (mode !== "auto") return mode;
  const scope = ACTION_SCOPE[action];
  return scope && !scopes.includes(scope) ? "blocked" : "auto";
}

function effectivePolicy(policy: ActionPolicy, scopes: readonly string[]): ActionPolicy {
  return {
    create_draft: effectiveMode(policy.create_draft, "create_draft", scopes),
    update: effectiveMode(policy.update, "update", scopes),
    publish: effectiveMode(policy.publish, "publish", scopes),
    share: effectiveMode(policy.share, "share", scopes),
    interactive: effectiveMode(policy.interactive, "interactive", scopes),
    external: effectiveMode(policy.external, "external", scopes),
  };
}

function mapApproval(row: ApprovalRow): ApprovalRequest {
  return {
    id: row.id,
    agentKeyId: row.agent_key_id,
    action: asAction(row.action),
    resourceType: row.resource_type,
    resourceId: row.resource_id,
    payloadHash: row.payload_hash,
    status: asStatus(row.status),
    requestedAt: iso(row.requested_at) ?? "",
    decidedAt: iso(row.decided_at),
    decidedBy: row.decided_by,
    reason: row.reason,
    expiresAt: iso(row.expires_at),
    consumedAt: iso(row.consumed_at),
    consumedBy: row.consumed_by,
  };
}

function normalizeMode(action: string, value: string): ApprovalMode {
  const mode = MODE_SET[value];
  if (!mode) throw invalid(`Policy for ${action} must be auto, ask or blocked.`);
  return mode;
}

function normalizePatch(patch: ActionPolicyPatch): ActionPolicyPatch {
  const clean: ActionPolicyPatch = {};
  for (const action of APPROVAL_ACTIONS) {
    const value = patch[action];
    if (value === undefined) continue;
    clean[action] = normalizeMode(action, value);
  }
  if (!Object.keys(clean).length) throw invalid("No policy changes supplied.");
  return clean;
}

function normalizeResourceType(value: string): string {
  const resourceType = value.trim();
  if (!RESOURCE_TYPE.test(resourceType)) {
    throw invalid("Resource type is not valid.");
  }
  return resourceType;
}

function normalizeResourceId(value: string): string {
  const clean = value.trim();
  if (!UUID.test(clean)) throw invalid("Resource id must be a UUID.");
  return clean;
}

function normalizeReason(value: string | undefined): string | null {
  if (value === undefined) return null;
  const reason = value.trim().slice(0, REASON_MAX);
  return reason || null;
}

function stablePayload(payload: unknown): string {
  const text =
    typeof payload === "string" ? payload : JSON.stringify(payload ?? null) ?? "null";
  if (Buffer.byteLength(text, "utf8") > PAYLOAD_MAX_BYTES) {
    throw invalid("Approval payload is too large.");
  }
  return text;
}

function hashPayload(payload: unknown): string {
  return createHash("sha256").update(stablePayload(payload), "utf8").digest("hex");
}

function normalizePayloadHash(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const hash = value.trim();
  if (!HASH.test(hash)) throw invalid("Payload hash must be a SHA-256 hex digest.");
  return hash.toLowerCase();
}

function expiryFromSeconds(seconds: number | undefined): Date {
  const value = seconds ?? DEFAULT_EXPIRY_SECONDS;
  if (!Number.isFinite(value) || value < MIN_EXPIRY_SECONDS || value > MAX_EXPIRY_SECONDS) {
    throw invalid("Approval expiry must be between 60 seconds and 30 days.");
  }
  return new Date(Date.now() + Math.floor(value) * 1000);
}

/** Owner view of one key's matrix. Non-owners get the same not-found answer. */
export async function getActionPolicy(
  ownerId: string,
  agentKeyId: string,
): Promise<AgentActionPolicy> {
  if (!UUID.test(agentKeyId)) throw notFound("Agent key not found.");
  return withUser(ownerId, async (client) => {
    const result = await client.query<PolicyRow>(
      `select k.scopes,
              p.create_draft, p."update", p.publish, p.share, p.interactive,
              p.external, p.updated_at
         from agent_keys k
         left join agent_key_action_policies p on p.agent_key_id = k.id
        where k.id = $1::uuid
        limit 1`,
      [agentKeyId],
    );
    const row = result.rows[0];
    if (!row) throw notFound("Agent key not found.");
    return {
      agentKeyId,
      policy: policyFromRow(row),
      updatedAt: iso(row.updated_at),
    };
  });
}

/** Owner update of one key's matrix. Omitted actions keep their value. */
export async function setActionPolicy(
  ownerId: string,
  agentKeyId: string,
  patch: ActionPolicyPatch,
): Promise<AgentActionPolicy> {
  if (!UUID.test(agentKeyId)) throw notFound("Agent key not found.");
  const clean = normalizePatch(patch);

  return withUser(ownerId, async (client) => {
    const current = await client.query<PolicyRow>(
      `select k.scopes,
              p.create_draft, p."update", p.publish, p.share, p.interactive,
              p.external, p.updated_at
         from agent_keys k
         left join agent_key_action_policies p on p.agent_key_id = k.id
        where k.id = $1::uuid
        limit 1`,
      [agentKeyId],
    );
    const row = current.rows[0];
    if (!row) throw notFound("Agent key not found.");
    const stored: ActionPolicy =
      row.create_draft === null
        ? {
            create_draft: "auto",
            update: "auto",
            publish: "auto",
            share: "auto",
            interactive: "auto",
            external: "auto",
          }
        : policyFromRow(row);
    const next: ActionPolicy = { ...stored, ...clean };

    const result = await client.query<PolicyRow>(
      `insert into agent_key_action_policies
         (agent_key_id, create_draft, "update", publish, share, interactive,
          external, updated_by, updated_at)
       values ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, now())
       on conflict (agent_key_id) do update
         set create_draft = excluded.create_draft,
             "update" = excluded."update",
             publish = excluded.publish,
             share = excluded.share,
             interactive = excluded.interactive,
             external = excluded.external,
             updated_by = excluded.updated_by,
             updated_at = now()
       returning create_draft, "update", publish, share, interactive, external,
                 updated_at`,
      [
        agentKeyId,
        next.create_draft,
        next.update,
        next.publish,
        next.share,
        next.interactive,
        next.external,
        ownerId,
      ],
    );
    const saved = result.rows[0];
    if (!saved) throw new Error("action policy upsert returned no row");
    saved.scopes = row.scopes;
    await recordAudit(
      {
        action: "agent_key.policy",
        via: "app",
        key: agentKeyId,
        detail: { policy: clean },
      },
      { client, userId: ownerId },
    ).catch((failure) => {
      console.error("action policy audit failed", failure);
    });
    return {
      agentKeyId,
      policy: policyFromRow(saved),
      updatedAt: iso(saved.updated_at),
    };
  });
}

/**
 * The agent's own effective matrix. `scopes` come from the authenticated key
 * and let the defaults preserve current scope behavior even if no policy row
 * exists yet.
 */
export async function getAgentActionPolicy(
  agentKeyId: string,
  scopes: readonly string[],
): Promise<ActionPolicy> {
  if (!UUID.test(agentKeyId)) throw notFound("Agent key not found.");
  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<{
      create_draft: string | null;
      update: string | null;
      publish: string | null;
      share: string | null;
      interactive: string | null;
      external: string | null;
    }>(
      `select create_draft, "update", publish, share, interactive, external
         from agent_key_action_policies
        where agent_key_id = $1::uuid
        limit 1`,
      [agentKeyId],
    );
    const row = result.rows[0];
    const fallback = defaultActionPolicy(scopes);
    const policy: ActionPolicy = row
      ? {
          create_draft: asMode(row.create_draft) ?? fallback.create_draft,
          update: asMode(row.update) ?? fallback.update,
          publish: asMode(row.publish) ?? fallback.publish,
          share: asMode(row.share) ?? fallback.share,
          interactive: asMode(row.interactive) ?? fallback.interactive,
          external: asMode(row.external) ?? fallback.external,
        }
      : fallback;
    return effectivePolicy(policy, scopes);
  });
}

/** Effective value for one action, including scope requirements. */
export async function evaluateAction(
  agentKeyId: string,
  action: ApprovalAction,
): Promise<ApprovalMode> {
  if (!ACTION_SET[action]) throw invalid("Unknown approval action.");
  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<{ mode: string | null }>(
      "select app_agent_action_policy($1) as mode",
      [action],
    );
    return asMode(result.rows[0]?.mode) ?? "blocked";
  });
}

/**
 * Create (or return) a pending request for the authenticated key. Repeating the
 * same action/resource/payload while a request is pending is idempotent.
 */
export async function createApprovalRequest(
  agentKeyId: string,
  input: ApprovalRequestInput,
): Promise<ApprovalRequest> {
  if (!UUID.test(agentKeyId)) throw notFound("Agent key not found.");
  if (!ACTION_SET[input.action]) throw invalid("Unknown approval action.");
  const action = input.action;
  const resourceType = normalizeResourceType(input.resourceType);
  const resourceId = normalizeResourceId(input.resourceId);
  if (input.payloadHash === undefined && input.payload === undefined) {
    throw invalid("An approval payload or payload hash is required.");
  }
  const payloadHash = normalizePayloadHash(input.payloadHash) ?? hashPayload(input.payload);
  const expiresAt = expiryFromSeconds(input.expiresInSeconds);

  return withAgent(agentKeyId, async (client) => {
    const policy = await client.query<{ mode: string }>(
      "select app_agent_action_policy($1) as mode",
      [action],
    );
    const mode = policy.rows[0]?.mode;
    if (mode === "blocked") {
      throw ApiError.fromCode("insufficient_scope", "This action is blocked for this key.");
    }
    if (mode !== "ask") {
      throw conflict("This action does not need an approval request.");
    }

    let created: ApprovalRow | undefined;
    try {
      const inserted = await client.query<ApprovalRow>(
        `select * from app_create_approval_request($1, $2, $3::uuid, $4, $5::timestamptz)`,
        [action, resourceType, resourceId, payloadHash, expiresAt],
      );
      created = inserted.rows[0];
    } catch (error) {
      if (pgCode(error) === "42501") {
        throw ApiError.fromCode(
          "insufficient_scope",
          "This action does not require approval for this key.",
        );
      }
      if (pgCode(error) === "40001") {
        throw conflict("The approval request could not be reserved; retry.");
      }
      throw error;
    }
    if (!created) throw new Error("approval helper returned no row");
    await recordAudit(
      {
        action: "approval.request",
        via: "agent",
        key: agentKeyId,
        detail: {
          approval_id: created.id,
          action,
          resource_type: resourceType,
          resource_id: resourceId,
          effect_hash: payloadHash,
        },
      },
      { client, keyId: agentKeyId },
    ).catch((failure) => {
      console.error("approval request audit failed", failure);
    });
    return mapApproval(created);
  });
}

/** Owner queue. RLS is owner-only for this table; expired rows are hidden. */
export async function listApprovalRequests(
  ownerId: string,
  options: ApprovalListOptions = {},
): Promise<ApprovalRequest[]> {
  const status = options.status;
  if (status !== undefined && !STATUS_SET[status]) throw invalid("Unknown approval status.");
  const requested = options.limit;
  if (requested !== undefined && (!Number.isFinite(requested) || requested < 1)) {
    throw invalid("Limit must be a positive number.");
  }
  const limit = Math.min(APPROVAL_LIST_MAX, Math.floor(requested ?? 100));

  return withUser(ownerId, async (client) => {
    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where ($1::text is null or status = $1)
          and ($1::text is not null or status <> 'pending'
               or expires_at is null or expires_at > now())
        order by requested_at desc, id
        limit $2`,
      [status ?? null, limit],
    );
    return result.rows.map(mapApproval);
  });
}

/** The caller key's own approvals, including pending and terminal history. */
export async function listAgentApprovalRequests(
  agentKeyId: string,
  options: ApprovalListOptions = {},
): Promise<ApprovalRequest[]> {
  if (!UUID.test(agentKeyId)) throw notFound("Agent key not found.");
  const status = options.status;
  if (status !== undefined && !STATUS_SET[status]) throw invalid("Unknown approval status.");
  const requested = options.limit;
  if (requested !== undefined && (!Number.isFinite(requested) || requested < 1)) {
    throw invalid("Limit must be a positive number.");
  }
  const limit = Math.min(APPROVAL_LIST_MAX, Math.floor(requested ?? 100));

  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where agent_key_id = $1::uuid
          and ($2::text is null or status = $2)
          and ($2::text is not null or status <> 'pending'
               or expires_at is null or expires_at > now())
        order by requested_at desc, id
        limit $3`,
      [agentKeyId, status ?? null, limit],
    );
    return result.rows.map(mapApproval);
  });
}

/** Owner maintenance: persist expired state for stale pending requests. */
export async function expireApprovalRequests(ownerId: string): Promise<number> {
  return withUser(ownerId, async (client) => {
    const owner = await client.query<{ owner: boolean }>("select app_is_owner() as owner");
    if (owner.rows[0]?.owner !== true) {
      throw ApiError.fromCode("insufficient_scope", "Only the owner can expire approvals.");
    }
    const result = await client.query<{ count: number | string }>(
      "select app_expire_approval_requests() as count",
    );
    return Number(result.rows[0]?.count ?? 0);
  });
}

/** Owner inbox: pending, unexpired requests only. */
export function listPendingApprovals(
  ownerId: string,
  limit?: number,
): Promise<ApprovalRequest[]> {
  return listApprovalRequests(ownerId, { status: "pending", limit });
}

export async function getApprovalRequest(
  userId: string,
  requestId: string,
): Promise<ApprovalRequest | null> {
  if (!UUID.test(requestId)) throw notFound();
  return withUser(userId, async (client) => {
    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where id = $1::uuid
        limit 1`,
      [requestId],
    );
    const row = result.rows[0];
    return row ? mapApproval(row) : null;
  });
}

/**
 * Owner decision. `approve`, `deny` and `cancel` all move a pending request to
 * one terminal state exactly once; a replay of the same decision is idempotent
 * and any other transition conflicts. A denial needs a reason.
 */
export async function decideApproval(
  ownerId: string,
  requestId: string,
  decision: ApprovalDecision,
  reason?: string,
): Promise<ApprovalRequest> {
  if (!UUID.test(requestId)) throw notFound();
  if (!DECISION_STATUS[decision]) throw invalid("Unknown approval decision.");
  const target = DECISION_STATUS[decision];
  const cleanReason = normalizeReason(reason);
  if (decision === "deny" && !cleanReason) throw invalid("A denial needs a reason.");

  return withUser(ownerId, async (client) => {
    let outcome: string;
    try {
      const result =
        decision === "cancel"
          ? await client.query<{ status: string }>(
              "select app_cancel_approval_request($1::uuid, $2) as status",
              [requestId, cleanReason],
            )
          : await client.query<{ status: string }>(
              "select app_decide_approval_request($1::uuid, $2, $3) as status",
              [requestId, target, cleanReason],
            );
      outcome = result.rows[0]?.status ?? "";
    } catch (error) {
      if (pgCode(error) === "42501") {
        throw ApiError.fromCode("insufficient_scope", "Only the owner can decide approvals.");
      }
      if (pgCode(error) === "P0002") throw notFound();
      throw error;
    }

    if (outcome === "expired") throw conflict("This approval request has expired.");
    if (outcome !== target) {
      throw conflict("This approval request has already been decided.");
    }

    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where id = $1::uuid
        limit 1`,
      [requestId],
    );
    const saved = result.rows[0];
    if (!saved) throw notFound();

    await recordAudit(
      {
        action: `approval.${decision}`,
        via: "app",
        key: saved.agent_key_id,
        detail: {
          approval_id: saved.id,
          action: saved.action,
          resource_type: saved.resource_type,
          resource_id: saved.resource_id,
          reason: cleanReason,
        },
      },
      { client, userId: ownerId },
    ).catch((failure) => {
      console.error("approval decision audit failed", failure);
    });

    return mapApproval(saved);
  });
}

/** The requesting key cancels its own pending request. */
export async function cancelApprovalRequest(
  agentKeyId: string,
  requestId: string,
  reason?: string,
): Promise<ApprovalRequest> {
  if (!UUID.test(requestId)) throw notFound();
  const cleanReason = normalizeReason(reason);
  return withAgent(agentKeyId, async (client) => {
    let outcome: string;
    try {
      const result = await client.query<{ status: string }>(
        "select app_cancel_approval_request($1::uuid, $2) as status",
        [requestId, cleanReason],
      );
      outcome = result.rows[0]?.status ?? "";
    } catch (error) {
      if (pgCode(error) === "42501") throw notFound();
      throw error;
    }
    if (outcome !== "cancelled") {
      throw conflict("This approval request has already been decided.");
    }

    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where id = $1::uuid
        limit 1`,
      [requestId],
    );
    const row = result.rows[0];
    if (!row) throw notFound();
    await recordAudit(
      {
        action: "approval.cancel",
        via: "agent",
        key: agentKeyId,
        detail: { approval_id: row.id, reason: cleanReason },
      },
      { client, keyId: agentKeyId },
    ).catch((failure) => {
      console.error("approval cancel audit failed", failure);
    });
    return mapApproval(row);
  });
}

/**
 * Claim an approved request by action + exact payload hash inside the caller's
 * transaction. The method/path/body hash already binds the request to one
 * mutation, so the route does not need to re-supply the item id.
 */
export async function claimApprovalByPayloadWithClient(
  client: PoolClient,
  agentKeyId: string,
  requestId: string,
  action: ApprovalAction,
  payloadHash: string,
): Promise<ApprovalRequest | null> {
  if (!UUID.test(requestId)) throw notFound();
  if (!ACTION_SET[action]) throw invalid("Unknown approval action.");
  const hash = payloadHash.trim().toLowerCase();
  if (!HASH.test(hash)) throw invalid("Payload hash must be a SHA-256 hex digest.");

  const eligible = await client.query<{ id: string }>(
    `select id from approval_requests
      where id = $1::uuid
        and agent_key_id = $2::uuid
        and action = $3
        and payload_hash = $4
        and status = 'approved'
        and consumed_at is null
        and (expires_at is null or expires_at > now())
      limit 1`,
    [requestId, agentKeyId, action, hash],
  );
  if (!eligible.rows[0]) return null;

  const claim = await client.query<{ claimed: boolean }>(
    "select app_consume_approval_request($1::uuid) as claimed",
    [requestId],
  );
  if (claim.rows[0]?.claimed !== true) return null;

  const result = await client.query<ApprovalRow>(
    `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
            status, requested_at, decided_at, decided_by, reason, expires_at,
            consumed_at, consumed_by
       from approval_requests
      where id = $1::uuid
      limit 1`,
    [requestId],
  );
  const row = result.rows[0];
  return row ? mapApproval(row) : null;
}

/**
 * Single-consumer claim: the side effect may run only for the approved request
 * matching this exact key/action/resource/payload, and only once. Returns the
 * claimed request or null when the claim is not available.
 */
export async function claimApproval(
  agentKeyId: string,
  requestId: string,
  args: {
    action: ApprovalAction;
    resourceType: string;
    resourceId: string;
    payloadHash: string;
  },
): Promise<ApprovalRequest | null> {
  if (!UUID.test(requestId)) throw notFound();
  if (!ACTION_SET[args.action]) throw invalid("Unknown approval action.");
  const resourceType = normalizeResourceType(args.resourceType);
  const resourceId = normalizeResourceId(args.resourceId);
  const payloadHash = args.payloadHash.trim().toLowerCase();
  if (!HASH.test(payloadHash)) throw invalid("Payload hash must be a SHA-256 hex digest.");

  return withAgent(agentKeyId, async (client) => {
    const eligible = await client.query<{ id: string }>(
      `select id from approval_requests
        where id = $1::uuid
          and agent_key_id = $2::uuid
          and action = $3
          and resource_type = $4
          and resource_id = $5::uuid
          and payload_hash = $6
          and status = 'approved'
          and consumed_at is null
          and (expires_at is null or expires_at > now())
        limit 1`,
      [requestId, agentKeyId, args.action, resourceType, resourceId, payloadHash],
    );
    if (!eligible.rows[0]) return null;

    const claim = await client.query<{ claimed: boolean }>(
      "select app_consume_approval_request($1::uuid) as claimed",
      [requestId],
    );
    if (claim.rows[0]?.claimed !== true) return null;

    const result = await client.query<ApprovalRow>(
      `select id, agent_key_id, action, resource_type, resource_id, payload_hash,
              status, requested_at, decided_at, decided_by, reason, expires_at,
              consumed_at, consumed_by
         from approval_requests
        where id = $1::uuid
        limit 1`,
      [requestId],
    );
    const row = result.rows[0];
    return row ? mapApproval(row) : null;
  });
}

function pgCode(error: unknown): string | undefined {
  if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

import type { ItemStatus } from "./types";

/**
 * Canonical agent scope contract.
 *
 * This module is pure data and pure functions: no database, network or Next.js
 * imports. Route handlers, the RLS predicates in `0002_remediation_contract.sql`
 * and the OpenAPI document all read the same matrix so the three surfaces cannot
 * drift.
 *
 * Locked security decisions:
 * - Agent reads are own items plus explicit `agent_key_grants` by default. The
 *   opt-in `library` scope adds only published, non-tombstoned items.
 * - Agent shares, publishes and interactive content are restricted to items the
 *   key created (owner opt-in for the risky scopes).
 * - Members see the published library plus their own items; the owner sees all.
 */

export const SCOPES = [
  "read",
  "library",
  "content",
  "assets",
  "publish",
  "share",
  "notify",
  "inbox",
  "interactive",
] as const;

export type Scope = (typeof SCOPES)[number];

const SCOPE_LOOKUP = {
  read: true,
  library: true,
  content: true,
  assets: true,
  publish: true,
  share: true,
  notify: true,
  inbox: true,
  interactive: true,
} as const satisfies Record<Scope, true>;

export function isScope(value: unknown): value is Scope {
  return typeof value === "string" && Object.hasOwn(SCOPE_LOOKUP, value);
}

export const SCOPE_DESCRIPTIONS: Readonly<Record<Scope, string>> = {
  read: "Read own items and explicitly granted items.",
  library: "Read every published, non-tombstoned item in the library.",
  content: "Create and update changesets on own items.",
  assets: "Attach bundle files to own changesets.",
  publish: "Publish, unpublish and archive own items.",
  share: "Mint share links for own items, with content write access.",
  notify: "Emit notification events for the owning account.",
  inbox: "Read the key inbox and reply to human requests.",
  interactive: "Create or read interactive (script-capable) content.",
};

/** The default key: read plus the ordinary authoring surfaces. */
export const DEFAULT_AGENT_SCOPES: readonly Scope[] = ["read", "content", "assets", "inbox"];

/**
 * Filter to known scopes and guarantee the baseline `read` scope.
 *
 * Key creation always adds `read`; callers cannot create a key that is
 * authenticated but cannot read its own work.
 */
export function normalizeScopes(scopes: readonly string[]): Scope[] {
  const out: Scope[] = [];
  for (const value of scopes) {
    if (isScope(value) && !out.includes(value)) out.push(value);
  }
  // An explicit empty selection means read-only; broad defaults are only for
  // callers that omit the scope field entirely.
  if (out.length === 0) return ["read"];
  if (!out.includes("read")) out.unshift("read");
  return out;
}

export function hasScope(granted: readonly string[], scope: Scope): boolean {
  return granted.includes(scope);
}

export function hasScopes(granted: readonly string[], required: readonly Scope[]): boolean {
  const set = new Set(granted);
  return required.every((scope) => set.has(scope));
}

// ---------------------------------------------------------------------------
// Operation matrix
// ---------------------------------------------------------------------------

export type AgentOperation =
  | "briefings.list"
  | "briefings.get"
  | "briefings.create"
  | "briefings.update"
  | "briefings.assets"
  | "briefings.publish"
  | "briefings.unpublish"
  | "briefings.rollback"
  | "briefings.archive"
  | "briefings.content"
  | "briefings.share"
  | "briefings.shares.list"
  | "briefings.shares.revoke"
  | "changesets.get"
  | "inbox.list"
  | "inbox.ack"
  | "requests.list"
  | "requests.create"
  | "requests.reply"
  | "patterns.list"
  | "patterns.get"
  | "patterns.create"
  | "approvals.list"
  | "approvals.create"
  | "approvals.cancel"
  | "runs.list"
  | "runs.get"
  | "runs.events"
  | "forms.list"
  | "forms.get"
  | "forms.create"
  | "answers.list"
  | "answers.get"
  | "answers.create"
  | "notifications.create";

export type AgentOperationSpec = {
  readonly operation: AgentOperation;
  readonly method: "GET" | "POST" | "PUT" | "DELETE";
  readonly path: string;
  /** Scopes every caller must hold. Necessary, not sufficient for item access. */
  readonly scopes: readonly Scope[];
  /** Scopes that a request field can add; see `requiredScopes`. */
  readonly conditional?: readonly Scope[];
  /** Planned operations have no registered route yet; OpenAPI skips them. */
  readonly planned?: true;
};

/**
 * Per-operation scopes.
 *
 * These are the route-level checks. Item-level rules below decide whether the
 * target item is in the principal's reach. Keeping the two separate means a
 * scope miss returns 403 `insufficient_scope` and a target miss returns 404 or
 * 403 for the item, never a 500 or a silent 404 caused by RLS.
 */
const OPERATION_SPECS = {
  "briefings.list": { operation: "briefings.list", method: "GET", path: "/api/v1/briefings", scopes: ["read"] },
  "briefings.get": { operation: "briefings.get", method: "GET", path: "/api/v1/briefings/{slug}", scopes: ["read"] },
  "briefings.create": {
    operation: "briefings.create",
    method: "POST",
    path: "/api/v1/briefings",
    scopes: ["content"],
    conditional: ["interactive", "publish"],
  },
  "briefings.update": {
    operation: "briefings.update",
    method: "PUT",
    path: "/api/v1/briefings/{slug}",
    scopes: ["content"],
    conditional: ["interactive", "publish"],
  },
  "briefings.assets": {
    operation: "briefings.assets",
    method: "POST",
    path: "/api/v1/briefings/{slug}/assets",
    scopes: ["assets"],
  },
  "briefings.publish": {
    operation: "briefings.publish",
    method: "POST",
    path: "/api/v1/briefings/{slug}/publish",
    scopes: ["publish"],
  },
  "briefings.unpublish": {
    operation: "briefings.unpublish",
    method: "POST",
    path: "/api/v1/briefings/{slug}/unpublish",
    scopes: ["publish"],
  },
  "briefings.rollback": {
    operation: "briefings.rollback",
    method: "POST",
    path: "/api/v1/briefings/{slug}/rollback",
    scopes: ["content"],
  },
  "briefings.archive": {
    operation: "briefings.archive",
    method: "POST",
    path: "/api/v1/briefings/{slug}/archive",
    scopes: ["publish"],
  },
  "briefings.content": {
    operation: "briefings.content",
    method: "GET",
    path: "/api/v1/briefings/{slug}/content",
    scopes: ["read"],
    conditional: ["interactive"],
  },
  "briefings.share": {
    operation: "briefings.share",
    method: "POST",
    path: "/api/v1/briefings/{slug}/share",
    scopes: ["share"],
  },
  "briefings.shares.list": {
    operation: "briefings.shares.list",
    method: "GET",
    path: "/api/v1/briefings/{slug}/shares",
    scopes: ["read"],
  },
  "briefings.shares.revoke": {
    operation: "briefings.shares.revoke",
    method: "DELETE",
    path: "/api/v1/briefings/{slug}/shares/{shareId}",
    scopes: ["share"],
  },
  "changesets.get": {
    operation: "changesets.get",
    method: "GET",
    path: "/api/v1/changesets/{id}",
    scopes: ["read"],
  },
  "inbox.list": { operation: "inbox.list", method: "GET", path: "/api/v1/inbox", scopes: ["inbox"] },
  "inbox.ack": {
    operation: "inbox.ack",
    method: "POST",
    path: "/api/v1/inbox/{id}/ack",
    scopes: ["inbox"],
  },
  "requests.list": { operation: "requests.list", method: "GET", path: "/api/v1/requests", scopes: ["inbox"] },
  "requests.create": {
    operation: "requests.create",
    method: "POST",
    path: "/api/v1/requests",
    scopes: ["inbox"],
  },
  "requests.reply": {
    operation: "requests.reply",
    method: "POST",
    path: "/api/v1/requests/{id}/reply",
    scopes: ["inbox"],
  },
  "patterns.list": { operation: "patterns.list", method: "GET", path: "/api/v1/patterns", scopes: ["read"] },
  "patterns.get": {
    operation: "patterns.get",
    method: "GET",
    path: "/api/v1/patterns/{slug}",
    scopes: ["read"],
  },
  "patterns.create": {
    operation: "patterns.create",
    method: "POST",
    path: "/api/v1/patterns/{slug}/create",
    scopes: ["content"],
    conditional: ["publish"],
  },
  "approvals.list": {
    operation: "approvals.list",
    method: "GET",
    path: "/api/v1/approvals",
    scopes: [],
  },
  "approvals.create": {
    operation: "approvals.create",
    method: "POST",
    path: "/api/v1/approvals",
    scopes: [],
  },
  "approvals.cancel": {
    operation: "approvals.cancel",
    method: "DELETE",
    path: "/api/v1/approvals/{id}",
    scopes: [],
  },
  "runs.list": {
    operation: "runs.list",
    method: "GET",
    path: "/api/v1/runs",
    scopes: ["read"],
  },
  "runs.get": {
    operation: "runs.get",
    method: "GET",
    path: "/api/v1/runs/{runId}",
    scopes: ["read"],
  },
  "runs.events": {
    operation: "runs.events",
    method: "POST",
    path: "/api/v1/runs/events",
    scopes: ["content"],
  },
  "forms.list": {
    operation: "forms.list",
    method: "GET",
    path: "/api/v1/forms",
    scopes: ["inbox"],
  },
  "forms.get": {
    operation: "forms.get",
    method: "GET",
    path: "/api/v1/forms/{id}",
    scopes: ["inbox"],
  },
  "forms.create": {
    operation: "forms.create",
    method: "POST",
    path: "/api/v1/forms",
    scopes: ["inbox"],
  },
  "answers.list": {
    operation: "answers.list",
    method: "GET",
    path: "/api/v1/answers",
    scopes: ["read"],
  },
  "answers.get": {
    operation: "answers.get",
    method: "GET",
    path: "/api/v1/answers/{id}",
    scopes: ["read"],
  },
  "answers.create": {
    operation: "answers.create",
    method: "POST",
    path: "/api/v1/answers",
    scopes: ["content"],
    conditional: ["interactive", "publish"],
  },
  "notifications.create": {
    operation: "notifications.create",
    method: "POST",
    path: "/api/v1/notifications",
    scopes: ["notify"],
    planned: true,
  },
} as const satisfies Record<AgentOperation, AgentOperationSpec>;

export const AGENT_OPERATION_SPECS: readonly AgentOperationSpec[] = Object.values(OPERATION_SPECS);

/** Registered operations only; OpenAPI conformance compares against these. */
export const IMPLEMENTED_OPERATION_SPECS: readonly AgentOperationSpec[] = AGENT_OPERATION_SPECS.filter(
  (spec) => spec.planned !== true,
);

export function operationSpec(operation: AgentOperation): AgentOperationSpec {
  return OPERATION_SPECS[operation];
}

export type OperationInput = {
  /** The request would set an item to interactive. */
  readonly interactive?: boolean;
  /** The request would publish the item. */
  readonly publish?: boolean;
  /** The content mode of an item being read. */
  readonly mode?: "static" | "interactive";
};

/**
 * The full scope set for a request, including scopes triggered by its body.
 * `interactive` and `publish` are never implied: they are opt-in per key.
 */
export function requiredScopes(operation: AgentOperation, input: OperationInput = {}): Scope[] {
  const spec = operationSpec(operation);
  const required = new Set<Scope>(spec.scopes);
  if (operation === "briefings.create" || operation === "briefings.update") {
    if (input.interactive === true) required.add("interactive");
    if (input.publish === true) required.add("publish");
  }
  if (operation === "patterns.create" && input.publish === true) required.add("publish");
  if (operation === "answers.create") {
    if (input.interactive === true) required.add("interactive");
    if (input.publish === true) required.add("publish");
  }
  if (operation === "briefings.content" && (input.mode === "interactive" || input.interactive === true)) {
    required.add("interactive");
  }
  return [...required].sort((a, b) => SCOPES.indexOf(a) - SCOPES.indexOf(b));
}

export type OperationAuthorization = {
  readonly allowed: boolean;
  readonly required: readonly Scope[];
  readonly missing: readonly Scope[];
};

/** Pure route-level authorization. Item-level authorization is separate. */
export function authorizeOperation(
  granted: readonly string[],
  operation: AgentOperation,
  input: OperationInput = {},
): OperationAuthorization {
  const required = requiredScopes(operation, input);
  const grantedSet = new Set(granted);
  const missing = required.filter((scope) => !grantedSet.has(scope));
  return { allowed: missing.length === 0, required, missing };
}

// ---------------------------------------------------------------------------
// Item-level authorization
// ---------------------------------------------------------------------------
//
// This mirrors the SQL predicates that `0002_remediation_contract.sql` must
// expose. Names are documented here so the schema and code are reviewed
// together:
//   - read      -> app_can_read_item / agent own-or-granted predicate
//   - library   -> published, non-tombstoned rows in app_can_read_item
//   - content   -> app_can_write_item
//   - publish   -> app_agent_can_publish (stands alone, no content scope needed)
//   - share     -> share insert restricted to the key's own items via the
//                  write predicate
//   - interactive -> app_mint_content_token mode check
//   - assets    -> dedicated definer function for own changesets
//
// A change to one side without the other is a contract bug.

export type ItemAccessFacts = {
  readonly id: string;
  readonly status: ItemStatus;
  readonly tombstoned: boolean;
  /** The owning member/owner user id, when known. */
  readonly createdBy: string | null;
  /** The owning agent key id, when the item was created by an agent. */
  readonly createdByAgent: string | null;
  readonly interactive?: boolean;
};

/** An explicit owner-to-key grant for one item (`agent_key_grants`). */
export type AgentItemGrant = {
  readonly agentKeyId: string;
  readonly itemId: string;
};

/**
 * A caller that has already passed authentication. These helpers assume a live
 * agent key with the gate open and an active user session; `gates.ts` and the
 * auth layer own those checks.
 */
export type Principal =
  | { readonly kind: "anonymous" }
  | { readonly kind: "owner"; readonly userId: string }
  | { readonly kind: "member"; readonly userId: string }
  | { readonly kind: "agent"; readonly agentKeyId: string; readonly scopes: readonly Scope[] };

export type AgentPrincipal = Extract<Principal, { kind: "agent" }>;

export function agentPrincipal(agentKeyId: string, scopes: readonly string[]): AgentPrincipal {
  return { kind: "agent", agentKeyId, scopes: scopes.filter(isScope) };
}

export type AccessDenialReason =
  | "anonymous"
  | "missing_scope"
  | "tombstoned"
  | "not_granted"
  | "not_published";

export type AccessDecision = {
  readonly allowed: boolean;
  readonly reason: "allowed" | AccessDenialReason;
};

const ALLOWED: AccessDecision = Object.freeze({ allowed: true, reason: "allowed" });

function denied(reason: AccessDenialReason): AccessDecision {
  return { allowed: false, reason };
}

export function hasAgentGrant(
  agentKeyId: string,
  itemId: string,
  grants: readonly AgentItemGrant[] = [],
): boolean {
  return grants.some((grant) => grant.agentKeyId === agentKeyId && grant.itemId === itemId);
}

export function agentReadDecision(
  agentKeyId: string,
  scopes: readonly string[],
  item: ItemAccessFacts,
  grants: readonly AgentItemGrant[] = [],
): AccessDecision {
  if (!scopes.includes("read")) return denied("missing_scope");
  if (item.createdByAgent === agentKeyId) return ALLOWED;
  if (hasAgentGrant(agentKeyId, item.id, grants)) return ALLOWED;
  if (
    scopes.includes("library") &&
    item.status === "published" &&
    !item.tombstoned
  ) {
    return ALLOWED;
  }
  return denied("not_granted");
}

export function memberReadDecision(
  userId: string,
  item: ItemAccessFacts,
  isOwner = false,
): AccessDecision {
  if (isOwner) return ALLOWED;
  if (item.createdBy === userId) return ALLOWED;
  if (item.status === "published" && !item.tombstoned) return ALLOWED;
  return item.tombstoned ? denied("tombstoned") : denied("not_published");
}

/** The read decision for any principal, including the denial reason. */
export function readDecision(
  principal: Principal,
  item: ItemAccessFacts,
  grants: readonly AgentItemGrant[] = [],
): AccessDecision {
  switch (principal.kind) {
    case "owner":
      return ALLOWED;
    case "member":
      return memberReadDecision(principal.userId, item);
    case "agent":
      return agentReadDecision(principal.agentKeyId, principal.scopes, item, grants);
    default:
      return denied("anonymous");
  }
}

export function agentCanReadItem(
  agentKeyId: string,
  scopes: readonly string[],
  item: ItemAccessFacts,
  grants: readonly AgentItemGrant[] = [],
): boolean {
  return agentReadDecision(agentKeyId, scopes, item, grants).allowed;
}

export function memberCanReadItem(userId: string, item: ItemAccessFacts, isOwner = false): boolean {
  return memberReadDecision(userId, item, isOwner).allowed;
}

export function canReadItem(
  principal: Principal,
  item: ItemAccessFacts,
  grants: readonly AgentItemGrant[] = [],
): boolean {
  return readDecision(principal, item, grants).allowed;
}

/**
 * Write access to the item's changesets. Tombstoned items are read-only.
 * Members are readers in the current product model; only the owner and a
 * content-scoped agent that created the item may write.
 */
export function canWriteItem(principal: Principal, item: ItemAccessFacts): boolean {
  if (item.tombstoned) return false;
  switch (principal.kind) {
    case "owner":
      return true;
    case "agent":
      return principal.scopes.includes("content") && item.createdByAgent === principal.agentKeyId;
    default:
      return false;
  }
}

/**
 * A content write to an already-published item would silently unpublish it
 * unless the key also holds `publish`. Callers must return a
 * 409 `publish_required` conflict instead of dropping the item from the
 * library.
 */
export function writeRequiresPublish(principal: Principal, item: ItemAccessFacts): boolean {
  return (
    principal.kind === "agent" &&
    item.status === "published" &&
    !item.tombstoned &&
    !principal.scopes.includes("publish")
  );
}

/**
 * Asset attachment. The `assets` scope stands alone through a dedicated
 * definer function, so this must not reuse the `content` predicate.
 */
export function canAttachAssets(principal: Principal, item: ItemAccessFacts): boolean {
  if (item.tombstoned) return false;
  switch (principal.kind) {
    case "owner":
      return true;
    case "agent":
      return principal.scopes.includes("assets") && item.createdByAgent === principal.agentKeyId;
    default:
      return false;
  }
}

/**
 * Publish/unpublish/archive. `publish` stands alone: a publish-only key does
 * not need `content`. Agent actions stay on own items; members
 * are not publishers in the current product model.
 */
export function canPublishItem(principal: Principal, item: ItemAccessFacts): boolean {
  if (item.tombstoned) return false;
  switch (principal.kind) {
    case "owner":
      return true;
    case "agent":
      return principal.scopes.includes("publish") && item.createdByAgent === principal.agentKeyId;
    default:
      return false;
  }
}

/**
 * Share minting. Agents may share only items they created; `share` is a
 * standalone scope and does not imply or require `content`.
 */
export function canShareItem(principal: Principal, item: ItemAccessFacts): boolean {
  if (item.tombstoned) return false;
  switch (principal.kind) {
    case "owner":
      return true;
    case "agent":
      return principal.scopes.includes("share") && item.createdByAgent === principal.agentKeyId;
    default:
      return false;
  }
}

/**
 * Content-token minting. Interactive items additionally require the
 * `interactive` scope, so a read key cannot exfiltrate script-capable bundles.
 *
 * The database mint function must use the same own-or-granted read predicate
 * for drafts; the 0002 contract still requires write access there, so an agent
 * reading a granted draft needs that function updated with the scope matrix.
 */
export function canMintContentToken(
  principal: Principal,
  item: ItemAccessFacts,
  grants: readonly AgentItemGrant[] = [],
): boolean {
  if (item.tombstoned) return false;
  if (principal.kind === "agent") {
    if (!agentReadDecision(principal.agentKeyId, principal.scopes, item, grants).allowed) return false;
    if (item.interactive === true && !principal.scopes.includes("interactive")) return false;
    return true;
  }
  return readDecision(principal, item).allowed;
}

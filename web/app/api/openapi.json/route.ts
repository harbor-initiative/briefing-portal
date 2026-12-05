import { appOrigin } from "@/lib/env";
import {
  IMPLEMENTED_OPERATION_SPECS,
  operationSpec,
  type AgentOperation,
  type AgentOperationSpec,
  type Scope,
} from "@/lib/scopes";

export const dynamic = "force-dynamic";

/**
 * Lifecycle operations that exist as routes beside `scopes.ts`'s planned
 * entries. Share list/revoke already have implemented specs, so their scopes
 * come from that single source of truth (requirement).
 */
const LIFECYCLE_OPERATIONS: readonly AgentOperation[] = [
  "briefings.unpublish",
  "briefings.rollback",
  "briefings.archive",
];

const IMPLEMENTED: readonly AgentOperationSpec[] = [
  ...IMPLEMENTED_OPERATION_SPECS,
  ...LIFECYCLE_OPERATIONS.map(operationSpec),
];

const ERROR_CODES = [
  "unauthorized",
  "insufficient_scope",
  "approval_required",
  "invalid_request",
  "not_found",
  "conflict",
  "payload_too_large",
  "rate_limited",
  "gate_closed",
];

const PROVENANCE_PROPERTIES = {
  run_id: { type: "string", maxLength: 200 },
  model: { type: "string", maxLength: 120 },
  prompt_hash: { type: "string", maxLength: 128 },
  pattern_slug: { type: "string", maxLength: 120 },
  pattern_version: { type: "integer", minimum: 0 },
};

const BRIEFING_WRITE_PROPERTIES = {
  slug: { type: "string", maxLength: 80 },
  title: { type: "string", maxLength: 200 },
  summary: { type: "string", maxLength: 2000 },
  type: {
    type: "string",
    enum: [
      "report",
      "deck",
      "diagram",
      "tool",
      "code-review",
      "design-system",
      "explainer",
      "data",
      "letter",
      "answer",
      "other",
    ],
  },
  category: { type: "string", maxLength: 200 },
  tags: { type: "array", items: { type: "string" }, maxItems: 20 },
  theme: { type: ["string", "null"] },
  interactive: { type: "boolean" },
  html: { type: "string" },
  publish: { type: "boolean" },
  base_changeset_id: { type: ["string", "null"], format: "uuid" },
  ...PROVENANCE_PROPERTIES,
};

const WRITE_METHODS = new Set(["POST", "PUT", "DELETE"]);

const ERROR_RESPONSES = {
  "400": {
    description: "invalid_request: malformed JSON, UUID, limit, cursor or body field",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  },
  "401": {
    description: "unauthorized: missing, malformed, unknown or gate-closed key",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  },
  "403": {
    description: "insufficient_scope: the key lacks a required scope",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  },
  "404": {
    description: "not_found: the item is outside this key's own-or-granted reach",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  },
  "409": {
    description:
      "conflict: slug collision, stale base_changeset_id (current is returned), publish_required, archived item, or idempotency replay/mismatch",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Conflict" } } },
  },
  "413": {
    description: "payload_too_large",
    content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
  },
};

type OperationDetail = {
  summary: string;
  requestBody?: Record<string, unknown>;
  success?: { status: string; description: string; schema?: Record<string, unknown> };
  query?: Array<Record<string, unknown>>;
};

function body(schema: Record<string, unknown>, required = true): Record<string, unknown> {
  return { required, content: { "application/json": { schema } } };
}

function dataSchema(ref: string): Record<string, unknown> {
  return {
    type: "object",
    properties: { data: { $ref: `#/components/schemas/${ref}` } },
    required: ["data"],
  };
}

const DETAILS: Record<string, OperationDetail> = {
  "GET /api/v1/briefings": {
    summary: "List own and granted briefings",
    query: [
      { name: "q", in: "query", schema: { type: "string", maxLength: 200 } },
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } },
      { name: "cursor", in: "query", schema: { type: "string", format: "date-time" } },
    ],
    success: {
      status: "200",
      description: "Own-or-granted briefings",
      schema: {
        type: "object",
        properties: {
          data: { type: "array", items: { $ref: "#/components/schemas/Briefing" } },
          nextCursor: { type: ["string", "null"], format: "date-time" },
        },
      },
    },
  },
  "POST /api/v1/briefings": {
    summary: "Create a briefing changeset",
    requestBody: body({
      type: "object",
      required: ["title", "html"],
      properties: {
        ...BRIEFING_WRITE_PROPERTIES,
        honorSourceDate: {
          type: "boolean",
          description:
            "Per-item source-date switch (create-only). When true and the item has a source write time, the item starts at that time instead of its arrival time.",
        },
      },
    }),
    success: { status: "201", description: "Created", schema: dataSchema("Briefing") },
  },
  "GET /api/v1/briefings/{slug}": {
    summary: "Get an own-or-granted briefing and current manifest",
    success: { status: "200", description: "Briefing", schema: dataSchema("Briefing") },
  },
  "PUT /api/v1/briefings/{slug}": {
    summary: "Create a content changeset with optional compare-and-swap",
    requestBody: body({
      type: "object",
      required: ["title", "html"],
      properties: BRIEFING_WRITE_PROPERTIES,
    }),
    success: { status: "200", description: "Updated", schema: dataSchema("Briefing") },
  },
  "POST /api/v1/briefings/{slug}/assets": {
    summary: "Attach one bundle file to an own briefing",
    requestBody: body({
      type: "object",
      required: ["path", "content_base64"],
      properties: {
        path: { type: "string", maxLength: 500 },
        content_base64: { type: "string" },
        content_type: { type: "string", maxLength: 120 },
        base_changeset_id: { type: ["string", "null"], format: "uuid" },
        ...PROVENANCE_PROPERTIES,
      },
    }),
    success: { status: "201", description: "Asset changeset", schema: dataSchema("Asset") },
  },
  "GET /api/v1/briefings/{slug}/content": {
    summary: "Mint a ten-minute content URL for the current changeset",
    success: { status: "200", description: "Content URL", schema: dataSchema("ContentUrl") },
  },
  "POST /api/v1/briefings/{slug}/publish": {
    summary: "Publish an own draft or keep a published item live",
    success: { status: "200", description: "Published", schema: dataSchema("Status") },
  },
  "POST /api/v1/briefings/{slug}/unpublish": {
    summary: "Unpublish and revoke content tokens and share links",
    success: { status: "200", description: "Draft", schema: dataSchema("Status") },
  },
  "POST /api/v1/briefings/{slug}/archive": {
    summary: "Archive and revoke content tokens and share links",
    success: { status: "200", description: "Archived", schema: dataSchema("Status") },
  },
  "POST /api/v1/briefings/{slug}/rollback": {
    summary: "Create a new changeset copying a target changeset's files",
    requestBody: body({
      type: "object",
      required: ["changeset_id"],
      properties: {
        changeset_id: { type: "string", format: "uuid" },
        base_changeset_id: { type: ["string", "null"], format: "uuid" },
        ...PROVENANCE_PROPERTIES,
      },
    }),
    success: { status: "200", description: "Rolled back", schema: dataSchema("Rollback") },
  },
  "POST /api/v1/briefings/{slug}/share": {
    summary: "Mint a share link for an own item",
    requestBody: body(
      { type: "object", properties: { days: { type: "integer", minimum: 1, maximum: 90 } } },
      false,
    ),
    success: {
      status: "200",
      description:
        "First response returns the minted token and URL once; an Idempotency-Key replay returns metadata only",
      schema: {
        type: "object",
        properties: {
          data: {
            oneOf: [
              { $ref: "#/components/schemas/ShareMint" },
              { $ref: "#/components/schemas/ShareReplay" },
            ],
          },
        },
        required: ["data"],
      },
    },
  },
  "GET /api/v1/briefings/{slug}/shares": {
    summary: "List this key's shares for an own item",
    success: {
      status: "200",
      description: "Share metadata (no token hashes)",
      schema: { type: "object", properties: { data: { type: "array", items: { $ref: "#/components/schemas/Share" } } } },
    },
  },
  "DELETE /api/v1/briefings/{slug}/shares/{shareId}": {
    summary: "Revoke this key's share for an own item",
    success: { status: "200", description: "Revoked", schema: dataSchema("ShareRevoked") },
  },
  "GET /api/v1/changesets/{id}": {
    summary: "Get changeset metadata, manifest and provenance",
    success: { status: "200", description: "Changeset", schema: dataSchema("Changeset") },
  },
  "GET /api/v1/approvals": {
    summary: "List this key's approval requests",
    query: [
      { name: "status", in: "query", schema: { type: "string", enum: ["pending", "approved", "denied", "cancelled", "expired"] } },
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 200 } },
    ],
    success: {
      status: "200",
      description: "Approval requests",
      schema: { type: "object", properties: { data: { type: "array", items: { $ref: "#/components/schemas/Approval" } } } },
    },
  },
  "GET /api/v1/forms": {
    summary: "List this key's clarification forms",
    query: [
      { name: "status", in: "query", schema: { type: "string", enum: ["pending", "answered", "cancelled"] } },
      { name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } },
    ],
    success: {
      status: "200",
      description: "Forms",
      schema: {
        type: "object",
        properties: { data: { type: "array", items: { type: "object" } } },
        required: ["data"],
      },
    },
  },
  "POST /api/v1/forms": {
    summary: "Ask the owner a structured clarification",
    requestBody: body({
      type: "object",
      required: ["title", "prompt", "fields"],
      properties: {
        title: { type: "string", maxLength: 200 },
        prompt: { type: "string", maxLength: 4000 },
        run_id: { type: "string", maxLength: 200 },
        fields: { type: "array", minItems: 1, maxItems: 8, items: { type: "object" } },
      },
    }),
    success: { status: "201", description: "Created", schema: { type: "object" } },
  },
  "GET /api/v1/forms/{id}": {
    summary: "Read one form and its owner answer",
    success: { status: "200", description: "Form", schema: { type: "object" } },
  },
  "POST /api/v1/approvals": {
    summary: "Create a payload-bound approval request",
    requestBody: body({
      type: "object",
      required: ["action", "resource_type", "resource_id", "method", "path", "payload_hash"],
      properties: {
        action: { type: "string", enum: ["create_draft", "update", "publish", "share", "interactive", "external"] },
        resource_type: { type: "string", maxLength: 64 },
        resource_id: { type: "string", format: "uuid" },
        method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string", maxLength: 500, pattern: "^/api/v1/" },
        payload_hash: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
        expires_in_seconds: { type: "integer", minimum: 60, maximum: 2592000 },
      },
    }),
    success: { status: "201", description: "Created", schema: dataSchema("Approval") },
  },
  "DELETE /api/v1/approvals/{id}": {
    summary: "Cancel this key's pending approval request",
    success: { status: "200", description: "Cancelled", schema: dataSchema("Approval") },
  },
  "GET /api/v1/runs": {
    summary: "List this key's recent agent runs",
    query: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } }],
    success: {
      status: "200",
      description: "Agent runs",
      schema: { type: "object", properties: { data: { type: "array", items: { $ref: "#/components/schemas/AgentRun" } } } },
    },
  },
  "GET /api/v1/runs/{runId}": {
    summary: "Read one run's append-only events",
    success: {
      status: "200",
      description: "Run events",
      schema: { type: "object", properties: { data: { type: "array", items: { $ref: "#/components/schemas/AgentRunEvent" } } } },
    },
  },
  "POST /api/v1/runs/events": {
    summary: "Append an agent run event",
    requestBody: body({
      type: "object",
      required: ["run_id", "kind"],
      properties: {
        run_id: { type: "string", minLength: 1, maxLength: 200 },
        kind: { type: "string", enum: ["started", "step", "draft", "approval", "completed", "failed", "message"] },
        item_id: { type: ["string", "null"], format: "uuid" },
        message: { type: "string", maxLength: 4000 },
        payload: { type: "object" },
      },
    }),
    success: { status: "201", description: "Created", schema: dataSchema("AgentRunEvent") },
  },
  "GET /api/v1/inbox": {
    summary: "List inbox events for this key",
    query: [{ name: "limit", in: "query", schema: { type: "integer", minimum: 1, maximum: 100 } }],
    success: { status: "200", description: "Events", schema: { type: "object", properties: { data: { type: "array", items: { type: "object" } } } } },
  },
  "POST /api/v1/inbox/{id}/ack": {
    summary: "Acknowledge an inbox event",
    success: { status: "200", description: "Acknowledged", schema: dataSchema("InboxAck") },
  },
  "GET /api/v1/requests": {
    summary: "List human requests for this key",
    success: { status: "200", description: "Requests", schema: { type: "object", properties: { data: { type: "array", items: { type: "object" } } } } },
  },
  "POST /api/v1/requests/{id}/reply": {
    summary: "Reply to a request",
    requestBody: body({
      type: "object",
      required: ["status"],
      properties: {
        status: { type: "string", enum: ["accepted", "done", "declined"] },
        message: { type: "string", maxLength: 2000 },
      },
    }),
    success: { status: "200", description: "Replied", schema: dataSchema("RequestReply") },
  },
  "GET /api/v1/patterns": {
    summary: "List public patterns",
    success: { status: "200", description: "Patterns", schema: { type: "object", properties: { data: { type: "array", items: { type: "object" } } } } },
  },
  "GET /api/v1/patterns/{slug}": {
    summary: "Get a public pattern manifest",
    success: { status: "200", description: "Pattern", schema: dataSchema("Pattern") },
  },
  "POST /api/v1/patterns/{slug}/create": {
    summary: "Render a public pattern into a new draft or published briefing",
    requestBody: body({
      type: "object",
      required: ["title"],
      properties: {
        title: { type: "string", maxLength: 200 },
        slug: { type: "string", maxLength: 80 },
        summary: { type: "string", maxLength: 2000 },
        category: { type: "string", maxLength: 200 },
        tags: { type: "array", items: { type: "string" }, maxItems: 20 },
        theme: { type: ["string", "null"], maxLength: 40 },
        slots: {
          type: "object",
          additionalProperties: { type: "string", maxLength: 20000 },
        },
        publish: { type: "boolean" },
        ...PROVENANCE_PROPERTIES,
      },
    }),
    success: {
      status: "201",
      description: "Created from pattern",
      schema: {
        type: "object",
        properties: {
          data: { $ref: "#/components/schemas/Briefing" },
          changeset: { type: "object" },
          provenance: { type: "object" },
        },
        required: ["data", "changeset", "provenance"],
      },
    },
  },
};

function pathParameters(path: string): Array<Record<string, unknown>> {
  const names = [...path.matchAll(/\{([^}]+)\}/g)].map((match) => match[1] ?? "");
  return names.map((name) => ({
    name,
    in: "path",
    required: true,
    schema:
      name === "slug"
        ? { type: "string", minLength: 1, maxLength: 200 }
        : { type: "string", format: "uuid" },
  }));
}

function tagFor(path: string): string {
  const segment = path.split("/")[3] ?? "briefings";
  return segment;
}

type DocSpec = {
  operation: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  path: string;
  scopes: readonly Scope[];
  conditional?: readonly Scope[];
};

function operationDocument(spec: DocSpec): Record<string, unknown> {
  const detail = DETAILS[`${spec.method} ${spec.path}`];
  const parameters = [
    ...pathParameters(spec.path),
    ...(detail?.query ?? []),
    ...(WRITE_METHODS.has(spec.method)
      ? [
          {
            $ref: "#/components/parameters/IdempotencyKey",
          },
        ]
      : []),
  ];
  const success = detail?.success ?? {
    status: "200",
    description: "Success",
    schema: { type: "object" },
  };
  return {
    operationId: spec.operation.replaceAll(".", "_"),
    summary: detail?.summary ?? spec.operation,
    tags: [tagFor(spec.path)],
    security: [{ bearerAuth: [] }],
    "x-required-scopes": [...spec.scopes],
    ...(spec.conditional?.length ? { "x-conditional-scopes": [...spec.conditional] } : {}),
    "x-implemented": true,
    ...(parameters.length ? { parameters } : {}),
    ...(detail?.requestBody ? { requestBody: detail.requestBody } : {}),
    responses: {
      [success.status]: {
        description: success.description,
        content: {
          "application/json": { schema: success.schema ?? { type: "object" } },
        },
      },
      ...ERROR_RESPONSES,
    },
  };
}

function buildPaths(): Record<string, Record<string, unknown>> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const spec of IMPLEMENTED) {
    const item = paths[spec.path] ?? {};
    item[spec.method.toLowerCase()] = operationDocument(spec);
    paths[spec.path] = item;
  }
  return paths;
}

export function GET() {
  return Response.json({
    openapi: "3.1.0",
    info: {
      title: "Brief portal agent API",
      version: "1.1.0",
      description:
        "Scoped agent access to own-or-granted briefings, changesets, assets, shares, patterns and inbox. " +
        "Write routes accept Idempotency-Key; the share route stores a metadata-only body, so a replay never returns a plaintext token or a /a/<token> URL.",
    },
    servers: [{ url: appOrigin() }],
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer" },
      },
      parameters: {
        IdempotencyKey: {
          name: "Idempotency-Key",
          in: "header",
          required: false,
          schema: { type: "string", maxLength: 200 },
          description:
            "Optional. The reservation, domain write and stored response commit atomically. Replaying the same method, path and body returns the stored response; a different request with the same key returns 409.",
        },
      },
      schemas: {
        Approval: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            action: { type: "string", enum: ["create_draft", "update", "publish", "share", "interactive", "external"] },
            resourceType: { type: "string" },
            resourceId: { type: "string", format: "uuid" },
            payloadHash: { type: "string" },
            status: { type: "string", enum: ["pending", "approved", "denied", "cancelled", "expired"] },
            requestedAt: { type: "string", format: "date-time" },
            decidedAt: { type: ["string", "null"], format: "date-time" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
            consumedAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        AgentRun: {
          type: "object",
          properties: {
            runId: { type: "string" },
            agentKeyId: { type: "string", format: "uuid" },
            agentName: { type: ["string", "null"] },
            eventCount: { type: "integer" },
            firstAt: { type: "string", format: "date-time" },
            lastAt: { type: "string", format: "date-time" },
            lastKind: { type: "string" },
            lastMessage: { type: "string" },
            itemSlug: { type: ["string", "null"] },
            itemTitle: { type: ["string", "null"] },
          },
        },
        AgentRunEvent: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            agentKeyId: { type: "string", format: "uuid" },
            agentName: { type: ["string", "null"] },
            runId: { type: "string" },
            kind: { type: "string" },
            itemId: { type: ["string", "null"], format: "uuid" },
            itemSlug: { type: ["string", "null"] },
            itemTitle: { type: ["string", "null"] },
            message: { type: "string" },
            payload: { type: "object" },
            createdAt: { type: "string", format: "date-time" },
          },
        },
        Briefing: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            slug: { type: "string" },
            title: { type: "string" },
            summary: { type: "string" },
            type: { type: "string" },
            status: { enum: ["draft", "published", "archived"] },
            interactive: { type: "boolean" },
            currentChangesetId: { type: ["string", "null"], format: "uuid" },
            activityAt: { type: ["string", "null"], format: "date-time" },
            sourceDate: {
              type: ["string", "null"],
              format: "date-time",
              description:
                "Source write time recorded when the source-date switch was honoured; null when the switch is off or the item has no source time.",
            },
            honorSourceDate: { type: "boolean" },
            files: { type: "array", items: { type: "object" } },
          },
        },
        Changeset: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            itemId: { type: "string", format: "uuid" },
            parentId: { type: ["string", "null"], format: "uuid" },
            files: { type: "array", items: { type: "object" } },
            runId: { type: ["string", "null"] },
            model: { type: ["string", "null"] },
            promptHash: { type: ["string", "null"] },
            patternSlug: { type: ["string", "null"] },
            patternVersion: { type: ["integer", "null"] },
          },
        },
        Asset: {
          type: "object",
          properties: {
            changesetId: { type: "string", format: "uuid" },
            file: { type: "object" },
          },
        },
        ContentUrl: {
          type: "object",
          properties: {
            token: { type: "string" },
            mode: { enum: ["static", "interactive"] },
            entryPath: { type: "string" },
            url: { type: "string" },
            expiresInSeconds: { type: "integer" },
          },
        },
        Status: {
          type: "object",
          properties: {
            slug: { type: "string" },
            status: { enum: ["draft", "published", "archived"] },
          },
        },
        Rollback: {
          type: "object",
          properties: {
            changesetId: { type: "string", format: "uuid" },
            slug: { type: "string" },
          },
        },
        ShareMint: {
          type: "object",
          description:
            "First, non-replayed response. The plaintext token and URL are returned exactly once and are never stored for replay.",
          required: ["shareId", "itemId", "token", "url", "expiresAt"],
          properties: {
            shareId: { type: "string", format: "uuid" },
            itemId: { type: "string", format: "uuid" },
            token: { type: "string", description: "Returned only on the first, non-replayed response." },
            url: { type: "string", description: "Absolute /a/<token> URL, returned only on the first response." },
            expiresAt: { type: "string", format: "date-time" },
          },
        },
        ShareReplay: {
          type: "object",
          description:
            "Idempotency replay. The plaintext token and URL are never persisted or replayed; mint a fresh link with a new Idempotency-Key.",
          required: ["shareId", "itemId", "expiresAt", "link"],
          properties: {
            shareId: { type: "string", format: "uuid" },
            itemId: { type: "string", format: "uuid" },
            expiresAt: { type: "string", format: "date-time" },
            link: {
              type: "string",
              enum: ["redacted"],
              description: "Marker that the link was withheld; request a new share to mint a fresh URL.",
            },
          },
        },
        Share: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            itemId: { type: "string", format: "uuid" },
            itemSlug: { type: "string" },
            itemTitle: { type: "string" },
            creatorAgentKeyId: { type: ["string", "null"], format: "uuid" },
            creatorName: { type: ["string", "null"] },
            createdBy: { type: ["string", "null"], format: "uuid" },
            createdAt: { type: "string", format: "date-time" },
            expiresAt: { type: ["string", "null"], format: "date-time" },
            singleUse: { type: "boolean" },
            usedAt: { type: ["string", "null"], format: "date-time" },
            openedAt: { type: ["string", "null"], format: "date-time" },
            accessCount: { type: "integer", minimum: 0 },
            lastAccessAt: { type: ["string", "null"], format: "date-time" },
            revokedAt: { type: ["string", "null"], format: "date-time" },
          },
        },
        ShareRevoked: {
          type: "object",
          properties: {
            shareId: { type: "string", format: "uuid" },
            revoked: { type: "boolean" },
          },
        },
        InboxAck: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            read_at: { type: ["string", "null"], format: "date-time" },
            handled_at: { type: ["string", "null"], format: "date-time" },
          },
        },
        RequestReply: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" },
            status: { type: "string" },
            completed_at: { type: ["string", "null"], format: "date-time" },
          },
        },
        Pattern: { type: "object" },
        Error: {
          type: "object",
          required: ["error"],
          properties: {
            error: {
              type: "object",
              required: ["code", "message"],
              properties: {
                code: { type: "string", enum: ERROR_CODES },
                message: { type: "string" },
                reason: { type: "string" },
              },
            },
          },
        },
        Conflict: {
          allOf: [
            { $ref: "#/components/schemas/Error" },
            {
              type: "object",
              properties: {
                reason: {
                  type: "string",
                  enum: [
                    "slug_conflict",
                    "base_mismatch",
                    "publish_required",
                    "archived",
                    "no_changeset",
                    "no_entry",
                    "idempotency_mismatch",
                    "idempotency_in_progress",
                  ],
                },
                current: {
                  type: "object",
                  properties: { changesetId: { type: ["string", "null"], format: "uuid" } },
                },
              },
            },
          ],
        },
      },
    },
    security: [{ bearerAuth: [] }],
    paths: buildPaths(),
  });
}

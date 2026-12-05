import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { authenticateAgent, type AgentIdentity } from "@/lib/agent";
import {
  baseChangesetIdSchema,
  provenanceFields,
  recordAgentAudit,
} from "@/lib/briefings";
import { appOrigin } from "@/lib/env";
import { ApiError, JSON_BODY_LIMIT_BYTES } from "@/lib/http";
import { authorizeOperation, type AgentOperation } from "@/lib/scopes";

/**
 * MCP wrapper over the scoped agent REST surface.
 *
 * The server is deliberately a thin adapter: every tool call is forwarded to
 * the existing `/api/v1/*` route with the caller's own bearer token. Route
 * authorization, item-level RLS, changesets, idempotency and access-log audit
 * therefore stay in one place. The wrapper adds only the MCP protocol, a
 * pre-flight scope check so a missing scope is a JSON-RPC error, and stable
 * error shaping.
 *
 * Transport: MCP Streamable HTTP, stateless, JSON responses (no SSE stream,
 * no session id, no resumability). See `docs/mcp.md`.
 */

export const MCP_SERVER_NAME = "brief-portal";
export const MCP_SERVER_VERSION = "1.0.0";
export const MCP_ENDPOINT = "/api/mcp";

/** Implementation-defined JSON-RPC errors in the -32000..-32099 range. */
export const MCP_ERROR_CODES = {
  unauthorized: -32001,
  insufficientScope: -32002,
  operationUnavailable: -32003,
  rateLimited: -32004,
} as const;

/**
 * A JSON-RPC body is larger than the REST body it wraps because of the
 * envelope and the `content_base64` field. The transport enforces this cap
 * before parsing; the wrapped REST route enforces its own tighter cap.
 */
export const MAX_MCP_BODY_BYTES = JSON_BODY_LIMIT_BYTES + 1024 * 1024;

/** Upstream REST calls are bounded so one tool call cannot hang a function. */
export const UPSTREAM_TIMEOUT_MS = 30_000;

const MAX_ARGUMENT_ELEMENTS = 10_000;
const MAX_ARGUMENT_DEPTH = 8;

const ITEM_TYPES = [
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
] as const;

const ITEM_TYPE_JSON = { type: "string", enum: [...ITEM_TYPES] };

const PROVENANCE_JSON = {
  run_id: { type: "string", minLength: 1, maxLength: 200 },
  model: { type: "string", minLength: 1, maxLength: 120 },
  prompt_hash: { type: "string", minLength: 1, maxLength: 128 },
  pattern_slug: { type: "string", minLength: 1, maxLength: 120 },
  pattern_version: { type: "integer", minimum: 0, maximum: 1_000_000 },
} as const;

/**
 * Create-from-pattern sets `pattern_slug` and `pattern_version` from the
 * selected pattern, so only these provenance fields come from the caller.
 */
const PATTERN_PROVENANCE_JSON = {
  run_id: PROVENANCE_JSON.run_id,
  model: PROVENANCE_JSON.model,
  prompt_hash: PROVENANCE_JSON.prompt_hash,
} as const;

const PATTERN_PROVENANCE_FIELDS = {
  run_id: provenanceFields.run_id,
  model: provenanceFields.model,
  prompt_hash: provenanceFields.prompt_hash,
};

const READ_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const WRITE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

type ToolArgs = Record<string, unknown>;
type RestMethod = "GET" | "POST" | "PUT" | "DELETE";

type RestCall = {
  readonly method: RestMethod;
  readonly path: string;
  readonly query?: Record<string, unknown>;
  readonly body?: unknown;
  /**
   * A 405 from the REST route becomes a JSON-RPC `operation_unavailable`
   * instead of a tool error. Used for the documented-but-not-yet-implemented
   * `POST /api/v1/requests`.
   */
  readonly missingOperation?: boolean;
};

type McpTool = {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: ToolAnnotations;
  readonly argsSchema: z.ZodTypeAny;
  /** Route-level operation from `lib/scopes.ts`; item checks stay in REST/RLS. */
  readonly operation?: AgentOperation;
  readonly run: (args: ToolArgs, context: ToolContext) => Promise<CallToolResult>;
};

type ToolContext = {
  readonly agent: AgentIdentity;
  readonly request: Request;
};

/**
 * Operations named by the product contract that do not exist on the REST
 * surface yet. They are documented in `docs/mcp.md` so a future route can be
 * wired without silently changing the MCP contract.
 */
export const MCP_MISSING_OPERATIONS = [

] as const;

function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): Record<string, unknown> {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required,
  };
}

function stringProperty(maxLength: number, minLength = 0): Record<string, unknown> {
  return minLength > 0
    ? { type: "string", minLength, maxLength }
    : { type: "string", maxLength };
}

function nullableStringProperty(maxLength: number): Record<string, unknown> {
  return { type: ["string", "null"], maxLength };
}

function slugProperties(): Record<string, unknown> {
  return { slug: stringProperty(200, 1) };
}

function formatZodIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length ? issue.path.join(".") : "arguments";
      return `${path}: ${issue.message}`;
    })
    .join("; ")
    .slice(0, 1000);
}

function safeStringify(value: unknown): string {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? "null" : text;
  } catch {
    return '{"error":{"code":"unserializable_result","message":"The result could not be serialized."}}';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toolSuccess(body: unknown): CallToolResult {
  const result: CallToolResult = {
    content: [{ type: "text", text: safeStringify(body) }],
  };
  if (isRecord(body)) result.structuredContent = body;
  return result;
}

function toolError(
  code: string,
  message: string,
  status: number,
): CallToolResult {
  const body = { error: { code, message, status } };
  return {
    content: [{ type: "text", text: safeStringify(body) }],
    structuredContent: body,
    isError: true,
  };
}

function restErrorMessage(status: number): { code: string; message: string } {
  switch (status) {
    case 401:
      return { code: "unauthorized", message: "A valid agent key is required." };
    case 403:
      return { code: "insufficient_scope", message: "This key does not have the required scope." };
    case 404:
      return { code: "not_found", message: "Not found." };
    case 405:
      return {
        code: "operation_unavailable",
        message: "The underlying REST operation is not implemented.",
      };
    case 409:
      return { code: "conflict", message: "The request conflicts with the current state." };
    case 413:
      return { code: "payload_too_large", message: "The request body is too large." };
    case 429:
      return { code: "rate_limited", message: "Too many requests." };
    default:
      return { code: "request_failed", message: "The request failed." };
  }
}

function parseRestError(status: number, parsed: unknown): { code: string; message: string } {
  if (isRecord(parsed) && isRecord(parsed.error)) {
    const { code, message } = parsed.error;
    if (typeof code === "string" && typeof message === "string") {
      return { code, message };
    }
  }
  return restErrorMessage(status);
}

/**
 * Bound the shape as well as the byte size. The transport caps the body at
 * `MAX_MCP_BODY_BYTES`; this stops a compact but deeply nested argument object
 * from becoming a traversal or validation problem.
 */
function assertBoundedArguments(value: unknown): void {
  let count = 0;

  const visit = (node: unknown, depth: number): void => {
    if (depth > MAX_ARGUMENT_DEPTH) {
      throw new McpError(ErrorCode.InvalidParams, "Tool arguments are nested too deeply.", {
        code: "invalid_arguments",
      });
    }
    if (Array.isArray(node)) {
      count += node.length;
      if (count > MAX_ARGUMENT_ELEMENTS) {
        throw new McpError(ErrorCode.InvalidParams, "Tool arguments are too large.", {
          code: "invalid_arguments",
        });
      }
      for (const entry of node) visit(entry, depth + 1);
      return;
    }
    if (isRecord(node)) {
      const entries = Object.entries(node);
      count += entries.length;
      if (count > MAX_ARGUMENT_ELEMENTS) {
        throw new McpError(ErrorCode.InvalidParams, "Tool arguments are too large.", {
          code: "invalid_arguments",
        });
      }
      for (const [, entry] of entries) visit(entry, depth + 1);
    }
  };

  visit(value, 0);
}

async function auditMcpFailure(
  context: ToolContext,
  tool: string,
  status: number,
  code: string,
): Promise<void> {
  await recordAgentAudit(context.agent, context.request, "mcp.tool", status, {
    detail: { tool, code },
  });
}

async function callRest(
  context: ToolContext,
  tool: string,
  call: RestCall,
): Promise<CallToolResult> {
  let base: string;
  try {
    // Vercel uses APP_ORIGIN. Behind Caddy the app container cannot reach the
    // public origin, so the compose stack can set an internal service origin.
    base = (process.env.MCP_INTERNAL_ORIGIN?.trim() || appOrigin()).replace(/\/+$/, "");
  } catch (error) {
    console.error("mcp app origin unavailable", error);
    await auditMcpFailure(context, tool, 500, "configuration_error");
    return toolError("configuration_error", "The portal is not configured.", 500);
  }

  let url: URL;
  try {
    url = new URL(call.path, `${base}/`);
  } catch (error) {
    console.error("mcp internal origin is invalid", error);
    await auditMcpFailure(context, tool, 500, "configuration_error");
    return toolError("configuration_error", "The portal is not configured.", 500);
  }
  if (call.query) {
    for (const [key, raw] of Object.entries(call.query)) {
      if (raw === undefined || raw === null || raw === "") continue;
      url.searchParams.set(key, String(raw));
    }
  }

  const headers = new Headers();
  const authorization = context.request.headers.get("authorization");
  if (authorization) headers.set("authorization", authorization);
  headers.set("accept", "application/json");

  const idempotencyKey = context.request.headers.get("idempotency-key");
  if (idempotencyKey) headers.set("idempotency-key", idempotencyKey);
  const forwardedFor = context.request.headers.get("x-forwarded-for");
  if (forwardedFor) headers.set("x-forwarded-for", forwardedFor);
  const realIp = context.request.headers.get("x-real-ip");
  if (realIp) headers.set("x-real-ip", realIp);

  let body: string | undefined;
  if (call.body !== undefined) {
    headers.set("content-type", "application/json");
    body = safeStringify(call.body);
  }

  let response: Response;
  try {
    response = await fetch(url, {
      method: call.method,
      headers,
      body,
      cache: "no-store",
      redirect: "manual",
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === "TimeoutError";
    await auditMcpFailure(
      context,
      tool,
      timedOut ? 504 : 503,
      timedOut ? "upstream_timeout" : "upstream_unavailable",
    );
    return timedOut
      ? toolError("upstream_timeout", "The portal API did not answer in time.", 504)
      : toolError("upstream_unavailable", "The portal API is unavailable.", 503);
  }

  const text = await response.text();
  let parsed: unknown = null;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }

  if (!response.ok) {
    if (response.status === 405 && call.missingOperation) {
      await auditMcpFailure(context, tool, 501, "operation_unavailable");
      throw new McpError(
        MCP_ERROR_CODES.operationUnavailable,
        `The underlying REST operation is not implemented: ${call.method} ${call.path}.`,
        { code: "operation_unavailable", operation: `${call.method} ${call.path}` },
      );
    }
    const error = parseRestError(response.status, parsed);
    return toolError(error.code, error.message, response.status);
  }

  if (parsed === null) {
    await auditMcpFailure(context, tool, 502, "invalid_upstream_response");
    return toolError(
      "invalid_upstream_response",
      "The portal API returned an invalid response.",
      502,
    );
  }

  return toolSuccess(parsed);
}

function restPath(...segments: string[]): string {
  return segments.map((segment) => encodeURIComponent(segment)).join("/");
}

const TOOLS: readonly McpTool[] = [
  {
    name: "list_briefings",
    description:
      "List readable briefings: own items, explicit grants, and published items when the key has the library scope. Read scope.",
    inputSchema: objectSchema({
      q: stringProperty(200),
      limit: { type: "integer", minimum: 1, maximum: 100 },
      cursor: { type: "string", maxLength: 100, format: "date-time" },
    }),
    annotations: READ_ANNOTATIONS,
    argsSchema: z
      .object({
        q: z.string().max(200).optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        cursor: z
          .string()
          .max(100)
          .refine((value) => !Number.isNaN(Date.parse(value)), "cursor must be an ISO timestamp")
          .optional(),
      })
      .strict(),
    operation: "briefings.list",
    run: (args, context) =>
      callRest(context, "list_briefings", {
        method: "GET",
        path: "/api/v1/briefings",
        query: { q: args.q, limit: args.limit, cursor: args.cursor },
      }),
  },
  {
    name: "get_briefing",
    description:
      "Get one readable briefing with its current changeset manifest. Read scope. Does not return content bytes.",
    inputSchema: objectSchema(slugProperties(), ["slug"]),
    annotations: READ_ANNOTATIONS,
    argsSchema: z.object({ slug: z.string().min(1).max(200) }).strict(),
    operation: "briefings.get",
    run: (args, context) =>
      callRest(context, "get_briefing", {
        method: "GET",
        path: `/api/v1/briefings/${restPath(String(args.slug))}`,
      }),
  },
  {
    name: "create_briefing",
    description:
      "Create a draft changeset from HTML. Content scope; interactive=true adds the interactive scope and publish=true adds the publish scope. Draft unless publish=true. honor_source_date is the per-item source-date switch and rides on create only.",
    inputSchema: objectSchema(
      {
        slug: stringProperty(80, 1),
        title: stringProperty(200, 1),
        summary: stringProperty(2000),
        type: ITEM_TYPE_JSON,
        category: stringProperty(200),
        tags: {
          type: "array",
          maxItems: 20,
          items: stringProperty(40, 1),
        },
        theme: nullableStringProperty(40),
        interactive: { type: "boolean" },
        html: { type: "string", minLength: 1 },
        publish: { type: "boolean" },
        honor_source_date: {
          type: "boolean",
          description:
            "Per-item source-date switch (0020). When true and the item has a source write time, the item starts at that time instead of its arrival time. Create-only.",
        },
        ...PROVENANCE_JSON,
      },
      ["title", "html"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        slug: z.string().min(1).max(80).optional(),
        title: z.string().min(1).max(200),
        summary: z.string().max(2000).optional(),
        type: z.enum(ITEM_TYPES).optional(),
        category: z.string().max(200).optional(),
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
        theme: z.string().max(40).nullable().optional(),
        interactive: z.boolean().optional(),
        html: z.string().min(1),
        publish: z.boolean().optional(),
        honor_source_date: z.boolean().optional(),
        ...provenanceFields,
      })
      .strict(),
    operation: "briefings.create",
    run: (args, context) => {
      // The MCP surface speaks snake_case; the REST contract names the field
      // honorSourceDate (briefing-portal#20). Map it here so the create path
      // stays the only writer.
      const { honor_source_date, ...body } = args;
      return callRest(context, "create_briefing", {
        method: "POST",
        path: "/api/v1/briefings",
        body:
          honor_source_date === undefined
            ? body
            : { ...body, honorSourceDate: honor_source_date },
      });
    },
  },
  {
    name: "update_briefing",
    description:
      "Create a new immutable changeset for an own briefing. Content scope; a published item also needs publish. Use base_changeset_id for compare-and-swap.",
    inputSchema: objectSchema(
      {
        slug: stringProperty(200, 1),
        title: stringProperty(200, 1),
        summary: stringProperty(2000),
        type: ITEM_TYPE_JSON,
        category: stringProperty(200),
        tags: {
          type: "array",
          maxItems: 20,
          items: stringProperty(40, 1),
        },
        theme: nullableStringProperty(40),
        interactive: { type: "boolean" },
        html: { type: "string", minLength: 1 },
        publish: { type: "boolean" },
        base_changeset_id: { type: ["string", "null"], format: "uuid" },
        ...PROVENANCE_JSON,
      },
      ["slug", "title", "html"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        slug: z.string().min(1).max(200),
        title: z.string().min(1).max(200),
        summary: z.string().max(2000).optional(),
        type: z.enum(ITEM_TYPES).optional(),
        category: z.string().max(200).optional(),
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
        theme: z.string().max(40).nullable().optional(),
        interactive: z.boolean().optional(),
        html: z.string().min(1),
        publish: z.boolean().optional(),
        base_changeset_id: baseChangesetIdSchema,
        ...provenanceFields,
      })
      .strict(),
    operation: "briefings.update",
    run: (args, context) => {
      const { slug, ...body } = args;
      return callRest(context, "update_briefing", {
        method: "PUT",
        path: `/api/v1/briefings/${restPath(String(slug))}`,
        body,
      });
    },
  },
  {
    name: "upload_asset",
    description:
      "Attach one base64 bundle file to an own briefing. Assets scope. At most ~8 MiB decoded per file; the REST body cap is 11 MiB.",
    inputSchema: objectSchema(
      {
        slug: stringProperty(200, 1),
        path: stringProperty(500, 1),
        content_base64: { type: "string", minLength: 1, maxLength: 12 * 1024 * 1024 },
        content_type: stringProperty(120),
        base_changeset_id: { type: ["string", "null"], format: "uuid" },
        ...PROVENANCE_JSON,
      },
      ["slug", "path", "content_base64"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        slug: z.string().min(1).max(200),
        path: z.string().min(1).max(500),
        content_base64: z
          .string()
          .min(1)
          .max(12 * 1024 * 1024)
          .regex(/^[A-Za-z0-9+/]*={0,2}$/, "content_base64 must be base64"),
        content_type: z.string().max(120).optional(),
        base_changeset_id: baseChangesetIdSchema,
        ...provenanceFields,
      })
      .strict(),
    operation: "briefings.assets",
    run: (args, context) => {
      const { slug, ...body } = args;
      return callRest(context, "upload_asset", {
        method: "POST",
        path: `/api/v1/briefings/${restPath(String(slug))}/assets`,
        body,
      });
    },
  },
  {
    name: "publish_briefing",
    description:
      "Publish an own draft, keeping an already published item live. Publish scope only; content is not required.",
    inputSchema: objectSchema(slugProperties(), ["slug"]),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z.object({ slug: z.string().min(1).max(200) }).strict(),
    operation: "briefings.publish",
    run: (args, context) =>
      callRest(context, "publish_briefing", {
        method: "POST",
        path: `/api/v1/briefings/${restPath(String(args.slug))}/publish`,
      }),
  },
  {
    name: "mint_share",
    description:
      "Mint a scoped, expiring share link for an own item. Share scope. The link is returned once; an idempotent replay is redacted.",
    inputSchema: objectSchema(
      {
        slug: stringProperty(200, 1),
        days: { type: "integer", minimum: 1, maximum: 90 },
      },
      ["slug"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        slug: z.string().min(1).max(200),
        days: z.coerce.number().int().min(1).max(90).optional(),
      })
      .strict(),
    operation: "briefings.share",
    run: (args, context) =>
      callRest(context, "mint_share", {
        method: "POST",
        path: `/api/v1/briefings/${restPath(String(args.slug))}/share`,
        body: { days: args.days },
      }),
  },
  {
    name: "list_patterns",
    description: "List public patterns with their manifests. Read scope.",
    inputSchema: objectSchema({}),
    annotations: READ_ANNOTATIONS,
    argsSchema: z.object({}).strict(),
    operation: "patterns.list",
    run: (_args, context) =>
      callRest(context, "list_patterns", {
        method: "GET",
        path: "/api/v1/patterns",
      }),
  },
  {
    name: "get_pattern",
    description: "Get one public pattern with its manifest and files. Read scope.",
    inputSchema: objectSchema(slugProperties(), ["slug"]),
    annotations: READ_ANNOTATIONS,
    argsSchema: z.object({ slug: z.string().min(1).max(200) }).strict(),
    operation: "patterns.get",
    run: (args, context) =>
      callRest(context, "get_pattern", {
        method: "GET",
        path: `/api/v1/patterns/${restPath(String(args.slug))}`,
      }),
  },
  {
    name: "create_from_pattern",
    description:
      "Render a public pattern with the supplied slots and store a draft changeset. Content scope; publish=true adds the publish scope. `pattern_slug` selects the pattern; optional `slug` names the new briefing.",
    inputSchema: objectSchema(
      {
        pattern_slug: stringProperty(200, 1),
        title: stringProperty(200, 1),
        slug: stringProperty(80, 1),
        summary: stringProperty(2000),
        category: stringProperty(200),
        tags: {
          type: "array",
          maxItems: 20,
          items: stringProperty(40, 1),
        },
        theme: stringProperty(40),
        slots: {
          type: "object",
          propertyNames: { type: "string", maxLength: 80 },
          additionalProperties: { type: "string", maxLength: 20_000 },
        },
        publish: { type: "boolean" },
        ...PATTERN_PROVENANCE_JSON,
      },
      ["pattern_slug", "title"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        pattern_slug: z.string().min(1).max(200),
        title: z.string().min(1).max(200),
        slug: z.string().min(1).max(80).optional(),
        summary: z.string().max(2000).optional(),
        category: z.string().max(200).optional(),
        tags: z.array(z.string().min(1).max(40)).max(20).optional(),
        theme: z.string().max(40).optional(),
        slots: z
          .record(z.string().max(80), z.string().max(20_000))
          .optional(),
        publish: z.boolean().optional(),
        ...PATTERN_PROVENANCE_FIELDS,
      })
      .strict(),
    operation: "patterns.create",
    run: (args, context) => {
      const { pattern_slug, ...body } = args;
      return callRest(context, "create_from_pattern", {
        method: "POST",
        path: `/api/v1/patterns/${restPath(String(pattern_slug))}/create`,
        body,
      });
    },
  },
  {
    name: "get_inbox",
    description:
      "List this key's inbox events, newest first, including requests and their item slugs. Inbox scope.",
    inputSchema: objectSchema({
      limit: { type: "integer", minimum: 1, maximum: 100 },
    }),
    annotations: READ_ANNOTATIONS,
    argsSchema: z
      .object({ limit: z.coerce.number().int().min(1).max(100).optional() })
      .strict(),
    operation: "inbox.list",
    run: (args, context) =>
      callRest(context, "get_inbox", {
        method: "GET",
        path: "/api/v1/inbox",
        query: { limit: args.limit },
      }),
  },
  {
    name: "ack_inbox",
    description: "Mark one inbox event read and handled. Inbox scope. Idempotent.",
    inputSchema: objectSchema(
      { id: { type: "string", format: "uuid" } },
      ["id"],
    ),
    annotations: {
      ...WRITE_ANNOTATIONS,
      idempotentHint: true,
    },
    argsSchema: z.object({ id: z.string().uuid() }).strict(),
    operation: "inbox.ack",
    run: (args, context) =>
      callRest(context, "ack_inbox", {
        method: "POST",
        path: `/api/v1/inbox/${restPath(String(args.id))}/ack`,
      }),
  },
  {
    name: "send_request",
    description:
      "Create a request for this agent key (pattern, theme, prompt). Inbox scope. The owner sees it in Workbench; poll GET /api/v1/requests for status.",
    inputSchema: objectSchema(
      {
        pattern_slug: stringProperty(120, 1),
        theme: nullableStringProperty(40),
        prompt: stringProperty(4000, 10),
      },
      ["prompt"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        pattern_slug: z.string().min(1).max(120).optional(),
        theme: z.string().max(40).nullable().optional(),
        prompt: z.string().trim().min(10).max(4000),
      })
      .strict(),
    operation: "requests.create",
    run: (args, context) =>
      callRest(context, "send_request", {
        method: "POST",
        path: "/api/v1/requests",
        body: args,
      }),
  },
  {
    name: "reply_to_request",
    description:
      "Reply to a human request with accepted, done or declined and an optional message. Inbox scope.",
    inputSchema: objectSchema(
      {
        id: { type: "string", format: "uuid" },
        status: { type: "string", enum: ["accepted", "done", "declined"] },
        message: stringProperty(2000),
      },
      ["id", "status"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        id: z.string().uuid(),
        status: z.enum(["accepted", "done", "declined"]),
        message: z.string().max(2000).optional(),
      })
      .strict(),
    operation: "requests.reply",
    run: (args, context) => {
      const { id, ...body } = args;
      return callRest(context, "reply_to_request", {
        method: "POST",
        path: `/api/v1/requests/${restPath(String(id))}/reply`,
        body,
      });
    },
  },
  {
    name: "list_runs",
    description: "List this key's recent agent run summaries. Read scope.",
    inputSchema: objectSchema({ limit: { type: "integer", minimum: 1, maximum: 100 } }),
    annotations: READ_ANNOTATIONS,
    argsSchema: z.object({ limit: z.coerce.number().int().min(1).max(100).optional() }).strict(),
    operation: "runs.list",
    run: (args, context) =>
      callRest(context, "list_runs", {
        method: "GET",
        path: "/api/v1/runs",
        query: { limit: args.limit },
      }),
  },
  {
    name: "get_run",
    description: "Read one agent run's append-only event stream. Read scope.",
    inputSchema: objectSchema({ run_id: stringProperty(200, 1) }, ["run_id"]),
    annotations: READ_ANNOTATIONS,
    argsSchema: z.object({ run_id: z.string().min(1).max(200) }).strict(),
    operation: "runs.get",
    run: (args, context) =>
      callRest(context, "get_run", {
        method: "GET",
        path: `/api/v1/runs/${restPath(String(args.run_id))}`,
      }),
  },
  {
    name: "append_run_event",
    description: "Append one explicit event to a named agent run. Content scope.",
    inputSchema: objectSchema(
      {
        run_id: stringProperty(200, 1),
        kind: {
          type: "string",
          enum: ["started", "step", "draft", "approval", "completed", "failed", "message"],
        },
        item_id: { type: ["string", "null"], format: "uuid" },
        message: stringProperty(4000),
        payload: { type: "object" },
      },
      ["run_id", "kind"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        run_id: z.string().min(1).max(200),
        kind: z.enum(["started", "step", "draft", "approval", "completed", "failed", "message"]),
        item_id: z.string().uuid().nullable().optional(),
        message: z.string().max(4000).optional(),
        payload: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    operation: "runs.events",
    run: (args, context) =>
      callRest(context, "append_run_event", {
        method: "POST",
        path: "/api/v1/runs/events",
        body: args,
      }),
  },
  {
    name: "list_approvals",
    description:
      "List this key's approval requests, including pending and terminal history. Use before retrying an ask action.",
    inputSchema: objectSchema({
      status: {
        type: "string",
        enum: ["pending", "approved", "denied", "cancelled", "expired"],
      },
      limit: { type: "integer", minimum: 1, maximum: 200 },
    }),
    annotations: READ_ANNOTATIONS,
    argsSchema: z
      .object({
        status: z.enum(["pending", "approved", "denied", "cancelled", "expired"]).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      })
      .strict(),
    operation: "approvals.list",
    run: (args, context) =>
      callRest(context, "list_approvals", {
        method: "GET",
        path: "/api/v1/approvals",
        query: { status: args.status, limit: args.limit },
      }),
  },
  {
    name: "create_approval",
    description:
      "Create a payload-bound approval request for one exact method/path/body hash. The owner reviews it in Workbench; retry with the matching x-approval-id after approval.",
    inputSchema: objectSchema(
      {
        action: {
          type: "string",
          enum: ["create_draft", "update", "publish", "share", "interactive", "external"],
        },
        resource_type: stringProperty(64, 1),
        resource_id: { type: "string", format: "uuid" },
        method: { type: "string", enum: ["POST", "PUT", "PATCH", "DELETE"] },
        path: stringProperty(500, 1),
        payload_hash: { type: "string", pattern: "^[0-9a-fA-F]{64}$" },
        expires_in_seconds: { type: "integer", minimum: 60, maximum: 2592000 },
      },
      ["action", "resource_type", "resource_id", "method", "path", "payload_hash"],
    ),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z
      .object({
        action: z.enum(["create_draft", "update", "publish", "share", "interactive", "external"]),
        resource_type: z.string().trim().min(1).max(64),
        resource_id: z.string().uuid(),
        method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
        path: z.string().trim().min(1).max(500).startsWith("/api/v1/"),
        payload_hash: z.string().regex(/^[0-9a-f]{64}$/i),
        expires_in_seconds: z.number().int().min(60).max(2592000).optional(),
      })
      .strict(),
    operation: "approvals.create",
    run: (args, context) =>
      callRest(context, "create_approval", {
        method: "POST",
        path: "/api/v1/approvals",
        body: args,
      }),
  },
  {
    name: "cancel_approval",
    description: "Cancel this key's pending approval request. Idempotent for terminal requests.",
    inputSchema: objectSchema({ id: { type: "string", format: "uuid" } }, ["id"]),
    annotations: WRITE_ANNOTATIONS,
    argsSchema: z.object({ id: z.string().uuid() }).strict(),
    operation: "approvals.cancel",
    run: (args, context) =>
      callRest(context, "cancel_approval", {
        method: "DELETE",
        path: `/api/v1/approvals/${restPath(String(args.id))}`,
      }),
  },
];

const TOOL_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));

function toolDescriptor(tool: McpTool): Tool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema as unknown as Tool["inputSchema"],
    annotations: tool.annotations,
  };
}

async function handleToolCall(
  params: { name: string; arguments?: Record<string, unknown> },
  context: ToolContext,
): Promise<CallToolResult> {
  const requestedName = params.name.slice(0, 200);
  const tool = TOOL_BY_NAME.get(requestedName);
  if (!tool) {
    await auditMcpFailure(context, requestedName, 404, "unknown_tool");
    throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${requestedName}`, {
      code: "unknown_tool",
    });
  }

  const raw = params.arguments ?? {};
  try {
    assertBoundedArguments(raw);
  } catch (error) {
    await auditMcpFailure(context, tool.name, 400, "invalid_arguments");
    throw error;
  }

  const parsed = tool.argsSchema.safeParse(raw);
  if (!parsed.success) {
    await auditMcpFailure(context, tool.name, 400, "invalid_arguments");
    throw new McpError(
      ErrorCode.InvalidParams,
      `Invalid arguments for ${tool.name}: ${formatZodIssues(parsed.error)}`,
      { code: "invalid_arguments" },
    );
  }
  const args = parsed.data as ToolArgs;

  if (tool.operation) {
    const authorization = authorizeOperation(context.agent.scopes, tool.operation, {
      interactive: args.interactive === true,
      publish: args.publish === true,
    });
    if (!authorization.allowed) {
      await auditMcpFailure(context, tool.name, 403, "insufficient_scope");
      throw new McpError(
        MCP_ERROR_CODES.insufficientScope,
        `This key lacks the required scope: ${authorization.missing.join(", ")}.`,
        { code: "insufficient_scope", missing: authorization.missing },
      );
    }
  }

  return tool.run(args, context);
}

function createServer(context: ToolContext): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "The portal runs no model. These tools wrap the scoped agent REST API. " +
        "Reads are own items plus explicit grants by default; the library scope adds " +
        "published items. Publish, share and interactive content stay on items this " +
        "key created. Writes are immutable changesets.",
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(toolDescriptor),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (call) =>
    handleToolCall(call.params, context),
  );

  return server;
}

/** JSON-RPC error envelope used for HTTP-level failures (before the transport). */
export function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
  data?: unknown,
  headers?: HeadersInit,
): Response {
  const responseHeaders = new Headers(headers);
  responseHeaders.set("content-type", "application/json; charset=utf-8");
  responseHeaders.set("cache-control", "no-store");
  const error: Record<string, unknown> = { code, message };
  if (data !== undefined) error.data = data;
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error }),
    { status, headers: responseHeaders },
  );
}

/** GET and DELETE are not part of the stateless Streamable HTTP surface. */
export function mcpMethodNotAllowed(): Response {
  return jsonRpcErrorResponse(
    405,
    -32000,
    "Method not allowed. Use POST for MCP Streamable HTTP.",
    { code: "method_not_allowed" },
    { Allow: "POST" },
  );
}

/**
 * The route entry point. Authentication happens before any body is parsed so
 * an unauthenticated caller cannot use the MCP transport as a parser oracle.
 */
export async function handleMcpRequest(request: Request): Promise<Response> {
  let agent: AgentIdentity;
  try {
    // The MCP transport is always POST, but a tool call may be a read. Charge
    // the handshake against the request budget only; the wrapped REST call
    // spends its real method's read/write budget.
    const authRequest = new Request(request.url, {
      method: "GET",
      headers: request.headers,
    });
    const authenticated = await authenticateAgent(authRequest);
    if (!authenticated) {
      return jsonRpcErrorResponse(
        401,
        MCP_ERROR_CODES.unauthorized,
        "A valid agent key is required.",
        { code: "unauthorized" },
        { "WWW-Authenticate": 'Bearer realm="agent"' },
      );
    }
    agent = authenticated;
  } catch (error) {
    if (error instanceof ApiError) {
      const code =
        error.code === "rate_limited"
          ? MCP_ERROR_CODES.rateLimited
          : MCP_ERROR_CODES.unauthorized;
      return jsonRpcErrorResponse(
        error.status,
        code,
        error.message,
        { code: error.code },
        error.headers,
      );
    }
    console.error("mcp authentication failed", error);
    return jsonRpcErrorResponse(
      500,
      ErrorCode.InternalError,
      "Authentication failed.",
      { code: "internal_error" },
    );
  }

  const context: ToolContext = { agent, request };

  try {
    const server = createServer(context);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_MCP_BODY_BYTES,
    });
    await server.connect(transport);
    return await transport.handleRequest(request);
  } catch (error) {
    console.error("mcp request failed", error);
    return jsonRpcErrorResponse(
      500,
      ErrorCode.InternalError,
      "The MCP request failed.",
      { code: "internal_error" },
    );
  }
}

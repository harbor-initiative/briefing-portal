import { z } from "zod";
import { agentFromRequest, runAgentRoute } from "@/lib/briefings";
import {
  APPROVAL_ACTIONS,
  APPROVAL_STATUSES,
  approvalActionScope,
  createApprovalRequest,
  listAgentApprovalRequests,
} from "@/lib/approvals";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const HASH = /^[0-9a-f]{64}$/i;

const requestSchema = z
  .object({
    action: z.enum(APPROVAL_ACTIONS),
    resource_type: z.string().trim().min(1).max(64),
    resource_id: z.string().uuid(),
    method: z.enum(["POST", "PUT", "PATCH", "DELETE"]),
    path: z.string().trim().min(1).max(500).startsWith("/api/v1/"),
    payload_hash: z.string().regex(HASH, "payload_hash must be a SHA-256 hex digest"),
    expires_in_seconds: z.number().int().min(60).max(30 * 24 * 60 * 60).optional(),
  })
  .strict();

const listQuery = z.object({
  status: z.enum(APPROVAL_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.trim() ? value : undefined;
}

function requireActionScope(agent: { scopes: string[] }, action: string): void {
  const scope = approvalActionScope(action as (typeof APPROVAL_ACTIONS)[number]);
  if (scope && !agent.scopes.includes(scope)) {
    throw new ApiError(403, "insufficient_scope", `This key lacks the ${scope} scope.`);
  }
}

/**
 * Resolve the resource from the path instead of trusting an agent-supplied id.
 * The owner must see the item or request the retry will actually touch.
 */
async function resourceFromPath(
  agentId: string,
  path: string,
): Promise<string | null> {
  const segments = new URL(path, "http://approval.invalid").pathname
    .split("/")
    .filter(Boolean);
  if (segments[0] === "briefings" && segments[1]) {
    return withAgent(agentId, async (client) => {
      const result = await client.query<{ id: string }>(
        "select id from items where slug = $1 and tombstoned_at is null limit 1",
        [segments[1]],
      );
      return result.rows[0]?.id ?? null;
    });
  }
  if (segments[0] === "requests" && segments[1]) {
    return withAgent(agentId, async (client) => {
      const result = await client.query<{ id: string }>(
        "select id from agent_requests where id::text = $1 and agent_key_id = $2::uuid limit 1",
        [segments[1], agentId],
      );
      return result.rows[0]?.id ?? null;
    });
  }
  return null;
}

/**
 * The agent's approval inbox. Requests are scoped to the authenticated key;
 * the owner reviews the same rows in Workbench.
 */
export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "approvals.list", async () => {
      const url = new URL(request.url);
      const parsed = listQuery.safeParse({
        status: queryParam(url, "status"),
        limit: queryParam(url, "limit"),
      });
      if (!parsed.success) {
        throw new ApiError(
          400,
          "invalid_request",
          parsed.error.issues.map((issue) => issue.message).join("; "),
        );
      }
      const requests = await listAgentApprovalRequests(agent.id, parsed.data);
      return jsonResponse({ data: requests });
    });
  });
}

/**
 * Create an approval request for one exact method/path/body. The payload hash
 * is computed by the agent over the retry request; the server recomputes it
 * before consuming the approved row. A `blocked` action cannot create a row.
 */
export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "approvals.create", async () => {
      const body = await readJson(request, requestSchema);
      requireActionScope(agent, body.action);
      const derived = await resourceFromPath(agent.id, body.path);
      const expectsTarget = /^\/api\/v1\/(briefings|requests)\/[^/]+/.test(
        new URL(body.path, "http://approval.invalid").pathname,
      );
      if (expectsTarget && !derived) {
        throw new ApiError(404, "not_found", "The item or request in path was not found.");
      }
      if (derived && derived !== body.resource_id) {
        throw new ApiError(
          400,
          "invalid_request",
          "resource_id does not match the item or request in path.",
        );
      }
      const approval = await createApprovalRequest(agent.id, {
        action: body.action,
        resourceType: body.resource_type,
        resourceId: derived ?? body.resource_id,
        payloadHash: body.payload_hash,
        expiresInSeconds: body.expires_in_seconds,
      });
      return jsonResponse({ data: approval }, 201);
    });
  });
}

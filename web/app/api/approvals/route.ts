import { z } from "zod";
import {
  APPROVAL_STATUSES,
  decideApproval,
  listApprovalRequests,
} from "@/lib/approvals";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";
import type { SessionUser } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 8 * 1024;

const listQuerySchema = z.object({
  status: z.enum(APPROVAL_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const decisionSchema = z
  .object({
    id: z.string().uuid(),
    decision: z.enum(["approve", "deny", "cancel"]),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.trim() ? value : undefined;
}

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

function requireOwner(user: SessionUser): void {
  if (!user.isOwner) {
    throw new ApiError(403, "insufficient_scope", "Only the owner can review approvals.");
  }
}

/** Owner-only queue. `status=pending` is the inbox; other statuses list history. */
export async function GET(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    requireOwner(user);
    const url = new URL(request.url);
    const parsed = listQuerySchema.safeParse({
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
    const pending = queryParam(url, "pending") === "true";
    const requests = await listApprovalRequests(user.id, {
      status: parsed.data.status ?? (pending ? "pending" : undefined),
      limit: parsed.data.limit,
    });
    return jsonResponse({ data: requests });
  });
}

/**
 * Owner decision against a pending request. The id is in the body so the same
 * operation is available from `POST /approvals/[id]`; session-authenticated
 * callers cannot create agent approval requests here.
 */
export async function POST(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    requireOwner(user);
    const body = await readJson(request, decisionSchema, BODY_LIMIT);
    const request_ = await decideApproval(user.id, body.id, body.decision, body.reason);
    return jsonResponse({ data: request_ });
  });
}

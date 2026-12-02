import { z } from "zod";
import { decideApproval, getApprovalRequest } from "@/lib/approvals";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";
import type { SessionUser } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 4 * 1024;

const uuidSchema = z.string().uuid();

const decisionSchema = z
  .object({
    decision: z.enum(["approve", "deny", "cancel"]),
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

type Params = { params: Promise<{ id: string }> };

function approvalId(raw: string): string {
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid approval request id.");
  return parsed.data;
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

/** RLS is owner-only; a hidden or unknown request is 404. */
export async function GET(_request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const approval = await getApprovalRequest(user.id, approvalId(id));
    if (!approval) throw new ApiError(404, "not_found", "Approval request not found.");
    return jsonResponse({ data: approval });
  });
}

/** Owner decision; non-owners get 403 before the module is touched. */
export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    requireOwner(user);
    const { id } = await params;
    const target = approvalId(id);
    const body = await readJson(request, decisionSchema, BODY_LIMIT);
    const approval = await decideApproval(user.id, target, body.decision, body.reason);
    return jsonResponse({ data: approval });
  });
}

import { z } from "zod";
import { agentFromRequest, readOptionalJson, runAgentRoute } from "@/lib/briefings";
import { cancelApprovalRequest } from "@/lib/approvals";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const cancelSchema = z
  .object({
    reason: z.string().trim().max(1000).optional(),
  })
  .strict();

const idSchema = z.string().uuid();

type Params = { params: Promise<{ id: string }> };

export async function DELETE(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { id: rawId } = await params;
    const parsedId = idSchema.safeParse(rawId);
    if (!parsedId.success) throw new ApiError(400, "invalid_request", "Invalid approval id.");
    return runAgentRoute(agent, request, "approvals.cancel", async () => {
      const body = await readOptionalJson(request, cancelSchema);
      const cancelled = await cancelApprovalRequest(agent.id, parsedId.data, body.reason);
      return jsonResponse({ data: cancelled });
    });
  });
}

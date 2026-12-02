import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  revokeShareForActor,
  runAgentRoute,
} from "@/lib/briefings";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

type Params = { params: Promise<{ slug: string; shareId: string }> };

export async function DELETE(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug, shareId: rawShareId } = await params;
    const parsed = uuidSchema.safeParse(rawShareId);
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid share id.");
    return runAgentRoute(
      agent,
      request,
      "briefings.shares.revoke",
      async () => {
        assertOperationScopes(agent, "briefings.shares.revoke");
        const result = await revokeShareForActor(actorFromAgent(agent), slug, parsed.data, request);
        return jsonResponse({ data: result });
      },
      { detail: { slug, shareId: parsed.data } },
    );
  });
}

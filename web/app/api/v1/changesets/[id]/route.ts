import { z } from "zod";
import {
  agentFromRequest,
  actorFromAgent,
  assertOperationScopes,
  getChangeset,
  runAgentRoute,
} from "@/lib/briefings";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { id: rawId } = await params;
    const parsed = uuidSchema.safeParse(rawId);
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid changeset id.");
    return runAgentRoute(
      agent,
      request,
      "changesets.get",
      async () => {
        assertOperationScopes(agent, "changesets.get");
        const changeset = await getChangeset(actorFromAgent(agent), parsed.data);
        if (!changeset) throw new ApiError(404, "not_found", "Changeset not found.");
        return jsonResponse({ data: changeset });
      },
      { detail: { changesetId: parsed.data } },
    );
  });
}

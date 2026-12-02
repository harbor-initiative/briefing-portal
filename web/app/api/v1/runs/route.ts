import { z } from "zod";
import { actorFromAgent, agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { listAgentRuns } from "@/lib/agent-runs";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const query = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "runs.list", async () => {
      assertOperationScopes(agent, "runs.list");
      const parsed = query.safeParse(Object.fromEntries(new URL(request.url).searchParams));
      if (!parsed.success) {
        return jsonResponse({ error: { code: "invalid_request", message: "Invalid limit." } }, 400);
      }
      const runs = await listAgentRuns(actorFromAgent(agent), parsed.data.limit);
      return jsonResponse({ data: runs });
    });
  });
}

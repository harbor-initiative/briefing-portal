import { agentFromRequest, assertOperationScopes, actorFromAgent, runAgentRoute } from "@/lib/briefings";
import { getAgentRun } from "@/lib/agent-runs";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ runId: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { runId } = await params;
    return runAgentRoute(agent, request, "runs.get", async () => {
      assertOperationScopes(agent, "runs.get");
      const events = await getAgentRun(actorFromAgent(agent), runId);
      return jsonResponse({ data: events });
    });
  });
}

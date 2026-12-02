import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  listSharesForActor,
  runAgentRoute,
} from "@/lib/briefings";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    return runAgentRoute(
      agent,
      request,
      "briefings.shares.list",
      async () => {
        assertOperationScopes(agent, "briefings.shares.list");
        const shares = await listSharesForActor(actorFromAgent(agent), slug);
        return jsonResponse({ data: shares });
      },
      { detail: { slug } },
    );
  });
}

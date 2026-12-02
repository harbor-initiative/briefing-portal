import {
  agentFromRequest,
  archiveBriefingWithClient,
  assertOperationScopes,
  actorFromAgent,
  idempotentAgentRequest,
  runAgentRoute,
} from "@/lib/briefings";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    return runAgentRoute(
      agent,
      request,
      "briefings.archive",
      async () => {
        assertOperationScopes(agent, "briefings.archive");
        const outcome = await idempotentAgentRequest(agent, request, { slug }, (client) =>
          archiveBriefingWithClient(client, actorFromAgent(agent), slug).then((result) => ({
            status: 200,
            body: { data: result },
          })),
        );
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

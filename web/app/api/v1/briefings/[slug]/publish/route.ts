import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  idempotentAgentRequest,
  publishBriefingWithClient,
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
      "briefings.publish",
      async () => {
        assertOperationScopes(agent, "briefings.publish");
        const outcome = await idempotentAgentRequest(agent, request, { slug }, (client) =>
          publishBriefingWithClient(client, actorFromAgent(agent), slug).then((published) => ({
            status: 200,
            body: { data: published },
          })),
        );
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

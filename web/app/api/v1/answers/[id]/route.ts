import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { getAgentAnswer } from "@/lib/answers";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "answers.get", async () => {
      assertOperationScopes(agent, "answers.get");
      const { id } = await context.params;
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        throw new ApiError(400, "invalid_request", "id must be a UUID.");
      }
      const answer = await getAgentAnswer(agent.id, id);
      if (!answer) throw new ApiError(404, "not_found", "The answer was not found.");
      return jsonResponse({ data: answer });
    });
  });
}

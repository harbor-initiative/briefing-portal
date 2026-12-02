import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { getAgentForm } from "@/lib/forms";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Read one form and its answer. The predicate is scoped to the key by RLS. */
export async function GET(
  request: Request,
  context: { params: Promise<{ id: string }> },
) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "forms.get", async () => {
      assertOperationScopes(agent, "forms.get");
      const { id } = await context.params;
      if (!/^[0-9a-f-]{36}$/i.test(id)) {
        throw new ApiError(400, "invalid_request", "id must be a UUID.");
      }
      const form = await getAgentForm(agent.id, id);
      if (!form) throw new ApiError(404, "not_found", "The form was not found.");
      return jsonResponse({ data: form });
    });
  });
}

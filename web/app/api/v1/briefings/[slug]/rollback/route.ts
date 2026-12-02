import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  baseChangesetIdSchema,
  idempotentAgentRequest,
  provenanceFields,
  rollbackBriefingWithClient,
  runAgentRoute,
} from "@/lib/briefings";
import { handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const rollbackSchema = z.object({
  changeset_id: z.string().uuid(),
  base_changeset_id: baseChangesetIdSchema,
  ...provenanceFields,
});

type Params = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    return runAgentRoute(
      agent,
      request,
      "briefings.rollback",
      async () => {
        assertOperationScopes(agent, "briefings.rollback");
        const body = await readJson(request, rollbackSchema);
        const outcome = await idempotentAgentRequest(agent, request, { slug, body }, (client) =>
          rollbackBriefingWithClient(
            client,
            actorFromAgent(agent),
            slug,
            body.changeset_id,
            body,
          ).then((result) => ({ status: 200, body: { data: result } })),
        );
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

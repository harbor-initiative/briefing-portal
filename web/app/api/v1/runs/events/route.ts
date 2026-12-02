import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { AGENT_RUN_KINDS, appendAgentRunEvent } from "@/lib/agent-runs";
import { handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const body = z.object({
  run_id: z.string().trim().min(1).max(200),
  kind: z.enum(AGENT_RUN_KINDS),
  item_id: z.string().uuid().nullable().optional(),
  message: z.string().max(4000).optional(),
  payload: z.record(z.string(), z.unknown()).optional(),
}).strict();

export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "runs.events", async () => {
      assertOperationScopes(agent, "runs.events");
      const parsed = await readJson(request, body);
      const event = await appendAgentRunEvent(agent.id, {
        runId: parsed.run_id,
        kind: parsed.kind,
        itemId: parsed.item_id ?? null,
        message: parsed.message,
        payload: parsed.payload,
      });
      return jsonResponse({ data: event }, 201);
    });
  });
}

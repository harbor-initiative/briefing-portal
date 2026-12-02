import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { id: rawId } = await params;
    const parsed = uuidSchema.safeParse(rawId);
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid inbox event id.");
    return runAgentRoute(
      agent,
      request,
      "inbox.ack",
      async () => {
        assertOperationScopes(agent, "inbox.ack");
        const rows = await withAgent(agent.id, async (client) => {
          const result = await client.query(
            `update inbox_events
                set read_at = coalesce(read_at, now()),
                    handled_at = coalesce(handled_at, now())
              where id = $1 and agent_key_id = $2
              returning id, read_at, handled_at`,
            [parsed.data, agent.id],
          );
          return result.rows;
        });
        if (!rows[0]) throw new ApiError(404, "not_found", "Inbox event not found.");
        return jsonResponse({ data: rows[0] });
      },
      { detail: { inboxEventId: parsed.data } },
    );
  });
}

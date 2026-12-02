import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limitSchema = z.coerce.number().int().min(1).max(100);

export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "inbox.list", async () => {
      assertOperationScopes(agent, "inbox.list");
      const url = new URL(request.url);
      const rawLimit = url.searchParams.get("limit");
      const parsed = limitSchema.safeParse(rawLimit ?? "50");
      if (!parsed.success) throw new ApiError(400, "invalid_request", "limit must be 1-100.");
      const limit = parsed.data;
      const rows = await withAgent(agent.id, async (client) => {
        const result = await client.query(
          `select e.id, e.kind, e.item_id, e.request_id, e.payload, e.created_at,
                  e.read_at, e.handled_at, i.slug, i.title
             from inbox_events e
             left join items i on i.id = e.item_id
            where e.agent_key_id = $1
            order by e.created_at desc
            limit $2`,
          [agent.id, limit],
        );
        return result.rows;
      });
      return jsonResponse({ data: rows });
    });
  });
}

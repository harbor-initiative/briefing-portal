import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  claimAgentApprovalForRequest,
  runAgentRoute,
} from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const replySchema = z.object({
  status: z.enum(["accepted", "done", "declined"]),
  message: z.string().max(2000).optional(),
});

const uuidSchema = z.string().uuid();

type Params = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { id: rawId } = await params;
    const parsedId = uuidSchema.safeParse(rawId);
    if (!parsedId.success) throw new ApiError(400, "invalid_request", "Invalid request id.");
    return runAgentRoute(
      agent,
      request,
      "requests.reply",
      async () => {
        assertOperationScopes(agent, "requests.reply");
        const body = await readJson(request, replySchema);
        const rows = await withAgent(agent.id, async (client) => {
          await claimAgentApprovalForRequest(client, agent, request, "external");
          const result = await client.query(
            `update agent_requests
                set status = $3,
                    completed_at = case when $3 in ('done','declined') then now() else completed_at end
              where id = $1 and agent_key_id = $2
              returning id, status, completed_at`,
            [parsedId.data, agent.id, body.status],
          );
          if (result.rows[0] && body.message) {
            await client.query(
              `insert into inbox_events (agent_key_id, kind, request_id, payload)
               values ($1, 'system', $2, $3::jsonb)`,
              [agent.id, parsedId.data, JSON.stringify({ message: body.message, status: body.status })],
            );
          }
          return result.rows;
        });
        if (!rows[0]) throw new ApiError(404, "not_found", "Request not found.");
        return jsonResponse({ data: rows[0] });
      },
      { detail: { requestId: parsedId.data } },
    );
  });
}

import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  getBriefing,
  runAgentRoute,
} from "@/lib/briefings";
import { contentUrl } from "@/lib/content";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Params = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    const audit: { itemId: string | null; detail: Record<string, unknown> } = {
      itemId: null,
      detail: { slug },
    };
    return runAgentRoute(
      agent,
      request,
      "briefings.content",
      async () => {
        assertOperationScopes(agent, "briefings.content");
        const item = await getBriefing(actorFromAgent(agent), slug);
        if (!item) throw new ApiError(404, "not_found", "Briefing not found.");
        audit.itemId = item.id;
        if (item.status === "archived") {
          throw new ApiError(409, "conflict", "An archived briefing is not readable.");
        }
        if (!item.entryPath) {
          throw new ApiError(409, "conflict", "This briefing has no entry document.");
        }
        const mode = item.interactive ? "interactive" : "static";
        assertOperationScopes(agent, "briefings.content", { mode });
        const rows = await withAgent(agent.id, async (client) => {
          const result = await client.query<{ token: string | null }>(
            "select app_mint_content_token($1::uuid,$2,$3::uuid) as token",
            [item.id, mode, null],
          );
          return result.rows;
        });
        const token = rows[0]?.token;
        if (!token) throw new ApiError(404, "not_found", "The item is not readable by this key.");
        return jsonResponse({
          data: {
            token,
            mode,
            entryPath: item.entryPath,
            url: contentUrl(token, item.entryPath),
            expiresInSeconds: 600,
          },
        });
      },
      audit,
    );
  });
}

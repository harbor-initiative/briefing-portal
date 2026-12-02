import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "patterns.list", async () => {
      assertOperationScopes(agent, "patterns.list");
      const rows = await withAgent(agent.id, async (client) => {
        const result = await client.query(
          `select id, slug, name, type, description, manifest, preview_blob, version, license, attribution
             from patterns
            where is_public = true
            order by name`,
        );
        return result.rows;
      });
      return jsonResponse({ data: rows });
    });
  });
}

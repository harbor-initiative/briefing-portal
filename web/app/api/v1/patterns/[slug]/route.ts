import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const slugSchema = z.string().min(1).max(200);

type Params = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug: rawSlug } = await params;
    const parsed = slugSchema.safeParse(rawSlug);
    if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid pattern slug.");
    return runAgentRoute(
      agent,
      request,
      "patterns.get",
      async () => {
        assertOperationScopes(agent, "patterns.get");
        const rows = await withAgent(agent.id, async (client) => {
          const result = await client.query(
            `select id, slug, name, type, description, manifest, files, preview_blob,
                    version, license, attribution
               from patterns
              where slug = $1 and is_public = true`,
            [parsed.data],
          );
          return result.rows;
        });
        if (!rows[0]) throw new ApiError(404, "not_found", "Pattern not found.");
        return jsonResponse({ data: rows[0] });
      },
      { detail: { patternSlug: parsed.data } },
    );
  });
}

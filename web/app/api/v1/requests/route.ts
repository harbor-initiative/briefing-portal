import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const requestSchema = z
  .object({
    pattern_id: z.string().uuid().nullable().optional(),
    pattern_slug: z.string().trim().max(120).optional(),
    theme: z.string().trim().max(40).nullable().optional(),
    prompt: z.string().trim().min(10).max(4000),
  })
  .strict();

export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "requests.list", async () => {
      assertOperationScopes(agent, "requests.list");
      const rows = await withAgent(agent.id, async (client) => {
        const result = await client.query(
          `select id, pattern_id, theme, prompt, status, created_by, created_at, completed_at
             from agent_requests
            where agent_key_id = $1
            order by created_at desc
            limit 100`,
          [agent.id],
        );
        return result.rows;
      });
      return jsonResponse({ data: rows });
    });
  });
}

/**
 * An agent may queue a request for itself (for example, an MCP client handing
 * work to the same key). The row is scoped to the authenticated key; the owner
 * sees it in Workbench and the key can poll it through GET.
 */
export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "requests.create", async () => {
      assertOperationScopes(agent, "requests.create");
      const body = await readJson(request, requestSchema);
      const result = await withAgent(agent.id, async (client) => {
        let patternId = body.pattern_id ?? null;
        if (!patternId && body.pattern_slug) {
          const pattern = await client.query<{ id: string }>(
            "select id from patterns where slug = $1 and is_public limit 1",
            [body.pattern_slug],
          );
          patternId = pattern.rows[0]?.id ?? null;
          if (!patternId) {
            throw new ApiError(400, "invalid_request", "Unknown pattern.");
          }
        }
        const inserted = await client.query<{
          id: string;
          pattern_id: string | null;
          theme: string | null;
          prompt: string;
          status: string;
          created_at: Date;
        }>(
          `insert into agent_requests (agent_key_id, pattern_id, theme, prompt, status)
           values ($1,$2,$3,$4,'open')
           returning id, pattern_id, theme, prompt, status, created_at`,
          [
            agent.id,
            patternId,
            body.theme ?? null,
            body.prompt,
          ],
        );
        const row = inserted.rows[0];
        if (!row) throw new Error("request insert returned no row");
        await client.query(
          `insert into inbox_events (agent_key_id, kind, request_id, payload)
           values ($1, 'request', $2, $3::jsonb)`,
          [
            agent.id,
            row.id,
            JSON.stringify({
              patternId,
              patternSlug: body.pattern_slug ?? null,
              theme: body.theme ?? null,
              prompt: body.prompt,
            }),
          ],
        );
        return row;
      });
      return jsonResponse({ data: result }, 201);
    });
  });
}

import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import { createAnswer, createAnswerSchema, listAgentAnswers } from "@/lib/answers";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const listQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** List this key's cited answers, newest first. */
export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "answers.list", async () => {
      assertOperationScopes(agent, "answers.list");
      const url = new URL(request.url);
      const parsed = listQuery.safeParse({ limit: url.searchParams.get("limit") ?? "50" });
      if (!parsed.success) throw new ApiError(400, "invalid_request", "limit must be 1-100.");
      return jsonResponse({ data: await listAgentAnswers(agent.id, parsed.data) });
    });
  });
}

/** Persist an answer, its citations, and an optional interactive artifact. */
export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "answers.create", async () => {
      const body = await readJson(request, createAnswerSchema);
      assertOperationScopes(agent, "answers.create", {
        interactive: Boolean(body.html),
        publish: body.publish === true,
      });
      const answer = await createAnswer(agent, body);
      return jsonResponse({ data: answer }, 201);
    });
  });
}

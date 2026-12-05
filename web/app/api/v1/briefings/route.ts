import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  createBriefingWithClient,
  idempotentAgentRequest,
  listBriefings,
  provenanceFields,
  runAgentRoute,
} from "@/lib/briefings";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createSchema = z.object({
  slug: z.string().min(1).max(80).optional(),
  title: z.string().min(1).max(200),
  summary: z.string().max(2000).optional(),
  type: z
    .enum([
      "report",
      "deck",
      "diagram",
      "tool",
      "code-review",
      "design-system",
      "explainer",
      "data",
      "letter",
      "answer",
      "other",
    ])
    .optional(),
  category: z.string().max(200).optional(),
  tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  theme: z.string().max(40).nullable().optional(),
  interactive: z.boolean().optional(),
  html: z.string().min(1),
  publish: z.boolean().optional(),
  /** Per-item source-date switch (0020). Create-only; updates do not accept it. */
  honorSourceDate: z.boolean().optional(),
  ...provenanceFields,
});

const listQuery = z.object({
  q: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z
    .string()
    .max(100)
    .refine((value) => !Number.isNaN(Date.parse(value)), "cursor must be an ISO timestamp")
    .optional(),
});

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.trim() ? value : undefined;
}

export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "briefings.list", async () => {
      assertOperationScopes(agent, "briefings.list");
      const url = new URL(request.url);
      const parsed = listQuery.safeParse({
        q: queryParam(url, "q"),
        limit: queryParam(url, "limit"),
        cursor: queryParam(url, "cursor"),
      });
      if (!parsed.success) {
        throw new ApiError(
          400,
          "invalid_request",
          parsed.error.issues.map((issue) => issue.message).join("; "),
        );
      }
      const result = await listBriefings(actorFromAgent(agent), parsed.data);
      return jsonResponse({ data: result.items, nextCursor: result.nextCursor });
    });
  });
}

export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "briefings.create", async () => {
      const body = await readJson(request, createSchema);
      assertOperationScopes(agent, "briefings.create", {
        interactive: body.interactive,
        publish: body.publish,
      });
      const outcome = await idempotentAgentRequest(agent, request, body, (client) =>
        createBriefingWithClient(client, actorFromAgent(agent), body, request).then((item) => ({
          status: 201,
          body: { data: item },
        })),
      );
      return jsonResponse(outcome.body, outcome.status);
    });
  });
}

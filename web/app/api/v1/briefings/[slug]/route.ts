import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  baseChangesetIdSchema,
  getBriefing,
  idempotentAgentRequest,
  provenanceFields,
  runAgentRoute,
  updateBriefingWithClient,
} from "@/lib/briefings";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const updateSchema = z.object({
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
      "other",
    ])
    .optional(),
  category: z.string().max(200).optional(),
  tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  theme: z.string().max(40).nullable().optional(),
  interactive: z.boolean().optional(),
  html: z.string().min(1),
  publish: z.boolean().optional(),
  base_changeset_id: baseChangesetIdSchema,
  ...provenanceFields,
});

const slugSchema = z.string().min(1).max(200);

type Params = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug: rawSlug } = await params;
    const parsedSlug = slugSchema.safeParse(rawSlug);
    if (!parsedSlug.success) throw new ApiError(400, "invalid_request", "Invalid briefing slug.");
    const slug = parsedSlug.data;
    return runAgentRoute(
      agent,
      request,
      "briefings.get",
      async () => {
        assertOperationScopes(agent, "briefings.get");
        const item = await getBriefing(actorFromAgent(agent), slug);
        if (!item) throw new ApiError(404, "not_found", "Briefing not found.");
        return jsonResponse({ data: item });
      },
      { detail: { slug } },
    );
  });
}

export async function PUT(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug: rawSlug } = await params;
    const parsedSlug = slugSchema.safeParse(rawSlug);
    if (!parsedSlug.success) throw new ApiError(400, "invalid_request", "Invalid briefing slug.");
    const slug = parsedSlug.data;
    return runAgentRoute(
      agent,
      request,
      "briefings.update",
      async () => {
        const body = await readJson(request, updateSchema);
        assertOperationScopes(agent, "briefings.update", {
          interactive: body.interactive,
          publish: body.publish,
        });
        const outcome = await idempotentAgentRequest(agent, request, { slug, body }, (client) =>
          updateBriefingWithClient(client, actorFromAgent(agent), slug, body, request).then((item) => ({
            status: 200,
            body: { data: item },
          })),
        );
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

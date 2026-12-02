import { z } from "zod";
import {
  addAssetWithClient,
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  baseChangesetIdSchema,
  idempotentAgentRequest,
  provenanceFields,
  runAgentRoute,
} from "@/lib/briefings";
import {
  ApiError,
  handleApi,
  jsonResponse,
  readJson,
  ASSET_BODY_LIMIT_BYTES,
} from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const assetSchema = z.object({
  path: z.string().min(1).max(500),
  content_base64: z
    .string()
    .min(1)
    .max(12 * 1024 * 1024)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/, "content_base64 must be base64"),
  content_type: z.string().max(120).optional(),
  base_changeset_id: baseChangesetIdSchema,
  ...provenanceFields,
});

type Params = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    return runAgentRoute(
      agent,
      request,
      "briefings.assets",
      async () => {
        assertOperationScopes(agent, "briefings.assets");
        const body = await readJson(request, assetSchema, ASSET_BODY_LIMIT_BYTES);
        const data = Buffer.from(body.content_base64, "base64");
        if (!data.byteLength) throw new ApiError(400, "invalid_request", "The asset is empty.");
        const outcome = await idempotentAgentRequest(agent, request, { slug, body }, async (client) => {
          const asset = await addAssetWithClient(
            client,
            actorFromAgent(agent),
            slug,
            body.path,
            new Uint8Array(data),
            body.content_type,
            body,
          );
          return { status: 201, body: { data: asset } };
        });
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

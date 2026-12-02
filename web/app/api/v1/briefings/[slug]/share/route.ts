import { z } from "zod";
import {
  agentFromRequest,
  assertOperationScopes,
  actorFromAgent,
  idempotentAgentRequest,
  mintShareWithClient,
  readOptionalJson,
  runAgentRoute,
} from "@/lib/briefings";
import { appOrigin } from "@/lib/env";
import { handleApi, jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const shareSchema = z.object({
  days: z.number().int().min(1).max(90).optional(),
});

type Params = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug } = await params;
    return runAgentRoute(
      agent,
      request,
      "briefings.share",
      async () => {
        assertOperationScopes(agent, "briefings.share");
        const body = await readOptionalJson(request, shareSchema);
        const outcome = await idempotentAgentRequest(agent, request, { slug, body }, async (client) => {
          const share = await mintShareWithClient(
            client,
            actorFromAgent(agent),
            slug,
            body.days ?? 14,
          );
          const url = new URL(share.url, appOrigin()).toString();
          return {
            status: 200,
            // The first, non-replayed response returns the minted link once.
            body: { data: { ...share, url } },
            // requirement: never persist the plaintext token or the /a/<token> URL.
            // A replay returns this metadata-only shape; the caller must mint
            // a fresh link with a new Idempotency-Key.
            storedBody: {
              data: {
                shareId: share.shareId,
                itemId: share.itemId,
                expiresAt: share.expiresAt,
                link: "redacted",
              },
            },
          };
        });
        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { slug } },
    );
  });
}

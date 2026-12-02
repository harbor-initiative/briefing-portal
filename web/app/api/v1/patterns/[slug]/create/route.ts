import { z } from "zod";
import {
  actorFromAgent,
  agentFromRequest,
  assertOperationScopes,
  createBriefingWithClient,
  idempotentAgentRequest,
  provenanceFields,
  runAgentRoute,
} from "@/lib/briefings";
import { withAgent } from "@/lib/db";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { isMaterialSlug } from "@/lib/materials";
import {
  PatternInputError,
  patternFromRow,
  renderPatternDocument,
  type PatternRow,
} from "@/lib/patterns";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const createSchema = z.object({
  title: z.string().min(1).max(200),
  slug: z.string().min(1).max(80).optional(),
  summary: z.string().max(2000).optional(),
  category: z.string().max(200).optional(),
  tags: z.array(z.string().min(1).max(40)).max(20).optional(),
  theme: z.string().max(40).nullable().optional(),
  slots: z.record(z.string().max(80), z.string().max(20_000)).optional(),
  publish: z.boolean().optional(),
  ...provenanceFields,
});

type Params = { params: Promise<{ slug: string }> };

const slugSchema = z.string().min(1).max(200);

/**
 * POST /api/v1/patterns/{slug}/create
 *
 * Render the seeded pattern with the caller's slots and store a draft changeset
 * whose provenance records the pattern slug and version. The pattern row is
 * read under the agent's RLS session; the write reuses the normal briefing
 * create path, idempotency reservation and scope checks.
 */
export async function POST(request: Request, { params }: Params) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    const { slug: rawSlug } = await params;
    const parsedSlug = slugSchema.safeParse(rawSlug);
    if (!parsedSlug.success) {
      throw new ApiError(400, "invalid_request", "Invalid pattern slug.");
    }

    return runAgentRoute(
      agent,
      request,
      "patterns.create",
      async () => {
        const body = await readJson(request, createSchema);
        assertOperationScopes(agent, "patterns.create", { publish: body.publish === true });

        const row = await withAgent(agent.id, async (client) => {
          const result = await client.query<PatternRow>(
            `select id, slug, name, type, description, manifest, preview_blob,
                    version, license, attribution
               from patterns
              where slug = $1 and is_public = true
              limit 1`,
            [parsedSlug.data],
          );
          return result.rows[0];
        });
        if (!row) throw new ApiError(404, "not_found", "Pattern not found.");

        const pattern = patternFromRow(row);
        const manifest = pattern.manifest;
        if (!manifest.template.trim()) {
          throw new ApiError(409, "conflict", "This pattern has no runnable template.");
        }
        if (body.theme && !isMaterialSlug(body.theme)) {
          throw new ApiError(400, "invalid_request", "Unknown theme.");
        }
        const theme = isMaterialSlug(body.theme) ? body.theme : manifest.defaultTheme;

        const slotInput: Record<string, string> = { ...(body.slots ?? {}) };
        if (!slotInput.title?.trim()) slotInput.title = body.title;

        let html: string;
        try {
          html = renderPatternDocument(manifest, slotInput, theme).html;
        } catch (error) {
          if (error instanceof PatternInputError) {
            throw new ApiError(400, "invalid_request", error.message);
          }
          throw error;
        }

        const outcome = await idempotentAgentRequest(agent, request, body, async (client) => {
          const item = await createBriefingWithClient(client, actorFromAgent(agent), {
            title: body.title,
            slug: body.slug,
            summary: body.summary,
            type: manifest.type,
            category: body.category,
            tags: body.tags,
            theme,
            interactive: false,
            html,
            publish: body.publish === true,
            run_id: body.run_id,
            model: body.model,
            prompt_hash: body.prompt_hash,
            pattern_slug: pattern.slug,
            pattern_version: pattern.version,
          }, request);
          return {
            status: 201,
            body: {
              data: item,
              changeset: {
                id: item.currentChangesetId,
                pattern_slug: pattern.slug,
                pattern_version: pattern.version,
                status: item.status,
                is_draft: item.status === "draft",
              },
              provenance: {
                pattern_slug: pattern.slug,
                pattern_version: pattern.version,
                changeset_id: item.currentChangesetId,
                run_id: body.run_id ?? null,
                model: body.model ?? null,
                prompt_hash: body.prompt_hash ?? null,
              },
            },
          };
        });

        return jsonResponse(outcome.body, outcome.status);
      },
      { detail: { patternSlug: parsedSlug.data } },
    );
  });
}

import { z } from "zod";
import { agentFromRequest, assertOperationScopes, runAgentRoute } from "@/lib/briefings";
import {
  createAgentForm,
  createAgentFormSchema,
  FORM_STATUSES,
  listAgentForms,
} from "@/lib/forms";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const listQuery = z.object({
  status: z.enum(FORM_STATUSES).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});

/** List this key's forms, newest first. Inbox scope. */
export async function GET(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "forms.list", async () => {
      assertOperationScopes(agent, "forms.list");
      const url = new URL(request.url);
      const parsed = listQuery.safeParse({
        status: url.searchParams.get("status") ?? undefined,
        limit: url.searchParams.get("limit") ?? "50",
      });
      if (!parsed.success) {
        throw new ApiError(400, "invalid_request", "status or limit is invalid.");
      }
      const forms = await listAgentForms(agent.id, parsed.data);
      return jsonResponse({ data: forms });
    });
  });
}

/** Create a structured clarification for the owner. Inbox scope. */
export async function POST(request: Request) {
  return handleApi(async () => {
    const agent = await agentFromRequest(request);
    return runAgentRoute(agent, request, "forms.create", async () => {
      assertOperationScopes(agent, "forms.create");
      const body = await readJson(request, createAgentFormSchema);
      const form = await createAgentForm(agent.id, body);
      return jsonResponse({ data: form }, 201);
    });
  });
}

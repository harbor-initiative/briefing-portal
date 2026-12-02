import { z } from "zod";
import {
  COLLECTION_SORTS,
  COLLECTION_VISIBILITIES,
  deleteCollection,
  getCollection,
  updateCollection,
} from "@/lib/collections";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 16 * 1024;

const ITEM_TYPES = [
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
] as const;

const ITEM_STATUSES = ["draft", "published", "archived"] as const;

const uuidSchema = z.string().uuid();

const collectionQuerySchema = z
  .object({
    q: z.string().trim().max(120).optional(),
    category: z.string().trim().max(80).optional(),
    type: z.enum(ITEM_TYPES).optional(),
    status: z.enum(ITEM_STATUSES).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(10).optional(),
    sort: z.enum(COLLECTION_SORTS).optional(),
  })
  .strict();

const patchSchema = z
  .object({
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    visibility: z.enum(COLLECTION_VISIBILITIES).optional(),
    query: collectionQuerySchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "No changes supplied.",
  });

type Params = { params: Promise<{ id: string }> };

function collectionId(raw: string): string {
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid collection id.");
  return parsed.data;
}

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

/** Readable own or member-visible collection; hidden collections are 404. */
export async function GET(_request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const detail = await getCollection(user.id, collectionId(id));
    if (!detail) throw new ApiError(404, "not_found", "Collection not found.");
    return jsonResponse({ data: detail });
  });
}

/** Owner-only; the module answers non-owners with the same not-found body. */
export async function PATCH(request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const target = collectionId(id);
    const patch = await readJson(request, patchSchema, BODY_LIMIT);
    const collection = await updateCollection(user.id, target, patch);
    return jsonResponse({ data: collection });
  });
}

export async function DELETE(_request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const target = collectionId(id);
    await deleteCollection(user.id, target);
    return jsonResponse({ data: { id: target, deleted: true } });
  });
}

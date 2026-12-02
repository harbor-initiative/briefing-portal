import { z } from "zod";
import {
  COLLECTION_SORTS,
  COLLECTION_VISIBILITIES,
  createCollection,
  listCollections,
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

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(2000).optional(),
    visibility: z.enum(COLLECTION_VISIBILITIES).optional(),
    query: collectionQuerySchema.optional(),
  })
  .strict();

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.trim() ? value : undefined;
}

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

/** Own collections plus member-visible ones; RLS enforces the same boundary. */
export async function GET(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    const url = new URL(request.url);
    const parsed = listQuerySchema.safeParse({ limit: queryParam(url, "limit") });
    if (!parsed.success) {
      throw new ApiError(
        400,
        "invalid_request",
        parsed.error.issues.map((issue) => issue.message).join("; "),
      );
    }
    const collections = await listCollections(user.id, parsed.data);
    return jsonResponse({ data: collections });
  });
}

export async function POST(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    const body = await readJson(request, createSchema, BODY_LIMIT);
    const collection = await createCollection(user.id, body);
    return jsonResponse({ data: collection }, 201);
  });
}

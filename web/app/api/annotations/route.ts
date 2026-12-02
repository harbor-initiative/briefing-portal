import { z } from "zod";
import {
  ANNOTATION_KINDS,
  ANNOTATION_VISIBILITIES,
  createAnnotation,
  listAnnotations,
} from "@/lib/annotations";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 64 * 1024;

const listQuerySchema = z.object({
  itemId: z.string().uuid(),
  changesetId: z.string().uuid().optional(),
  blockId: z.string().trim().min(1).max(200).optional(),
});

const createSchema = z
  .object({
    itemId: z.string().uuid(),
    changesetId: z.string().uuid(),
    blockId: z.string().trim().min(1).max(200),
    kind: z.enum(ANNOTATION_KINDS),
    body: z.string().max(10_000).optional(),
    visibility: z.enum(ANNOTATION_VISIBILITIES).optional(),
  })
  .strict();

function queryParam(url: URL, name: string): string | undefined {
  const value = url.searchParams.get(name);
  return value && value.trim() ? value : undefined;
}

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

/**
 * Visible annotations for one item, optionally narrowed to a changeset or a
 * single block. RLS returns the caller's own rows plus shared member rows.
 */
export async function GET(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    const url = new URL(request.url);
    const parsed = listQuerySchema.safeParse({
      itemId: queryParam(url, "itemId"),
      changesetId: queryParam(url, "changesetId"),
      blockId: queryParam(url, "blockId"),
    });
    if (!parsed.success) {
      throw new ApiError(
        400,
        "invalid_request",
        parsed.error.issues.map((issue) => issue.message).join("; "),
      );
    }
    const { itemId, changesetId, blockId } = parsed.data;
    const annotations = await listAnnotations(user.id, itemId, { changesetId });
    return jsonResponse({
      data: blockId ? annotations.filter((annotation) => annotation.blockId === blockId) : annotations,
    });
  });
}

export async function POST(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    const body = await readJson(request, createSchema, BODY_LIMIT);
    const annotation = await createAnnotation(user.id, body);
    return jsonResponse({ data: annotation }, 201);
  });
}

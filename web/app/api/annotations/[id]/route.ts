import { z } from "zod";
import {
  ANNOTATION_VISIBILITIES,
  deleteAnnotation,
  getAnnotation,
  updateAnnotation,
} from "@/lib/annotations";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 64 * 1024;

const uuidSchema = z.string().uuid();

const patchSchema = z
  .object({
    body: z.string().max(10_000).optional(),
    visibility: z.enum(ANNOTATION_VISIBILITIES).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: "No changes supplied.",
  });

type Params = { params: Promise<{ id: string }> };

function annotationId(raw: string): string {
  const parsed = uuidSchema.safeParse(raw);
  if (!parsed.success) throw new ApiError(400, "invalid_request", "Invalid annotation id.");
  return parsed.data;
}

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

/** Hidden private rows from other members are 404, never 403. */
export async function GET(_request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const annotation = await getAnnotation(user.id, annotationId(id));
    if (!annotation) throw new ApiError(404, "not_found", "Annotation not found.");
    return jsonResponse({ data: annotation });
  });
}

/** Own annotations only; the block anchor is immutable. */
export async function PATCH(request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const target = annotationId(id);
    const patch = await readJson(request, patchSchema, BODY_LIMIT);
    const annotation = await updateAnnotation(user.id, target, patch);
    return jsonResponse({ data: annotation });
  });
}

export async function DELETE(_request: Request, { params }: Params) {
  return handleApi(async () => {
    const user = await sessionUser();
    const { id } = await params;
    const target = annotationId(id);
    await deleteAnnotation(user.id, target);
    return jsonResponse({ data: { id: target, deleted: true } });
  });
}

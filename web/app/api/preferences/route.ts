import { z } from "zod";
import {
  INDEX_SORTS,
  PREFERENCE_MOTIONS,
  PREFERENCE_THEMES,
  READER_MODES,
  READER_SCALE_MAX,
  READER_SCALE_MIN,
  getPreferences,
  updatePreferences,
} from "@/lib/preferences";
import { ApiError, handleApi, jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const BODY_LIMIT = 4 * 1024;

/**
 * The current member is always the session user. A `userId` field in the body
 * is rejected rather than ignored, so a client cannot believe it pinned another
 * account.
 */
const patchSchema = z
  .object({
    material: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-z][a-z0-9-]{0,63}$/, "Material must be a slug.")
      .nullable()
      .optional(),
    theme: z.enum(PREFERENCE_THEMES).optional(),
    motion: z.enum(PREFERENCE_MOTIONS).optional(),
    indexSort: z.enum(INDEX_SORTS).optional(),
    readerScale: z.number().min(READER_SCALE_MIN).max(READER_SCALE_MAX).optional(),
    readerMode: z.enum(READER_MODES).optional(),
    defaultCollectionFilter: z.string().uuid().nullable().optional(),
  })
  .strict();

async function sessionUser() {
  const user = await getSessionUser();
  if (!user) throw new ApiError(401, "unauthorized", "Your session ended. Sign in again.");
  return user;
}

export async function GET() {
  return handleApi(async () => {
    const user = await sessionUser();
    return jsonResponse({ data: await getPreferences(user.id) });
  });
}

export async function PATCH(request: Request) {
  return handleApi(async () => {
    const user = await sessionUser();
    const patch = await readJson(request, patchSchema, BODY_LIMIT);
    return jsonResponse({ data: await updatePreferences(user.id, patch) });
  });
}

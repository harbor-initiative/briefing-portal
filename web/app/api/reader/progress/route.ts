import { z } from "zod";
import { handleApi, jsonError, jsonResponse, readJson } from "@/lib/http";
import { saveReadState } from "@/lib/queries";
import { getSessionUser } from "@/lib/session";

/**
 * Member read-state writes from the immersive reader.
 *
 * The reader sends this on a throttled scroll, when the tab hides, and on
 * `pagehide`. It is idempotent: the same progress and position can be replayed
 * without changing the row. Only the signed-in member's own `read_state` row is
 * touched; the database policy enforces that even if the body is crafted.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PROGRESS_BODY_LIMIT = 4 * 1024;

const Body = z.object({
  slug: z.string().trim().min(1).max(200),
  itemId: z
    .string()
    .regex(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
      "Invalid item.",
    ),
  progress: z.number().min(0).max(1),
  position: z.string().max(500).nullish(),
});

export async function POST(request: Request): Promise<Response> {
  return handleApi(async () => {
    const user = await getSessionUser();
    if (!user) return jsonError("unauthorized", "Your session ended. Sign in again.");

    const data = await readJson(request, Body, PROGRESS_BODY_LIMIT);
    await saveReadState(user.id, data.itemId, data.progress, data.position ?? null);
    return jsonResponse({ ok: true, slug: data.slug, progress: data.progress });
  });
}

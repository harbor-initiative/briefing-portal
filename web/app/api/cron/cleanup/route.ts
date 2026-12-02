import { createHash, timingSafeEqual } from "node:crypto";
import { assertAppRole, getAppPool } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

type CleanupCounts = { sessions: number; tokens: number; shares: number };

/**
 * Compare the bearer secret without leaking its length or bytes through timing.
 * SHA-256 gives both sides a fixed width, then timingSafeEqual compares them.
 */
function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const header = request.headers.get("authorization");
  if (!header) return false;

  const expected = createHash("sha256").update(`Bearer ${secret}`).digest();
  const actual = createHash("sha256").update(header).digest();
  return timingSafeEqual(expected, actual);
}

/**
 * app_cleanup_expired() is execute-only for `authenticated` (0002 revokes the
 * anonymous grant). The cron has no user, so it runs in an authenticated
 * transaction without setting app.user_id.
 */
async function runCleanup(): Promise<CleanupCounts | null> {
  const client = await getAppPool().connect();
  try {
    await assertAppRole(client);
    await client.query("begin");
    try {
      await client.query("set local role authenticated");
      const result = await client.query<CleanupCounts>(
        "select * from public.app_cleanup_expired()",
      );
      await client.query("commit");
      return result.rows[0] ?? null;
    } catch (error) {
      try {
        await client.query("rollback");
      } catch {
        // The original error is the useful one.
      }
      throw error;
    }
  } finally {
    client.release();
  }
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return new Response("Not found", { status: 404 });
  }

  try {
    const cleaned = await runCleanup();
    return Response.json(
      { ok: true, cleaned },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("cleanup failed", error);
    return Response.json(
      { ok: false },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

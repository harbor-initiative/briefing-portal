import { healthcheck } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Public liveness/readiness probe. It reports only whether the app can reach
 * the database; it never exposes pool details, role names or error text.
 */
export async function GET(): Promise<Response> {
  let ok = false;
  try {
    ok = await healthcheck();
  } catch (error) {
    console.error("healthcheck failed", error);
  }
  return Response.json(
    { ok },
    { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } },
  );
}

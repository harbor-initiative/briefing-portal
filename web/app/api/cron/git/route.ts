import { createHash, timingSafeEqual } from "node:crypto";
import {
  projectPendingChangesets,
  projectionDatabaseUrl,
  readProjectionConfig,
  sanitizeProjectionMessage,
  type ProjectionConfig,
} from "@/lib/git-projection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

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
 * Project pending/failed changesets into Git. This is deliberately off the
 * reader request path: the route opens its own worker connection, lets the
 * remote accept each commit, and only then updates git_status/git_commit.
 */
export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return new Response("Not found", { status: 404 });
  }

  const headers = { "Cache-Control": "no-store" };

  let config: ProjectionConfig | null = null;
  try {
    config = readProjectionConfig();
  } catch (error) {
    const detail = sanitizeProjectionMessage(
      error instanceof Error ? error.message : String(error),
    );
    console.error("git projection configuration invalid", detail);
    return Response.json(
      { ok: false, error: "configuration_invalid" },
      { status: 503, headers },
    );
  }

  if (!config) {
    return Response.json(
      { ok: true, configured: false, skipped: "unconfigured" },
      { status: 200, headers },
    );
  }

  const databaseUrl = projectionDatabaseUrl();
  if (!databaseUrl) {
    console.error(
      "git projection database is not configured (GIT_DATABASE_URL or INGEST_DATABASE_URL)",
    );
    return Response.json(
      { ok: false, error: "database_not_configured" },
      { status: 503, headers },
    );
  }

  try {
    const result = await projectPendingChangesets({ databaseUrl, config });
    console.info(
      `cron git projection: attempted=${result.attempted} committed=${result.committed} ` +
        `failed=${result.failed} skipped=${result.skipped}`,
    );
    return Response.json(
      { ok: result.failed === 0, ...result },
      { status: result.failed === 0 ? 200 : 500, headers },
    );
  } catch (error) {
    const detail = sanitizeProjectionMessage(
      error instanceof Error ? error.message : String(error),
      [
        databaseUrl,
        config.github?.token ?? "",
        process.env.BLOB_READ_WRITE_TOKEN ?? "",
      ],
    );
    console.error("cron git projection failed", detail);
    return Response.json(
      { ok: false, error: "projection_failed" },
      { status: 500, headers },
    );
  }
}

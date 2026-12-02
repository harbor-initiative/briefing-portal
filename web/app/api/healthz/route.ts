export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Compatibility alias for the public `/healthz` probe. Both routes report only
 * whether the app can reach the database; neither exposes pool or role details.
 */
export { GET } from "@/app/healthz/route";

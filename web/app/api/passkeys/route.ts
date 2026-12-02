import { listPasskeys } from "@/lib/passkeys";
import { jsonResponse } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return jsonResponse({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
  return jsonResponse({ data: await listPasskeys(user.id) });
}

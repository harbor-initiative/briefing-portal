import { passkeyRegistrationOptions } from "@/lib/passkeys";
import { jsonResponse } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const user = await getSessionUser();
  if (!user) return jsonResponse({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
  try {
    const result = await passkeyRegistrationOptions(user.id, user.email, user.name);
    return jsonResponse({ data: result });
  } catch {
    return jsonResponse(
      { error: { code: "passkey_unavailable", message: "Passkey registration is unavailable." } },
      503,
    );
  }
}

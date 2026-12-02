import { passkeyAuthenticationOptions } from "@/lib/passkeys";
import { jsonResponse } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const result = await passkeyAuthenticationOptions();
    return jsonResponse({ data: result });
  } catch {
    return jsonResponse(
      { error: { code: "passkey_unavailable", message: "Passkeys are unavailable." } },
      503,
    );
  }
}

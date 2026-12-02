import { z } from "zod";
import { cookies } from "next/headers";
import { createPasskeySession, verifyPasskeyAuthentication } from "@/lib/passkeys";
import { jsonResponse, readJson } from "@/lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  challengeId: z.string().uuid(),
  response: z.record(z.string(), z.unknown()),
});

export async function POST(request: Request) {
  try {
    const body = await readJson(request, bodySchema);
    const user = await verifyPasskeyAuthentication(
      body.challengeId,
      body.response as never,
    );
    if (!user) {
      return jsonResponse(
        { error: { code: "passkey_rejected", message: "This passkey was not accepted." } },
        401,
      );
    }
    const session = await createPasskeySession(user.id);
    const store = await cookies();
    store.set(session.cookieName, session.token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: session.secure,
      expires: session.expires,
    });
    return jsonResponse({ data: { url: "/" } });
  } catch (error) {
    console.error("passkey authentication failed", error);
    return jsonResponse(
      { error: { code: "passkey_rejected", message: "This passkey was not accepted." } },
      401,
    );
  }
}

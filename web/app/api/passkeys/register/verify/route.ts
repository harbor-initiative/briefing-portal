import { z } from "zod";
import { verifyPasskeyRegistration } from "@/lib/passkeys";
import { jsonResponse, readJson } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const bodySchema = z.object({
  challengeId: z.string().uuid(),
  response: z.record(z.string(), z.unknown()),
  name: z.string().trim().max(80).optional(),
});

export async function POST(request: Request) {
  const user = await getSessionUser();
  if (!user) return jsonResponse({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
  try {
    const body = await readJson(request, bodySchema);
    await verifyPasskeyRegistration(
      user.id,
      body.challengeId,
      body.response as never,
      body.name,
    );
    return jsonResponse({ data: { registered: true } }, 201);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Passkey registration failed.";
    return jsonResponse({ error: { code: "passkey_rejected", message } }, 400);
  }
}

import { z } from "zod";
import { deletePasskey } from "@/lib/passkeys";
import { jsonResponse } from "@/lib/http";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const idSchema = z.string().uuid();
type Params = { params: Promise<{ id: string }> };

export async function DELETE(_request: Request, { params }: Params) {
  const user = await getSessionUser();
  if (!user) return jsonResponse({ error: { code: "unauthorized", message: "Sign in first." } }, 401);
  const { id } = await params;
  if (!idSchema.safeParse(id).success) {
    return jsonResponse({ error: { code: "invalid_request", message: "Invalid passkey id." } }, 400);
  }
  await deletePasskey(user.id, id);
  return jsonResponse({ data: { deleted: true } });
}

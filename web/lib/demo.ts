import { randomBytes } from "node:crypto";
import { authQuery } from "@/lib/db";
import { normalizeEmail } from "@/lib/email";
import { publicDemoMode } from "@/lib/env";

const DEMO_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export type DemoSession = {
  token: string;
  cookieName: string;
  secure: boolean;
  maxAge: number;
};

/**
 * Create an Auth.js database session for an active user after demo setup.
 * The raw token is only placed in the session cookie, never logged. Existing
 * sessions are left alone: a session row carries no demo marker, so deleting
 * "old demo sessions" could delete a real one.
 */
export async function createDemoSession(email: string): Promise<DemoSession> {
  // The hosted public demo has no sign-in at all. Refuse before touching the
  // database or minting a token, even if a caller reaches this path.
  if (publicDemoMode()) {
    throw new Error("Demo sign-in is disabled in public demo mode.");
  }

  const address = normalizeEmail(email);
  if (!address) throw new Error("Cannot create a demo session for an invalid address.");

  const rows = await authQuery<{ id: string }>(
    `select id
       from public.users
      where lower(email) = $1 and status = 'active'
      limit 1`,
    [address],
  );
  const userId = rows[0]?.id;
  if (!userId) throw new Error("Demo sign-in requires an active user.");

  const token = randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + DEMO_SESSION_TTL_MS);
  await authQuery(
    `insert into sessions ("sessionToken", "userId", expires)
     values ($1, $2::uuid, $3)`,
    [token, userId, expires],
  );

  const secure = (process.env.APP_ORIGIN ?? process.env.AUTH_URL ?? "").startsWith("https://");
  return {
    token,
    cookieName: secure ? "__Host-authjs.session-token" : "authjs.session-token",
    secure,
    maxAge: DEMO_SESSION_TTL_MS / 1000,
  };
}

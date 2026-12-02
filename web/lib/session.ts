import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { cache } from "react";
import { auth } from "@/lib/auth";
import { authQuery } from "@/lib/db";
import { contentHost, publicDemoMode } from "@/lib/env";
import { readPublicDemoReader } from "@/lib/public-demo";
import type { SessionUser } from "@/lib/types";

type UserRow = {
  id: string;
  email: string;
  name: string | null;
  is_owner: boolean;
  status: string;
};

/**
 * The content origin is cookieless. Returning before auth() means a content
 * request can never cause the session cookie to be read.
 */
async function isContentOriginRequest(): Promise<boolean> {
  const host = (await headers()).get("host");
  if (!host) return false;
  try {
    return host.toLowerCase() === contentHost().toLowerCase();
  } catch {
    return false;
  }
}

export async function getSessionUser(): Promise<SessionUser | null> {
  if (await isContentOriginRequest()) return null;

  const session = await auth();
  const id = session?.user?.id;
  if (!id) return null;

  const rows = await authQuery<UserRow>(
    `select id, email, name, is_owner, status
       from users
      where id = $1`,
    [id],
  );

  const user = rows[0];
  if (!user || user.status !== "active") return null;

  return {
    id: user.id,
    email: user.email,
    name: user.name,
    isOwner: user.is_owner === true,
  };
}

/**
 * Read-side principal for the hosted public demo. Normal sessions keep their
 * exact `getSessionUser()` semantics; only a deployment with `PUBLIC_DEMO` on
 * and a matching `instance_settings` marker gets the synthetic reader.
 *
 * Everything about this path fails closed:
 * - no marker, a mismatched marker, a missing/inactive/owner reader row, a
 *   content-origin request, or a database error yields no principal;
 * - server actions (`Next-Action`) never receive the demo reader, so a write
 *   path that asked for it would still have to pass the normal auth check;
 * - no session is minted; the reader is resolved from its users row.
 *
 * Read pages may call this. Write actions must keep using `getSessionUser()` or
 * `requireUser()`.
 */
export const getReadSessionUser = cache(async (): Promise<SessionUser | null> => {
  if (!publicDemoMode()) return getSessionUser();
  if (await isContentOriginRequest()) return null;
  if ((await headers()).get("next-action")) return null;

  try {
    return await readPublicDemoReader();
  } catch (error) {
    console.error("public demo reader lookup failed", error);
    return null;
  }
});

export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  return user;
}

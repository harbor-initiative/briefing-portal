import { authQuery } from "@/lib/db";
import { publicDemoInstanceId, publicDemoMode } from "@/lib/env";
import type { SessionUser } from "@/lib/types";

/**
 * Hosted public-demo contract.
 *
 * The deployment enables `PUBLIC_DEMO` and names one instance with
 * `PUBLIC_DEMO_INSTANCE_ID`. The database must carry the same value in
 * `instance_settings` under `PUBLIC_DEMO_INSTANCE_KEY`. A missing or different
 * marker returns no reader at all, so pointing a public-demo deployment at a
 * real instance fails closed instead of serving its data anonymously.
 *
 * The synthetic reader is an ordinary active, non-owner user row with the fixed
 * id below. It exists only so the RLS-backed read queries have a principal; no
 * session row is created and no write path may use it.
 */
export const PUBLIC_DEMO_INSTANCE_KEY = "public_demo_instance" as const;

/** Fixed synthetic reader id. Every public-demo database must seed this row. */
export const PUBLIC_DEMO_READER_USER_ID = "00000000-0000-4000-8000-000000000001" as const;

type PublicDemoReaderRow = {
  id: string;
  email: string | null;
  name: string | null;
};

/**
 * Read the marker and the reader row in one statement so a marker change cannot
 * race the user lookup. The auth pool is the trusted runtime role; RLS-scoped
 * reads still run as the reader through `withUser`.
 */
export async function readPublicDemoReader(): Promise<SessionUser | null> {
  if (!publicDemoMode()) return null;

  const instanceId = publicDemoInstanceId();
  if (!instanceId) return null;

  const rows = await authQuery<PublicDemoReaderRow>(
    `select u.id, u.email, u.name
       from public.instance_settings s
       join public.users u on u.id = $2::uuid
      where s.key = $1
        and s.value = to_jsonb($3::text)
        and u.status = 'active'
        and u.is_owner = false
      limit 1`,
    [PUBLIC_DEMO_INSTANCE_KEY, PUBLIC_DEMO_READER_USER_ID, instanceId],
  );

  const reader = rows[0];
  if (!reader) return null;
  if (typeof reader.email !== "string" || !reader.email.trim()) return null;

  return {
    id: reader.id,
    email: reader.email,
    name: reader.name,
    isOwner: false,
  };
}

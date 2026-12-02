"use server";

import { createHash } from "node:crypto";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { signIn } from "@/lib/auth";
import { authQuery } from "@/lib/db";
import { normalizeEmail } from "@/lib/email";

const NEUTRAL_REDIRECT = "/login?check=email";
const IP_BUCKET = "login_ip";
const IP_LIMIT = 20;
const WINDOW = "1 hour";
const MAX_ADDRESS_CHARS = 64;
const IP_PATTERN = /^[0-9a-fA-F:.]+$/;

/**
 * One bounded header read. Proxies append to `X-Forwarded-For`; only the first
 * entry is the client. Anything malformed or over the cap becomes the shared
 * `unknown` key so a header cannot pick an arbitrary bucket.
 */
async function clientAddress(): Promise<string> {
  const incoming = await headers().catch(() => null);
  if (!incoming) return "unknown";
  const forwarded = incoming.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.slice(0, MAX_ADDRESS_CHARS * 2).split(",", 1)[0]?.trim() ?? "";
    if (first.length > 0 && first.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(first)) {
      return first.toLowerCase();
    }
  }
  const real = incoming.get("x-real-ip")?.trim() ?? "";
  if (real.length > 0 && real.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(real)) {
    return real.toLowerCase();
  }
  return "unknown";
}

/** Auth-pool call to the atomic fixed-window counter; the SQL hashes again. */
async function consume(
  bucket: string,
  key: string,
  limit: number,
  window: string,
): Promise<boolean> {
  const rows = await authQuery<{ allowed: boolean }>(
    "select allowed from public.app_rate_limit_consume($1, $2, $3, $4::interval)",
    [bucket, createHash("sha256").update(key, "utf8").digest("hex"), limit, window],
  );
  return rows[0]?.allowed === true;
}

export async function requestLink(formData: FormData): Promise<void> {
  const value = formData.get("email");
  const email = normalizeEmail(typeof value === "string" ? value : null);
  const address = await clientAddress();

  let admitted = false;
  try {
    // The per-address budget is consumed inside the Auth.js signIn callback so
    // direct /api/auth/signin/resend posts are covered too; this action owns
    // the per-IP bucket.
    admitted = await consume(IP_BUCKET, address, IP_LIMIT, WINDOW);
  } catch (error) {
    console.error("login rate limit unavailable", error);
    admitted = false;
  }

  if (admitted && email) {
    try {
      await signIn("resend", { email, redirectTo: "/" });
    } catch (error) {
      // Auth.js redirects on success; that signal must pass through. Refusals
      // (unknown domain, consumer mailbox, suspended user) and delivery
      // failures all produce the same neutral result below.
      let digest: unknown;
      if (typeof error === "object" && error !== null && "digest" in error) {
        digest = error.digest;
      }
      if (typeof digest === "string" && digest.startsWith("NEXT_REDIRECT")) throw error;
    }
  }

  redirect(NEUTRAL_REDIRECT);
}

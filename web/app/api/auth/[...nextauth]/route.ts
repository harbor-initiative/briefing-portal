import type { NextRequest } from "next/server";
import { handlers } from "@/lib/auth";
import { consumeLoginIpLimit } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const MAX_ADDRESS_CHARS = 64;
const IP_PATTERN = /^[0-9a-fA-F:.]+$/;

/** Same bounded X-Forwarded-For convention as the portal login action. */
function clientAddress(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.slice(0, MAX_ADDRESS_CHARS * 2).split(",", 1)[0]?.trim() ?? "";
    if (first.length > 0 && first.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(first)) {
      return first.toLowerCase();
    }
  }
  const real = request.headers.get("x-real-ip")?.trim() ?? "";
  if (real.length > 0 && real.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(real)) {
    return real.toLowerCase();
  }
  return "unknown";
}

/**
 * The portal action spends the per-IP login budget before calling Auth.js, but
 * a caller can POST directly to the provider's verification endpoint and skip
 * that action. Apply the same budget here; only the verification-request path
 * is guarded, so CSRF/session/callback requests keep Auth.js's normal flow.
 */
export async function POST(request: NextRequest): Promise<Response> {
  const pathname = new URL(request.url).pathname;
  if (pathname.endsWith("/signin/resend") || pathname.endsWith("/signin/resend/")) {
    try {
      const decision = await consumeLoginIpLimit(clientAddress(request));
      if (!decision.allowed) {
        return new Response(JSON.stringify({ error: "Too many sign-in attempts" }), {
          status: 429,
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            "Retry-After": String(decision.retryAfterSeconds),
          },
        });
      }
    } catch (error) {
      console.error("direct sign-in rate limit unavailable", error);
      return new Response(JSON.stringify({ error: "Sign-in is temporarily unavailable" }), {
        status: 503,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        },
      });
    }
  }
  return handlers.POST(request);
}

export const GET = handlers.GET;

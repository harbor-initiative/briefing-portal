import { hashToken } from "@/lib/content";
import { withUser } from "@/lib/db";
import { appHost } from "@/lib/env";

/**
 * Explicit share open (security).
 *
 * `GET` previews never spend a link. Only this `POST` calls `app_open_share`,
 * which spends a single-use share exactly once and mints a 10-minute content
 * token. The token is stored in a host-only, HttpOnly, SameSite=Lax cookie and
 * the browser is redirected to the clean share page. A reload re-reads the
 * cookie; it does not claim or spend the link again.
 *
 * The cookie name carries a truncated hash of the share token so two share
 * links opened in one browser keep separate sessions. This prefix and the value
 * shape must match `app/(public)/a/[token]/page.tsx` and the refresh route.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CONTENT_COOKIE_PREFIX = "bp_content_";
/** `app_mint_token_for_share` mints `now() + interval '10 minutes'`. */
const CONTENT_TOKEN_TTL_SECONDS = 600;
/** The expired token remains proof for the SQL refresh window. */
const CONTENT_PROOF_COOKIE_SECONDS = 24 * 60 * 60;

type OpenRow = {
  token: string | null;
  expires_at: Date | string | null;
};

type OpenContext = { params: Promise<{ token: string }> };

function contentCookieName(shareToken: string): string {
  return `${CONTENT_COOKIE_PREFIX}${hashToken(shareToken).slice(0, 16)}`;
}

function sharePath(shareToken: string): string {
  return `/a/${encodeURIComponent(shareToken)}`;
}

/** `Secure` only when this request arrived over HTTPS (local dev is HTTP). */
function isSecureRequest(request: Request): boolean {
  const forwarded = request.headers.get("x-forwarded-proto");
  if (forwarded) return forwarded.split(",", 1)[0]!.trim().toLowerCase() === "https";
  return new URL(request.url).protocol === "https:";
}

function cookieAttributes(secure: boolean): string {
  const parts = ["Path=/", "HttpOnly", "SameSite=Lax"];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function contentCookie(
  name: string,
  token: string,
  expiresAtMs: number,
  secure: boolean,
): string {
  const expiresAt = Math.floor(expiresAtMs / 1000);
  // The value records the token expiry for server-side scheduling; the cookie
  // itself lives for the database's 24-hour proof window so a reload can
  // refresh an already-expired token. No Domain attribute: host-only.
  return `${name}=v1.${expiresAt}.${token}; ${cookieAttributes(secure)}; Max-Age=${CONTENT_PROOF_COOKIE_SECONDS}`;
}

function seeOther(location: string, cookie?: string): Response {
  const headers = new Headers({
    Location: location,
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

function unavailable(shareToken: string): Response {
  return seeOther(`${sharePath(shareToken)}?open=unavailable`);
}

function notFound(): Response {
  return new Response("Not Found\n", {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: Request, context: OpenContext): Promise<Response> {
  // Cookies belong to the app host only. requirement makes the content host 404
  // everything outside `/c/*`; this check keeps a stray request from setting a
  // cookie on the content origin even before that lands.
  const host = request.headers.get("host");
  if (!host || host.toLowerCase() !== appHost().toLowerCase()) return notFound();

  const { token } = await context.params;
  if (!SHARE_TOKEN_PATTERN.test(token)) {
    return unavailable(token);
  }

  const secure = isSecureRequest(request);
  const name = contentCookieName(token);

  let row: OpenRow | undefined;
  try {
    const rows = await withUser(null, async (client) => {
      const result = await client.query<OpenRow>(
        "select token, expires_at from app_open_share($1)",
        [hashToken(token)],
      );
      return result.rows;
    });
    row = rows[0];
  } catch (error) {
    console.error(
      "share open failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return unavailable(token);
  }

  const contentToken = row?.token ?? null;
  if (!contentToken) {
    // Spent, expired, revoked or unpublished. Do not clear an existing cookie:
    // a double-submitted open can fail here after the first response already
    // stored a valid token for this browser. The share page validates whatever
    // cookie is present before rendering content.
    return unavailable(token);
  }

  const parsed = row?.expires_at ? new Date(row.expires_at).getTime() : Number.NaN;
  const expiresAt = Number.isFinite(parsed)
    ? parsed
    : Date.now() + CONTENT_TOKEN_TTL_SECONDS * 1000;

  return seeOther(sharePath(token), contentCookie(name, contentToken, expiresAt, secure));
}

function methodNotAllowed(): Response {
  return new Response(JSON.stringify({ error: { code: "method_not_allowed", message: "Use POST." } }), {
    status: 405,
    headers: {
      Allow: "POST",
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export const GET = methodNotAllowed;
export const HEAD = methodNotAllowed;

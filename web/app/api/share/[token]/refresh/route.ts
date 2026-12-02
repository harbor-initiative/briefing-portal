import { hashToken } from "@/lib/content";
import { withUser } from "@/lib/db";
import { appHost } from "@/lib/env";
import { jsonError, jsonResponse } from "@/lib/http";

/**
 * Same-browser content-token refresh (security).
 *
 * `app_refresh_share_token` mints a fresh 10-minute token for a still-valid
 * share without spending it again, but only when the caller proves possession
 * of a server-issued content token: this route sends the hash of the token from
 * the HttpOnly content cookie, and the database requires a matching
 * `content_tokens` row for the same share and item (revoked rows never count;
 * an expired row remains proof for 24 hours). A cookie whose shape looks right
 * but whose token was never issued is therefore refused; the marker alone is
 * not accepted.
 *
 * The cookie is host-only, so a cross-site `POST` cannot send it; that also
 * makes this endpoint CSRF-resistant without a separate token.
 *
 * The cookie name and value shape must match `app/(public)/a/[token]/page.tsx`
 * and the open route.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const SHARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const CONTENT_COOKIE_PREFIX = "bp_content_";
/** `app_mint_token_for_share` mints `now() + interval '10 minutes'`. */
const CONTENT_TOKEN_TTL_SECONDS = 600;
/** The expired token remains proof for the SQL refresh window. */
const CONTENT_PROOF_COOKIE_SECONDS = 24 * 60 * 60;

type RefreshContext = { params: Promise<{ token: string }> };

function contentCookieName(shareToken: string): string {
  return `${CONTENT_COOKIE_PREFIX}${hashToken(shareToken).slice(0, 16)}`;
}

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

function readCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      const value = part.slice(separator + 1).trim();
      return value || null;
    }
  }
  return null;
}

/**
 * Extract the content token from the cookie this application writes. The shape
 * check only tells us where the token ends; the database still has to find a
 * live content_tokens row for that exact hash.
 */
function contentTokenFromMarker(value: string): string | null {
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const seconds = Number(parts[1]);
  const token = parts[2];
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
  return token;
}

function contentCookie(name: string, token: string, secure: boolean): string {
  const expiresAt = Math.floor(Date.now() / 1000) + CONTENT_TOKEN_TTL_SECONDS;
  return `${name}=v1.${expiresAt}.${token}; ${cookieAttributes(secure)}; Max-Age=${CONTENT_PROOF_COOKIE_SECONDS}`;
}

function clearedCookie(name: string, secure: boolean): string {
  return `${name}=; ${cookieAttributes(secure)}; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`;
}

function methodNotAllowed(): Response {
  return jsonResponse(
    { error: { code: "method_not_allowed", message: "Use POST." } },
    405,
    { Allow: "POST" },
  );
}

export async function POST(request: Request, context: RefreshContext): Promise<Response> {
  // The content host must never mint or set a content cookie.
  const host = request.headers.get("host");
  if (!host || host.toLowerCase() !== appHost().toLowerCase()) return jsonError("not_found");

  const { token } = await context.params;
  if (!SHARE_TOKEN_PATTERN.test(token)) return jsonError("not_found");

  const secure = isSecureRequest(request);
  const name = contentCookieName(token);
  const marker = readCookie(request.headers.get("cookie"), name);
  const proof = marker ? contentTokenFromMarker(marker) : null;
  if (!proof) {
    // No same-browser content token: the explicit open must happen first.
    return jsonError("not_found");
  }

  let refreshed: string | null = null;
  try {
    const rows = await withUser(null, async (client) => {
      const result = await client.query<{ token: string | null }>(
        // p_mode stays null: the function derives it from the proof row and
        // refuses a caller-selected elevation.
        "select app_refresh_share_token($1,$2,$3::text) as token",
        [hashToken(token), hashToken(proof), null],
      );
      return result.rows;
    });
    refreshed = rows[0]?.token ?? null;
  } catch (error) {
    console.error(
      "share refresh failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    // A database/pool failure is not proof that the browser's capability is
    // invalid. Keep the 24-hour proof cookie so a later reload can retry;
    // only a null token from the proof function clears it.
    return jsonResponse(
      { error: { code: "unavailable", message: "The share could not be refreshed." } },
      503,
      { "Retry-After": "30" },
    );
  }

  if (!refreshed) {
    return jsonError("not_found", undefined, {
      "Set-Cookie": clearedCookie(name, secure),
    });
  }

  return jsonResponse(
    { ok: true, expiresInSeconds: CONTENT_TOKEN_TTL_SECONDS },
    200,
    { "Set-Cookie": contentCookie(name, refreshed, secure) },
  );
}

export const GET = methodNotAllowed;
export const HEAD = methodNotAllowed;

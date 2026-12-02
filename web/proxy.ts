import { NextResponse, type NextRequest } from "next/server";
import { contentHost, contentOrigin, publicDemoMode } from "@/lib/env";

/**
 * One 404 for every app-host `/c/*` request. It matches the content origin's
 * uniform 404 (body, content type, cache policy) so the two hosts cannot be
 * told apart by probing. Keep the body in sync with `CONTENT_NOT_FOUND_BODY` in
 * `lib/content.ts`; it is duplicated here so the proxy bundle does not pull in
 * the database and sanitizer modules.
 */
const CONTENT_NOT_FOUND_BODY = "Not Found\n";

function uniformNotFound(head: boolean): Response {
  return new Response(head ? null : CONTENT_NOT_FOUND_BODY, {
    status: 404,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(
        new TextEncoder().encode(CONTENT_NOT_FOUND_BODY).byteLength,
      ),
      "Content-Disposition": "inline",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

const PUBLIC_DEMO_ROBOTS = "noindex";

/**
 * Read-only surface of the hosted public demo. It is an allowlist of complete
 * paths: anything not named here (setup, login, the workbench, write APIs,
 * share/PDF/annotation routes, ...) gets the same uniform 404 as a content-host
 * miss. Methods other than GET/HEAD are refused before path matching.
 */
const PUBLIC_DEMO_EXACT_PATHS: Readonly<Record<string, true>> = {
  "/": true,
  "/search": true,
  "/api/search": true,
  "/collections": true,
  "/healthz": true,
  "/api/healthz": true,
  "/api/cron/cleanup": true,
  "/robots.txt": true,
  "/manifest.webmanifest": true,
  "/favicon.ico": true,
  "/sw.js": true,
};

const PUBLIC_DEMO_BRIEFING_PATH = /^\/b\/[a-z0-9][a-z0-9-]*$/i;
const PUBLIC_DEMO_COLLECTION_PATH = /^\/collections\/[^/]+$/;

/** `skipTrailingSlashRedirect` is on, so normalise here; routing still decides. */
function withoutTrailingSlash(pathname: string): string {
  const trimmed = pathname.replace(/\/+$/, "");
  return trimmed || "/";
}

export function isPublicDemoReadPath(rawPathname: string, method: string): boolean {
  if (method !== "GET" && method !== "HEAD") return false;

  // Compare the decoded path so encoded separators or dot segments cannot make a
  // static-asset prefix look like an allowed app path (or vice versa).
  let pathname = rawPathname;
  try {
    pathname = decodeURIComponent(rawPathname);
  } catch {
    return false;
  }
  if (pathname.includes("..")) return false;

  const path = withoutTrailingSlash(pathname);
  if (PUBLIC_DEMO_EXACT_PATHS[path] === true) return true;
  if (PUBLIC_DEMO_BRIEFING_PATH.test(path)) return true;
  if (PUBLIC_DEMO_COLLECTION_PATH.test(path)) return true;
  if (path === "/_next/static" || path.startsWith("/_next/static/")) return true;
  return false;
}

function withDemoRobots<T extends Response>(response: T): T {
  response.headers.set("X-Robots-Tag", PUBLIC_DEMO_ROBOTS);
  return response;
}

/**
 * The app-origin policy. `frame-src` and the reader's `img-src`/`media-src`
 * entries use the exact content origin, never `'self'`. Scripts stay
 * nonce-based with `strict-dynamic`; the service worker and install manifest
 * are same-origin only (`worker-src`, `manifest-src`), and `default-src` stays
 * `'none'`.
 *
 * Exported so a test can assert the directive set without invoking the proxy.
 */
export function appContentSecurityPolicy(
  value: string,
  content = contentOrigin(),
): string {
  return [
    "default-src 'none'",
    `style-src 'self' 'unsafe-inline'`,
    `script-src 'self' 'nonce-${value}' 'strict-dynamic'`,
    `worker-src 'self'`,
    `manifest-src 'self'`,
    `connect-src 'self'`,
    `img-src 'self' data: blob: ${content}`,
    `font-src 'self'`,
    `media-src 'self' ${content}`,
    `frame-src ${content}`,
    `form-action 'self'`,
    `base-uri 'none'`,
    `frame-ancestors 'none'`,
    `object-src 'none'`,
  ].join("; ");
}

export function proxy(request: NextRequest) {
  const host = request.headers.get("host")?.toLowerCase() ?? "";
  const pathname = request.nextUrl.pathname;
  const isContentPath = pathname === "/c" || pathname.startsWith("/c/");
  // Only a token plus a non-empty manifest path reaches the content route.
  // `/c`, `/c/`, `/c/<token>` and `/c/<token>/` must not fall through to the
  // Next app shell.
  const isContentBundle = /^\/c\/[A-Za-z0-9_-]{16,128}\/.+$/.test(pathname);

  // The content host is deliberately outside Auth.js and the app CSP. It serves
  // only token-scoped bundle paths; every app path (`/login`, `/setup`,
  // `/api/*`, `/`, ...) is a uniform 404 there. The route handler repeats the
  // host check, so this is defence in depth rather than the only gate.
  if (host && host === contentHost().toLowerCase()) {
    if (!isContentBundle) return uniformNotFound(request.method === "HEAD");
    return NextResponse.next();
  }

  const isPublicDemo = publicDemoMode();

  // The app host never serves content bundles. Answer before any route, CSP or
  // session work, with the same response the content host gives for a miss.
  if (isContentPath) {
    const notFound = uniformNotFound(request.method === "HEAD");
    return isPublicDemo ? withDemoRobots(notFound) : notFound;
  }

  // Public demo: GET/HEAD on the read allowlist only. Everything else is the
  // uniform 404, including sign-in, setup, the workbench, share/PDF/annotation
  // routes and every mutating method.
  if (isPublicDemo && !isPublicDemoReadPath(pathname, request.method)) {
    return withDemoRobots(uniformNotFound(request.method === "HEAD"));
  }

  const value = btoa(crypto.randomUUID().replaceAll("-", ""));
  const policy = appContentSecurityPolicy(value);
  const requestHeaders = new Headers(request.headers);
  requestHeaders.set("x-nonce", value);
  // Next derives its framework nonce from the request CSP header. Without this
  // every inline RSC/bootstrap script is emitted without a nonce and
  // `strict-dynamic` blocks it, so the app CSP must travel on the request as
  // well as the response.
  requestHeaders.set("Content-Security-Policy", policy);
  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set("Content-Security-Policy", policy);
  response.headers.set("X-Content-Type-Options", "nosniff");
  response.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  response.headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
  if (isPublicDemo) response.headers.set("X-Robots-Tag", PUBLIC_DEMO_ROBOTS);
  return response;
}

export const config = {
  // Every path is host-checked, including app build assets. `_next/static`
  // is public bytes, but serving it from the content origin would contradict
  // the content-host containment contract; the proxy returns the uniform 404
  // there and lets app-host requests through without a session lookup.
  matcher: ["/((?!_next/static).*)", "/_next/static/:path*"],
};

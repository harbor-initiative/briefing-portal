import {
  contentSecurityPolicy,
  decodeContentPath,
  injectBase,
  injectTheme,
  parseContentTheme,
  parseRange,
  resolveContentToken,
  rewriteRootAbsoluteCss,
  rewriteRootAbsoluteUrls,
  sanitizeStaticDocument,
  uniformNotFound,
  type ContentMode,
  type ResolvedContent,
} from "@/lib/content";
import { contentHost, storageDriver } from "@/lib/env";
import {
  allowsCrossOriginAsset,
  classifyMime,
  isHtmlContentType,
  type MimeDecision,
} from "@/lib/mime";
import { storageGet, storageGetBytes, storageRange } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type ContentParams = { token: string; path: string[] };
type ContentContext = { params: Promise<ContentParams> };

/** 32 random bytes as unpadded base64url, with a small tolerance for growth. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

/**
 * Vercel Functions cap a buffered response body at 4.5 MB. Documents that need
 * transformation are buffered: HTML/XHTML always (sanitizing in static mode and
 * injecting the token base), static SVG because of the sanitizer. Such a
 * document is refused with an explicit 413 instead of risking a failed or
 * truncated response. Non-document assets and interactive SVG stream from
 * storage and are not subject to this cap.
 */
const MAX_BUFFERED_DOCUMENT_BYTES = 4_500_000;
const DOCUMENT_TOO_LARGE_BODY = "Document exceeds the 4.5 MB buffered content limit\n";

export async function GET(request: Request, context: ContentContext): Promise<Response> {
  try {
    return await serve(request, await context.params);
  } catch (error) {
    console.error(
      "content origin request failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return unavailable(request.method === "HEAD");
  }
}

export async function HEAD(request: Request, context: ContentContext): Promise<Response> {
  try {
    return await serve(request, await context.params);
  } catch (error) {
    console.error(
      "content origin request failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return unavailable(request.method === "HEAD");
  }
}

async function serve(request: Request, params: ContentParams): Promise<Response> {
  const isHead = request.method === "HEAD";
  const host = request.headers.get("host");
  if (!host || host.toLowerCase() !== contentHost().toLowerCase()) return uniformNotFound(isHead);

  const token = params.token;
  if (!TOKEN_PATTERN.test(token)) return uniformNotFound(isHead);

  const relPath = decodeContentPath(params.path ?? []);
  if (!relPath) return uniformNotFound(isHead);

  const resolved = await resolveContentToken(token, relPath);
  if (!resolved) return uniformNotFound(isHead);

  const decision = classifyMime(relPath, resolved.contentType);
  const baseType = decision.contentType.split(";", 1)[0].trim().toLowerCase();
  const html = isHtmlContentType(decision.contentType);
  const css = baseType === "text/css";
  const staticSvg = decision.document && !html && resolved.mode === "static";

  if (html || staticSvg || css) {
    // The manifest size is known before the read. Refuse oversized documents
    // without buffering them; the encoded result is checked again below because
    // sanitizing can change the size.
    if (resolved.size > MAX_BUFFERED_DOCUMENT_BYTES) return documentTooLarge(isHead);

    const bytes = await storageGetBytes(resolved.storageKey);
    let text = new TextDecoder("utf-8").decode(bytes);
    if (html || staticSvg) {
      if (resolved.mode === "static") {
        // Real parser pass: scripts, event handlers, javascript: URLs, meta
        // refresh and author bases are removed before the token base is
        // injected.
        const flavor = !html
          ? "svg"
          : baseType === "application/xhtml+xml"
            ? "xhtml"
            : "html";
        text = sanitizeStaticDocument(text, flavor);
      }
      // Root-absolute references ignore `<base>`; rewrite them before injecting
      // the token-scoped base so original HTML does not escape to the content
      // origin's 404 or the app origin.
      text = rewriteRootAbsoluteUrls(text, token);
    } else {
      text = rewriteRootAbsoluteCss(text, token);
    }
    // The injected base is computed from the document's own directory and is
    // inserted before any surviving author base, so relative links resolve
    // inside this token's bundle.
    if (html) {
      text = injectBase(text, token, relPath);
      // Presentation-only: the allowlisted query value never reaches token,
      // path, header or capability resolution.
      const theme = parseContentTheme(new URL(request.url).searchParams.get("theme"));
      if (theme) text = injectTheme(text, theme);
    }
    const encoded = new TextEncoder().encode(text);
    if (encoded.byteLength > MAX_BUFFERED_DOCUMENT_BYTES) return documentTooLarge(isHead);
    return documentResponse(request, encoded, decision, resolved.mode, isHead);
  }

  return streamResponse(request, resolved, decision, isHead);
}

function documentResponse(
  request: Request,
  bytes: Uint8Array,
  decision: MimeDecision,
  mode: ContentMode,
  isHead: boolean,
): Response {
  const range = parseRange(request.headers.get("range"), bytes.byteLength);
  if (range === "unsatisfiable") return rangeNotSatisfiable(mode, bytes.byteLength);

  const headers = contentHeaders(decision, mode);
  headers.set("Accept-Ranges", "bytes");

  if (range) {
    headers.set("Content-Length", String(range.end - range.start + 1));
    headers.set("Content-Range", `bytes ${range.start}-${range.end}/${bytes.byteLength}`);
    return new Response(
      isHead ? null : (bytes.subarray(range.start, range.end + 1) as BodyInit),
      { status: 206, headers },
    );
  }

  headers.set("Content-Length", String(bytes.byteLength));
  return new Response(isHead ? null : (bytes as BodyInit), { status: 200, headers });
}

async function streamResponse(
  request: Request,
  resolved: ResolvedContent,
  decision: MimeDecision,
  isHead: boolean,
): Promise<Response> {
  const range = parseRange(request.headers.get("range"), resolved.size);
  if (range === "unsatisfiable") return rangeNotSatisfiable(resolved.mode, resolved.size);

  // Private Blob has no range read in the SDK path; degrade to a full 200
  // rather than claiming a partial response we cannot produce.
  if (range && storageDriver() === "local") {
    const part = await storageRange(resolved.storageKey, range.start, range.end);
    const end = Math.min(range.end, part.size - 1);
    if (part.size === 0 || end < range.start) {
      await part.stream.cancel();
      return rangeNotSatisfiable(resolved.mode, part.size);
    }

    const headers = contentHeaders(decision, resolved.mode);
    headers.set("Accept-Ranges", "bytes");
    headers.set("Content-Range", `bytes ${range.start}-${end}/${part.size}`);
    headers.set("Content-Length", String(end - range.start + 1));

    if (isHead) {
      await part.stream.cancel();
      return new Response(null, { status: 206, headers });
    }
    return new Response(part.stream, { status: 206, headers });
  }

  const full = await storageGet(resolved.storageKey);
  const headers = contentHeaders(decision, resolved.mode);
  if (storageDriver() === "local") headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(full.size));

  if (isHead) {
    await full.stream.cancel();
    return new Response(null, { status: 200, headers });
  }
  return new Response(full.stream, { status: 200, headers });
}

function contentHeaders(decision: MimeDecision, mode: ContentMode): Headers {
  const headers = new Headers({
    "Content-Type": decision.contentType,
    "Content-Disposition": decision.disposition,
    "Content-Security-Policy": contentSecurityPolicy(mode),
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
  // CORS is opt-in per approved asset only. Documents (HTML, XHTML, SVG, JSON,
  // PDF, text) never receive it, and no response sets a cookie.
  if (allowsCrossOriginAsset(decision)) {
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
  }
  return headers;
}

/**
 * An honest refusal for a document that cannot be transformed within the
 * buffered-response budget. It sets no cookie and offers no CORS.
 */
function documentTooLarge(head: boolean): Response {
  return new Response(head ? null : DOCUMENT_TOO_LARGE_BODY, {
    status: 413,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(new TextEncoder().encode(DOCUMENT_TOO_LARGE_BODY).byteLength),
      "Content-Disposition": "inline",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

function rangeNotSatisfiable(mode: ContentMode, size: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      "Content-Range": `bytes */${size}`,
      "Content-Length": "0",
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Disposition": "inline",
      "Content-Security-Policy": contentSecurityPolicy(mode),
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

function unavailable(head: boolean): Response {
  const body = "Content unavailable\n";
  return new Response(head ? null : body, {
    status: 500,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      "Content-Disposition": "inline",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

function methodNotFound(): Response {
  return uniformNotFound();
}

export const POST = methodNotFound;
export const PUT = methodNotFound;
export const PATCH = methodNotFound;
export const DELETE = methodNotFound;
export const OPTIONS = methodNotFound;

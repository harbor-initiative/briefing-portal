import {
  decodeContentPath,
  parseRange,
  resolveContentToken,
  uniformNotFound,
} from "@/lib/content";
import { appHost, storageDriver } from "@/lib/env";
import { classifyMime } from "@/lib/mime";
import { storageGet, storageRange } from "@/lib/storage";

/**
 * Same-origin PDF bytes for the inline reader (security).
 *
 * The content origin answers PDFs with `Content-Security-Policy: sandbox`,
 * which browser PDF viewers commonly refuse. This route stays on the app origin
 * and streams only `application/pdf` bytes for a live content token:
 *
 * - a missing, expired, revoked or cross-item token is the same uniform 404 as
 *   the content origin;
 * - a manifest entry that is not `application/pdf` is also that 404, so an
 *   allowlisted HTML or SVG file can never be rendered from here;
 * - the response is `no-store`, `nosniff`, `no-referrer` and sets no cookie.
 *
 * Range requests are served when storage can seek; private Vercel Blob has no
 * range read in the SDK path, so it degrades to a full 200 like the content
 * origin does.
 */

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 32 random bytes as unpadded base64url, with a small tolerance for growth. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;
const PDF_TYPE = "application/pdf";

type PdfParams = { token: string; path?: string[] };
type PdfContext = { params: Promise<PdfParams> };

export async function GET(request: Request, context: PdfContext): Promise<Response> {
  return serve(request, await context.params, false);
}

export async function HEAD(request: Request, context: PdfContext): Promise<Response> {
  return serve(request, await context.params, true);
}

async function serve(
  request: Request,
  params: PdfParams,
  isHead: boolean,
): Promise<Response> {
  try {
    return await stream(request, params, isHead);
  } catch (error) {
    console.error(
      "pdf request failed:",
      error instanceof Error ? error.message : "unknown error",
    );
    return unavailable(isHead);
  }
}

async function stream(
  request: Request,
  params: PdfParams,
  isHead: boolean,
): Promise<Response> {
  // The reader is same-origin on the app host. Never serve it from the content
  // host, whose contract is `/c/*` only and must carry no app cookies.
  const host = request.headers.get("host");
  if (!host || host.toLowerCase() !== appHost().toLowerCase()) return uniformNotFound(isHead);

  if (!TOKEN_PATTERN.test(params.token)) return uniformNotFound(isHead);

  const path = decodeContentPath(params.path ?? []);
  if (!path) return uniformNotFound(isHead);

  const resolved = await resolveContentToken(params.token, path);
  if (!resolved) return uniformNotFound(isHead);

  const decision = classifyMime(path, resolved.contentType);
  if (decision.contentType.split(";", 1)[0].trim().toLowerCase() !== PDF_TYPE) {
    return uniformNotFound(isHead);
  }

  const range = parseRange(request.headers.get("range"), resolved.size);
  if (range === "unsatisfiable") return rangeNotSatisfiable(resolved.size);

  if (range && storageDriver() === "local") {
    const part = await storageRange(resolved.storageKey, range.start, range.end);
    const end = Math.min(range.end, part.size - 1);
    if (part.size === 0 || end < range.start) {
      await part.stream.cancel();
      return rangeNotSatisfiable(part.size);
    }

    const headers = pdfHeaders();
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
  const headers = pdfHeaders();
  if (storageDriver() === "local") headers.set("Accept-Ranges", "bytes");
  headers.set("Content-Length", String(full.size));

  if (isHead) {
    await full.stream.cancel();
    return new Response(null, { status: 200, headers });
  }
  return new Response(full.stream, { status: 200, headers });
}

function pdfHeaders(): Headers {
  return new Headers({
    "Content-Type": PDF_TYPE,
    "Content-Disposition": "inline",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
}

function rangeNotSatisfiable(size: number): Response {
  return new Response(null, {
    status: 416,
    headers: {
      "Content-Range": `bytes */${Math.max(0, size)}`,
      "Content-Length": "0",
      "Content-Type": "text/plain; charset=utf-8",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "private, no-store",
    },
  });
}

function unavailable(isHead: boolean): Response {
  const body = "PDF unavailable\n";
  return new Response(isHead ? null : body, {
    status: 500,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Content-Length": String(new TextEncoder().encode(body).byteLength),
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

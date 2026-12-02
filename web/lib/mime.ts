/**
 * Content-type policy for bytes served by the content origin.
 *
 * The database's manifest MIME value and the filename are both untrusted. Only
 * an explicit allowlist is rendered inline; everything else is a download.
 * HTML, XHTML and SVG are documents, not applications: they are rendered in a
 * sandboxed frame with scripts disabled. XML/XSL is deliberately not a document
 * type here: browsers can treat it as XHTML and execute scripts if served
 * inline. A MIME that is not allowlisted becomes `application/octet-stream`
 * with `Content-Disposition: attachment`, so a browser cannot sniff it into an
 * active document. Unlike the legacy app-origin policy, this content origin must
 * load bundle CSS/JS/fonts for a document to render; the token and CSP keep
 * those assets inside the sandboxed content boundary.
 */

/** Documents are sandboxed and, in static mode, stripped of scripts. */
const DOCUMENT_TYPES: Record<string, true> = {
  "text/html": true,
  "application/xhtml+xml": true,
  "image/svg+xml": true,
};

/**
 * Bundle assets that must load inline for a document to render. CSS, JS and
 * fonts are still gated by the content token and by the CSP: static mode sets
 * `script-src 'none'`, interactive mode allows only this origin.
 */
const INLINE_TYPES: Record<string, true> = {
  "text/css": true,
  "text/javascript": true,
  "text/ecmascript": true,
  "application/javascript": true,
  "application/ecmascript": true,
  "text/plain": true,
  "text/markdown": true,
  "text/csv": true,
  "application/json": true,
  "application/pdf": true,
  "font/woff": true,
  "font/woff2": true,
  "font/ttf": true,
  "font/otf": true,
  "application/font-woff": true,
  "application/font-woff2": true,
  "application/vnd.ms-fontobject": true,
  "image/png": true,
  "image/jpeg": true,
  "image/gif": true,
  "image/webp": true,
  "image/avif": true,
  "image/bmp": true,
  "image/x-icon": true,
  "audio/aac": true,
  "audio/mpeg": true,
  "audio/mp4": true,
  "audio/ogg": true,
  "audio/wav": true,
  "audio/webm": true,
  "video/mp4": true,
  "video/ogg": true,
  "video/webm": true,
};

/**
 * Non-document assets that may opt into `Access-Control-Allow-Origin: *`.
 *
 * A sandboxed opaque-origin frame fetches `@font-face` resources and
 * `type="module"` scripts in CORS mode, so those need the header to render.
 * CSS, passive images, audio and video are included because they are inert
 * bytes behind the same capability token. Documents (HTML, XHTML, SVG) and
 * data-like documents (JSON, plain text, Markdown, CSV, PDF) are deliberately
 * absent: a document must never be readable cross-origin by script.
 */
const CORS_ASSET_TYPES: Record<string, true> = {
  "text/css": true,
  "text/javascript": true,
  "text/ecmascript": true,
  "application/javascript": true,
  "application/ecmascript": true,
  "font/woff": true,
  "font/woff2": true,
  "font/ttf": true,
  "font/otf": true,
  "application/font-woff": true,
  "application/font-woff2": true,
  "application/vnd.ms-fontobject": true,
  "image/png": true,
  "image/jpeg": true,
  "image/gif": true,
  "image/webp": true,
  "image/avif": true,
  "image/bmp": true,
  "image/x-icon": true,
  "audio/aac": true,
  "audio/mpeg": true,
  "audio/mp4": true,
  "audio/ogg": true,
  "audio/wav": true,
  "audio/webm": true,
  "video/mp4": true,
  "video/ogg": true,
  "video/webm": true,
};

/**
 * True only for approved non-document assets. HTML, XHTML, SVG and JSON (and
 * every other document-like or unknown type) return false, so no document ever
 * carries `Access-Control-Allow-Origin`.
 */
export function allowsCrossOriginAsset(decision: MimeDecision): boolean {
  if (decision.document) return false;
  const base = decision.contentType.split(";", 1)[0].trim().toLowerCase();
  return CORS_ASSET_TYPES[base] === true;
}

/** Filename fallbacks, used only when the manifest declares no MIME. */
const GUESSED_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".htm": "text/html",
  ".xhtml": "application/xhtml+xml",
  ".xht": "application/xhtml+xml",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".text": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".aac": "audio/aac",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".oga": "audio/ogg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".weba": "audio/webm",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".ogv": "video/ogg",
  ".webm": "video/webm",
};

export type MimeDisposition = "inline" | "attachment";

export type MimeDecision = {
  /** Normalized Content-Type value, with `charset=utf-8` on text types. */
  contentType: string;
  disposition: MimeDisposition;
  /** True only for HTML, XHTML and SVG: documents that must be sandboxed. */
  document: boolean;
};

function guessedType(relPath: string): string {
  const name = relPath.split("/").pop() ?? relPath;
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return GUESSED_TYPES[name.slice(dot).toLowerCase()] ?? "application/octet-stream";
}

/**
 * Classify a manifest entry. The declared MIME wins over the suffix, but
 * neither can escape the allowlist. Textual values are normalized to UTF-8.
 */
export function classifyMime(relPath: string, mime?: string | null): MimeDecision {
  const declared = mime?.trim() ?? "";
  const raw = declared.length > 0 ? declared : guessedType(relPath);
  const base = raw.split(";", 1)[0].trim().toLowerCase() || "application/octet-stream";

  if (DOCUMENT_TYPES[base]) {
    return { contentType: `${base}; charset=utf-8`, disposition: "inline", document: true };
  }

  if (INLINE_TYPES[base]) {
    const textual = base.startsWith("text/") || base === "application/json";
    return {
      contentType: textual ? `${base}; charset=utf-8` : base,
      disposition: "inline",
      document: false,
    };
  }

  return { contentType: "application/octet-stream", disposition: "attachment", document: false };
}

/** True for the two document types that accept an injected `<base>`. */
export function isHtmlContentType(contentType: string): boolean {
  const base = contentType.split(";", 1)[0].trim().toLowerCase();
  return base === "text/html" || base === "application/xhtml+xml";
}

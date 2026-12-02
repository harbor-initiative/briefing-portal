import { createHash } from "node:crypto";
import sanitizeHtml from "sanitize-html";
import { withUser } from "./db";
import { appOrigin, contentOrigin } from "./env";

export type ContentMode = "static" | "interactive";

export type MintContentTokenInput = {
  itemId: string;
  mode: ContentMode;
  /** Present when the token is minted for a share link rather than a session. */
  shareId?: string;
  /** Required for owner/member tokens; absent for share and anonymous reads. */
  userId?: string;
};

export type ResolvedContent = {
  itemId: string;
  changesetId: string;
  mode: ContentMode;
  storageKey: string;
  contentType: string | null;
  size: number;
};

type MintRow = { token: string | null };

type ResolveRow = {
  storage_key: string | null;
  content_type: string | null;
  size: string | number | null;
  mode: string | null;
  item_id: string | null;
  changeset_id: string | null;
};

/** SHA-256 hex. The database stores only this; the token itself is never stored. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/**
 * Mint a capability token through the database, which owns mode, item-state,
 * expiry and share validation. Returns null when the function refuses to mint.
 */
export async function mintContentToken(input: MintContentTokenInput): Promise<string | null> {
  const rows = await withUser(input.userId ?? null, async (client) => {
    const result = await client.query<MintRow>(
      "select app_mint_content_token($1::uuid,$2,$3::uuid) as token",
      [input.itemId, input.mode, input.shareId ?? null],
    );
    return result.rows;
  });

  const token = rows[0]?.token;
  if (typeof token !== "string" || token.length === 0) return null;
  return token;
}

function sizeOf(value: string | number | null): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Resolve a live token to one exact manifest entry. Any invalid, expired,
 * revoked, cross-item, wrong-mode or path-not-in-manifest state yields null, so
 * the caller can return the same 404 body for every failure.
 */
export async function resolveContentToken(
  token: string,
  path: string,
): Promise<ResolvedContent | null> {
  if (!token || !isSafeManifestPath(path)) return null;

  const rows = await withUser(null, async (client) => {
    const result = await client.query<ResolveRow>(
      "select * from app_resolve_content_token($1,$2)",
      [hashToken(token), path],
    );
    return result.rows;
  });

  const row = rows[0];
  if (!row) return null;

  const mode = row.mode;
  const size = sizeOf(row.size);
  if (
    (mode !== "static" && mode !== "interactive") ||
    !row.item_id ||
    !row.changeset_id ||
    !row.storage_key ||
    size === null
  ) {
    return null;
  }

  return {
    itemId: row.item_id,
    changesetId: row.changeset_id,
    mode,
    storageKey: row.storage_key,
    contentType: row.content_type?.trim() || null,
    size,
  };
}

/** Build the content-origin URL for a token and a bundle-relative path. */
export function contentUrl(token: string, path: string): string {
  const clean = path.replace(/^\/+/, "");
  const encodedPath = clean
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${contentOrigin()}/c/${encodeURIComponent(token)}/${encodedPath}`;
}

function safeSegment(segment: string): boolean {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function isSafeManifestPath(path: string): boolean {
  if (!path || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return false;
  }
  return path.split("/").every(safeSegment);
}

/**
 * Decode route segments into an exact manifest path, or null. Next has already
 * decoded the URL once; a second pass catches over-encoded traversal and NUL
 * while leaving literal percent signs in filenames usable.
 */
export function decodeContentPath(segments: readonly string[]): string | null {
  if (!Array.isArray(segments) || segments.length === 0) return null;

  const decoded: string[] = [];
  for (const raw of segments) {
    if (typeof raw !== "string" || !safeSegment(raw)) return null;

    let value = raw;
    if (value.includes("%")) {
      try {
        value = decodeURIComponent(value);
      } catch {
        // A filename may contain a literal '%'. Keep the already-decoded segment.
      }
    }
    if (!safeSegment(value)) return null;
    decoded.push(value);
  }

  return decoded.join("/");
}

export type ByteRange = { start: number; end: number };

/**
 * Parse a single `Range` header against a known size.
 *
 * null means "serve the whole representation" (no header, malformed, or
 * multi-range: RFC 9110 permits ignoring it). "unsatisfiable" means the caller
 * should answer 416.
 */
export function parseRange(
  header: string | null | undefined,
  size: number,
): ByteRange | "unsatisfiable" | null {
  if (!header) return null;
  if (!Number.isSafeInteger(size) || size < 0) return "unsatisfiable";

  const match = /^\s*bytes\s*=\s*(.*)$/i.exec(header);
  if (!match) return null;

  const spec = match[1].trim();
  if (!spec || spec.includes(",")) return null;

  const parts = /^(\d*)\s*-\s*(\d*)$/.exec(spec);
  if (!parts) return null;

  const [, rawStart, rawEnd] = parts;
  if (!rawStart && !rawEnd) return null;
  if (size === 0) return "unsatisfiable";

  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start >= size) return "unsatisfiable";

  const end = rawEnd ? Number(rawEnd) : size - 1;
  if (!Number.isSafeInteger(end) || end < start) return "unsatisfiable";

  return { start, end: Math.min(end, size - 1) };
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** One token-scoped root for stylesheet URLs. */
function cssRootUrl(token: string, value: string): string {
  return `/c/${token}/${value.slice(1)}`;
}

/**
 * Root-absolute URLs in an author document resolve against the content host's
 * root, not the token path, and `<base>` does not change URLs beginning with
 * `/`. Rewrite the URL-bearing attributes the sanitizer keeps, plus CSS
 * `url(/...)`/`@import "/..."` references, into this token's bundle. `//host`
 * and absolute/scheme URLs stay untouched. This runs after sanitization and
 * before the base is injected.
 */
export function rewriteRootAbsoluteUrls(html: string, token: string): string {
  const scoped = (value: string): string => {
    // Browsers trim URL whitespace and decode character references such as
    // `&#47;` before resolving a URL. Normalize those forms so a root-absolute
    // reference cannot bypass the rewrite with a leading space or entity.
    const normalized = value
      .trim()
      .replace(/^(?:&#0*47;|&#x0*2f;)/i, "/");
    return normalized.startsWith("/") && !normalized.startsWith("//")
      ? `/c/${token}/${normalized.slice(1)}`
      : value;
  };
  const srcset = (value: string): string =>
    value
      .split(",")
      .map((candidate) => {
        const match = /^(\s*)(\S+)(\s.*)?$/.exec(candidate);
        return match
          ? `${match[1]}${scoped(match[2])}${match[3] ?? ""}`
          : candidate;
      })
      .join(",");

  let rewritten = html.replace(
    /(\s(?:src|href|poster|cite|srcset|imagesrcset|xlink:href)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (
      _match,
      prefix: string,
      doubleQuoted: string,
      singleQuoted: string,
      unquoted: string,
    ) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
      const value =
        doubleQuoted !== undefined
          ? doubleQuoted
          : singleQuoted !== undefined
            ? singleQuoted
            : unquoted;
      const name = /([a-z]+)\s*=\s*$/i.exec(prefix)?.[1]?.toLowerCase() ?? "";
      const next = name === "srcset" || name === "imagesrcset"
        ? srcset(value)
        : scoped(value);
      return `${prefix}${quote}${next}${quote}`;
    },
  );

  const css = (value: string): string =>
    value
      .replace(
        /url\(\s*(['"]?)\s*(\/(?!\/)[^)'"]*)\1\s*\)/gi,
        (_match, quote: string, path: string) =>
          `url(${quote}${cssRootUrl(token, path.trim())}${quote})`,
      )
      .replace(
        /@import\s+(['"])\s*(\/(?!\/)[^'"]*)\1/gi,
        (_match, quote: string, path: string) =>
          `@import ${quote}${cssRootUrl(token, path.trim())}${quote}`,
      );
  const decodeStyleEntities = (value: string): string =>
    value
      .replace(/&quot;|&#0*34;|&#x0*22;/gi, '"')
      .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'");
  const encodeStyleQuotes = (value: string): string =>
    value.replace(/"/g, "&quot;").replace(/'/g, "&#39;");

  rewritten = rewritten.replace(
    /(\sstyle\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (
      _match,
      prefix: string,
      doubleQuoted: string,
      singleQuoted: string,
      unquoted: string,
    ) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
      const value =
        doubleQuoted !== undefined
          ? doubleQuoted
          : singleQuoted !== undefined
            ? singleQuoted
            : unquoted;
      return `${prefix}${quote}${encodeStyleQuotes(css(decodeStyleEntities(value)))}${quote}`;
    },
  );
  // SVG presentation attributes can carry a paint server reference without a
  // style attribute. They are not caught by the style pass.
  rewritten = rewritten.replace(
    /(\s(?:fill|stroke|filter|clip-path|mask|marker|marker-start|marker-mid|marker-end|cursor)\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/gi,
    (
      _match,
      prefix: string,
      doubleQuoted: string,
      singleQuoted: string,
      unquoted: string,
    ) => {
      const quote = doubleQuoted !== undefined ? '"' : singleQuoted !== undefined ? "'" : "";
      const value =
        doubleQuoted !== undefined
          ? doubleQuoted
          : singleQuoted !== undefined
            ? singleQuoted
            : unquoted;
      return `${prefix}${quote}${encodeStyleQuotes(css(decodeStyleEntities(value)))}${quote}`;
    },
  );
  return rewritten.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_match, open: string, value: string, close: string) =>
      `${open}${css(value)}${close}`,
  );
}

/** Rewrite root-absolute CSS references in a served stylesheet. */
export function rewriteRootAbsoluteCss(css: string, token: string): string {
  return css
    .replace(
      /url\(\s*(['"]?)\s*(\/(?!\/)[^)'"]*)\1\s*\)/gi,
      (_match, quote: string, path: string) =>
        `url(${quote}${cssRootUrl(token, path.trim())}${quote})`,
    )
    .replace(
      /@import\s+(['"])\s*(\/(?!\/)[^'"]*)\1/gi,
      (_match, quote: string, path: string) =>
        `@import ${quote}${cssRootUrl(token, path.trim())}${quote}`,
    );
}

/**
 * Inject the token-scoped base URL into the document head. The base is the
 * document's own directory, so relative links and assets in nested documents
 * resolve to the right token path. It is inserted before any remaining author
 * `<base>`, and the HTML parser honours the first base, so the injected one
 * wins; CSP `base-uri` also restricts the origin. XHTML gets a self-closing
 * element.
 *
 * `documentPath` is the bundle-relative path of the document. Omitting it
 * yields the bundle root, which is the previous two-argument behaviour.
 */
export function injectBase(html: string, token: string, documentPath = ""): string {
  const directory = documentPath
    .split("/")
    .slice(0, -1)
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const href = escapeAttribute(`/c/${token}/${directory ? `${directory}/` : ""}`);
  const xhtml =
    /^\s*<\?xml/i.test(html) ||
    /xmlns\s*=\s*["']http:\/\/www\.w3\.org\/1999\/xhtml["']/i.test(html);
  const tag = xhtml ? `<base href="${href}"/>` : `<base href="${href}">`;

  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }

  const htmlTag = /<html\b[^>]*>/i.exec(html);
  if (htmlTag) {
    const at = htmlTag.index + htmlTag[0].length;
    return html.slice(0, at) + tag + html.slice(at);
  }

  return tag + html;
}

/**
 * A presentation-only theme for served HTML. It never participates in token,
 * path or capability resolution, and the raw query value is never emitted.
 */
export type ContentTheme = "light" | "dark" | "system";

/** Allowlist exactly the three accepted query values; anything else is null. */
export function parseContentTheme(value: string | null | undefined): ContentTheme | null {
  return value === "light" || value === "dark" || value === "system" ? value : null;
}

/**
 * Palette overrides for the html-effectiveness common variables. Selectors are
 * attribute-specific, so they outrank an author `:root` block regardless of
 * document order. This is static CSS and contains no script.
 */
const THEME_STYLE = `<style id="briefing-theme">html[data-briefing-theme="light"],html[data-briefing-theme="system"]{color-scheme:light;--ivory:#faf9f5;--paper:#ffffff;--white:#ffffff;--slate:#141413;--clay:#0b6b5d;--oat:#e3dacc;--olive:#66794f;--rust:#b04a3f;--sky:#3a6d87;--gray-100:#f0eee6;--gray-150:#e9e6dc;--gray-300:#d1cfc5;--gray-500:#6f6e67;--gray-700:#3d3d3a}html[data-briefing-theme="dark"]{color-scheme:dark;--ivory:#1c1b19;--paper:#262521;--white:#262521;--slate:#f0eee6;--clay:#7fe3d2;--oat:#3b3730;--olive:#9bae7a;--rust:#d97a6d;--sky:#8fb3cf;--gray-100:#262521;--gray-150:#2e2c27;--gray-300:#45423b;--gray-500:#a3a199;--gray-700:#d7d3c8}html[data-briefing-theme="light"] body,html[data-briefing-theme="dark"] body,html[data-briefing-theme="system"] body{background-color:var(--ivory);color:var(--slate)}@media (prefers-color-scheme: dark){html[data-briefing-theme="system"]{color-scheme:dark;--ivory:#1c1b19;--paper:#262521;--white:#262521;--slate:#f0eee6;--clay:#7fe3d2;--oat:#3b3730;--olive:#9bae7a;--rust:#d97a6d;--sky:#8fb3cf;--gray-100:#262521;--gray-150:#2e2c27;--gray-300:#45423b;--gray-500:#a3a199;--gray-700:#d7d3c8}}html[data-briefing-theme="light"],html[data-briefing-theme="system"]{--gray-50:#f0eee6;--gray-200:#d1cfc5;--gray-400:#b5b2a9;--gray-600:#6b6963;--gray-800:#3d3d3a;--gray-900:#141413;--g100:#f0eee6;--g200:#d1cfc5;--g300:#d1cfc5;--g500:#6f6e67;--g700:#3d3d3a;--fg:#141413;--panel:#ffffff;--muted:#6f6e67;--line:#d1cfc5;--clay-d:#0b6b5d}html[data-briefing-theme="dark"]{--gray-50:#262521;--gray-200:#45423b;--gray-400:#6b6760;--gray-600:#b9b5ab;--gray-800:#f0eee6;--gray-900:#f0eee6;--g100:#262521;--g200:#45423b;--g300:#45423b;--g500:#a3a199;--g700:#d7d3c8;--fg:#f0eee6;--panel:#262521;--muted:#a3a199;--line:#45423b;--clay-d:#7fe3d2}@media (prefers-color-scheme: dark){html[data-briefing-theme="system"]{color-scheme:dark;--gray-50:#262521;--gray-200:#45423b;--gray-400:#6b6760;--gray-600:#b9b5ab;--gray-800:#f0eee6;--gray-900:#f0eee6;--g100:#262521;--g200:#45423b;--g300:#45423b;--g500:#a3a199;--g700:#d7d3c8;--fg:#f0eee6;--panel:#262521;--muted:#a3a199;--line:#45423b;--clay-d:#7fe3d2}}html[data-briefing-theme="dark"] pre,html[data-briefing-theme="dark"] .code{background-color:var(--gray-100)}@media (max-width:700px){html,body,.page,main{max-width:100%;min-width:0}pre,.code{max-width:100%;overflow-x:auto}table{display:block;max-width:100%;overflow-x:auto}}</style>`;

/** Element contents a browser treats as raw text, not document structure. */
const RAW_TEXT_ELEMENTS = new Set([
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
  "iframe",
  "noembed",
  "noframes",
  "noscript",
]);

/** The real document elements `injectTheme` locates. */
const THEME_DOCUMENT_TAGS = new Set(["html", "head", "body"]);

type DocumentTag = {
  name: string;
  closing: boolean;
  /** Index of the opening `<`. */
  start: number;
  /** Index just past the closing `>`. */
  end: number;
};

/** Find the end of a tag, ignoring `>` inside quoted attribute values. */
function skipTag(html: string, from: number): number {
  let at = from;
  while (at < html.length) {
    const ch = html[at];
    if (ch === '"' || ch === "'") {
      const close = html.indexOf(ch, at + 1);
      if (close < 0) return html.length;
      at = close + 1;
      continue;
    }
    if (ch === ">") return at + 1;
    at += 1;
  }
  return html.length;
}

/** Skip a raw-text element's contents, honouring the browser's close-tag rule. */
function skipRawText(html: string, name: string, from: number): number {
  const close = new RegExp(`<\\/${name}(?=[\\s/>])`, "gi");
  close.lastIndex = from;
  const match = close.exec(html);
  return match ? skipTag(html, match.index + match[0].length) : html.length;
}

/**
 * Scan the real document structure and return matches for `names`. Comments,
 * CDATA, declarations, processing instructions, template contents and raw-text
 * element bodies are skipped, because markup there is author text or inert
 * content rather than a start tag the HTML parser will honour. This keeps the
 * theme out of `<script>` strings, comments and `<textarea>` bodies.
 */
function scanDocumentTags(html: string, names: ReadonlySet<string>): DocumentTag[] {
  const tags: DocumentTag[] = [];
  let at = 0;
  let templateDepth = 0;

  while (at < html.length) {
    const open = html.indexOf("<", at);
    if (open < 0) break;
    at = open;

    if (html.startsWith("<!--", at)) {
      const close = html.indexOf("-->", at + 4);
      at = close < 0 ? html.length : close + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", at)) {
      const close = html.indexOf("]]>", at + 9);
      at = close < 0 ? html.length : close + 3;
      continue;
    }

    const closing = html[at + 1] === "/";
    const nameStart = closing ? at + 2 : at + 1;
    const first = html.charAt(nameStart);
    if (first === "!" || first === "?") {
      at = skipTag(html, nameStart + 1);
      continue;
    }
    if (!/[a-zA-Z]/.test(first)) {
      at += 1;
      continue;
    }

    let nameEnd = nameStart;
    while (nameEnd < html.length && /[a-zA-Z0-9:_-]/.test(html[nameEnd])) nameEnd += 1;
    const name = html.slice(nameStart, nameEnd).toLowerCase();
    const end = skipTag(html, nameEnd);
    const selfClosing = html[end - 2] === "/";

    if (name === "plaintext" && !closing) break;
    if (!closing && !selfClosing && RAW_TEXT_ELEMENTS.has(name)) {
      at = skipRawText(html, name, end);
      continue;
    }
    if (templateDepth > 0) {
      if (name === "template") {
        if (closing) templateDepth -= 1;
        else if (!selfClosing) templateDepth += 1;
      }
      at = end;
      continue;
    }
    if (name === "template" && !closing && !selfClosing) {
      templateDepth += 1;
      at = end;
      continue;
    }
    if (names.has(name)) {
      tags.push({ name, closing, start: at, end });
      at = end;
      continue;
    }
    at = end;
  }
  return tags;
}

/**
 * Apply an allowlisted theme to an HTML document. Must run after sanitization
 * and base injection: the style is constant trusted markup and the attribute
 * value is a fixed literal, never the request query.
 *
 * The attribute and style are inserted at positions in the parsed document, not
 * at the first textual match, so decoy markup in comments, scripts, styles,
 * textareas, titles or template contents never receives them.
 */
export function injectTheme(html: string, theme: ContentTheme): string {
  const resolved = theme === "dark" ? "dark" : theme === "light" ? "light" : "system";
  const attribute = `data-briefing-theme="${escapeAttribute(resolved)}"`;
  const tags = scanDocumentTags(html, THEME_DOCUMENT_TAGS);
  const htmlOpen = tags.find((tag) => tag.name === "html" && !tag.closing);

  let document: string;
  let adjust: (position: number) => number;
  if (htmlOpen) {
    const insertAtHtml = htmlOpen.start + "<html".length;
    document = `${html.slice(0, insertAtHtml)} ${attribute}${html.slice(insertAtHtml)}`;
    const shift = attribute.length + 1;
    adjust = (position) => (position >= insertAtHtml ? position + shift : position);
  } else {
    const wrapper = `<html ${attribute}>`;
    document = `${wrapper}${html}</html>`;
    adjust = (position) => position + wrapper.length;
  }

  const headOpen = tags.find((tag) => tag.name === "head" && !tag.closing);
  const headClose = tags.find((tag) => tag.name === "head" && tag.closing);
  const bodyOpen = tags.find((tag) => tag.name === "body" && !tag.closing);
  const bodyClose = tags.find((tag) => tag.name === "body" && tag.closing);

  let styleAt: number;
  if (headOpen) styleAt = headOpen.end;
  else if (headClose) styleAt = headClose.start;
  else if (bodyClose) styleAt = bodyClose.start;
  else if (bodyOpen) styleAt = bodyOpen.end;
  else styleAt = htmlOpen ? htmlOpen.end : 0;

  const insertAt = adjust(styleAt);
  return `${document.slice(0, insertAt)}${THEME_STYLE}${document.slice(insertAt)}`;
}

/**
 * Static-document sanitizer.
 *
 * CSP is the authority; this pass is defence in depth for the common mistakes
 * that survive a regex: slash-separated handlers (`<svg/onload=...>`), mixed
 * case or entity-encoded `javascript:` URLs, `<meta http-equiv="refresh">`
 * navigation, and author `<base>` elements that would otherwise race the
 * injected base. It is a real HTML/XML parser pass, so it sees the attributes
 * and structure a browser sees instead of guessing with regular expressions.
 *
 * HTML document markup, ordinary links, images, media, forms and styles are
 * kept. Active embedding (`script`, `base`, `iframe`, `object`, `embed`) is
 * removed. Any `on*` attribute is dropped by the attribute allowlist, and any
 * URL-valued attribute is scheme-checked (http, https, mailto, tel; `data:`
 * only for images). `data-onclick` and friends are inert data attributes and
 * are kept, as are `aria-*` attributes.
 *
 * Inline SVG is kept as a deliberately small presentation subset: `svg`, `g`,
 * `defs`, `title`, `desc`, shapes, paths, text, gradients, patterns, markers,
 * masks, symbols and `use`, with only the geometry and presentation attributes
 * the corpus charts need. `href`/`xlink:href` are allowed only as same-document
 * fragments (`#id`), so `use` cannot reference another document. Other
 * references are not attribute-filtered: paint-server `url(...)` values and
 * CSS references are blocked from loading by the content CSP instead.
 * `script`, `foreignObject`, `animate`, `set`, `animateMotion`,
 * `animateTransform`, `discard` and event-handler attributes are dropped, and
 * the contents of removed active elements are discarded rather than hoisted.
 * MathML is still not in the allowlist: htmlparser2 does not apply the
 * browser's foreign-content name adjustments for it.
 *
 * htmlparser2 applies the SVG element-name adjustment inside `<svg>` but
 * lowercases attribute names in `text/html`, so multi-word attributes come back
 * lowercase (`viewbox`, `markerwidth`, `gradientunits`). That is safe: the
 * browser's foreign-content adjustment restores the camelCase attribute names.
 * The allowlist carries both element spellings and both attribute cases so
 * XML-parsed XHTML documents, which are case-sensitive, keep their names.
 *
 * - `html`: `text/html`; void elements serialise without an XHTML slash.
 * - `xhtml`: parsed in XML mode so namespaces and case survive; void elements
 *   keep the self-closing slash required by `application/xhtml+xml`.
 * - `svg`: `image/svg+xml`; the SVG grammar is preserved, while
 *   `script`, `base`, `foreignObject`, `animate`, `set` and related active
 *   elements, event-handler attributes, non-fragment `href` values and unsafe
 *   URLs are removed.
 */
export type StaticDocumentFlavor = "html" | "xhtml" | "svg";

/**
 * The static inline-SVG subset. Active elements are intentionally absent:
 * `script`, `foreignObject`, `animate`, `set` and friends never reach the
 * element allowlist, and their contents are dropped through `nonTextTags`.
 */
const SVG_TAGS = [
  "svg",
  "g",
  "defs",
  "title",
  "desc",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "text",
  "tspan",
  "marker",
  "pattern",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "symbol",
  "use",
];

/**
 * Both spellings: `text/html` reaches the parser with adjusted camelCase SVG
 * element names, while the XHTML flavour parses XML case-sensitively. The
 * lowercase duplicates keep literal lowercase SVG elements safe in XML mode.
 */
const SVG_ELEMENT_NAMES = [...new Set(SVG_TAGS.flatMap((tag) => [tag, tag.toLowerCase()]))];

const SVG_ATTRIBUTES = [
  "viewBox",
  "xmlns",
  "xmlns:xlink",
  "width",
  "height",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "cx",
  "cy",
  "r",
  "rx",
  "ry",
  "d",
  "points",
  "transform",
  "fill",
  "fill-opacity",
  "fill-rule",
  "stroke",
  "stroke-width",
  "stroke-opacity",
  "stroke-linecap",
  "stroke-linejoin",
  "stroke-dasharray",
  "stroke-dashoffset",
  "stroke-miterlimit",
  "marker-start",
  "marker-mid",
  "marker-end",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "orient",
  "opacity",
  "text-anchor",
  "font-family",
  "font-size",
  "font-style",
  "font-weight",
  "dominant-baseline",
  "alignment-baseline",
  "baseline-shift",
  "offset",
  "stop-color",
  "stop-opacity",
  "gradientUnits",
  "gradientTransform",
  "clipPathUnits",
  "clip-path",
  "mask",
  "maskUnits",
  "maskContentUnits",
  "preserveAspectRatio",
  "href",
  "xlink:href",
  "pathLength",
  "paint-order",
  "vector-effect",
  "visibility",
  "display",
  "overflow",
  "id",
  "class",
  "style",
];

const SVG_ALLOWED_ATTRIBUTES = [
  ...new Set(SVG_ATTRIBUTES.flatMap((name) => [name, name.toLowerCase()])),
];

const SVG_ELEMENTS = new Set(SVG_ELEMENT_NAMES.map((name) => name.toLowerCase()));

/**
 * Elements whose contents must disappear with the element. `foreignObject`
 * can carry HTML or embedded content, and animation elements can reprogram an
 * otherwise safe attribute, so neither is ever unwrapped in place.
 */
const ACTIVE_SVG_TAGS = [
  "script",
  "base",
  "foreignObject",
  "foreignobject",
  "animate",
  "animateMotion",
  "animatemotion",
  "animateTransform",
  "animatetransform",
  "set",
  "discard",
  "handler",
];

const HTML_TAGS = [
  "html",
  "head",
  "body",
  "title",
  "meta",
  "link",
  "style",
  "address",
  "article",
  "aside",
  "footer",
  "header",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hgroup",
  "main",
  "nav",
  "section",
  "search",
  "blockquote",
  "dd",
  "div",
  "dl",
  "dt",
  "figcaption",
  "figure",
  "hr",
  "li",
  "menu",
  "ol",
  "p",
  "pre",
  "ul",
  "a",
  "abbr",
  "b",
  "bdi",
  "bdo",
  "br",
  "cite",
  "code",
  "data",
  "dfn",
  "em",
  "i",
  "kbd",
  "mark",
  "q",
  "rb",
  "rp",
  "rt",
  "rtc",
  "ruby",
  "s",
  "samp",
  "small",
  "span",
  "strong",
  "sub",
  "sup",
  "time",
  "u",
  "var",
  "wbr",
  "caption",
  "col",
  "colgroup",
  "table",
  "tbody",
  "td",
  "tfoot",
  "th",
  "thead",
  "tr",
  "audio",
  "video",
  "source",
  "track",
  "picture",
  "img",
  "map",
  "area",
  "del",
  "ins",
  "details",
  "summary",
  "dialog",
  "meter",
  "progress",
  "output",
  "canvas",
  "fieldset",
  "legend",
  "label",
  "input",
  "button",
  "select",
  "datalist",
  "optgroup",
  "option",
  "textarea",
  "noscript",
  ...SVG_ELEMENT_NAMES,
];

const URL_SCHEMES = ["http", "https", "mailto", "tel"];
const IMAGE_SCHEMES = ["http", "https", "data"];

const HTML_ATTRIBUTES: sanitizeHtml.IOptions["allowedAttributes"] = {
  "*": [
    "class",
    "id",
    "style",
    "title",
    "lang",
    "dir",
    "role",
    "hidden",
    "tabindex",
    "translate",
    "spellcheck",
    "itemid",
    "itemprop",
    "itemref",
    "itemscope",
    "itemtype",
    "aria-*",
    "data-*",
  ],
  ...Object.fromEntries(
    SVG_ELEMENT_NAMES.map((tag): [string, string[]] => [tag, SVG_ALLOWED_ATTRIBUTES]),
  ),
  html: ["lang", "dir", "xmlns"],
  meta: ["charset", "name", "content", "http-equiv", "media"],
  link: [
    "href",
    "rel",
    "type",
    "media",
    "sizes",
    "as",
    "crossorigin",
    "integrity",
    "referrerpolicy",
    "hreflang",
    "title",
  ],
  style: ["media", "type", "title"],
  a: ["href", "name", "target", "rel", "download", "hreflang", "type", "referrerpolicy"],
  area: ["href", "alt", "coords", "shape", "target", "rel", "download", "referrerpolicy"],
  img: [
    "src",
    "srcset",
    "sizes",
    "alt",
    "width",
    "height",
    "loading",
    "decoding",
    "referrerpolicy",
    "crossorigin",
    "usemap",
    "ismap",
  ],
  source: ["src", "srcset", "sizes", "type", "media", "width", "height"],
  track: ["src", "kind", "srclang", "label", "default"],
  audio: ["src", "controls", "autoplay", "loop", "muted", "preload", "crossorigin"],
  video: [
    "src",
    "controls",
    "autoplay",
    "loop",
    "muted",
    "preload",
    "poster",
    "width",
    "height",
    "playsinline",
    "crossorigin",
  ],
  map: ["name"],
  ol: ["start", "reversed", "type"],
  li: ["value"],
  col: ["span", "width"],
  colgroup: ["span", "width"],
  td: ["colspan", "rowspan", "headers", "scope", "abbr", "align", "valign", "width", "height"],
  th: ["colspan", "rowspan", "headers", "scope", "abbr", "align", "valign", "width", "height"],
  time: ["datetime"],
  data: ["value"],
  del: ["cite", "datetime"],
  ins: ["cite", "datetime"],
  details: ["open"],
  dialog: ["open"],
  meter: ["value", "min", "max", "low", "high", "optimum"],
  progress: ["value", "max"],
  output: ["for", "form", "name"],
  canvas: ["width", "height"],
  fieldset: ["disabled", "form", "name"],
  label: ["for", "form"],
  input: [
    "type",
    "name",
    "value",
    "placeholder",
    "checked",
    "disabled",
    "readonly",
    "required",
    "min",
    "max",
    "step",
    "pattern",
    "autocomplete",
    "inputmode",
    "accept",
    "multiple",
    "size",
    "minlength",
    "maxlength",
    "list",
    "form",
    "alt",
    "src",
    "width",
    "height",
  ],
  button: ["type", "name", "value", "disabled", "form"],
  select: ["name", "multiple", "size", "disabled", "required", "form"],
  optgroup: ["label", "disabled"],
  option: ["value", "selected", "disabled", "label"],
  textarea: [
    "name",
    "rows",
    "cols",
    "placeholder",
    "disabled",
    "readonly",
    "required",
    "maxlength",
    "minlength",
    "wrap",
    "form",
  ],
};

function isMetaRefresh(attribs: sanitizeHtml.Attributes): boolean {
  return Object.keys(attribs).some(
    (name) =>
      name.toLowerCase() === "http-equiv" &&
      String(attribs[name]).trim().toLowerCase() === "refresh",
  );
}

function dropActiveElement(frame: sanitizeHtml.IFrame): boolean {
  if (frame.tag === "script" || frame.tag === "base") return true;
  return frame.tag === "meta" && isMetaRefresh(frame.attribs);
}

const HTML_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: HTML_TAGS,
  allowedAttributes: HTML_ATTRIBUTES,
  allowedSchemes: URL_SCHEMES,
  allowedSchemesByTag: { img: IMAGE_SCHEMES, source: IMAGE_SCHEMES },
  // Keep data attributes and aria attributes; event handlers are never on the
  // allowlist, so every spelling (case, slash separation, entities) is dropped
  // by the parser before serialisation.
  allowProtocolRelative: true,
  allowVulnerableTags: true,
  disallowedTagsMode: "discard",
  // Drop the content of active elements rather than unwrapping it. `script`,
  // `style`, `textarea`, `option` and `xmp` are sanitize-html's defaults; the
  // SVG entries close the foreignObject/animation hole in `text/html` mode,
  // where a disallowed tag is otherwise replaced by its children.
  nonTextTags: [
    "script",
    "style",
    "textarea",
    "option",
    "xmp",
    ...ACTIVE_SVG_TAGS,
  ],
  parseStyleAttributes: true,
  // Keep fragments as fragments; the route serves whatever the manifest says
  // is a document, and full documents must keep their head/body markup.
  enforceHtmlBoundary: false,
  exclusiveFilter: dropActiveElement,
  transformTags: { "*": stripEventHandlerAttributes },
};

const XHTML_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  ...HTML_SANITIZE_OPTIONS,
  parser: { xmlMode: true, decodeEntities: true },
};

function stripEventHandlerAttributes(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  // XML documents can namespace-prefix SVG names (`svg:use`); the local name
  // decides whether a reference must stay inside this document.
  const localTag = tagName.toLowerCase().replace(/^.*:/, "");
  const isSvgElement = SVG_ELEMENTS.has(localTag);
  const kept: sanitizeHtml.Attributes = {};
  for (const [name, value] of Object.entries(attribs)) {
    if (/^on/i.test(name)) continue;
    // `use` may only target this document. An external URL here would fetch
    // another resource or another document's id. Paint-server `url(...)`
    // values are not filtered here; the content CSP blocks their loads.
    const attribute = name.toLowerCase();
    if (
      isSvgElement &&
      (attribute === "href" || attribute === "xlink:href") &&
      !String(value).trim().startsWith("#")
    ) {
      continue;
    }
    kept[name] = value;
  }
  return { tagName, attribs: kept };
}

const SVG_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  parser: { xmlMode: true, decodeEntities: true },
  // Keep the SVG grammar instead of maintaining a fragile element allowlist.
  // The active elements and attributes are removed explicitly below, and the
  // static-mode CSP still forbids scripts.
  allowedTags: false,
  allowedAttributes: false,
  allowVulnerableTags: true,
  disallowedTagsMode: "discard",
  exclusiveFilter: (frame) =>
    ACTIVE_SVG_TAGS.includes(frame.tag.toLowerCase().replace(/^.*:/, "")),
  transformTags: { "*": stripEventHandlerAttributes },
};

/** The optional XML declaration and doctype survive the parser pass. */
const DOCUMENT_PREFIX = /^(\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?(?:<!doctype[^>]*>\s*)?)/i;

function sanitizeDocument(markup: string, options: sanitizeHtml.IOptions): string {
  const prefix = DOCUMENT_PREFIX.exec(markup)?.[1] ?? "";
  const keepPrefix = /[^\s\uFEFF]/.test(prefix);
  const body = keepPrefix ? markup.slice(prefix.length) : markup;
  const clean = sanitizeHtml(body, options);
  return keepPrefix ? prefix + clean : clean;
}

/**
 * Sanitize a static document with a real parser. HTML void elements are
 * serialised without the XHTML slash so ordinary fragments round-trip as
 * expected; XHTML and SVG keep it because they are XML.
 */
export function sanitizeStaticDocument(
  markup: string,
  flavor: StaticDocumentFlavor = "html",
): string {
  if (flavor === "svg") return sanitizeDocument(markup, SVG_SANITIZE_OPTIONS);
  if (flavor === "xhtml") return sanitizeDocument(markup, XHTML_SANITIZE_OPTIONS);
  return sanitizeDocument(markup, HTML_SANITIZE_OPTIONS).replace(/ \/>/g, ">");
}

/**
 * Remove executable markup from a document served in static mode. Kept as the
 * HTML-flavour wrapper for existing callers.
 */
export function stripScripts(html: string): string {
  return sanitizeStaticDocument(html, "html");
}

/**
 * The content-origin policy from docs/content-isolation.md. There is no
 * `allow-same-origin` and no cookie access; documents carry no CORS. Static
 * mode removes `allow-scripts` and forbids scripts entirely. Static assets may
 * opt into `Access-Control-Allow-Origin: *` in the route, never documents.
 */
export function contentSecurityPolicy(mode: ContentMode): string {
  const origin = contentOrigin();
  const app = appOrigin();
  const directives = [
    mode === "interactive" ? "sandbox allow-scripts" : "sandbox",
    "default-src 'none'",
    `img-src ${origin} data:`,
    `media-src ${origin}`,
    `style-src ${origin} 'unsafe-inline'`,
    mode === "interactive" ? `script-src ${origin} 'unsafe-inline'` : "script-src 'none'",
    `font-src ${origin} data:`,
    "connect-src 'none'",
    "object-src 'none'",
    `base-uri ${origin}`,
    "form-action 'none'",
    `frame-ancestors ${app}`,
  ];
  return directives.join("; ");
}

export const CONTENT_NOT_FOUND_BODY = "Not Found\n";

/**
 * One response for every invalid token, path, host or mode. Nothing about the
 * failure is disclosed, and no token or URL is echoed.
 */
export function uniformNotFound(head = false): Response {
  const headers = new Headers({
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(new TextEncoder().encode(CONTENT_NOT_FOUND_BODY).byteLength),
    "Content-Disposition": "inline",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "private, no-store",
  });
  return new Response(head ? null : CONTENT_NOT_FOUND_BODY, { status: 404, headers });
}

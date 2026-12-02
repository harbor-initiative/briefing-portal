import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { storagePut } from "./storage";

export type SnapshotInput = {
  html: string;
  baseUrl?: string;
  maxBytes?: number;
  timeoutMs?: number;
  /** Hard cap on the number of distinct remote references attempted. */
  maxAssets?: number;
};

export type SnapshotFile = {
  path: string;
  blob_key: string;
  sha256: string;
  bytes: number;
  contentType: string;
};

export type SnapshotResult = {
  html: string;
  warnings: string[];
  fetched: number;
  skipped: number;
  files: SnapshotFile[];
};

const DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const DEFAULT_PER_ASSET_BYTES = 5 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_ASSETS = 64;
const MAX_REDIRECTS = 5;
const MAX_CSS_DEPTH = 3;
const UNREACHABLE_SUFFIX = "not archived: unreachable";

const METADATA_HOSTS: Record<string, true> = {
  metadata: true,
  "metadata.google.internal": true,
  "metadata.goog": true,
  "metadata.azure.internal": true,
  "metadata.oraclecloud.com": true,
  "instance-data": true,
  "instance-data.ec2.internal": true,
};

type Ctx = {
  baseUrl?: URL;
  maxBytes: number;
  perAssetBytes: number;
  /** Absolute epoch time after which no new network work may start. */
  deadlineAt: number;
  maxAssets: number;
  assetAttempts: number;
  warnings: string[];
  warningSet: Set<string>;
  failedKeys: Set<string>;
  pending: Set<string>;
  urlCache: Map<string, string>;
  storedKeys: Set<string>;
  files: Map<string, SnapshotFile>;
  importWarnings: Set<string>;
  fetched: number;
  skipped: number;
  usedBytes: number;
};

type FetchedAsset = {
  bytes: Uint8Array;
  contentType: string;
  finalUrl: URL;
};

export type ResolvedPublicUrl = {
  readonly url: URL;
  /** The single validated address the connection is pinned to. */
  readonly address: string;
  readonly family: number;
};

/**
 * A blocked host, private answer, DNS failure, connect error, timeout or
 * non-2xx response. Callers collapse these into one generic warning and keep
 * `detail` for server logs only.
 */
class SnapshotUnreachableError extends Error {
  readonly detail: string;

  constructor(detail: string) {
    super("unreachable");
    this.name = "SnapshotUnreachableError";
    this.detail = detail;
  }
}

/** A policy failure that is safe to describe in the change message. */
class SnapshotPolicyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SnapshotPolicyError";
  }
}

type LinkTarget = {
  label: string;
  expectCss: boolean;
};

/**
 * Resolve a URL once and return the validated address to dial.
 *
 * Every DNS answer is checked; the chosen address is the one the connection is
 * pinned to. The URL keeps its hostname for the Host header and TLS SNI, but
 * no later lookup is allowed to change the peer (security).
 */
export async function resolvePublicUrl(
  input: string,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<ResolvedPublicUrl> {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error("invalid URL");
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`blocked protocol ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("URL credentials are not allowed");
  }

  const host = normaliseHostname(url.hostname);
  if (!host) throw new Error("URL has no host");
  if (host === "localhost" || host.endsWith(".localhost") || Object.hasOwn(METADATA_HOSTS, host)) {
    throw new Error(`blocked host ${host}`);
  }

  const literalFamily = isIP(host);
  if (literalFamily) {
    if (isUnsafeAddress(host)) {
      throw new Error(`blocked non-public address ${host}`);
    }
    return { url, address: host, family: literalFamily };
  }

  let records: Array<{ address: string; family: number }>;
  try {
    records = await withDeadline(lookup(host, { all: true }), timeoutMs);
  } catch (error) {
    if (error instanceof SnapshotUnreachableError) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`DNS lookup failed for ${host}: ${reason}`);
  }
  if (!records.length) {
    throw new Error(`no addresses found for ${host}`);
  }

  let chosen: { address: string; family: number } | undefined;
  for (const record of records) {
    const address = normaliseHostname(record.address);
    if (isUnsafeAddress(address)) {
      throw new Error(`blocked non-public address ${address} for ${host}`);
    }
    // Prefer a stable IPv4 answer when the resolver returns both families.
    if (!chosen || (chosen.family !== 4 && record.family === 4)) {
      chosen = { address, family: record.family };
    }
  }

  if (!chosen) throw new Error(`no addresses found for ${host}`);
  return { url, address: chosen.address, family: chosen.family };
}

/** Validate a URL, resolving DNS but discarding the pinned address. */
export async function assertPublicUrl(input: string): Promise<URL> {
  const resolved = await resolvePublicUrl(input);
  return resolved.url;
}

export async function snapshotHtmlAssets(input: SnapshotInput): Promise<SnapshotResult> {
  const maxBytes = positiveInteger(input.maxBytes, DEFAULT_MAX_BYTES);
  const timeoutMs = positiveInteger(input.timeoutMs, DEFAULT_TIMEOUT_MS);
  const ctx: Ctx = {
    baseUrl: parseBaseUrl(input.baseUrl),
    maxBytes,
    perAssetBytes: Math.min(DEFAULT_PER_ASSET_BYTES, maxBytes),
    deadlineAt: Date.now() + timeoutMs,
    maxAssets: positiveInteger(input.maxAssets, DEFAULT_MAX_ASSETS),
    assetAttempts: 0,
    warnings: [],
    warningSet: new Set(),
    failedKeys: new Set(),
    pending: new Set(),
    urlCache: new Map(),
    storedKeys: new Set(),
    files: new Map(),
    importWarnings: new Set(),
    fetched: 0,
    skipped: 0,
    usedBytes: 0,
  };

  const { masked, blocks } = maskBlocks(input.html);
  let html = masked;
  html = await rewriteInlineStyles(html, ctx);
  html = await rewriteTags(html, ctx);
  html = restoreBlocks(html, blocks);

  return {
    html,
    warnings: ctx.warnings,
    fetched: ctx.fetched,
    skipped: ctx.skipped,
    files: [...ctx.files.values()],
  };
}

function maskBlocks(html: string): { masked: string; blocks: string[] } {
  const blocks: string[] = [];
  const blockRe = new RegExp(BLOCK_SOURCE, "gi");
  const masked = html.replace(blockRe, (block) => {
    blocks.push(block);
    return `\u0000snapshot-block-${blocks.length - 1}\u0000`;
  });
  return { masked, blocks };
}

function restoreBlocks(html: string, blocks: string[]): string {
  return html.replace(/\u0000snapshot-block-(\d+)\u0000/g, (_match, index: string) => {
    return blocks[Number(index)] ?? "";
  });
}

function parseBaseUrl(value: string | undefined): URL | undefined {
  if (!value) return undefined;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

function positiveInteger(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) return fallback;
  return Math.max(1, Math.floor(value));
}

async function rewriteInlineStyles(html: string, ctx: Ctx): Promise<string> {
  const styleRe = /<style\b[^>]*>([\s\S]*?)<\/style\s*>/gi;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = styleRe.exec(html))) {
    out += html.slice(last, match.index);
    const source = match[1] ?? "";
    const openEnd = match[0].indexOf(">") + 1;
    const closing = /<\/style\s*>$/i.exec(match[0])?.[0] ?? "";
    const closeStart = match[0].length - closing.length;
    const rewritten = await rewriteCssText(source, ctx.baseUrl, ctx, 0);
    out += match[0].slice(0, openEnd) + rewritten + match[0].slice(closeStart);
    last = match.index + match[0].length;
  }

  out += html.slice(last);
  return out;
}

async function rewriteTags(html: string, ctx: Ctx): Promise<string> {
  const tagRe = /<(img|source|video|audio|link)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = tagRe.exec(html))) {
    out += html.slice(last, match.index);
    out += await rewriteTag(match[0], match[1]?.toLowerCase() ?? "", ctx);
    last = match.index + match[0].length;
  }

  out += html.slice(last);
  return out;
}

async function rewriteTag(tag: string, name: string, ctx: Ctx): Promise<string> {
  if (name === "link") {
    const target = linkTarget(tag);
    if (!target) return tag;
    return replaceAttribute(tag, "href", (raw) =>
      processAsset(ctx, raw, ctx.baseUrl, 0, target.expectCss, target.label),
    );
  }

  return replaceAttribute(tag, "src", (raw) =>
    processAsset(ctx, raw, ctx.baseUrl, 0, false, `${name} src`),
  );
}

function linkTarget(tag: string): LinkTarget | null {
  const rel = (getAttribute(tag, "rel") ?? "").toLowerCase().split(/\s+/).filter(Boolean);
  const as = (getAttribute(tag, "as") ?? "").toLowerCase();

  if (rel.includes("stylesheet") || as === "style") {
    return { label: "stylesheet link", expectCss: true };
  }
  if (rel.some((token) => token === "icon" || token.endsWith("-icon"))) {
    return { label: "icon link", expectCss: false };
  }
  if (rel.includes("font") || (rel.includes("preload") && as === "font")) {
    return { label: "font link", expectCss: false };
  }
  return null;
}

function getAttribute(tag: string, name: string): string | null {
  const re = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const match = re.exec(tag);
  if (!match) return null;
  return match[1] ?? match[2] ?? match[3] ?? "";
}

async function replaceAttribute(
  tag: string,
  name: string,
  map: (raw: string) => Promise<string | null>,
): Promise<string> {
  const re = new RegExp(`(\\s${name}\\s*=\\s*)(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i");
  const match = re.exec(tag);
  if (!match) return tag;

  const raw = match[2] ?? match[3] ?? match[4] ?? "";
  const mapped = await map(raw);
  if (mapped === null) return tag;

  const quote = match[2] !== undefined ? '"' : match[3] !== undefined ? "'" : "";
  const value = quote ? `${quote}${mapped}${quote}` : mapped;
  return tag.slice(0, match.index) + (match[1] ?? "") + value + tag.slice(match.index + match[0].length);
}

async function processAsset(
  ctx: Ctx,
  rawRef: string,
  base: URL | undefined,
  depth: number,
  expectCss: boolean,
  label: string,
): Promise<string | null> {
  const ref = decodeHtmlEntities(rawRef.trim());
  if (!ref || ref.startsWith("#")) return null;

  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(ref)?.[1]?.toLowerCase();
  if (scheme === "data" || scheme === "blob") return null;
  if (scheme === "file") {
    return recordFailure(ctx, `file:${ref}`, `${label} ${ref} not archived: file URLs are not allowed`);
  }
  if (scheme && scheme !== "http" && scheme !== "https") return null;

  let target: URL;
  try {
    target = base ? new URL(ref, base) : new URL(ref);
  } catch {
    // A relative reference without a base belongs to the bundle, not the network.
    if (!scheme) return null;
    return recordFailure(ctx, `invalid:${ref}`, `${label} ${ref} not archived: invalid URL`);
  }
  if (target.protocol !== "http:" && target.protocol !== "https:") return null;

  const href = target.href;
  const cached = ctx.urlCache.get(href);
  if (cached !== undefined) return cached;
  if (ctx.failedKeys.has(href)) return null;
  if (ctx.pending.has(href)) {
    addWarning(ctx, `${label} ${href} not archived: circular reference`);
    return null;
  }
  if (ctx.usedBytes >= ctx.maxBytes) {
    return recordFailure(ctx, href, `${label} ${href} not archived: size limit reached`);
  }
  if (ctx.assetAttempts >= ctx.maxAssets) {
    return recordFailure(
      ctx,
      href,
      `${label} ${href} not archived: asset limit of ${ctx.maxAssets} reached`,
    );
  }

  ctx.pending.add(href);
  ctx.assetAttempts += 1;
  try {
    const asset = await fetchRemote(ctx, target);
    const type = mediaType(asset.contentType);
    if (!isAcceptedContentType(type)) {
      throw new SnapshotPolicyError(`unsupported content type ${type || "unknown"}`);
    }
    if (expectCss && type !== "text/css") {
      throw new SnapshotPolicyError(`expected text/css but received ${type || "unknown"}`);
    }

    const relative = await storeAsset(ctx, asset, type, depth);
    ctx.urlCache.set(href, relative);
    return relative;
  } catch (error) {
    if (error instanceof SnapshotUnreachableError) {
      // Keep the connect/DNS/status detail server-side; the author only sees
      // one indistinguishable outcome (security).
      console.warn("snapshot: remote reference unreachable", {
        href,
        detail: error.detail,
      });
      return recordFailure(ctx, href, `${label} ${href} ${UNREACHABLE_SUFFIX}`);
    }
    return recordFailure(ctx, href, `${label} ${href} not archived: ${errorReason(error)}`);
  } finally {
    ctx.pending.delete(href);
  }
}

async function fetchRemote(ctx: Ctx, input: URL): Promise<FetchedAsset> {
  let current = input;
  let redirects = 0;

  for (;;) {
    const remaining = ctx.deadlineAt - Date.now();
    if (remaining <= 0) throw new SnapshotUnreachableError("deadline exceeded");

    let target: ResolvedPublicUrl;
    try {
      target = await resolvePublicUrl(current.href, remaining);
    } catch (error) {
      throw new SnapshotUnreachableError(`resolve ${errorDetail(error)}`);
    }

    let response: IncomingMessage;
    try {
      response = await requestPinned(target, Math.max(1, ctx.deadlineAt - Date.now()));
    } catch (error) {
      throw new SnapshotUnreachableError(`connect ${errorDetail(error)}`);
    }
    response.on("error", () => undefined);

    const status = response.statusCode ?? 0;

    if (status >= 300 && status < 400) {
      const location = headerValue(response.headers.location);
      response.destroy();
      if (!location) throw new SnapshotUnreachableError("redirect without a location");
      if (redirects >= MAX_REDIRECTS) {
        throw new SnapshotUnreachableError(`too many redirects (limit ${MAX_REDIRECTS})`);
      }
      redirects += 1;
      try {
        current = new URL(location, target.url);
      } catch {
        throw new SnapshotUnreachableError("invalid redirect target");
      }
      continue;
    }

    if (status < 200 || status >= 300) {
      response.destroy();
      throw new SnapshotUnreachableError(`HTTP ${status}`);
    }

    const contentType = headerValue(response.headers["content-type"]) ?? "";
    const type = mediaType(contentType);
    if (!isAcceptedContentType(type)) {
      response.destroy();
      throw new SnapshotPolicyError(`unsupported content type ${type || "unknown"}`);
    }

    const declaredLength = Number(headerValue(response.headers["content-length"]) ?? "");
    if (Number.isFinite(declaredLength) && declaredLength > 0) {
      if (declaredLength > ctx.perAssetBytes) {
        response.destroy();
        throw new SnapshotPolicyError(
          `asset exceeds per-asset limit of ${ctx.perAssetBytes} bytes`,
        );
      }
      if (declaredLength > ctx.maxBytes - ctx.usedBytes) {
        response.destroy();
        throw new SnapshotPolicyError(`size limit of ${ctx.maxBytes} bytes reached`);
      }
    }

    let bytes: Uint8Array;
    try {
      bytes = await readBody(response, ctx);
    } catch (error) {
      if (error instanceof SnapshotPolicyError) throw error;
      throw new SnapshotUnreachableError(`body ${errorDetail(error)}`);
    }
    return { bytes, contentType, finalUrl: target.url };
  }
}

/**
 * Dial the pre-validated address. `hostname` stays the original host so Host
 * and SNI are preserved, while the custom lookup can never return another IP.
 */
function requestPinned(
  target: ResolvedPublicUrl,
  timeoutMs: number,
): Promise<IncomingMessage> {
  const { url } = target;
  const secure = url.protocol === "https:";
  const host = normaliseHostname(url.hostname);
  const options: RequestOptions & { servername?: string } = {
    protocol: url.protocol,
    hostname: host,
    port: url.port ? Number(url.port) : secure ? 443 : 80,
    method: "GET",
    path: `${url.pathname || "/"}${url.search}`,
    headers: {
      host: url.host,
      accept: "text/css,image/*,font/*;q=0.9,*/*;q=0.1",
      "accept-encoding": "identity",
      "user-agent": "brief-portal-snapshot/1.0",
    },
    lookup: pinnedLookup(target.address, target.family),
    family: target.family,
    signal: AbortSignal.timeout(Math.max(1, timeoutMs)),
    setHost: false,
  };
  if (secure && isIP(host) === 0) options.servername = host;

  const request = secure ? httpsRequest(options) : httpRequest(options);
  request.on("error", () => undefined);
  const response = once(request, "response");
  request.end();
  return response.then(([message]) => message as IncomingMessage);
}

function pinnedLookup(
  address: string,
  family: number,
): NonNullable<RequestOptions["lookup"]> {
  return (_hostname, options, callback) => {
    if (isUnsafeAddress(address)) {
      const error = Object.assign(new Error("blocked non-public address"), {
        code: "EAI_AGAIN",
      });
      callback(error, address, family);
      return;
    }
    if (options?.all) {
      callback(null, [{ address, family }], family);
      return;
    }
    callback(null, address, family);
  };
}

async function readBody(response: IncomingMessage, ctx: Ctx): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    for await (const chunk of response) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      if (buffer.byteLength === 0) continue;
      total += buffer.byteLength;
      if (total > ctx.perAssetBytes) {
        response.destroy();
        throw new SnapshotPolicyError(
          `asset exceeds per-asset limit of ${ctx.perAssetBytes} bytes`,
        );
      }
      if (total > ctx.maxBytes - ctx.usedBytes) {
        response.destroy();
        throw new SnapshotPolicyError(`size limit of ${ctx.maxBytes} bytes reached`);
      }
      chunks.push(buffer);
    }
  } catch (error) {
    response.destroy();
    throw error;
  }

  return Buffer.concat(chunks, total);
}

async function withDeadline<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  const timeout = delay(timeoutMs, undefined, { ref: false }).then(() => {
    throw new SnapshotUnreachableError("DNS lookup timed out");
  });
  return Promise.race([promise, timeout]);
}

function normaliseHostname(value: string): string {
  const raw = value.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
  return raw.endsWith(".") ? raw.slice(0, -1) : raw;
}

function headerValue(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) return value[0];
  return value;
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code ? `${error.name}:${code}:${error.message}` : `${error.name}:${error.message}`;
  }
  return String(error);
}

async function storeAsset(
  ctx: Ctx,
  asset: FetchedAsset,
  type: string,
  depth: number,
): Promise<string> {
  let data = asset.bytes;
  let storedType = type;

  if (type === "text/css") {
    if (depth >= MAX_CSS_DEPTH) {
      addWarning(
        ctx,
        `stylesheet ${asset.finalUrl.href} not fully snapshotted: nesting limit of ${MAX_CSS_DEPTH} reached`,
      );
    } else {
      const source = decodeText(asset.bytes, asset.contentType);
      const rewritten = await rewriteCssText(source, asset.finalUrl, ctx, depth + 1);
      data = new TextEncoder().encode(rewritten);
    }
    storedType = "text/css; charset=utf-8";
  }

  const hash = createHash("sha256").update(data).digest("hex");
  const ext = extensionFor(type, asset.finalUrl);
  const key = `snapshots/${hash}.${ext}`;
  const publicPath = `assets/${hash}.${ext}`;

  if (!ctx.storedKeys.has(key)) {
    if (data.byteLength > ctx.maxBytes - ctx.usedBytes) {
      throw new Error(`size limit of ${ctx.maxBytes} bytes reached`);
    }
    await storagePut(key, data, storedType);
    ctx.storedKeys.add(key);
    ctx.usedBytes += data.byteLength;
  }
  ctx.files.set(publicPath, {
    path: publicPath,
    blob_key: key,
    sha256: hash,
    bytes: data.byteLength,
    contentType: storedType,
  });
  ctx.fetched += 1;
  return publicPath;
}

async function rewriteCssText(
  css: string,
  base: URL | undefined,
  ctx: Ctx,
  depth: number,
): Promise<string> {
  const imports: string[] = [];
  const importRe = new RegExp(IMPORT_SOURCE, "gi");
  const urlRe = new RegExp(CSS_URL_SOURCE, "gi");

  let text = css.replace(importRe, (...args: unknown[]) => {
    const groups = args.slice(1, 6) as Array<string | undefined>;
    const target = groups.find((group) => typeof group === "string" && group.length > 0);
    if (target) {
      try {
        const resolved = base ? new URL(target.trim(), base) : new URL(target.trim());
        if (resolved.protocol === "http:" || resolved.protocol === "https:") {
          if (!ctx.importWarnings.has(resolved.href)) {
            ctx.importWarnings.add(resolved.href);
            ctx.skipped += 1;
            addWarning(ctx, `CSS @import not archived: ${resolved.href}`);
          }
        }
      } catch {
        // Leave malformed imports untouched.
      }
    }
    imports.push(String(args[0]));
    return `\u0000snapshot-import-${imports.length - 1}\u0000`;
  });

  let out = "";
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = urlRe.exec(text))) {
    out += text.slice(last, match.index);
    const raw = match[1] ?? match[2] ?? match[3] ?? "";
    const rewritten = await processAsset(ctx, raw, base, depth, false, "CSS url()");
    out += rewritten === null ? match[0] : `url("${rewritten}")`;
    last = match.index + match[0].length;
  }
  out += text.slice(last);
  text = out;

  return text.replace(/\u0000snapshot-import-(\d+)\u0000/g, (_full, index: string) => {
    return imports[Number(index)] ?? "";
  });
}

const IMPORT_SOURCE =
  String.raw`@import\s*(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^)\s]*))\s*\)|"([^"]*)"|'([^']*)')([^;]*);`;
const CSS_URL_SOURCE = String.raw`url\(\s*(?:"([^"]*)"|'([^']*)'|([^"')\s]+))\s*\)`;
const BLOCK_SOURCE = String.raw`<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>`;

function recordFailure(ctx: Ctx, key: string, message: string): null {
  if (!ctx.failedKeys.has(key)) {
    ctx.failedKeys.add(key);
    ctx.skipped += 1;
    addWarning(ctx, message);
  }
  return null;
}

function addWarning(ctx: Ctx, message: string): void {
  if (ctx.warningSet.has(message)) return;
  ctx.warningSet.add(message);
  ctx.warnings.push(message);
}

function errorReason(error: unknown): string {
  if (error instanceof DOMException && error.name === "TimeoutError") {
    return "request timed out";
  }
  if (error instanceof Error) {
    return error.name === "AbortError" ? "request aborted" : error.message;
  }
  return String(error);
}

function mediaType(contentType: string): string {
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function isAcceptedContentType(type: string): boolean {
  return (
    type === "text/css" ||
    type.startsWith("image/") ||
    type.startsWith("font/") ||
    type.startsWith("application/font") ||
    type === "application/vnd.ms-fontobject"
  );
}

function decodeText(bytes: Uint8Array, contentType: string): string {
  const charset = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

const TYPE_EXTENSIONS: Record<string, string> = {
  "text/css": "css",
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/apng": "apng",
  "image/bmp": "bmp",
  "image/tiff": "tif",
  "image/x-icon": "ico",
  "image/vnd.microsoft.icon": "ico",
  "image/heic": "heic",
  "font/woff": "woff",
  "font/woff2": "woff2",
  "font/ttf": "ttf",
  "font/otf": "otf",
  "font/collection": "ttc",
  "application/font-woff": "woff",
  "application/font-woff2": "woff2",
  "application/font-sfnt": "ttf",
  "application/font-otf": "otf",
  "application/vnd.ms-fontobject": "eot",
};

function extensionFor(type: string, url: URL): string {
  const known = TYPE_EXTENSIONS[type];
  if (known) return known;

  if (type.startsWith("image/") || type.startsWith("font/")) {
    const subtype = type
      .slice(type.indexOf("/") + 1)
      .replace(/^x-/, "")
      .replace(/^vnd\./, "")
      .replace(/\+.*$/, "");
    if (/^[a-z0-9]{1,8}$/.test(subtype)) return subtype === "jpeg" ? "jpg" : subtype;
  }

  const fromPath = /\.([a-z0-9]{1,8})$/i.exec(url.pathname)?.[1];
  if (fromPath) return fromPath.toLowerCase();
  return "bin";
}

function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x?[0-9a-f]+|amp|quot|apos|lt|gt);/gi, (match, code: string) => {
    const lower = code.toLowerCase();
    if (lower === "amp") return "&";
    if (lower === "quot") return '"';
    if (lower === "apos") return "'";
    if (lower === "lt") return "<";
    if (lower === "gt") return ">";
    const numeric = lower.startsWith("#x")
      ? Number.parseInt(lower.slice(2), 16)
      : Number.parseInt(lower.slice(1), 10);
    return numeric >= 0 && numeric <= 0x10ffff ? String.fromCodePoint(numeric) : match;
  });
}

const IPV4_BLOCKS: Array<[number, number]> = [
  [ipv4ToInt("0.0.0.0") as number, 8],
  [ipv4ToInt("10.0.0.0") as number, 8],
  [ipv4ToInt("100.64.0.0") as number, 10],
  [ipv4ToInt("127.0.0.0") as number, 8],
  [ipv4ToInt("169.254.0.0") as number, 16],
  [ipv4ToInt("172.16.0.0") as number, 12],
  [ipv4ToInt("192.0.0.0") as number, 24],
  [ipv4ToInt("192.0.2.0") as number, 24],
  [ipv4ToInt("192.88.99.0") as number, 24],
  [ipv4ToInt("192.168.0.0") as number, 16],
  [ipv4ToInt("198.18.0.0") as number, 15],
  [ipv4ToInt("198.51.100.0") as number, 24],
  [ipv4ToInt("203.0.113.0") as number, 24],
  [ipv4ToInt("224.0.0.0") as number, 4],
  [ipv4ToInt("240.0.0.0") as number, 4],
];

function isUnsafeAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const value = ipv4ToInt(address);
    return value === null || isUnsafeIpv4(value);
  }
  if (family === 6) return isUnsafeIpv6(address);
  return true;
}

function ipv4ToInt(address: string): number | null {
  const parts = address.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value;
}

function isUnsafeIpv4(value: number): boolean {
  for (const [base, bits] of IPV4_BLOCKS) {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    if ((value & mask) >>> 0 === (base & mask) >>> 0) return true;
  }
  return false;
}

function isUnsafeIpv6(address: string): boolean {
  const bytes = ipv6ToBytes(address);
  if (!bytes) return true;

  if (allZero(bytes, 16)) return true; // ::
  if (allZero(bytes, 15) && bytes[15] === 1) return true; // ::1
  if (bytes[0] === 0xff) return true; // multicast
  if (bytes[0] === 0xfe && (bytes[1]! & 0xc0) === 0x80) return true; // link-local fe80::/10
  if ((bytes[0]! & 0xfe) === 0xfc) return true; // unique local fc00::/7

  // IPv6 transition ranges can embed or translate arbitrary IPv4 targets.
  if (
    bytes[0] === 0x00 &&
    bytes[1] === 0x64 &&
    bytes[2] === 0xff &&
    bytes[3] === 0x9b &&
    allZeroFrom(bytes, 4, 12)
  ) {
    return true; // NAT64 64:ff9b::/96
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x02) return true; // 6to4 2002::/16

  // Documentation and benchmarking prefixes can never name a real public host.
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x0d && bytes[3] === 0xb8) {
    return true; // 2001:db8::/32
  }
  if (bytes[0] === 0x20 && bytes[1] === 0x01 && bytes[2] === 0x00 && bytes[3] === 0x02) {
    if (bytes[4] === 0x00 && bytes[5] === 0x00) return true; // 2001:2::/48
  }
  if (bytes[0] === 0x3f && (bytes[1]! & 0xf0) === 0xf0) return true; // 3fff::/20

  // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) forms.
  if (allZero(bytes, 10) && bytes[10] === 0xff && bytes[11] === 0xff) {
    return isUnsafeIpv4(ipv4FromBytes(bytes, 12));
  }
  if (allZero(bytes, 12)) {
    return isUnsafeIpv4(ipv4FromBytes(bytes, 12));
  }

  return false;
}

function allZeroFrom(bytes: Uint8Array, start: number, end: number): boolean {
  for (let index = start; index < end; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

function allZero(bytes: Uint8Array, end: number): boolean {
  for (let index = 0; index < end; index += 1) {
    if (bytes[index] !== 0) return false;
  }
  return true;
}

function ipv4FromBytes(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
      0)
  );
}

function ipv6ToBytes(address: string): Uint8Array | null {
  let value = address;
  const zone = value.indexOf("%");
  if (zone >= 0) value = value.slice(0, zone);

  const halves = value.split("::");
  if (halves.length > 2) return null;

  const parsePart = (part: string): string[] | null => {
    if (!part) return [];
    const groups: string[] = [];
    for (const token of part.split(":")) {
      if (token.includes(".")) {
        const embedded = ipv4ToInt(token);
        if (embedded === null) return null;
        groups.push(((embedded >>> 16) & 0xffff).toString(16));
        groups.push((embedded & 0xffff).toString(16));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(token)) return null;
        groups.push(token);
      }
    }
    return groups;
  };

  const head = parsePart(halves[0] ?? "");
  const tail = halves.length === 2 ? parsePart(halves[1] ?? "") : [];
  if (!head || !tail) return null;

  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array<string>(fill).fill("0"), ...tail];
  } else {
    groups = head;
    if (groups.length !== 8) return null;
  }

  const bytes = new Uint8Array(16);
  for (let index = 0; index < 8; index += 1) {
    const group = Number.parseInt(groups[index] ?? "0", 16);
    bytes[index * 2] = group >> 8;
    bytes[index * 2 + 1] = group & 0xff;
  }
  return bytes;
}

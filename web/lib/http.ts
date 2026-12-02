import type { ZodType } from "zod";
import { GateClosedError } from "./gates";

/**
 * Shared HTTP contract for the agent and public API surfaces.
 *
 * Design rules (security and requirement):
 * - Every client-visible failure is a typed `ApiError` with a stable code.
 * - Unknown failures become one generic 500; internals never reach the body.
 * - Authentication failures are uniform, including when the agent gate is
 *   closed, so a caller cannot distinguish "unknown key" from "gate closed".
 * - Request bodies are bounded before and during parsing; `request.json()` is
 *   never used because it buffers an unbounded body.
 */

export const API_ERROR_CODES = [
  "unauthorized",
  "insufficient_scope",
  "approval_required",
  "invalid_request",
  "not_found",
  "conflict",
  "payload_too_large",
  "rate_limited",
  "gate_closed",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const STATUS_BY_CODE: Readonly<Record<ApiErrorCode, number>> = {
  unauthorized: 401,
  insufficient_scope: 403,
  approval_required: 403,
  invalid_request: 400,
  not_found: 404,
  conflict: 409,
  payload_too_large: 413,
  rate_limited: 429,
  gate_closed: 403,
};

const MESSAGE_BY_CODE: Readonly<Record<ApiErrorCode, string>> = {
  unauthorized: "A valid agent key is required.",
  insufficient_scope: "This key does not have the required scope.",
  approval_required: "Owner approval is required for this action.",
  invalid_request: "The request is not valid.",
  not_found: "Not found.",
  conflict: "The request conflicts with the current state.",
  payload_too_large: "The request body is too large.",
  rate_limited: "Too many requests.",
  gate_closed: "Agent keys are not enabled on this instance.",
};

/**
 * A client-safe failure. `message` is returned to the caller verbatim, so it
 * must never contain a raw database or storage error; use the default message
 * for anything unexpected.
 */
export class ApiError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly headers?: HeadersInit;

  constructor(status: number, code: ApiErrorCode, message?: string, headers?: HeadersInit) {
    super(message ?? MESSAGE_BY_CODE[code]);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.headers = headers;
  }

  static fromCode(code: ApiErrorCode, message?: string, headers?: HeadersInit): ApiError {
    return new ApiError(STATUS_BY_CODE[code], code, message, headers);
  }
}

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
  };
};

function withJsonHeaders(headers?: HeadersInit): Headers {
  const out = new Headers(headers);
  if (!out.has("content-type")) out.set("content-type", "application/json; charset=utf-8");
  if (!out.has("cache-control")) out.set("cache-control", "no-store");
  return out;
}

export function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), { status, headers: withJsonHeaders(headers) });
}

export function jsonError(code: ApiErrorCode, message?: string, headers?: HeadersInit): Response {
  const body: ApiErrorBody = { error: { code, message: message ?? MESSAGE_BY_CODE[code] } };
  return jsonResponse(body, STATUS_BY_CODE[code], headers);
}

/**
 * One 401 body for every authentication failure: absent, malformed, unknown,
 * expired, revoked or gate-closed keys all look identical.
 */
export function unauthorizedResponse(): Response {
  return jsonError("unauthorized", MESSAGE_BY_CODE.unauthorized, {
    "WWW-Authenticate": 'Bearer realm="agent"',
  });
}

export function internalErrorResponse(): Response {
  return jsonResponse({ error: { code: "internal_error", message: "The request failed." } }, 500);
}

export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    return jsonResponse(
      { error: { code: error.code, message: error.message } },
      error.status,
      error.headers,
    );
  }
  if (error instanceof GateClosedError) return jsonError("gate_closed");
  return internalErrorResponse();
}

export async function handleApi(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof ApiError || error instanceof GateClosedError) return errorResponse(error);
    console.error("api failure", error);
    return internalErrorResponse();
  }
}

// ---------------------------------------------------------------------------
// Bounded body reading
// ---------------------------------------------------------------------------

/** JSON bodies, including an asset upload wrapped in base64 (security). */
export const JSON_BODY_LIMIT_BYTES = 12 * 1024 * 1024;
/** Asset endpoint bodies, which decode to at most ~8 MiB of bytes. */
export const ASSET_BODY_LIMIT_BYTES = 11 * 1024 * 1024;

function declaredContentLength(request: Request): number | null {
  const raw = request.headers.get("content-length");
  if (raw === null || raw.trim() === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.trunc(value);
}

/**
 * Read a request body with a hard byte cap.
 *
 * A declared Content-Length over the cap is rejected before any read. A lying
 * or absent Content-Length is caught while streaming: the reader is cancelled
 * as soon as the accumulated bytes exceed the cap, so the process never holds
 * an unbounded body.
 */
export async function readBoundedBody(
  request: Request,
  maxBytes: number = JSON_BODY_LIMIT_BYTES,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError("maxBytes must be a non-negative safe integer");
  }

  const declared = declaredContentLength(request);
  if (declared !== null && declared > maxBytes) {
    throw new ApiError(STATUS_BY_CODE.payload_too_large, "payload_too_large");
  }

  if (!request.body) return new Uint8Array(0);

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The stream may already be closed; the 413 is the useful outcome.
        }
        throw new ApiError(STATUS_BY_CODE.payload_too_large, "payload_too_large");
      }
      total += value.byteLength;
      chunks.push(value);
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Already released or cancelled.
    }
  }

  if (chunks.length === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

export async function readBoundedText(
  request: Request,
  maxBytes: number = JSON_BODY_LIMIT_BYTES,
): Promise<string> {
  return new TextDecoder("utf-8", { fatal: false }).decode(await readBoundedBody(request, maxBytes));
}

function formatIssues(error: { issues: readonly { message: string }[] }): string {
  return error.issues
    .map((issue) => issue.message)
    .join("; ")
    .slice(0, 1000);
}

/** Bounded JSON parse plus zod validation. Mirrors `agent.ts`'s `readJson`. */
export async function readJson<T>(
  request: Request,
  schema: ZodType<T>,
  maxBytes: number = JSON_BODY_LIMIT_BYTES,
): Promise<T> {
  const text = await readBoundedText(request, maxBytes);
  if (text.trim() === "") {
    throw new ApiError(STATUS_BY_CODE.invalid_request, "invalid_request", "A JSON request body is required.");
  }

  let value: unknown;
  try {
    value = JSON.parse(text) as unknown;
  } catch {
    throw new ApiError(STATUS_BY_CODE.invalid_request, "invalid_request", "The request body is not valid JSON.");
  }

  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new ApiError(STATUS_BY_CODE.invalid_request, "invalid_request", formatIssues(parsed.error));
  }
  return parsed.data;
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

export type RateLimitPolicy = {
  readonly name: string;
  readonly limit: number;
  readonly windowSeconds: number;
};

export type RateLimitDecision = {
  readonly allowed: boolean;
  readonly limit: number;
  readonly remaining: number;
  /** Epoch seconds at which the fixed window resets. */
  readonly resetAt: number;
  /** Zero when allowed; at least one when denied. */
  readonly retryAfterSeconds: number;
};

/**
 * Backed by the `rate_limits` table and an atomic upsert so it works the same
 * on Vercel functions and the self-hosted server. Callers choose the key
 * (address, IP, key id, route) and the policy.
 */
export interface RateLimiter {
  consume(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision>;
}

export function rateLimitHeaders(decision: RateLimitDecision): Record<string, string> {
  const headers: Record<string, string> = {
    "X-RateLimit-Limit": String(Math.max(0, decision.limit)),
    "X-RateLimit-Remaining": String(Math.max(0, decision.remaining)),
    "X-RateLimit-Reset": String(Math.max(0, Math.ceil(decision.resetAt))),
  };
  if (!decision.allowed) headers["Retry-After"] = String(Math.max(1, Math.ceil(decision.retryAfterSeconds)));
  return headers;
}

export function rateLimitError(decision: RateLimitDecision): ApiError {
  return new ApiError(STATUS_BY_CODE.rate_limited, "rate_limited", undefined, rateLimitHeaders(decision));
}

export function assertRateLimitAllowed(decision: RateLimitDecision): void {
  if (!decision.allowed) throw rateLimitError(decision);
}

import { createHash } from "node:crypto";
import type { ZodType } from "zod";
import { withUser } from "@/lib/db";
import { evaluateAgentGateSources, readAgentKeysEnv } from "@/lib/gates";
import {
  ApiError as SharedApiError,
  type ApiErrorCode,
  ASSET_BODY_LIMIT_BYTES,
  JSON_BODY_LIMIT_BYTES,
  jsonResponse as sharedJsonResponse,
  type RateLimitDecision,
  rateLimitError as sharedRateLimitError,
  readJson as sharedReadJson,
} from "@/lib/http";
import {
  consumeAgentKeyLimit,
  consumeAgentKeyWriteLimit,
  consumeBearerFailureLimit,
} from "@/lib/rate-limit";
import { hasScope, type Scope } from "@/lib/scopes";
import type { AgentIdentity } from "@/lib/types";

export { type AgentIdentity };
export { handleApi } from "@/lib/http";

/**
 * Route-facing API error. It subclasses the shared `http.ts` error so the shared
 * handler recognises it, while keeping the historic `(status, code, message)`
 * constructor that existing routes import (security).
 */
export class ApiError extends SharedApiError {
  constructor(status: number, code: string, message?: string, headers?: HeadersInit) {
    super(status, code as ApiErrorCode, message, headers);
  }
}

export function hashAgentKey(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

type AgentAuthRow = { id: string; scopes: string[] | null };

const WRITE_METHODS: Readonly<Record<string, true>> = {
  POST: true,
  PUT: true,
  PATCH: true,
  DELETE: true,
};
const MAX_ADDRESS_CHARS = 64;
const IP_PATTERN = /^[0-9a-fA-F:.]+$/;

/**
 * The same bounded header read used by login and setup: only the first
 * `X-Forwarded-For` entry, otherwise `X-Real-IP`, otherwise one shared key.
 * A header can never choose an arbitrary bucket.
 */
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
 * Spend the failed-bearer budget. Under budget the caller keeps the uniform
 * 401; once the budget is exhausted the request gets a 429 with Retry-After.
 * A limiter outage is logged and does not turn a failed auth into a 500.
 */
async function recordBearerFailure(request: Request): Promise<void> {
  let decision: RateLimitDecision | null = null;
  try {
    decision = await consumeBearerFailureLimit(clientAddress(request));
  } catch (error) {
    console.error("bearer failure rate limit unavailable", error);
  }
  if (decision && !decision.allowed) throw rateLimitFailure(decision);
}

/**
 * The shared limiter decision as this module's `ApiError`, so routes that
 * catch the agent error and the shared handler both recognize the 429.
 */
function rateLimitFailure(decision: RateLimitDecision): ApiError {
  const shared = sharedRateLimitError(decision);
  return new ApiError(shared.status, shared.code, shared.message, shared.headers);
}

/**
 * Spend the per-key request budget before route work starts. Every request
 * costs one `agent_key` unit; a write additionally costs one `agent_key_write`
 * unit so the tighter write budget cannot be bypassed with a read. Over budget
 * surfaces as the shared 429 `rate_limited` error.
 */
async function enforceAgentKeyBudget(agentId: string, method: string): Promise<void> {
  const write = Object.hasOwn(WRITE_METHODS, method.toUpperCase());
  const [requestDecision, writeDecision] = await Promise.all([
    consumeAgentKeyLimit(agentId),
    write ? consumeAgentKeyWriteLimit(agentId) : Promise.resolve(null),
  ] as const);
  if (!requestDecision.allowed) throw rateLimitFailure(requestDecision);
  if (writeDecision && !writeDecision.allowed) throw rateLimitFailure(writeDecision);
}

/**
 * One 401 for every authentication failure: absent, malformed, unknown,
 * expired, revoked, a closed deploy flag or a closed database gate all return
 * null (requirement).
 *
 * Failed bearer attempts also spend the per-IP `bearer_fail_ip` budget
 * (requirement); when it is exhausted the result is still the same null, so the
 * throttle adds no oracle. A successful key spends `agent_key` on every
 * request and `agent_key_write` on writes.
 */
export async function authenticateAgent(request: Request): Promise<AgentIdentity | null> {
  const header = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    // A malformed Bearer header is still a failed bearer attempt; an absent
    // header or another scheme is not.
    if (/^Bearer(?:\s|$)/i.test(header)) await recordBearerFailure(request);
    return null;
  }
  const secret = match[1].trim();
  if (secret.length < 20) {
    await recordBearerFailure(request);
    return null;
  }

  // The deploy-time half is cheap and must be checked before touching the key.
  if (!readAgentKeysEnv()) {
    await recordBearerFailure(request);
    return null;
  }

  const keyHash = hashAgentKey(secret);
  const outcome = await withUser(null, async (client) => {
    const gate = await client.query<{ enabled: boolean }>(
      "select app_agent_keys_enabled() as enabled",
    );
    const enabled = gate.rows[0]?.enabled === true;
    if (!enabled) return { enabled, agent: null as AgentAuthRow | null };

    const result = await client.query<AgentAuthRow>(
      "select id, scopes from app_authenticate_agent($1)",
      [keyHash],
    );
    return { enabled, agent: result.rows[0] ?? null };
  });

  const agent = outcome.agent;
  if (!agent) {
    await recordBearerFailure(request);
    return null;
  }
  if (!evaluateAgentGateSources(process.env, outcome.enabled).open) {
    await recordBearerFailure(request);
    return null;
  }

  await enforceAgentKeyBudget(agent.id, request.method);

  return { id: agent.id, scopes: agent.scopes ?? [] };
}

export function assertScope(agent: AgentIdentity, scope: string): void {
  if (!hasScope(agent.scopes, scope as Scope)) {
    throw new ApiError(403, "insufficient_scope", `This key lacks the ${scope} scope.`);
  }
}

export async function requireAgent(
  request: Request,
  scope?: string,
): Promise<AgentIdentity> {
  const agent = await authenticateAgent(request);
  if (!agent) {
    throw new ApiError(401, "unauthorized", "A valid agent key is required.", {
      "WWW-Authenticate": 'Bearer realm="agent"',
    });
  }
  if (scope) assertScope(agent, scope);
  return agent;
}

export function jsonResponse(body: unknown, status = 200): Response {
  return sharedJsonResponse(body, status);
}

/**
 * Bounded JSON parse. The signature remains `(request, schema)` for routes; an
 * optional third argument overrides the cap. Asset uploads get the smaller
 * 11 MiB cap because their base64 body decodes to at most ~8 MiB.
 */
export async function readJson<T>(
  request: Request,
  schema: ZodType<T>,
  maxBytes?: number,
): Promise<T> {
  const assetRoute = (request.url.split("?")[0] ?? "").endsWith("/assets");
  return sharedReadJson(
    request,
    schema,
    maxBytes ?? (assetRoute ? ASSET_BODY_LIMIT_BYTES : JSON_BODY_LIMIT_BYTES),
  );
}

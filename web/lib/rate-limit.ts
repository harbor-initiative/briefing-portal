import { createHash } from "node:crypto";
import { withUser } from "@/lib/db";
import type {
  RateLimitDecision,
  RateLimitPolicy,
  RateLimiter,
} from "@/lib/http";

/**
 * Database-backed rate limiting (security).
 *
 * Every decision comes from `app_rate_limit_consume`, the atomic fixed-window
 * upsert in `0002_remediation_contract.sql`. There is deliberately no
 * in-memory fallback: if the database is unavailable the caller sees an error
 * rather than an unlimited path.
 */

export const RATE_LIMITS = {
  loginAddress: { name: "login_address", limit: 5, windowSeconds: 3600 },
  loginIp: { name: "login_ip", limit: 20, windowSeconds: 3600 },
  bearerFailure: { name: "bearer_fail_ip", limit: 20, windowSeconds: 900 },
  agentKey: { name: "agent_key", limit: 60, windowSeconds: 60 },
  agentKeyWrite: { name: "agent_key_write", limit: 20, windowSeconds: 60 },
} as const satisfies Record<string, RateLimitPolicy>;

export type RateLimitName = (typeof RATE_LIMITS)[keyof typeof RATE_LIMITS]["name"];

type ConsumeRow = {
  allowed: boolean;
  remaining: number | string;
  retry_after_seconds: number | string | null;
  reset_at: Date | string;
};

function epochSeconds(value: Date | string): number {
  const date = value instanceof Date ? value : new Date(value);
  const millis = date.getTime();
  return Number.isFinite(millis) ? Math.floor(millis / 1000) : Math.floor(Date.now() / 1000);
}

/**
 * Hash the caller identifier before it leaves the process. This is the same
 * plain `SHA-256(rawKey)` convention used by login and setup, so one bucket
 * never splits into separate counters. The bucket is a separate SQL parameter
 * and already namespaces the counter, so it is validated but deliberately not
 * mixed into the digest.
 *
 * The database hashes again before storage, so raw emails, IPs and keys never
 * appear in SQL logs or in the `rate_limits` table.
 */
export function hashRateLimitKey(bucket: string, rawKey: string): string {
  if (!bucket) throw new RangeError("rate-limit bucket is required");
  return createHash("sha256").update(rawKey, "utf8").digest("hex");
}

export function resolveRateLimitPolicy(policy: RateLimitPolicy): RateLimitPolicy {
  if (!policy.name || policy.name.length > 64) {
    throw new RangeError("rate-limit bucket must be 1-64 characters");
  }
  if (!Number.isInteger(policy.limit) || policy.limit < 1) {
    throw new RangeError("rate-limit limit must be a positive integer");
  }
  if (!Number.isInteger(policy.windowSeconds) || policy.windowSeconds < 1) {
    throw new RangeError("rate-limit window must be at least one second");
  }
  return policy;
}

/**
 * Consume one unit of `bucket` for `rawKey`.
 *
 * `bucket` should be one of the `RATE_LIMITS` names; callers may supply a
 * different bucket when a route needs its own budget.
 */
export async function consumeRateLimit(
  bucket: string,
  rawKey: string,
  policy: RateLimitPolicy,
): Promise<RateLimitDecision> {
  if (!rawKey) throw new RangeError("rate-limit key is required");
  const resolved = resolveRateLimitPolicy(policy);
  const keyHash = hashRateLimitKey(bucket, rawKey);

  const row = await withUser(null, async (client) => {
    const result = await client.query<ConsumeRow>(
      `select allowed, remaining, retry_after_seconds, reset_at
         from public.app_rate_limit_consume($1, $2, $3, make_interval(secs => $4::double precision))`,
      [bucket, keyHash, resolved.limit, resolved.windowSeconds],
    );
    return result.rows[0] ?? null;
  });

  if (!row) throw new Error("rate limiter returned no decision");

  return {
    allowed: row.allowed === true,
    limit: resolved.limit,
    remaining: Math.max(0, Number(row.remaining) || 0),
    resetAt: epochSeconds(row.reset_at),
    retryAfterSeconds: row.allowed ? 0 : Math.max(1, Number(row.retry_after_seconds) || 1),
  };
}

/** The `RateLimiter` implementation from `http.ts`, backed by Postgres. */
export class DbRateLimiter implements RateLimiter {
  consume(key: string, policy: RateLimitPolicy): Promise<RateLimitDecision> {
    return consumeRateLimit(policy.name, key, policy);
  }
}

export const rateLimiter: RateLimiter = new DbRateLimiter();

export function consumeLoginAddressLimit(
  address: string,
  policy: RateLimitPolicy = RATE_LIMITS.loginAddress,
): Promise<RateLimitDecision> {
  return consumeRateLimit("login_address", address.trim().toLowerCase(), policy);
}

export function consumeLoginIpLimit(
  ip: string,
  policy: RateLimitPolicy = RATE_LIMITS.loginIp,
): Promise<RateLimitDecision> {
  return consumeRateLimit("login_ip", ip.trim(), policy);
}

export function consumeBearerFailureLimit(
  ip: string,
  policy: RateLimitPolicy = RATE_LIMITS.bearerFailure,
): Promise<RateLimitDecision> {
  return consumeRateLimit("bearer_fail_ip", ip.trim(), policy);
}

export function consumeAgentKeyLimit(
  agentKeyId: string,
  policy: RateLimitPolicy = RATE_LIMITS.agentKey,
): Promise<RateLimitDecision> {
  return consumeRateLimit("agent_key", agentKeyId, policy);
}

export function consumeAgentKeyWriteLimit(
  agentKeyId: string,
  policy: RateLimitPolicy = RATE_LIMITS.agentKeyWrite,
): Promise<RateLimitDecision> {
  return consumeRateLimit("agent_key_write", agentKeyId, policy);
}

/** A per-key bucket chosen by the route, e.g. a share or search budget. */
export function consumePerKeyLimit(
  agentKeyId: string,
  policy: RateLimitPolicy,
): Promise<RateLimitDecision> {
  return consumeRateLimit(policy.name, agentKeyId, policy);
}

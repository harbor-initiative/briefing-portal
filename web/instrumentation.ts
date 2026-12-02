/**
 * Next.js instrumentation hook.
 *
 * Runs once per server instance. The production assertion fails startup for a
 * missing placeholder, weak secret, non-https origin or same-hostname
 * app/content pair. It is intentionally skipped for production builds (where
 * runtime secrets are not present) and is a no-op when NODE_ENV is not
 * production, so tests and `next dev` remain usable.
 */
import { assertProductionEnv } from "./lib/env";

export function register(): void {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  // The Playwright harness runs a production build against local HTTP origins.
  if (process.env.PLAYWRIGHT_TEST === "1") return;
  assertProductionEnv();
}

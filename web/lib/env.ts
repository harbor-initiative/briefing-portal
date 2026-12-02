/**
 * Environment contract.
 *
 * Runtime getters keep the development/test defaults so local work is usable.
 * Production is different: `assertProductionEnv()` rejects missing values,
 * placeholders, weak secrets, non-https origins, a mismatched `AUTH_URL`, and
 * the same hostname on both app and content origins. It has no silent fallback
 * to a localhost app or a same-origin content host.
 *
 * `web/instrumentation.ts` calls the assertion once at server start. It is a
 * no-op outside production so tests, builds and `next dev` stay usable.
 */

import { getDomain } from "tldts";

export type EnvSource = Record<string, string | undefined>;

/**
 * Public-suffix-aware registrable domain (eTLD+1). `null` for localhost and
 * bare hostnames where no registrable domain exists, which lets local
 * `.localhost` development use separate hostnames on one site.
 */
export function registrableDomain(host: string): string | null {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized || normalized === "localhost" || normalized.endsWith(".localhost")) {
    return null;
  }
  return getDomain(normalized, { allowPrivateDomains: true }) ?? normalized;
}

const MIN_SECRET_LENGTH = 32;

const PLACEHOLDER_PATTERN =
  /(?:replace[-_ ]?with|change[-_ ]?me|placeholder|your[-_ ]?(?:secret|token|key)|test[-_ ]?(?:secret|token|key)|dev[-_ ]?(?:secret|token|key))/i;

/** Reserved documentation domains are placeholders only as a bare host. */
const RESERVED_PLACEHOLDER_HOSTS: Readonly<Record<string, true>> = {
  "example.com": true,
  "example.org": true,
  "example.net": true,
  "example.test": true,
  "example.invalid": true,
};

export function isProductionEnv(source: EnvSource = process.env): boolean {
  return source.NODE_ENV === "production";
}

/**
 * Local, development, and demo path only. Demo setup skips email delivery and
 * signs the owner in directly; production can never opt in.
 */
export function demoMode(source: EnvSource = process.env): boolean {
  if (isProductionEnv(source)) return false;
  const value = source.DEMO_MODE?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/**
 * Hosted, read-only public demo. This is intentionally independent of
 * `NODE_ENV`: the public demo runs in production, and production can never
 * enable the local `DEMO_MODE` path. Everything that turns this on must still
 * pass the production assertions in `collectProductionEnvIssues()`.
 */
export function publicDemoMode(source: EnvSource = process.env): boolean {
  const value = source.PUBLIC_DEMO?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

/** The instance marker the database row must carry. Empty when unset. */
export function publicDemoInstanceId(source: EnvSource = process.env): string {
  return source.PUBLIC_DEMO_INSTANCE_ID?.trim() ?? "";
}

export function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing required environment variable: ${name}`);
  return value;
}

export function optional(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}

export function appOrigin(): string {
  const value = optional("APP_ORIGIN", isProductionEnv() ? "" : "http://localhost:3000");
  if (!value) throw new Error("APP_ORIGIN is required in production");
  return value.replace(/\/+$/, "");
}

export function contentOrigin(): string {
  const value = optional(
    "CONTENT_ORIGIN",
    isProductionEnv() ? "" : "http://content.localhost:3001",
  );
  if (!value) throw new Error("CONTENT_ORIGIN is required in production");
  return value.replace(/\/+$/, "");
}

export function authUrl(): string {
  const value = optional("AUTH_URL", isProductionEnv() ? "" : "http://localhost:3000");
  if (!value) throw new Error("AUTH_URL is required in production");
  return value.replace(/\/+$/, "");
}

export function contentHost(): string {
  return new URL(contentOrigin()).host;
}

export function appHost(): string {
  return new URL(appOrigin()).host;
}

export function setupToken(): string {
  return required("INSTANCE_SETUP_TOKEN");
}

export function storageDriver(): "local" | "vercel-blob" {
  const value = optional("STORAGE_DRIVER", "local");
  if (value !== "local" && value !== "vercel-blob") {
    throw new Error(`unsupported STORAGE_DRIVER: ${value}`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Production assertions
// ---------------------------------------------------------------------------

export function isPlaceholderValue(value: string): boolean {
  return PLACEHOLDER_PATTERN.test(value.trim());
}

/**
 * A secret is weak when it is short, a shipped placeholder, or has too few
 * distinct characters to resist guessing (for example one repeated byte).
 */
export function isWeakSecret(value: string, minLength = MIN_SECRET_LENGTH): boolean {
  const secret = value.trim();
  if (secret.length < minLength) return true;
  if (isPlaceholderValue(secret)) return true;
  return new Set(secret).size < Math.min(8, Math.floor(minLength / 4));
}

export class EnvAssertionError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`invalid production environment:\n- ${issues.join("\n- ")}`);
    this.name = "EnvAssertionError";
    this.issues = issues;
  }
}

export type ProductionEnv = {
  readonly appOrigin: string;
  readonly contentOrigin: string;
  readonly authUrl: string;
  readonly authSecret: string;
  readonly setupToken: string;
};

function inspectOrigin(
  name: string,
  raw: string | undefined,
  issues: string[],
): URL | null {
  const value = raw?.trim() ?? "";
  if (!value) {
    issues.push(`${name} is required`);
    return null;
  }

  if (isPlaceholderValue(value)) issues.push(`${name} contains a placeholder value`);

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    issues.push(`${name} must be an absolute URL`);
    return null;
  }

  if (RESERVED_PLACEHOLDER_HOSTS[url.hostname.toLowerCase()] === true) {
    issues.push(`${name} contains a placeholder value`);
  }
  if (url.protocol !== "https:") issues.push(`${name} must use https`);
  if (url.username || url.password) issues.push(`${name} must not include credentials`);
  if (url.pathname !== "/" || url.search || url.hash) {
    issues.push(`${name} must be an origin without a path, query or fragment`);
  }
  return url;
}

/**
 * Collect every production issue instead of stopping at the first one. The
 * messages name variables only; secret values are never echoed.
 */
export function collectProductionEnvIssues(source: EnvSource = process.env): string[] {
  const issues: string[] = [];

  const app = inspectOrigin("APP_ORIGIN", source.APP_ORIGIN, issues);
  const content = inspectOrigin("CONTENT_ORIGIN", source.CONTENT_ORIGIN, issues);
  const auth = inspectOrigin("AUTH_URL", source.AUTH_URL, issues);

  if (app && content && app.hostname.toLowerCase() === content.hostname.toLowerCase()) {
    issues.push("APP_ORIGIN and CONTENT_ORIGIN must use different hostnames");
  } else if (app && content) {
    const appDomain = registrableDomain(app.hostname);
    const contentDomain = registrableDomain(content.hostname);
    if (appDomain !== null && appDomain === contentDomain) {
      issues.push(
        "APP_ORIGIN and CONTENT_ORIGIN must use different registrable domains",
      );
    }
  }
  if (app && auth && auth.origin !== app.origin) {
    issues.push("AUTH_URL must equal APP_ORIGIN");
  }

  const authSecret = source.AUTH_SECRET?.trim() ?? "";
  if (!authSecret) {
    issues.push("AUTH_SECRET is required");
  } else if (isWeakSecret(authSecret)) {
    issues.push(`AUTH_SECRET must be at least ${MIN_SECRET_LENGTH} characters and not a placeholder`);
  }

  const storage = (source.STORAGE_DRIVER ?? "local").trim();
  if (storage !== "local" && storage !== "vercel-blob") {
    issues.push("STORAGE_DRIVER must be local or vercel-blob");
  } else if (storage === "vercel-blob" && !source.BLOB_READ_WRITE_TOKEN?.trim()) {
    issues.push("BLOB_READ_WRITE_TOKEN is required when STORAGE_DRIVER=vercel-blob");
  }

  const cronSecret = source.CRON_SECRET?.trim() ?? "";
  if (cronSecret && isWeakSecret(cronSecret)) {
    issues.push(
      `CRON_SECRET must be at least ${MIN_SECRET_LENGTH} characters and not a placeholder`,
    );
  }

  // The setup token is required only while /setup is open. Startup cannot read
  // the database setup flag, so an absent value after setup must not take the
  // whole app down; the setup route still requires it before accepting input.
  const setupToken = source.INSTANCE_SETUP_TOKEN?.trim() ?? "";
  if (setupToken && /replace[-_ ]?with/i.test(setupToken)) {
    issues.push("INSTANCE_SETUP_TOKEN must not contain the shipped 'replace-with' placeholder");
  } else if (setupToken && isWeakSecret(setupToken)) {
    issues.push(
      `INSTANCE_SETUP_TOKEN must be at least ${MIN_SECRET_LENGTH} characters and not a placeholder`,
    );
  }

  // The public demo is a hosted, read-only instance: it has one synthetic
  // reader, no mail, no setup, no agent keys and no local demo sign-in. Each
  // combination is rejected rather than silently ignored, because the runtime
  // read path fails closed when the instance marker is absent.
  if (publicDemoMode(source)) {
    const instanceId = publicDemoInstanceId(source);
    if (!instanceId) {
      issues.push("PUBLIC_DEMO_INSTANCE_ID is required when PUBLIC_DEMO is enabled");
    } else if (isPlaceholderValue(instanceId)) {
      issues.push("PUBLIC_DEMO_INSTANCE_ID contains a placeholder value");
    }

    for (const name of [
      "DEMO_MODE",
      "AGENT_KEYS_ALLOWED",
      "AUTH_RESEND_KEY",
      "EMAIL_FROM",
      "INSTANCE_SETUP_TOKEN",
    ]) {
      if ((source[name] ?? "").trim()) {
        issues.push(`${name} must be empty when PUBLIC_DEMO is enabled`);
      }
    }
  }

  return issues;
}

function trimmedOrigin(value: string | undefined): string {
  return (value ?? "").trim().replace(/\/+$/, "");
}

/**
 * Assert the production environment and return the values callers can trust.
 *
 * Outside production this returns development defaults and never throws, which
 * is what the instrumentation hook and the test suite rely on. In production it
 * throws `EnvAssertionError` with every issue found.
 */
export function assertProductionEnv(source: EnvSource = process.env): ProductionEnv {
  const devAppOrigin = "http://localhost:3000";
  const devContentOrigin = "http://content.localhost:3001";

  if (!isProductionEnv(source)) {
    return {
      appOrigin: trimmedOrigin(source.APP_ORIGIN) || devAppOrigin,
      contentOrigin: trimmedOrigin(source.CONTENT_ORIGIN) || devContentOrigin,
      authUrl: trimmedOrigin(source.AUTH_URL) || trimmedOrigin(source.APP_ORIGIN) || devAppOrigin,
      authSecret: source.AUTH_SECRET?.trim() ?? "",
      setupToken: source.INSTANCE_SETUP_TOKEN?.trim() ?? "",
    };
  }

  const issues = collectProductionEnvIssues(source);
  if (issues.length > 0) throw new EnvAssertionError(issues);

  return {
    appOrigin: new URL(source.APP_ORIGIN!.trim()).origin,
    contentOrigin: new URL(source.CONTENT_ORIGIN!.trim()).origin,
    authUrl: new URL(source.AUTH_URL!.trim()).origin,
    authSecret: source.AUTH_SECRET!.trim(),
    setupToken: source.INSTANCE_SETUP_TOKEN?.trim() ?? "",
  };
}

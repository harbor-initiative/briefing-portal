import { describe, expect, it } from "vitest";
import {
  collectProductionEnvIssues,
  demoMode,
  publicDemoInstanceId,
  publicDemoMode,
  type EnvSource,
} from "../lib/env";
import { isPublicDemoReadPath } from "../proxy";

const VALID_PRODUCTION: EnvSource = {
  APP_ORIGIN: "https://portal.brief-app.test",
  CONTENT_ORIGIN: "https://content.brief-content.test",
  AUTH_URL: "https://portal.brief-app.test",
  AUTH_SECRET: "0123456789abcdefghijklmnopqrstuvwxyz-ABCDE",
};

const VALID_PUBLIC_DEMO: EnvSource = {
  ...VALID_PRODUCTION,
  PUBLIC_DEMO: "1",
  PUBLIC_DEMO_INSTANCE_ID: "demo-instance-2026",
  INSTANCE_SETUP_TOKEN: undefined,
};

function demoIssues(overrides: EnvSource): string[] {
  return collectProductionEnvIssues({ ...VALID_PUBLIC_DEMO, ...overrides });
}

describe("public demo mode", () => {
  it("is independent of NODE_ENV while local demo mode stays production-gated", () => {
    expect(demoMode({ NODE_ENV: "production", DEMO_MODE: "1" })).toBe(false);
    expect(publicDemoMode({ NODE_ENV: "production", PUBLIC_DEMO: "1" })).toBe(true);
    expect(publicDemoMode({ NODE_ENV: "production", PUBLIC_DEMO: "false" })).toBe(false);
    expect(publicDemoInstanceId({ PUBLIC_DEMO_INSTANCE_ID: "  demo-1  " })).toBe("demo-1");
  });

  it("accepts a complete isolated public demo environment", () => {
    expect(collectProductionEnvIssues(VALID_PUBLIC_DEMO)).toEqual([]);
  });

  it("requires a non-placeholder marker", () => {
    expect(demoIssues({ PUBLIC_DEMO_INSTANCE_ID: undefined })).toContain(
      "PUBLIC_DEMO_INSTANCE_ID is required when PUBLIC_DEMO is enabled",
    );
    expect(demoIssues({ PUBLIC_DEMO_INSTANCE_ID: "replace-with-demo" })).toContain(
      "PUBLIC_DEMO_INSTANCE_ID contains a placeholder value",
    );
  });

  it("rejects every local, setup, mail and agent setting that would widen the demo", () => {
    for (const [name, value] of [
      ["DEMO_MODE", "1"],
      ["AGENT_KEYS_ALLOWED", "1"],
      ["AUTH_RESEND_KEY", "re_test"],
      ["EMAIL_FROM", "demo@example.test"],
      ["INSTANCE_SETUP_TOKEN", "setup-0123456789abcdefghijklmnopqrstuvwxyz"],
    ]) {
      expect(demoIssues({ [name]: value })).toContain(
        `${name} must be empty when PUBLIC_DEMO is enabled`,
      );
    }
  });

  it("keeps the normal production origin and secret checks", () => {
    expect(demoIssues({ CONTENT_ORIGIN: "https://content.portal.brief-app.test" })).toContain(
      "APP_ORIGIN and CONTENT_ORIGIN must use different registrable domains",
    );
    expect(demoIssues({ AUTH_SECRET: "short" })).toContain(
      "AUTH_SECRET must be at least 32 characters and not a placeholder",
    );
  });

  it("requires a Blob token when production storage is vercel-blob", () => {
    expect(demoIssues({ STORAGE_DRIVER: "vercel-blob" })).toContain(
      "BLOB_READ_WRITE_TOKEN is required when STORAGE_DRIVER=vercel-blob",
    );
    expect(
      demoIssues({ STORAGE_DRIVER: "vercel-blob", BLOB_READ_WRITE_TOKEN: "blob-token" }),
    ).toEqual([]);
  });

  it("rejects a shipped cron secret placeholder", () => {
    expect(demoIssues({ CRON_SECRET: "replace-with-cron-secret-at-least-32-random-characters" })).toContain(
      "CRON_SECRET must be at least 32 characters and not a placeholder",
    );
  });
});

describe("public demo read allowlist", () => {
  it("admits only GET/HEAD reads on the named surfaces", () => {
    for (const path of [
      "/",
      "/search",
      "/api/search",
      "/collections",
      "/collections/8f7d",
      "/b/demo-reliability-review",
      "/healthz",
      "/api/healthz",
      "/api/cron/cleanup",
      "/_next/static/chunks/app.js",
      "/sw.js",
      "/robots.txt",
      "/manifest.webmanifest",
      "/favicon.ico",
    ]) {
      expect(isPublicDemoReadPath(path, "GET")).toBe(true);
    }
  });

  it("blocks writes and every non-read surface", () => {
    for (const path of [
      "/setup",
      "/login",
      "/api/auth/session",
      "/api/v1/briefings",
      "/api/mcp",
      "/workbench",
      "/admin",
      "/you",
      "/api/annotations",
      "/api/reader/progress",
      "/a/share-token",
      "/pdf/token/file",
    ]) {
      expect(isPublicDemoReadPath(path, "GET")).toBe(false);
    }
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isPublicDemoReadPath("/", method)).toBe(false);
      expect(isPublicDemoReadPath("/b/demo-reliability-review", method)).toBe(false);
    }
  });

  it("rejects encoded and traversal attempts", () => {
    expect(isPublicDemoReadPath("/b/%2e%2e/login", "GET")).toBe(false);
    expect(isPublicDemoReadPath("/collections/%2e%2e", "GET")).toBe(false);
    expect(isPublicDemoReadPath("/%2fapi%2fv1", "GET")).toBe(false);
  });
});

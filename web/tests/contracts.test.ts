/**
 * Shared contract unit tests: address normalization, production env issue
 * collection, agent gate parsing and the item/scope matrix.
 *
 * Every function under test is pure, so this file needs no database, server or
 * environment. That is deliberate: these are the predicates the HTTP, RLS and
 * OpenAPI surfaces are supposed to agree with.
 */
import { describe, expect, it } from "vitest";
import { emailDomain, MAX_EMAIL_LENGTH, normalizeEmail } from "../lib/email";
import { collectProductionEnvIssues, type EnvSource } from "../lib/env";
import {
  AGENT_KEYS_ENV_FLAG,
  buildGateDecisionRecord,
  evaluateAgentGate,
  evaluateAgentGateSources,
  GateClosedError,
  parseGateFlag,
  readAgentKeysEnv,
  readAgentKeysSetting,
} from "../lib/gates";
import {
  agentPrincipal,
  agentReadDecision,
  authorizeOperation,
  canAttachAssets,
  canMintContentToken,
  canPublishItem,
  canReadItem,
  canShareItem,
  canWriteItem,
  DEFAULT_AGENT_SCOPES,
  hasScope,
  hasScopes,
  IMPLEMENTED_OPERATION_SPECS,
  isScope,
  memberReadDecision,
  normalizeScopes,
  requiredScopes,
  writeRequiresPublish,
  type AgentItemGrant,
  type ItemAccessFacts,
  type Principal,
} from "../lib/scopes";

// ---------------------------------------------------------------------------
// normalizeEmail / emailDomain
// ---------------------------------------------------------------------------

describe("normalizeEmail", () => {
  it("lowercases, trims and NFKC-normalizes a plain address", () => {
    expect(normalizeEmail("  Alice@Example.COM ")).toBe("alice@example.com");
    expect(normalizeEmail("ＡＬＩＣＥ@ＥＸＡＭＰＬＥ.ＣＯＭ")).toBe("alice@example.com");
  });

  it("keeps ordinary local-part punctuation", () => {
    expect(normalizeEmail("first.last+tag@example.com")).toBe("first.last+tag@example.com");
    expect(normalizeEmail("a_b-c@example.com")).toBe("a_b-c@example.com");
  });

  it("accepts a single-label domain but never an empty one", () => {
    expect(normalizeEmail("user@localhost")).toBe("user@localhost");
    expect(normalizeEmail("user@example.com.")).toBeNull();
    expect(normalizeEmail("user@.example.com")).toBeNull();
  });

  it("rejects missing, duplicate or trailing @ signs", () => {
    expect(normalizeEmail("alice.example.com")).toBeNull();
    expect(normalizeEmail("@example.com")).toBeNull();
    expect(normalizeEmail("alice@")).toBeNull();
    expect(normalizeEmail("alice@@example.com")).toBeNull();
    expect(normalizeEmail("alice@example.com@evil.example")).toBeNull();
  });

  it("rejects the homoglyph @ before NFKC can turn it into a second address", () => {
    expect(normalizeEmail("alice\uFF20example.com")).toBeNull();
    expect(normalizeEmail("alice\uFE6Bexample.com")).toBeNull();
  });

  it("rejects quoted, comma-joined and other multi-address forms", () => {
    expect(normalizeEmail('"alice"@example.com')).toBeNull();
    expect(normalizeEmail("alice, bob@example.com")).toBeNull();
    expect(normalizeEmail("alice,bob@example.com")).toBeNull();
    expect(normalizeEmail("alice;bob@example.com")).toBeNull();
    expect(normalizeEmail("alice@example.com,bob@example.com")).toBeNull();
    expect(normalizeEmail("alice@example.com;bob@example.com")).toBeNull();
    expect(normalizeEmail("alice@example.com bob@example.com")).toBeNull();
  });

  it("rejects control characters, non-ASCII and whitespace", () => {
    expect(normalizeEmail("ali ce@example.com")).toBeNull();
    expect(normalizeEmail("alice@exa\u0000mple.com")).toBeNull();
    expect(normalizeEmail("alice@ex\u00E4mple.com")).toBeNull();
    expect(normalizeEmail("alice@exa\u00A0mple.com")).toBeNull();
    expect(normalizeEmail("\n")).toBeNull();
  });

  it("rejects malformed domain labels", () => {
    expect(normalizeEmail("alice@example..com")).toBeNull();
    expect(normalizeEmail("alice@-example.com")).toBeNull();
    expect(normalizeEmail("alice@example-.com")).toBeNull();
    expect(normalizeEmail("alice@_example.com")).toBeNull();
  });

  it("rejects values longer than the SMTP forward-path limit", () => {
    expect(normalizeEmail(`${"a".repeat(MAX_EMAIL_LENGTH)}@example.com`)).toBeNull();
    expect(normalizeEmail(`${"a".repeat(MAX_EMAIL_LENGTH - 12)}@example.com`)).not.toBeNull();
  });

  it("returns null for non-string input", () => {
    expect(normalizeEmail(undefined)).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
    expect(normalizeEmail(42 as unknown as string)).toBeNull();
  });
});

describe("emailDomain", () => {
  it("returns the normalized domain only for a valid address", () => {
    expect(emailDomain("Alice@Example.COM")).toBe("example.com");
    expect(emailDomain("alice@example.com.")).toBeNull();
    expect(emailDomain("not-an-address")).toBeNull();
    expect(emailDomain(undefined)).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Production environment issue collection
// ---------------------------------------------------------------------------

const VALID_PRODUCTION: EnvSource = {
  APP_ORIGIN: "https://portal.brief-app.test",
  CONTENT_ORIGIN: "https://content.brief-content.test",
  AUTH_URL: "https://portal.brief-app.test",
  AUTH_SECRET: "0123456789abcdefghijklmnopqrstuvwxyz-ABCDE",
  INSTANCE_SETUP_TOKEN: "setup-0123456789abcdefghijklmnopqrstuvwxyz",
};

function issues(overrides: EnvSource): string[] {
  return collectProductionEnvIssues({ ...VALID_PRODUCTION, ...overrides });
}

describe("collectProductionEnvIssues", () => {
  it("accepts a complete production environment", () => {
    expect(collectProductionEnvIssues(VALID_PRODUCTION)).toEqual([]);
  });

  it("allows the setup token to be removed after setup", () => {
    expect(
      collectProductionEnvIssues({ ...VALID_PRODUCTION, INSTANCE_SETUP_TOKEN: undefined }),
    ).toEqual([]);
  });

  it("names every missing origin", () => {
    const found = issues({
      APP_ORIGIN: undefined,
      CONTENT_ORIGIN: undefined,
      AUTH_URL: undefined,
    });
    expect(found).toContain("APP_ORIGIN is required");
    expect(found).toContain("CONTENT_ORIGIN is required");
    expect(found).toContain("AUTH_URL is required");
  });

  it("rejects non-https, placeholder and credential-bearing origins", () => {
    expect(issues({ APP_ORIGIN: "http://portal.brief.test" })).toContain(
      "APP_ORIGIN must use https",
    );
    expect(issues({ APP_ORIGIN: "https://portal.brief.test/replace-with-this" })).toContain(
      "APP_ORIGIN contains a placeholder value",
    );
    expect(issues({ CONTENT_ORIGIN: "https://example.test" })).toContain(
      "CONTENT_ORIGIN contains a placeholder value",
    );
    expect(issues({ AUTH_URL: "https://app:secret@portal.brief.test" })).toContain(
      "AUTH_URL must not include credentials",
    );
  });

  it("rejects origins with a path, query or fragment", () => {
    for (const value of [
      "https://portal.brief.test/app",
      "https://portal.brief.test/?x=1",
      "https://portal.brief.test/#top",
    ]) {
      expect(issues({ APP_ORIGIN: value })).toContain(
        "APP_ORIGIN must be an origin without a path, query or fragment",
      );
    }
  });

  it("requires app and content to use different hostnames", () => {
    expect(
      issues({
        APP_ORIGIN: "https://portal.brief.test",
        CONTENT_ORIGIN: "https://portal.brief.test",
      }),
    ).toContain("APP_ORIGIN and CONTENT_ORIGIN must use different hostnames");
  });

  it("rejects subdomains of the same registrable domain", () => {
    expect(
      issues({
        APP_ORIGIN: "https://portal.brief-app.test",
        CONTENT_ORIGIN: "https://content.brief-app.test",
      }),
    ).toContain("APP_ORIGIN and CONTENT_ORIGIN must use different registrable domains");
  });

  it("ties AUTH_URL to APP_ORIGIN", () => {
    expect(issues({ AUTH_URL: "https://auth.brief.test" })).toContain(
      "AUTH_URL must equal APP_ORIGIN",
    );
  });

  it("rejects weak or placeholder secrets without echoing them", () => {
    const weak = issues({ AUTH_SECRET: "short" });
    expect(weak.some((issue) => issue.startsWith("AUTH_SECRET must be"))).toBe(true);
    expect(weak.join("\n")).not.toContain("short");

    const repeated = issues({ AUTH_SECRET: "a".repeat(64) });
    expect(repeated.some((issue) => issue.startsWith("AUTH_SECRET must be"))).toBe(true);

    const placeholder = issues({ AUTH_SECRET: "replace-with-32-random-bytes" });
    expect(placeholder.some((issue) => issue.startsWith("AUTH_SECRET must be"))).toBe(true);
  });

  it("rejects the shipped setup-token placeholder and weak setup tokens", () => {
    expect(issues({ INSTANCE_SETUP_TOKEN: "replace-with-a-long-random-token" })).toContain(
      "INSTANCE_SETUP_TOKEN must not contain the shipped 'replace-with' placeholder",
    );
    expect(issues({ INSTANCE_SETUP_TOKEN: "short" })).toContain(
      "INSTANCE_SETUP_TOKEN must be at least 32 characters and not a placeholder",
    );
  });

  it("collects every issue instead of stopping at the first", () => {
    const found = collectProductionEnvIssues({});
    expect(found.length).toBeGreaterThanOrEqual(4);
    expect(found.some((issue) => issue.includes("APP_ORIGIN"))).toBe(true);
    expect(found.some((issue) => issue.includes("AUTH_SECRET"))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Gate parsing and evaluation
// ---------------------------------------------------------------------------

describe("parseGateFlag", () => {
  it("opens only for the explicit truthy tokens", () => {
    for (const value of [true, "1", "yes", "on", "true", "TRUE", " ON "]) {
      expect(parseGateFlag(value), String(value)).toBe(true);
    }
  });

  it("keeps typos and numeric values closed", () => {
    for (const value of [false, 0, 1, "0", "Y", "enabled", "", " ", null, undefined]) {
      expect(parseGateFlag(value), String(value)).toBe(false);
    }
  });

  it("reads the deploy half from an explicit source", () => {
    expect(readAgentKeysEnv({ [AGENT_KEYS_ENV_FLAG]: "on" })).toBe(true);
    expect(readAgentKeysEnv({ [AGENT_KEYS_ENV_FLAG]: "true" })).toBe(true);
    expect(readAgentKeysEnv({ [AGENT_KEYS_ENV_FLAG]: "false" })).toBe(false);
    expect(readAgentKeysEnv({})).toBe(false);
  });

  it("requires the instance half to be the JSON boolean true", () => {
    expect(readAgentKeysSetting(true)).toBe(true);
    for (const value of [false, "true", 1, null, undefined, {}]) {
      expect(readAgentKeysSetting(value), String(value)).toBe(false);
    }
  });
});

describe("evaluateAgentGate", () => {
  it("reports each closed reason and the single open state", () => {
    expect(evaluateAgentGate({ envAllowed: true, instanceEnabled: true })).toEqual({
      open: true,
      reason: "open",
      envAllowed: true,
      instanceEnabled: true,
    });
    expect(evaluateAgentGate({ envAllowed: false, instanceEnabled: false }).reason).toBe(
      "both_disabled",
    );
    expect(evaluateAgentGate({ envAllowed: false, instanceEnabled: true }).reason).toBe(
      "env_disabled",
    );
    expect(evaluateAgentGate({ envAllowed: true, instanceEnabled: false }).reason).toBe(
      "instance_disabled",
    );
  });

  it("stays closed for a database-only or environment-only flip", () => {
    expect(evaluateAgentGateSources({ AGENT_KEYS_ALLOWED: "1" }, false).open).toBe(false);
    expect(evaluateAgentGateSources({}, true).open).toBe(false);
    expect(evaluateAgentGateSources({ AGENT_KEYS_ALLOWED: "1" }, true).open).toBe(true);
  });

  it("throws GateClosedError for a closed gate and not for an open one", () => {
    const closed = evaluateAgentGate({ envAllowed: true, instanceEnabled: false });
    expect(() => {
      if (!closed.open) throw new GateClosedError(closed);
    }).toThrow(GateClosedError);

    const open = evaluateAgentGate({ envAllowed: true, instanceEnabled: true });
    expect(() => {
      if (!open.open) throw new GateClosedError(open);
    }).not.toThrow();
  });

  it("refuses an audit record that claims an open gate from a closed evaluation", () => {
    const closed = evaluateAgentGate({ envAllowed: false, instanceEnabled: true });
    expect(() =>
      buildGateDecisionRecord({
        evaluation: closed,
        decision: "open",
        actorId: "owner-1",
        gateCommitSha: "abc123",
      }),
    ).toThrow(GateClosedError);

    const open = evaluateAgentGate({ envAllowed: true, instanceEnabled: true });
    expect(() =>
      buildGateDecisionRecord({
        evaluation: open,
        decision: "open",
        actorId: "owner-1",
      }),
    ).toThrow("gateCommitSha is required");

    const record = buildGateDecisionRecord({
      evaluation: open,
      decision: "open",
      actorId: "owner-1",
      gateCommitSha: " abc123 ",
      at: "2026-12-01T00:00:00.000Z",
    });
    expect(record).toMatchObject({
      gate: "agent_keys",
      decision: "open",
      open: true,
      actorId: "owner-1",
      gateCommitSha: "abc123",
      decidedAt: "2026-12-01T00:00:00.000Z",
    });
  });
});

// ---------------------------------------------------------------------------
// Scope matrix: route scopes and item decisions
// ---------------------------------------------------------------------------

function item(overrides: Partial<ItemAccessFacts> = {}): ItemAccessFacts {
  return {
    id: "item-1",
    status: "draft",
    tombstoned: false,
    createdBy: "member-1",
    createdByAgent: null,
    interactive: false,
    ...overrides,
  };
}

const grant: AgentItemGrant = { agentKeyId: "key-1", itemId: "item-1" };

function agent(scopes: string[]): Principal {
  return agentPrincipal("key-1", scopes);
}

describe("normalizeScopes and route scope requirements", () => {
  it("filters unknown scopes, deduplicates and always keeps read", () => {
    expect(normalizeScopes([])).toEqual(["read"]);
    expect(normalizeScopes(["bogus"])).toEqual(["read"]);
    expect(normalizeScopes(["inbox", "read", "bogus", "inbox"])).toEqual(["inbox", "read"]);
    expect(normalizeScopes(["content"])).toEqual(["read", "content"]);
    expect(new Set(DEFAULT_AGENT_SCOPES)).toEqual(
      new Set(["read", "content", "assets", "inbox"]),
    );
  });

  it("recognizes only the declared scopes", () => {
    expect(isScope("read")).toBe(true);
    expect(isScope("admin")).toBe(false);
    expect(hasScope(["read", "share"], "share")).toBe(true);
    expect(hasScopes(["read", "share"], ["read"])).toBe(true);
    expect(hasScopes(["read"], ["read", "share"])).toBe(false);
  });

  it("maps each surface to its standalone scope", () => {
    expect(requiredScopes("briefings.list")).toEqual(["read"]);
    expect(requiredScopes("briefings.create")).toEqual(["content"]);
    expect(requiredScopes("briefings.update")).toEqual(["content"]);
    expect(requiredScopes("briefings.assets")).toEqual(["assets"]);
    expect(requiredScopes("briefings.publish")).toEqual(["publish"]);
    expect(requiredScopes("briefings.unpublish")).toEqual(["publish"]);
    expect(requiredScopes("briefings.archive")).toEqual(["publish"]);
    expect(requiredScopes("briefings.share")).toEqual(["share"]);
    expect(requiredScopes("inbox.list")).toEqual(["inbox"]);
    expect(requiredScopes("requests.reply")).toEqual(["inbox"]);
  });

  it("adds opt-in scopes only when the request asks for them", () => {
    expect(requiredScopes("briefings.create", { publish: true })).toEqual([
      "content",
      "publish",
    ]);
    expect(requiredScopes("briefings.create", { interactive: true })).toEqual([
      "content",
      "interactive",
    ]);
    expect(requiredScopes("briefings.create", { publish: true, interactive: true })).toEqual([
      "content",
      "publish",
      "interactive",
    ]);
    expect(requiredScopes("briefings.content", { mode: "interactive" })).toEqual([
      "read",
      "interactive",
    ]);
    expect(requiredScopes("patterns.create", { publish: true })).toEqual([
      "content",
      "publish",
    ]);
  });

  it("denies a route only for the missing scopes", () => {
    expect(authorizeOperation(["assets"], "briefings.assets")).toEqual({
      allowed: true,
      required: ["assets"],
      missing: [],
    });
    expect(authorizeOperation(["read"], "briefings.assets")).toEqual({
      allowed: false,
      required: ["assets"],
      missing: ["assets"],
    });
    expect(authorizeOperation(["content"], "patterns.create", { publish: true })).toEqual({
      allowed: false,
      required: ["content", "publish"],
      missing: ["publish"],
    });
  });

  it("keeps planned operations out of the implemented contract", () => {
    expect(IMPLEMENTED_OPERATION_SPECS.every((spec) => spec.planned !== true)).toBe(true);
    expect(
      IMPLEMENTED_OPERATION_SPECS.some((spec) => spec.operation === "notifications.create"),
    ).toBe(false);
    expect(
      IMPLEMENTED_OPERATION_SPECS.some((spec) => spec.operation === "patterns.create"),
    ).toBe(true);
  });
});

describe("read decisions", () => {
  it("lets an agent read its own item regardless of draft or published state", () => {
    for (const status of ["draft", "published", "archived"] as const) {
      expect(
        agentReadDecision("key-1", ["read"], item({ status, createdByAgent: "key-1" })),
      ).toEqual({ allowed: true, reason: "allowed" });
    }
  });

  it("lets an agent read another key's item only through an explicit grant", () => {
    const other = item({ status: "published", createdByAgent: "key-2" });
    expect(agentReadDecision("key-1", ["read"], other)).toEqual({
      allowed: false,
      reason: "not_granted",
    });
    expect(agentReadDecision("key-1", ["read"], other, [grant])).toEqual({
      allowed: true,
      reason: "allowed",
    });
    expect(agentReadDecision("key-1", ["read"], other, [{ ...grant, itemId: "other" }])).toEqual({
      allowed: false,
      reason: "not_granted",
    });
  });

  it("lets the library scope read published items but never drafts or tombstones", () => {
    const published = item({ status: "published", createdByAgent: "key-2" });
    expect(agentReadDecision("key-1", ["read", "library"], published)).toEqual({
      allowed: true,
      reason: "allowed",
    });
    expect(agentReadDecision("key-1", ["read"], published)).toEqual({
      allowed: false,
      reason: "not_granted",
    });
    expect(
      agentReadDecision("key-1", ["read", "library"], item({ status: "draft", createdByAgent: "key-2" })),
    ).toEqual({ allowed: false, reason: "not_granted" });
    expect(
      agentReadDecision(
        "key-1",
        ["read", "library"],
        item({ status: "published", tombstoned: true, createdByAgent: "key-2" }),
      ),
    ).toEqual({ allowed: false, reason: "not_granted" });
  });

  it("requires the read scope before own-or-granted access", () => {
    expect(agentReadDecision("key-1", [], item({ createdByAgent: "key-1" }))).toEqual({
      allowed: false,
      reason: "missing_scope",
    });
    expect(canReadItem(agent([]), item({ createdByAgent: "key-1" }))).toBe(false);
  });

  it("keeps member read to published items plus their own drafts", () => {
    expect(memberReadDecision("member-1", item({ status: "published" }))).toEqual({
      allowed: true,
      reason: "allowed",
    });
    expect(memberReadDecision("member-1", item({ status: "draft", createdBy: "member-1" }))).toEqual(
      { allowed: true, reason: "allowed" },
    );
    expect(memberReadDecision("member-1", item({ status: "draft", createdBy: "member-2" }))).toEqual(
      { allowed: false, reason: "not_published" },
    );
    expect(
      memberReadDecision(
        "member-1",
        item({ status: "published", tombstoned: true, createdBy: "member-2" }),
      ),
    ).toEqual({ allowed: false, reason: "tombstoned" });
  });

  it("lets the owner read everything and refuses anonymous callers", () => {
    expect(canReadItem({ kind: "owner", userId: "owner-1" }, item())).toBe(true);
    expect(canReadItem({ kind: "anonymous" }, item())).toBe(false);
  });

  it("uses the same own-or-granted rule for agent grants and tombstones", () => {
    expect(canReadItem(agent(["read"]), item({ createdByAgent: "key-2" }), [grant])).toBe(true);
    expect(canReadItem(agent(["read"]), item({ status: "draft", createdByAgent: "key-1" }))).toBe(
      true,
    );
  });
});

describe("write, asset, publish and share decisions", () => {
  it("allows content writes on own live items only with the content scope", () => {
    expect(canWriteItem(agent(["content"]), item({ createdByAgent: "key-1" }))).toBe(true);
    expect(canWriteItem(agent([]), item({ createdByAgent: "key-1" }))).toBe(false);
    expect(canWriteItem(agent(["content"]), item({ createdByAgent: "key-2" }))).toBe(false);
    expect(
      canWriteItem(agent(["content"]), item({ createdByAgent: "key-1", tombstoned: true })),
    ).toBe(false);
    expect(canWriteItem({ kind: "member", userId: "member-1" }, item())).toBe(false);
    expect(canWriteItem({ kind: "owner", userId: "owner-1" }, item())).toBe(true);
  });

  it("requires publish scope before a content write can unpublish a live item", () => {
    const live = item({ status: "published", createdByAgent: "key-1" });
    expect(writeRequiresPublish(agent(["content"]), live)).toBe(true);
    expect(writeRequiresPublish(agent(["content", "publish"]), live)).toBe(false);
    expect(writeRequiresPublish(agent(["content"]), item({ status: "draft" }))).toBe(false);
    expect(writeRequiresPublish({ kind: "owner", userId: "owner-1" }, live)).toBe(false);
  });

  it("makes assets standalone rather than a content alias", () => {
    const own = item({ createdByAgent: "key-1" });
    expect(canAttachAssets(agent(["assets"]), own)).toBe(true);
    expect(canAttachAssets(agent(["content"]), own)).toBe(false);
    expect(canAttachAssets(agent(["assets"]), item({ createdByAgent: "key-2" }))).toBe(false);
    expect(canAttachAssets(agent(["assets"]), item({ createdByAgent: "key-1", tombstoned: true }))).toBe(
      false,
    );
  });

  it("makes publish standalone and restricted to own items", () => {
    expect(canPublishItem(agent(["publish"]), item({ createdByAgent: "key-1" }))).toBe(true);
    expect(canPublishItem(agent(["content"]), item({ createdByAgent: "key-1" }))).toBe(false);
    expect(canPublishItem(agent(["publish"]), item({ createdByAgent: "key-2" }))).toBe(false);
    expect(
      canPublishItem(agent(["publish"]), item({ createdByAgent: "key-1", tombstoned: true })),
    ).toBe(false);
    expect(canPublishItem({ kind: "member", userId: "member-1" }, item())).toBe(false);
  });

  it("restricts agent shares to own items even when the item is public", () => {
    expect(canShareItem(agent(["share"]), item({ createdByAgent: "key-1" }))).toBe(true);
    expect(
      canShareItem(
        agent(["share"]),
        item({ status: "published", createdByAgent: "key-2", createdBy: "member-1" }),
      ),
    ).toBe(false);
    expect(canShareItem(agent(["read"]), item({ createdByAgent: "key-1" }))).toBe(false);
    expect(
      canShareItem(agent(["share"]), item({ createdByAgent: "key-1", tombstoned: true })),
    ).toBe(false);
    expect(canShareItem({ kind: "owner", userId: "owner-1" }, item())).toBe(true);
  });
});

describe("content-token decisions", () => {
  it("mints for own static content with read scope", () => {
    expect(canMintContentToken(agent(["read"]), item({ createdByAgent: "key-1" }))).toBe(true);
  });

  it("requires the interactive scope for interactive items", () => {
    const own = item({ createdByAgent: "key-1", interactive: true });
    expect(canMintContentToken(agent(["read"]), own)).toBe(false);
    expect(canMintContentToken(agent(["read", "interactive"]), own)).toBe(true);
  });

  it("honours grants for drafts and still refuses other keys", () => {
    const grantedDraft = item({ createdByAgent: "key-2", status: "draft" });
    expect(canMintContentToken(agent(["read"]), grantedDraft)).toBe(false);
    expect(canMintContentToken(agent(["read"]), grantedDraft, [grant])).toBe(true);
    expect(
      canMintContentToken(agent(["read"]), item({ createdByAgent: "key-2", tombstoned: true })),
    ).toBe(false);
  });

  it("keeps member and owner token decisions on the read predicate", () => {
    expect(canMintContentToken({ kind: "member", userId: "member-1" }, item({ status: "published" }))).toBe(
      true,
    );
    expect(canMintContentToken({ kind: "owner", userId: "owner-1" }, item())).toBe(true);
    expect(canMintContentToken({ kind: "anonymous" }, item({ status: "published" }))).toBe(false);
  });
});

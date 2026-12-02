/**
 * Git projection unit tests.
 *
 * Every external edge is injected: a fake projection target for the run
 * transitions, a fake `git` runner for the local provider, a fake GitHub
 * `fetch` for the API provider, and a small in-memory `pg` client. Nothing
 * here opens a socket, needs a database, or reads a cloud credential.
 */
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildCommitMessage,
  createProjectionTarget,
  diffManifests,
  GitProjectionError,
  loadChangesetDiff,
  loadRollbackPlan,
  materializeManifest,
  projectPendingChangesets,
  projectionDatabaseUrl,
  readProjectionConfig,
} from "../../lib/git-projection";
import type {
  CommandResult,
  CommandRunner,
  CommitInput,
  ProjectedFile,
  ProjectionLogEntry,
  ProjectionTarget,
  ReadBytes,
} from "../../lib/git-projection";
import type { ManifestFile } from "../../lib/types";

const pgMock = vi.hoisted(() => {
  type Row = {
    id: string;
    item_id: string;
    slug: string;
    parent_id: string | null;
    agent_key_id: string | null;
    run_id: string | null;
    model: string | null;
    prompt_hash: string | null;
    message: string | null;
    files: unknown;
    is_fork: boolean;
    git_status: "pending" | "failed" | "committed";
    git_commit: string | null;
    current_changeset_id: string | null;
  };

  const state = {
    rows: [] as Row[],
    queries: [] as Array<{ text: string; params: unknown[] }>,
    lock: true,
    connects: 0,
  };

  function changesetRow(row: Row) {
    return {
      id: row.id,
      slug: row.slug,
      parent_id: row.parent_id,
      agent_key_id: row.agent_key_id,
      run_id: row.run_id,
      model: row.model,
      prompt_hash: row.prompt_hash,
      message: row.message,
      files: row.files,
      is_fork: row.is_fork,
    };
  }

  async function runQuery(text: string, params: unknown[] = []) {
    const sql = text.replace(/\s+/g, " ").trim();
    state.queries.push({ text: sql, params });

    if (sql.includes("pg_try_advisory_lock")) {
      return { rows: [{ locked: state.lock }], rowCount: 1 };
    }
    if (sql.includes("pg_advisory_unlock")) {
      return { rows: [{ pg_advisory_unlock: true }], rowCount: 1 };
    }
    if (sql.startsWith("update public.changesets set git_commit = $2")) {
      const row = state.rows.find((candidate) => candidate.id === params[0]);
      if (!row) return { rows: [], rowCount: 0 };
      row.git_commit = String(params[1]);
      row.git_status = "committed";
      return { rows: [], rowCount: 1 };
    }
    if (sql.startsWith("update public.changesets set git_status = 'failed'")) {
      const row = state.rows.find((candidate) => candidate.id === params[0]);
      if (!row || row.git_status === "committed") return { rows: [], rowCount: 0 };
      row.git_status = "failed";
      return { rows: [], rowCount: 1 };
    }
    if (sql.includes("from public.changesets where parent_id = $1::uuid")) {
      const sibling = state.rows.find(
        (candidate) =>
          candidate.parent_id === params[0] &&
          candidate.id !== params[1] &&
          candidate.git_status === "committed" &&
          !candidate.is_fork,
      );
      return { rows: sibling ? [{ exists: 1 }] : [], rowCount: sibling ? 1 : 0 };
    }
    if (sql.includes("select c.id, c.item_id, i.slug, c.parent_id, c.files")) {
      const row = state.rows.find((candidate) => candidate.id === params[0]);
      return {
        rows: row
          ? [
              {
                id: row.id,
                item_id: row.item_id,
                slug: row.slug,
                parent_id: row.parent_id,
                files: row.files,
                current_changeset_id: row.current_changeset_id,
              },
            ]
          : [],
        rowCount: row ? 1 : 0,
      };
    }
    if (sql.startsWith("select files from public.changesets where id = $1::uuid")) {
      const row = state.rows.find((candidate) => candidate.id === params[0]);
      return { rows: row ? [{ files: row.files }] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.includes("where c.git_status in ('pending', 'failed')")) {
      const selected = state.rows.filter(
        (row) => row.git_status === "pending" || row.git_status === "failed",
      );
      selected.sort(
        (a, b) =>
          (a.git_status === "pending" ? 0 : 1) - (b.git_status === "pending" ? 0 : 1),
      );
      const limited = selected.slice(0, Number(params[0]));
      return { rows: limited.map(changesetRow), rowCount: limited.length };
    }
    if (sql.includes("where c.id = $1::uuid")) {
      const row = state.rows.find((candidate) => candidate.id === params[0]);
      return { rows: row ? [changesetRow(row)] : [], rowCount: row ? 1 : 0 };
    }
    throw new Error(`fake pg: unhandled query: ${sql}`);
  }

  class FakeClient {
    constructor() {
      state.connects += 1;
    }

    on(): this {
      return this;
    }

    async connect(): Promise<void> {
      return;
    }

    async query(text: string, params?: unknown[]) {
      return runQuery(text, params);
    }

    async end(): Promise<void> {
      return;
    }
  }

  return { Client: FakeClient, state };
});

vi.mock("pg", () => ({ Client: pgMock.Client }));
vi.mock("../../lib/storage", () => ({
  storageGetBytes: vi.fn(async () => {
    throw new Error("storage is not available in this test");
  }),
}));

type FakeChangeset = (typeof pgMock.state.rows)[number];

function seedChangeset(overrides: Partial<FakeChangeset> = {}): FakeChangeset {
  const row: FakeChangeset = {
    id: "cs-1",
    item_id: "item-1",
    slug: "q4-briefing",
    parent_id: null,
    agent_key_id: null,
    run_id: null,
    model: null,
    prompt_hash: null,
    message: null,
    files: [],
    is_fork: false,
    git_status: "pending",
    git_commit: null,
    current_changeset_id: null,
    ...overrides,
  };
  pgMock.state.rows.push(row);
  return row;
}

beforeEach(() => {
  pgMock.state.rows.length = 0;
  pgMock.state.queries.length = 0;
  pgMock.state.lock = true;
  pgMock.state.connects = 0;
});

const encoder = new TextEncoder();

function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function manifestFile(
  path: string,
  content: string,
  overrides: Partial<ManifestFile> = {},
): ManifestFile {
  const data = bytes(content);
  return {
    path,
    blob_key: `blobs/${path}`,
    sha256: sha256(data),
    bytes: data.byteLength,
    ...overrides,
  };
}

function manifest(path: string, digest: string, overrides: Partial<ManifestFile> = {}): ManifestFile {
  return { path, blob_key: `blob-${path}`, sha256: digest, bytes: 1, ...overrides };
}

function readMap(entries: Record<string, string>): ReadBytes {
  return async (key) => {
    const value = entries[key];
    if (value === undefined) throw new Error(`missing blob ${key}`);
    return bytes(value);
  };
}

function configFrom(source: Record<string, string>) {
  const config = readProjectionConfig(source);
  if (!config) throw new Error("expected projection config");
  return config;
}

function githubConfig() {
  return configFrom({
    GIT_PROVIDER: "github",
    GIT_REPO: "acme/docs",
    GITHUB_TOKEN: "test-token",
  });
}

// ---------------------------------------------------------------------------
// readProjectionConfig / projectionDatabaseUrl
// ---------------------------------------------------------------------------

describe("readProjectionConfig", () => {
  it("returns null until either provider or repository is set", () => {
    expect(readProjectionConfig({})).toBeNull();
    expect(readProjectionConfig({ GIT_PROVIDER: "  ", GIT_REPO: "" })).toBeNull();
  });

  it("rejects half-configured and invalid providers", () => {
    expect(() => readProjectionConfig({ GIT_REPO: "/tmp/repo.git" })).toThrow(
      /GIT_PROVIDER is required/,
    );
    expect(() => readProjectionConfig({ GIT_PROVIDER: "local" })).toThrow(
      /GIT_REPO is required/,
    );
    expect(() =>
      readProjectionConfig({ GIT_PROVIDER: "s3", GIT_REPO: "/tmp/repo.git" }),
    ).toThrow(/must be 'local' or 'github'/);
  });

  it("resolves local defaults and a file URL repository", () => {
    const config = configFrom({
      GIT_PROVIDER: "local",
      GIT_REPO: "file:///tmp/brief-content.git",
    });
    expect(config).toMatchObject({
      provider: "local",
      repo: "/tmp/brief-content.git",
      branch: "main",
      contentRoot: "briefings",
      authorName: "Brief Portal",
      authorEmail: "brief-portal@noreply.harborgovcon.com",
      maxPerRun: 5,
      maxBytes: 32 * 1024 * 1024,
      github: null,
      local: { repoPath: "/tmp/brief-content.git", createIfMissing: true },
    });
  });

  it("honours local overrides, clamps numbers and parses opt-outs", () => {
    const config = configFrom({
      GIT_PROVIDER: "local",
      GIT_REPO: "file:///tmp/brief%20content.git",
      GIT_BRANCH: "  release/v2  ",
      GIT_CONTENT_ROOT: "content",
      GIT_AUTHOR_NAME: "  Brief   Portal \n",
      GIT_AUTHOR_EMAIL: "brief@example.test",
      GIT_CREATE_REPO: "off",
      GIT_MAX_PER_RUN: "999",
      GIT_MAX_BYTES: "1",
    });
    expect(config).toMatchObject({
      repo: "/tmp/brief content.git",
      branch: "release/v2",
      contentRoot: "content",
      authorName: "Brief Portal",
      authorEmail: "brief@example.test",
      maxPerRun: 50,
      maxBytes: 1024 * 1024,
      local: { repoPath: "/tmp/brief content.git", createIfMissing: false },
    });

    const low = configFrom({
      GIT_PROVIDER: "local",
      GIT_REPO: "/tmp/repo.git",
      GIT_MAX_PER_RUN: "0",
      GIT_MAX_BYTES: "999999999999",
    });
    expect(low.maxPerRun).toBe(1);
    expect(low.maxBytes).toBe(512 * 1024 * 1024);
    expect(
      configFrom({
        GIT_PROVIDER: "local",
        GIT_REPO: "/tmp/repo.git",
        GIT_MAX_PER_RUN: "not-a-number",
      }).maxPerRun,
    ).toBe(5);
  });

  it("rejects unsafe local repositories", () => {
    for (const repo of [
      "file:///",
      "file://remote-host/tmp/repo.git",
      "https://github.com/acme/docs",
      "git@github.com:acme/docs.git",
      "ssh://host/tmp/repo.git",
    ]) {
      expect(() =>
        readProjectionConfig({ GIT_PROVIDER: "local", GIT_REPO: repo }),
      ).toThrow(GitProjectionError);
    }
  });

  it("rejects unsafe branch names, content roots and author emails", () => {
    for (const branch of ["HEAD", "bad branch", "-main", "a..b", "/main", "x/"]) {
      expect(() =>
        readProjectionConfig({ GIT_PROVIDER: "local", GIT_REPO: "/tmp/repo.git", GIT_BRANCH: branch }),
      ).toThrow(/GIT_BRANCH is not a valid branch name/);
    }
    for (const root of ["../escape", ".git", "content/.git/objects", "/absolute", "a\\b"]) {
      expect(() =>
        readProjectionConfig({
          GIT_PROVIDER: "local",
          GIT_REPO: "/tmp/repo.git",
          GIT_CONTENT_ROOT: root,
        }),
      ).toThrow(/not a safe repository path/);
    }
    expect(() =>
      readProjectionConfig({
        GIT_PROVIDER: "local",
        GIT_REPO: "/tmp/repo.git",
        GIT_AUTHOR_EMAIL: "not-an-email",
      }),
    ).toThrow(/valid email/);
  });

  it("parses GitHub slugs, URLs and scp remotes into one shape", () => {
    for (const repo of [
      "acme/docs",
      "acme/docs.git",
      "https://github.com/acme/docs.git",
      "git@github.com:acme/docs.git",
    ]) {
      const config = configFrom({
        GIT_PROVIDER: "GitHub",
        GIT_REPO: repo,
        GITHUB_TOKEN: "  token-value  ",
      });
      expect(config).toMatchObject({
        provider: "github",
        repo: "acme/docs",
        branch: "main",
        local: null,
        github: {
          owner: "acme",
          name: "docs",
          token: "token-value",
          apiBase: "https://api.github.com",
        },
      });
    }
  });

  it("derives the API base from an enterprise host and allows an override", () => {
    expect(
      configFrom({
        GIT_PROVIDER: "github",
        GIT_REPO: "https://ghe.example.test/acme/docs",
        GITHUB_TOKEN: "token-value",
      }).github?.apiBase,
    ).toBe("https://ghe.example.test/api/v3");
    expect(
      configFrom({
        GIT_PROVIDER: "github",
        GIT_REPO: "acme/docs",
        GITHUB_TOKEN: "token-value",
        GITHUB_API_URL: "http://ghe.internal/api/v3/",
      }).github?.apiBase,
    ).toBe("http://ghe.internal/api/v3");
  });

  it("rejects an unauthenticated, credentialed or malformed GitHub repository", () => {
    expect(() =>
      readProjectionConfig({ GIT_PROVIDER: "github", GIT_REPO: "acme/docs" }),
    ).toThrow(/GITHUB_TOKEN is required/);
    expect(() =>
      readProjectionConfig({
        GIT_PROVIDER: "github",
        GIT_REPO: "https://user:pass@github.com/acme/docs",
        GITHUB_TOKEN: "token-value",
      }),
    ).toThrow(/must not embed credentials/);
    expect(() =>
      readProjectionConfig({
        GIT_PROVIDER: "github",
        GIT_REPO: "acme/docs/extra",
        GITHUB_TOKEN: "token-value",
      }),
    ).toThrow(/must be owner\/name/);
    expect(() =>
      readProjectionConfig({
        GIT_PROVIDER: "github",
        GIT_REPO: "acme/docs",
        GITHUB_TOKEN: "token-value",
        GITHUB_API_URL: "not a url",
      }),
    ).toThrow(/absolute URL/);
    expect(() =>
      readProjectionConfig({
        GIT_PROVIDER: "github",
        GIT_REPO: "acme/docs",
        GITHUB_TOKEN: "token-value",
        GITHUB_API_URL: "ftp://ghe.internal/api",
      }),
    ).toThrow(/http or https/);
  });
});

describe("projectionDatabaseUrl", () => {
  it("prefers the dedicated worker DSN and trims it", () => {
    expect(
      projectionDatabaseUrl({
        GIT_DATABASE_URL: " postgres://worker@db/brief ",
        INGEST_DATABASE_URL: "postgres://ingest@db/brief",
      }),
    ).toBe("postgres://worker@db/brief");
  });

  it("falls back to the ingest contract and returns null when unset", () => {
    expect(projectionDatabaseUrl({ INGEST_DATABASE_URL: "postgres://ingest@db/brief" })).toBe(
      "postgres://ingest@db/brief",
    );
    expect(projectionDatabaseUrl({})).toBeNull();
    expect(projectionDatabaseUrl({ GIT_DATABASE_URL: "  " })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// buildCommitMessage
// ---------------------------------------------------------------------------

describe("buildCommitMessage", () => {
  const changesetId = "11111111-2222-3333-4444-555555555555";

  it("writes the architecture's trailer block, one token per line", () => {
    expect(
      buildCommitMessage({
        slug: "q4-briefing",
        changesetId,
        message: "Quarterly update",
        agentKeyId: "agent-7",
        runId: "run-9",
        model: "claude-sonnet",
        promptHash: "abc123",
      }),
    ).toBe(
      [
        "q4-briefing: Quarterly update",
        "",
        "Briefing: q4-briefing",
        "Agent: agent-7",
        "Run: run-9",
        "Model: claude-sonnet",
        "Prompt-SHA: abc123",
        `Changeset: ${changesetId}`,
      ].join("\n"),
    );
  });

  it("uses none for absent provenance and a changeset subject for an empty message", () => {
    const message = buildCommitMessage({
      slug: "q4-briefing",
      changesetId,
      message: null,
      agentKeyId: null,
      runId: null,
      model: null,
      promptHash: null,
    });
    const lines = message.split("\n");
    expect(lines[0]).toBe(`q4-briefing: changeset ${changesetId.slice(0, 8)}`);
    expect(lines.slice(2)).toEqual([
      "Briefing: q4-briefing",
      "Agent: none",
      "Run: none",
      "Model: none",
      "Prompt-SHA: none",
      `Changeset: ${changesetId}`,
    ]);
  });

  it("keeps trailers one line and bounded", () => {
    const message = buildCommitMessage({
      slug: "\nq4\nbriefing\n",
      changesetId: `${changesetId}\nsuffix`,
      message: "line one\nline two\tand more",
      agentKeyId: "a".repeat(250),
      runId: " run\n9 ",
      model: "model\u0000x",
      promptHash: "hash\r\nvalue",
    });
    const lines = message.split("\n");
    expect(lines[0]).toBe("q4 briefing: line one line two and more");
    expect(lines).toContain(`Briefing: q4 briefing`);
    expect(lines).toContain(`Agent: ${"a".repeat(200)}`);
    expect(lines).toContain("Run: run 9");
    expect(lines).toContain("Model: model x");
    expect(lines).toContain("Prompt-SHA: hash value");
    expect(lines).toContain(`Changeset: ${changesetId} suffix`);
    expect(lines.filter((line) => line.startsWith("Changeset: "))).toHaveLength(1);
  });

  it("bounds the subject and the slug", () => {
    const message = buildCommitMessage({
      slug: "s".repeat(300),
      changesetId,
      message: "m".repeat(300),
      agentKeyId: null,
      runId: null,
      model: null,
      promptHash: null,
    });
    const lines = message.split("\n");
    expect(lines[0]).toBe(`${"s".repeat(200)}: ${"m".repeat(120)}`);
    expect(lines[2]).toBe(`Briefing: ${"s".repeat(200)}`);
  });
});

// ---------------------------------------------------------------------------
// diffManifests
// ---------------------------------------------------------------------------

describe("diffManifests", () => {
  it("classifies added, removed, modified and unchanged paths with sorting", () => {
    const previous = [manifest("b", "s1"), manifest("a", "s1"), manifest("gone", "s1")];
    const next = [manifest("c", "s3"), manifest("a", "s1"), manifest("b", "s2"), manifest("d", "s4")];
    expect(diffManifests(previous, next)).toEqual({
      added: ["c", "d"],
      removed: ["gone"],
      modified: ["b"],
      unchanged: ["a"],
    });
  });

  it("falls back to blob key and size when a manifest has no hash", () => {
    const base = manifest("a", "", { blob_key: "k1", bytes: 3 });
    expect(diffManifests([base], [{ ...base }]).unchanged).toEqual(["a"]);
    expect(diffManifests([base], [{ ...base, blob_key: "k2" }]).modified).toEqual(["a"]);
    expect(diffManifests([base], [{ ...base, bytes: 4 }]).modified).toEqual(["a"]);
  });

  it("treats an empty side as a whole-tree add or remove", () => {
    expect(diffManifests([], [manifest("a", "s1"), manifest("b", "s2")])).toEqual({
      added: ["a", "b"],
      removed: [],
      modified: [],
      unchanged: [],
    });
    expect(diffManifests([manifest("a", "s1")], [])).toEqual({
      added: [],
      removed: ["a"],
      modified: [],
      unchanged: [],
    });
  });
});

// ---------------------------------------------------------------------------
// materializeManifest
// ---------------------------------------------------------------------------

describe("materializeManifest", () => {
  it("verifies bytes and computes the repository path", async () => {
    const page = manifestFile("index.html", "<html></html>");
    const script = manifestFile("assets/app.js", "const x = 1;");
    const files = await materializeManifest({
      changesetId: "cs-1",
      slug: "q4-briefing",
      manifest: [page, script],
      contentRoot: "content/v2",
      maxBytes: 1024,
      readBytes: readMap({
        [page.blob_key]: "<html></html>",
        [script.blob_key]: "const x = 1;",
      }),
    });
    expect(files.map((file) => file.repoPath)).toEqual([
      "content/v2/q4-briefing/index.html",
      "content/v2/q4-briefing/assets/app.js",
    ]);
    expect(files[0]).toMatchObject({
      path: "index.html",
      sha256: page.sha256,
      bytes: page.bytes,
    });
    expect(files[1]?.sha256).toBe(script.sha256);
  });

  it("rejects traversal and repository-control paths before reading a blob", async () => {
    const readBytes = vi.fn(async () => bytes("x"));
    for (const path of [
      "../escape",
      "nested/../../escape",
      "/absolute",
      "back\\slash",
      ".git/config",
      "nested/.git/HEAD",
      ".gitmodules",
      "double//slash",
      "dot/./file",
      "control\u0001name",
    ]) {
      await expect(
        materializeManifest({
          changesetId: "cs-1",
          slug: "q4-briefing",
          manifest: [{ path, blob_key: "key", sha256: "", bytes: 0 }],
          contentRoot: "briefings",
          maxBytes: 1024,
          readBytes,
        }),
      ).rejects.toThrow(/not a safe repository path/);
    }
    expect(readBytes).not.toHaveBeenCalled();
  });

  it("rejects duplicate and case-folded manifest paths", async () => {
    const page = manifestFile("index.html", "same");
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [page, { ...page }],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: readMap({ [page.blob_key]: "same" }),
      }),
    ).rejects.toThrow(/duplicate path: index.html/);

    const upper = manifestFile("Index.html", "same");
    const lower = manifestFile("index.html", "same");
    await expect(
      materializeManifest({
        changesetId: "cs-2",
        slug: "q4-briefing",
        manifest: [upper, lower],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: readMap({ [upper.blob_key]: "same" }),
      }),
    ).rejects.toThrow(/duplicate path: index.html/);
  });

  it("rejects an unsafe slug, empty manifest and malformed entries", async () => {
    for (const slug of ["..", ".", ".hidden", "a/b", "a\\b", ""]) {
      await expect(
        materializeManifest({
          changesetId: "cs-1",
          slug,
          manifest: [manifestFile("index.html", "x")],
          contentRoot: "briefings",
          maxBytes: 1024,
          readBytes: readMap({ "blobs/index.html": "x" }),
        }),
      ).rejects.toThrow(/safe repository path segment/);
    }

    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: readMap({}),
      }),
    ).rejects.toThrow(/has no files/);

    for (const [manifestValue, message] of [
      ["not json", /not valid JSON/],
      [{}, /not an array/],
      [[null], /invalid file entry/],
      [[{ path: "index.html" }], /missing path or blob_key/],
    ] as const) {
      await expect(
        materializeManifest({
          changesetId: "cs-1",
          slug: "q4-briefing",
          manifest: manifestValue,
          contentRoot: "briefings",
          maxBytes: 1024,
          readBytes: readMap({}),
        }),
      ).rejects.toThrow(message);
    }
  });

  it("rejects blobs that do not match their declared size or hash", async () => {
    const size = manifestFile("index.html", "hello", { bytes: 99 });
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [size],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: readMap({ [size.blob_key]: "hello" }),
      }),
    ).rejects.toThrow(/blob size mismatch/);

    const hash = manifestFile("index.html", "hello", { sha256: "0".repeat(64) });
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [hash],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: readMap({ [hash.blob_key]: "hello" }),
      }),
    ).rejects.toThrow(/blob hash mismatch/);
  });

  it("enforces the byte limit from declarations and from the actual bytes", async () => {
    const declared = manifestFile("index.html", "hello");
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [declared],
        contentRoot: "briefings",
        maxBytes: 4,
        readBytes: readMap({ [declared.blob_key]: "hello" }),
      }),
    ).rejects.toThrow(/exceeds the projection byte limit/);

    const undeclared = manifestFile("index.html", "hello", { bytes: 0, sha256: "" });
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [undeclared],
        contentRoot: "briefings",
        maxBytes: 4,
        readBytes: readMap({ [undeclared.blob_key]: "hello" }),
      }),
    ).rejects.toThrow(/exceeds the projection byte limit/);
  });

  it("rejects a non-byte storage value and redacts a failing read", async () => {
    const file = manifestFile("index.html", "hello");
    await expect(
      materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [file],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: async () => "hello" as unknown as Uint8Array,
      }),
    ).rejects.toThrow(/non-byte value/);

    let failure: Error | null = null;
    try {
      await materializeManifest({
        changesetId: "cs-1",
        slug: "q4-briefing",
        manifest: [file],
        contentRoot: "briefings",
        maxBytes: 1024,
        readBytes: async () => {
          throw new Error("GET https://user:pass@example.test/blob failed");
        },
      });
    } catch (caught) {
      failure = caught as Error;
    }
    expect(failure).toBeInstanceOf(GitProjectionError);
    expect(failure?.message).toContain("storage read failed");
    expect(failure?.message).toContain("[url]");
    expect(failure?.message).not.toContain("user:pass");
  });
});

// ---------------------------------------------------------------------------
// Diff and rollback reads (fake pg, no database)
// ---------------------------------------------------------------------------

describe("loadChangesetDiff", () => {
  it("diffs a changeset against its parent manifest", async () => {
    seedChangeset({
      id: "parent",
      files: [manifest("a", "s1"), manifest("b", "s1")],
      git_status: "committed",
    });
    seedChangeset({
      id: "target",
      parent_id: "parent",
      slug: "q4-briefing",
      files: [manifest("a", "s1"), manifest("b", "s2"), manifest("c", "s3")],
      git_status: "committed",
    });

    await expect(loadChangesetDiff("postgres://worker", "target")).resolves.toEqual({
      changesetId: "target",
      parentId: "parent",
      slug: "q4-briefing",
      diff: { added: ["c"], removed: [], modified: ["b"], unchanged: ["a"] },
    });
  });

  it("treats a root changeset as a whole-tree add", async () => {
    seedChangeset({
      id: "root",
      files: [manifest("b", "s2"), manifest("a", "s1")],
      git_status: "committed",
    });
    await expect(loadChangesetDiff("postgres://worker", "root")).resolves.toEqual({
      changesetId: "root",
      parentId: null,
      slug: "q4-briefing",
      diff: { added: ["a", "b"], removed: [], modified: [], unchanged: [] },
    });
  });

  it("reports a missing changeset or parent", async () => {
    await expect(loadChangesetDiff("postgres://worker", "missing")).rejects.toThrow(
      /changeset not found/,
    );

    seedChangeset({ id: "target", parent_id: "ghost", git_status: "committed" });
    await expect(loadChangesetDiff("postgres://worker", "target")).rejects.toThrow(
      /parent changeset not found/,
    );
  });
});

describe("loadRollbackPlan", () => {
  it("shows an empty diff when the item already points at the target", async () => {
    seedChangeset({
      id: "target",
      files: [manifest("a", "s1")],
      git_status: "committed",
      current_changeset_id: "target",
    });
    await expect(loadRollbackPlan("postgres://worker", "target")).resolves.toEqual({
      targetChangesetId: "target",
      itemId: "item-1",
      slug: "q4-briefing",
      currentChangesetId: "target",
      message: "Rollback to target",
      diff: { added: [], removed: [], modified: [], unchanged: ["a"] },
    });
  });

  it("diffs the current tree against the rollback target", async () => {
    seedChangeset({
      id: "current",
      files: [manifest("a", "s1"), manifest("b", "s1")],
      git_status: "committed",
    });
    seedChangeset({
      id: "target",
      files: [manifest("a", "s2"), manifest("c", "s3")],
      git_status: "committed",
      current_changeset_id: "current",
    });
    await expect(loadRollbackPlan("postgres://worker", "target")).resolves.toEqual({
      targetChangesetId: "target",
      itemId: "item-1",
      slug: "q4-briefing",
      currentChangesetId: "current",
      message: "Rollback to target",
      diff: { added: ["c"], removed: ["b"], modified: ["a"], unchanged: [] },
    });
  });

  it("treats an item with no current changeset as an empty baseline", async () => {
    seedChangeset({
      id: "target",
      files: [manifest("a", "s1")],
      git_status: "committed",
      current_changeset_id: null,
    });
    await expect(loadRollbackPlan("postgres://worker", "target")).resolves.toMatchObject({
      currentChangesetId: null,
      diff: { added: ["a"], removed: [], modified: [], unchanged: [] },
    });
  });

  it("reports a missing target or current changeset", async () => {
    await expect(loadRollbackPlan("postgres://worker", "missing")).rejects.toThrow(
      /changeset not found/,
    );

    seedChangeset({
      id: "target",
      files: [manifest("a", "s1")],
      git_status: "committed",
      current_changeset_id: "ghost",
    });
    await expect(loadRollbackPlan("postgres://worker", "target")).rejects.toThrow(
      /current changeset not found/,
    );
  });
});

// ---------------------------------------------------------------------------
// projectPendingChangesets with a fake target
// ---------------------------------------------------------------------------

function fakeTarget(seedCommit = "fake-sha") {
  const commits: CommitInput[] = [];
  const commit = vi.fn(async (input: CommitInput) => {
    commits.push(input);
    return seedCommit;
  });
  const findCommit = vi.fn(async (): Promise<string | null> => null);
  const target: ProjectionTarget = { kind: "local", findCommit, commit };
  return { target, commit, findCommit, commits };
}

describe("projectPendingChangesets with an injected target", () => {
  function pendingManifest() {
    return [manifestFile("index.html", "<html></html>")];
  }

  it("marks a successful commit committed and writes every trailer", async () => {
    const row = seedChangeset({
      id: "cs-commit",
      slug: "q4-briefing",
      message: "Quarterly update",
      agent_key_id: "agent-7",
      run_id: "run-9",
      model: "claude-sonnet",
      prompt_hash: "prompt-sha",
      files: pendingManifest(),
    });
    const { target, commit, commits } = fakeTarget("fake-sha");
    const readBytes = vi.fn(async () => bytes("<html></html>"));

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      readBytes,
      logger: () => undefined,
    });

    expect(result).toMatchObject({
      provider: "local",
      branch: null,
      dryRun: false,
      attempted: 1,
      committed: 1,
      failed: 0,
      skipped: 0,
    });
    expect(result.results).toEqual([
      {
        id: row.id,
        slug: row.slug,
        status: "committed",
        commit: "fake-sha",
        files: 1,
      },
    ]);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(commits[0]?.files.map((file) => file.repoPath)).toEqual([
      "briefings/q4-briefing/index.html",
    ]);
    expect(commits[0]?.message).toBe(
      [
        "q4-briefing: Quarterly update",
        "",
        "Briefing: q4-briefing",
        "Agent: agent-7",
        "Run: run-9",
        "Model: claude-sonnet",
        "Prompt-SHA: prompt-sha",
        `Changeset: ${row.id}`,
      ].join("\n"),
    );
    expect(row).toMatchObject({ git_status: "committed", git_commit: "fake-sha" });
  });

  it("leaves a failed push failed and redacts the reason", async () => {
    const row = seedChangeset({ files: pendingManifest() });
    const { target, commit, findCommit } = fakeTarget();
    commit.mockRejectedValueOnce(
      new Error("push rejected: https://secret-token@example.test/repo"),
    );
    const logs: ProjectionLogEntry[] = [];

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      readBytes: async () => bytes("<html></html>"),
      logger: (entry) => logs.push(entry),
    });

    expect(findCommit).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ attempted: 1, committed: 0, failed: 1, skipped: 0 });
    expect(result.results[0]).toMatchObject({
      id: row.id,
      slug: row.slug,
      status: "failed",
    });
    expect(result.results[0]?.reason).toContain("push rejected");
    expect(result.results[0]?.reason).toContain("[url]");
    expect(result.results[0]?.reason).not.toContain("secret-token");
    expect(row).toMatchObject({ git_status: "failed", git_commit: null });
    expect(logs.some((entry) => entry.level === "error")).toBe(true);
    expect(logs.map((entry) => entry.message).join(" ")).not.toContain("secret-token");
  });

  it("repairs a commit already accepted by the target without committing again", async () => {
    const row = seedChangeset({ files: pendingManifest() });
    const { target, commit, findCommit } = fakeTarget();
    findCommit.mockResolvedValueOnce("existing-sha");
    const readBytes = vi.fn(async () => bytes("<html></html>"));

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      readBytes,
      logger: () => undefined,
    });

    expect(result.results).toEqual([
      {
        id: row.id,
        slug: row.slug,
        status: "committed",
        commit: "existing-sha",
        reused: true,
      },
    ]);
    expect(commit).not.toHaveBeenCalled();
    expect(readBytes).not.toHaveBeenCalled();
    expect(row).toMatchObject({ git_status: "committed", git_commit: "existing-sha" });
  });

  it("skips a changeset locked by another worker", async () => {
    const row = seedChangeset({ files: pendingManifest() });
    const { target, commit, findCommit } = fakeTarget();
    pgMock.state.lock = false;

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result).toMatchObject({ attempted: 1, committed: 0, failed: 0, skipped: 1 });
    expect(result.results[0]).toMatchObject({
      id: row.id,
      status: "skipped",
      reason: "locked by another projection worker",
    });
    expect(findCommit).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(row.git_status).toBe("pending");
  });

  it("refuses a non-fork branch whose sibling is already committed", async () => {
    seedChangeset({ id: "parent", git_status: "committed", files: [] });
    seedChangeset({
      id: "sibling",
      parent_id: "parent",
      git_status: "committed",
      files: [],
    });
    const row = seedChangeset({
      id: "target",
      parent_id: "parent",
      is_fork: false,
      files: pendingManifest(),
    });
    const { target, commit, findCommit } = fakeTarget();

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result.results[0]).toMatchObject({
      id: row.id,
      status: "failed",
      reason: expect.stringContaining("sibling changeset is already committed"),
    });
    expect(findCommit).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(row.git_status).toBe("failed");
  });

  it("verifies manifests in a dry run without writing status or a commit", async () => {
    const row = seedChangeset({ files: pendingManifest() });
    const { target, commit, findCommit } = fakeTarget();

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: null,
      target,
      dryRun: true,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result).toEqual({
      provider: null,
      branch: null,
      dryRun: true,
      attempted: 1,
      committed: 0,
      failed: 0,
      skipped: 0,
      results: [{ id: row.id, slug: row.slug, status: "verified", files: 1 }],
    });
    expect(findCommit).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(row).toMatchObject({ git_status: "pending", git_commit: null });
    expect(pgMock.state.queries.some((query) => query.text.startsWith("update "))).toBe(false);
  });

  it("requires configuration outside a dry run but reports an unknown changeset", async () => {
    await expect(
      projectPendingChangesets({ databaseUrl: "postgres://worker", config: null }),
    ).rejects.toThrow(/not configured/);
    expect(pgMock.state.connects).toBe(0);

    const { target } = fakeTarget();
    await expect(
      projectPendingChangesets({
        databaseUrl: "postgres://worker",
        config: null,
        target,
        changesetId: "missing",
        logger: () => undefined,
      }),
    ).rejects.toThrow(/changeset not found/);
  });
});

// ---------------------------------------------------------------------------
// GitHub provider through the projection run (fetch seam)
// ---------------------------------------------------------------------------

type FetchCall = {
  method: string;
  url: string;
  body: Record<string, unknown> | undefined;
  authorization: string | undefined;
};

type RouteResult = { status?: number; body?: unknown };

function fakeGithubFetch(handler: (call: FetchCall) => RouteResult | undefined) {
  const calls: FetchCall[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const rawBody = init?.body;
    const body =
      typeof rawBody === "string"
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : undefined;
    const headers = new Headers(init?.headers);
    const call: FetchCall = {
      method,
      url,
      body,
      authorization: headers.get("authorization") ?? undefined,
    };
    calls.push(call);
    const result = handler(call);
    if (!result) throw new Error(`unexpected GitHub request: ${method} ${url}`);
    return new Response(result.body === undefined ? "" : JSON.stringify(result.body), {
      status: result.status ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

function githubRoutes(options: { reuse?: { sha: string; message: string }; failPush?: boolean } = {}) {
  return (call: FetchCall): RouteResult | undefined => {
    if (call.method === "GET" && call.url.endsWith("/commits?sha=main&per_page=100")) {
      return {
        body: options.reuse
          ? [{ sha: options.reuse.sha, commit: { message: options.reuse.message } }]
          : [],
      };
    }
    if (options.reuse) return undefined;
    if (call.method === "GET" && call.url.endsWith("/git/ref/heads/main")) {
      return { body: { object: { sha: "head-sha" } } };
    }
    if (call.method === "GET" && call.url.endsWith("/git/commits/head-sha")) {
      return { body: { tree: { sha: "base-tree" } } };
    }
    if (call.method === "GET" && call.url.endsWith("/git/trees/base-tree?recursive=1")) {
      return { body: { tree: [], truncated: false } };
    }
    if (call.method === "POST" && call.url.endsWith("/git/blobs")) {
      return { body: { sha: "blob-sha" } };
    }
    if (call.method === "POST" && call.url.endsWith("/git/trees")) {
      return { body: { sha: "new-tree" } };
    }
    if (call.method === "POST" && call.url.endsWith("/git/commits")) {
      return { body: { sha: "new-commit" } };
    }
    if (call.method === "PATCH" && call.url.endsWith("/git/refs/heads/main")) {
      return options.failPush
        ? { status: 500, body: { message: "Reference update failed" } }
        : { body: { object: { sha: "new-commit" } } };
    }
    return undefined;
  };
}

describe("projectPendingChangesets with the GitHub fetch seam", () => {
  function githubRow() {
    return seedChangeset({
      id: "cs-github",
      slug: "q4-briefing",
      message: "Quarterly update",
      agent_key_id: "agent-7",
      run_id: "run-9",
      model: "claude-sonnet",
      prompt_hash: "prompt-sha",
      files: [manifestFile("index.html", "<html></html>")],
    });
  }

  it("commits through the Git Data API with the trailer block and updates the branch", async () => {
    const row = githubRow();
    const { calls, fetchImpl } = fakeGithubFetch(githubRoutes());

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: githubConfig(),
      fetchImpl,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result).toMatchObject({ provider: "github", branch: "main", committed: 1 });
    expect(row).toMatchObject({ git_status: "committed", git_commit: "new-commit" });

    const commitCall = calls.find(
      (call) => call.method === "POST" && call.url.endsWith("/git/commits"),
    );
    expect(commitCall).toBeDefined();
    expect(commitCall?.authorization).toBe("Bearer test-token");
    const message = String(commitCall?.body?.message);
    expect(message.split("\n").slice(2)).toEqual([
      "Briefing: q4-briefing",
      "Agent: agent-7",
      "Run: run-9",
      "Model: claude-sonnet",
      "Prompt-SHA: prompt-sha",
      `Changeset: ${row.id}`,
    ]);

    const blobCall = calls.find(
      (call) => call.method === "POST" && call.url.endsWith("/git/blobs"),
    );
    const blob = blobCall?.body as { content: string; encoding: string } | undefined;
    expect(blob?.encoding).toBe("base64");
    expect(Buffer.from(blob?.content ?? "", "base64").toString("utf8")).toBe("<html></html>");

    const treeCall = calls.find(
      (call) => call.method === "POST" && call.url.endsWith("/git/trees"),
    );
    const tree = treeCall?.body as
      | { tree: Array<{ path: string; mode: string; type: string; sha: string | null }>; base_tree?: string }
      | undefined;
    expect(tree?.base_tree).toBe("base-tree");
    expect(tree?.tree).toEqual([
      {
        path: "briefings/q4-briefing/index.html",
        mode: "100644",
        type: "blob",
        sha: "blob-sha",
      },
    ]);

    const commitBody = commitCall?.body as
      | { message: string; tree: string; parents: string[] }
      | undefined;
    expect(commitBody?.tree).toBe("new-tree");
    expect(commitBody?.parents).toEqual(["head-sha"]);

    const patchCall = calls.find((call) => call.method === "PATCH");
    expect(patchCall?.url).toBe("https://api.github.com/repos/acme/docs/git/refs/heads/main");
    expect(patchCall?.body).toEqual({ sha: "new-commit", force: false });
  });

  it("leaves the row failed when the branch update is rejected", async () => {
    const row = githubRow();
    const { calls, fetchImpl } = fakeGithubFetch(githubRoutes({ failPush: true }));

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: githubConfig(),
      fetchImpl,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result).toMatchObject({ provider: "github", committed: 0, failed: 1 });
    expect(result.results[0]?.reason).toContain("Reference update failed");
    expect(row).toMatchObject({ git_status: "failed", git_commit: null });
    expect(
      calls.some((call) => call.method === "POST" && call.url.endsWith("/git/commits")),
    ).toBe(true);
  });

  it("reuses a commit whose message carries the exact Changeset trailer", async () => {
    const row = githubRow();
    const { calls, fetchImpl } = fakeGithubFetch(
      githubRoutes({
        reuse: {
          sha: "remote-sha",
          message: `q4-briefing: earlier run\n\nBriefing: q4-briefing\n\nChangeset: ${row.id}`,
        },
      }),
    );

    const result = await projectPendingChangesets({
      databaseUrl: "postgres://worker",
      config: githubConfig(),
      fetchImpl,
      readBytes: async () => bytes("<html></html>"),
      logger: () => undefined,
    });

    expect(result.results).toEqual([
      {
        id: row.id,
        slug: row.slug,
        status: "committed",
        commit: "remote-sha",
        reused: true,
      },
    ]);
    expect(row).toMatchObject({ git_status: "committed", git_commit: "remote-sha" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: "GET",
      url: "https://api.github.com/repos/acme/docs/commits?sha=main&per_page=100",
    });
  });
});

// ---------------------------------------------------------------------------
// Local provider through the command seam
// ---------------------------------------------------------------------------

function ok(stdout = ""): CommandResult {
  return { stdout, stderr: "", exitCode: 0 };
}

function failed(stderr: string): CommandResult {
  return { stdout: "", stderr, exitCode: 1 };
}

async function makeBareRepo(): Promise<string> {
  const repo = await mkdtemp(join(tmpdir(), "brief-git-repo-"));
  await writeFile(join(repo, "HEAD"), "ref: refs/heads/main\n");
  await mkdir(join(repo, "objects"));
  return repo;
}

describe("local projection target", () => {
  it("finds an idempotent commit by the Changeset trailer", async () => {
    const repo = await makeBareRepo();
    try {
      const config = configFrom({ GIT_PROVIDER: "local", GIT_REPO: repo });
      const invocations: string[][] = [];
      const runner: CommandRunner = async (command, args) => {
        invocations.push([command, ...args]);
        return ok("abc1234\n");
      };

      const target = createProjectionTarget(config, { commandRunner: runner });
      await expect(target.findCommit("cs-1")).resolves.toBe("abc1234");
      expect(invocations[0]?.[0]).toBe("git");
      expect(invocations[0]).toContain("--grep=Changeset: cs-1");
      expect(invocations[0]).toContain("--fixed-strings");
      expect(invocations[0]).toContain("refs/heads/main");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("treats a branch with no commits as no existing commit", async () => {
    const repo = await makeBareRepo();
    try {
      const config = configFrom({ GIT_PROVIDER: "local", GIT_REPO: repo });
      const runner: CommandRunner = async () =>
        failed("fatal: your current branch 'main' does not have any commits yet");

      const target = createProjectionTarget(config, { commandRunner: runner });
      await expect(target.findCommit("cs-1")).resolves.toBeNull();
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("raises a visible error when git rejects the push", async () => {
    const repo = await makeBareRepo();
    try {
      const config = configFrom({ GIT_PROVIDER: "local", GIT_REPO: repo });
      const invocations: string[][] = [];
      const runner: CommandRunner = async (_command, args) => {
        const line = args.join(" ");
        invocations.push([...args]);
        if (line.includes(" rev-parse --is-bare-repository")) return ok("true\n");
        if (line.includes(" rev-parse --verify refs/heads/main")) return ok("");
        if (line.includes(" clone ")) return ok("");
        if (line.includes(" rev-parse --verify refs/remotes/origin/main")) {
          return failed("no remote branch");
        }
        if (line.includes(" checkout ")) return ok("");
        if (line.includes(" add ")) return ok("");
        if (line.includes(" commit ")) return ok("");
        if (line.includes(" push ")) {
          return failed("! [rejected] main -> main (fetch first)");
        }
        if (line.includes(" rev-parse HEAD")) return ok("deadbeef\n");
        throw new Error(`unexpected git invocation: ${line}`);
      };

      const target = createProjectionTarget(config, { commandRunner: runner });
      const file: ProjectedFile = {
        path: "index.html",
        repoPath: "briefings/q4-briefing/index.html",
        data: bytes("<html></html>"),
        sha256: sha256("<html></html>"),
        bytes: bytes("<html></html>").byteLength,
      };

      await expect(
        target.commit({ slug: "q4-briefing", files: [file], message: "cs: message" }),
      ).rejects.toThrow(/git push failed/);
      expect(invocations.some((args) => args.includes("push"))).toBe(true);
      expect(invocations.find((args) => args.includes("push"))).toContain(
        "HEAD:refs/heads/main",
      );
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("marks a changeset failed when the local provider rejects the push", async () => {
    const repo = await makeBareRepo();
    try {
      const row = seedChangeset({ files: [manifestFile("index.html", "<html></html>")] });
      const invocations: string[][] = [];
      const runner: CommandRunner = async (_command, args) => {
        const line = args.join(" ");
        invocations.push([...args]);
        if (line.includes(" log ")) {
          return failed("fatal: your current branch 'main' does not have any commits yet");
        }
        if (line.includes(" rev-parse --is-bare-repository")) return ok("true\n");
        if (line.includes(" rev-parse --verify refs/heads/main")) return ok("");
        if (line.includes(" clone ")) return ok("");
        if (line.includes(" rev-parse --verify refs/remotes/origin/main")) {
          return failed("no remote branch");
        }
        if (line.includes(" checkout ")) return ok("");
        if (line.includes(" add ")) return ok("");
        if (line.includes(" commit ")) return ok("");
        if (line.includes(" push ")) {
          return failed("! [rejected] main -> main (fetch first)");
        }
        throw new Error(`unexpected git invocation: ${line}`);
      };

      const result = await projectPendingChangesets({
        databaseUrl: "postgres://worker",
        config: configFrom({ GIT_PROVIDER: "local", GIT_REPO: repo }),
        commandRunner: runner,
        readBytes: async () => bytes("<html></html>"),
        logger: () => undefined,
      });

      expect(result).toMatchObject({ provider: "local", committed: 0, failed: 1 });
      expect(result.results[0]?.reason).toContain("git push failed");
      expect(row).toMatchObject({ git_status: "failed", git_commit: null });
      expect(invocations.some((args) => args.includes("push"))).toBe(true);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});

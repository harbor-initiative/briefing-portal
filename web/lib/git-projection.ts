/**
 * Changeset → Git projection.
 *
 * Every committed changeset is an immutable manifest of content-addressed
 * blobs. This worker materialises that manifest into a temporary worktree and
 * records it as a Git commit whose trailers name the briefing, agent, run,
 * model, prompt hash and changeset. Git is the durable record, never the live
 * read path: this module runs from a cron route or a VPS timer, never from a
 * reader request.
 *
 * Two providers share one injected shape:
 *
 *   - `local`  — a bare repository on the worker host, driven by the `git` CLI.
 *   - `github` — the GitHub Git Data API, driven through `fetch`.
 *
 * `ProjectionTarget` is the seam: a test or another host can inject a command
 * runner / fetch implementation without touching the DB or the manifest code.
 *
 * Failure semantics:
 *   - a failed projection is written as `git_status='failed'` and retried on
 *     the next run; it is never reported as committed;
 *   - a successful remote commit is idempotent (`Changeset:` trailer lookup),
 *     so a DB write that failed after the push is repaired without a duplicate
 *     commit;
 *   - no secret, DSN or remote URL is ever written to a log or an API result.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { Client } from "pg";
import { storageGetBytes } from "./storage";
import type { ManifestFile } from "./types";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type GitProvider = "local" | "github";

export type EnvSource = Record<string, string | undefined>;

export type ReadBytes = (key: string) => Promise<Uint8Array>;

export type CommandRunOptions = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** Replace the process environment instead of merging into it. */
  replaceEnv?: boolean;
  timeoutMs?: number;
};

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type CommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandRunOptions,
) => Promise<CommandResult>;

export type ProjectedFile = {
  /** Bundle-relative path from the changeset manifest. */
  path: string;
  /** Path inside the target repository, `<contentRoot>/<slug>/<path>`. */
  repoPath: string;
  data: Uint8Array;
  sha256: string;
  bytes: number;
  contentType?: string;
};

export type CommitInput = {
  slug: string;
  files: readonly ProjectedFile[];
  message: string;
};

/**
 * The injected provider seam. `findCommit` is the idempotency check: a commit
 * carrying `Changeset: <id>` means the remote already accepted this changeset.
 */
export type ProjectionTarget = {
  readonly kind: GitProvider;
  findCommit(changesetId: string): Promise<string | null>;
  commit(input: CommitInput): Promise<string>;
};

export type LocalProjectionConfig = {
  repoPath: string;
  createIfMissing: boolean;
};

export type GitHubProjectionConfig = {
  owner: string;
  name: string;
  token: string;
  apiBase: string;
};

export type ProjectionConfig = {
  provider: GitProvider;
  /** Local path or `owner/name`; never logged. */
  repo: string;
  branch: string;
  contentRoot: string;
  authorName: string;
  authorEmail: string;
  maxPerRun: number;
  maxBytes: number;
  local: LocalProjectionConfig | null;
  github: GitHubProjectionConfig | null;
};

export type ProjectionLogEntry = {
  level: "info" | "warn" | "error";
  message: string;
  changesetId?: string;
  slug?: string;
};

export type ProjectionLogger = (entry: ProjectionLogEntry) => void;

export type ProjectionItemStatus = "committed" | "failed" | "skipped" | "verified";

export type ProjectionItemResult = {
  id: string;
  slug: string;
  status: ProjectionItemStatus;
  commit?: string;
  reason?: string;
  files?: number;
  reused?: boolean;
};

export type ProjectionRunResult = {
  provider: GitProvider | null;
  branch: string | null;
  dryRun: boolean;
  attempted: number;
  committed: number;
  failed: number;
  skipped: number;
  results: ProjectionItemResult[];
};

export type ProjectionRunOptions = {
  databaseUrl: string;
  config: ProjectionConfig | null;
  limit?: number;
  /** Project one changeset regardless of its current status. */
  changesetId?: string;
  /** Verify storage manifests without writing a commit or touching the DB. */
  dryRun?: boolean;
  /** Inject a provider (tests or another host) instead of building one. */
  target?: ProjectionTarget;
  readBytes?: ReadBytes;
  commandRunner?: CommandRunner;
  fetchImpl?: typeof fetch;
  logger?: ProjectionLogger;
};

export type ManifestDiff = {
  added: string[];
  removed: string[];
  modified: string[];
  unchanged: string[];
};

export type ChangesetDiff = {
  changesetId: string;
  parentId: string | null;
  slug: string;
  diff: ManifestDiff;
};

export type RollbackPlan = {
  targetChangesetId: string;
  itemId: string;
  slug: string;
  currentChangesetId: string | null;
  message: string;
  diff: ManifestDiff;
};

export type CommitMessageInput = {
  slug: string;
  changesetId: string;
  message: string | null;
  agentKeyId: string | null;
  runId: string | null;
  model: string | null;
  promptHash: string | null;
};

// ---------------------------------------------------------------------------
// Errors and redaction
// ---------------------------------------------------------------------------

export class GitProjectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitProjectionError";
  }
}

/** Replace every secret/URL shape that could otherwise reach a log or response. */
export function sanitizeProjectionMessage(
  message: string,
  secrets: readonly string[] = [],
): string {
  let out = message.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  for (const secret of secrets) {
    const value = secret.trim();
    if (value.length >= 4) out = out.split(value).join("[redacted]");
  }
  out = out.replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, "postgres://[redacted]");
  out = out.replace(/\b(?:https?|ssh|git|git\+ssh|git\+https|file):\/\/[^\s"']+/gi, "[url]");
  out = out.replace(/\bgit@[A-Za-z0-9._-]+:[^\s"']+/g, "[url]");
  out = out.replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{10,}|github_pat_[A-Za-z0-9_]{10,})\b/g, "[redacted]");
  out = out.replace(/Bearer\s+[^\s"']+/gi, "Bearer [redacted]");
  out = out.replace(/\b[A-Za-z0-9._-]+:[^\s@/]+@[A-Za-z0-9.-]+/g, "[redacted]@host");
  return out.slice(0, 2000);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const DEFAULT_MAX_PER_RUN = 5;
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024;
const MIN_MAX_BYTES = 1 * 1024 * 1024;
const MAX_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_CONTENT_ROOT = "briefings";
const DEFAULT_AUTHOR_NAME = "Brief Portal";
const DEFAULT_AUTHOR_EMAIL = "brief-portal@noreply.harborgovcon.com";

/**
 * Return null when projection is not configured at all. A half-configured
 * install (provider without repo, GitHub without token) throws instead of
 * silently doing nothing.
 */
export function readProjectionConfig(source: EnvSource = process.env): ProjectionConfig | null {
  const providerValue = source.GIT_PROVIDER?.trim().toLowerCase();
  const repoValue = source.GIT_REPO?.trim();
  if (!providerValue && !repoValue) return null;
  if (!providerValue) {
    throw new GitProjectionError("GIT_PROVIDER is required when GIT_REPO is set");
  }
  if (providerValue !== "local" && providerValue !== "github") {
    throw new GitProjectionError("GIT_PROVIDER must be 'local' or 'github'");
  }
  if (!repoValue) throw new GitProjectionError("GIT_REPO is required for git projection");

  const branch = assertBranchName(source.GIT_BRANCH?.trim() || "main");
  const contentRoot = safeRelativePath(
    source.GIT_CONTENT_ROOT?.trim() || DEFAULT_CONTENT_ROOT,
    "GIT_CONTENT_ROOT",
  );
  const authorName =
    oneLine(source.GIT_AUTHOR_NAME?.trim() || DEFAULT_AUTHOR_NAME).slice(0, 100) ||
    DEFAULT_AUTHOR_NAME;
  const authorEmail = source.GIT_AUTHOR_EMAIL?.trim() || DEFAULT_AUTHOR_EMAIL;
  if (!/^[^@\s<>]+@[^@\s<>]+$/.test(authorEmail)) {
    throw new GitProjectionError("GIT_AUTHOR_EMAIL must be a valid email address");
  }

  const maxPerRun = intEnv(source.GIT_MAX_PER_RUN, DEFAULT_MAX_PER_RUN, 1, 50);
  const maxBytes = intEnv(source.GIT_MAX_BYTES, DEFAULT_MAX_BYTES, MIN_MAX_BYTES, MAX_MAX_BYTES);

  if (providerValue === "local") {
    const repoPath = localRepoPath(repoValue);
    return {
      provider: "local",
      repo: repoPath,
      branch,
      contentRoot,
      authorName,
      authorEmail,
      maxPerRun,
      maxBytes,
      local: {
        repoPath,
        createIfMissing: !["0", "false", "no", "off"].includes(
          (source.GIT_CREATE_REPO ?? "").trim().toLowerCase(),
        ),
      },
      github: null,
    };
  }

  const github = parseGitHubRepo(repoValue, source.GITHUB_API_URL, source.GITHUB_TOKEN);
  return {
    provider: "github",
    repo: `${github.owner}/${github.name}`,
    branch,
    contentRoot,
    authorName,
    authorEmail,
    maxPerRun,
    maxBytes,
    local: null,
    github,
  };
}

/**
 * A worker DSN, not the app role: the projection worker updates rows outside a
 * user/agent session. `GIT_DATABASE_URL` wins so a deployment can scope a
 * dedicated role; `INGEST_DATABASE_URL` is the existing worker contract.
 */
export function projectionDatabaseUrl(source: EnvSource = process.env): string | null {
  const value = source.GIT_DATABASE_URL?.trim() || source.INGEST_DATABASE_URL?.trim();
  return value || null;
}

function localRepoPath(value: string): string {
  let repo = value.trim();
  if (repo.startsWith("file://")) {
    try {
      const fileUrl = new URL(repo);
      if (fileUrl.hostname && fileUrl.hostname !== "localhost") {
        throw new GitProjectionError("GIT_REPO file URL must not name a remote host");
      }
      repo = decodeURIComponent(fileUrl.pathname);
      if (!repo) throw new GitProjectionError("GIT_REPO file URL has no path");
    } catch (error) {
      if (error instanceof GitProjectionError) throw error;
      throw new GitProjectionError("GIT_REPO is not a valid file URL");
    }
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(repo) || repo.startsWith("git@")) {
    throw new GitProjectionError("GIT_PROVIDER=local requires a filesystem path in GIT_REPO");
  }
  if (repo === "~") repo = homedir();
  else if (repo.startsWith("~/")) repo = join(homedir(), repo.slice(2));
  const resolved = resolve(repo);
  if (resolved === sep) {
    throw new GitProjectionError("GIT_REPO must not be the filesystem root");
  }
  return resolved;
}

function parseGitHubRepo(
  value: string,
  apiUrl: string | undefined,
  token: string | undefined,
): GitHubProjectionConfig {
  const repo = value.trim();
  if (/^https?:\/\/[^/]*@/i.test(repo) || /^[a-z]+:\/\/[^/]*:[^/]*@/i.test(repo)) {
    throw new GitProjectionError("GIT_REPO must not embed credentials; use GITHUB_TOKEN");
  }
  const withoutSuffix = repo.replace(/\.git$/i, "");

  let host = "";
  let owner = "";
  let name = "";

  const scp = /^(?:git@|ssh:\/\/git@)([^/:]+)[/:]([^/]+)\/([^/]+)$/.exec(withoutSuffix);
  const url = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(withoutSuffix);
  if (scp) {
    [, host, owner, name] = scp;
  } else if (url) {
    [, host, owner, name] = url;
  } else {
    const slug = /^([^/\s]+)\/([^/\s]+)$/.exec(withoutSuffix);
    if (!slug) {
      throw new GitProjectionError(
        "GIT_REPO must be owner/name or a GitHub repository URL for GIT_PROVIDER=github",
      );
    }
    [, owner, name] = slug;
  }

  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(name)) {
    throw new GitProjectionError("GIT_REPO has an invalid GitHub owner or repository name");
  }
  const trimmedToken = token?.trim();
  if (!trimmedToken) {
    throw new GitProjectionError("GITHUB_TOKEN is required for GIT_PROVIDER=github");
  }

  const configuredApi = apiUrl?.trim();
  const apiBase = (
    configuredApi ||
    (host && host.toLowerCase() !== "github.com" ? `https://${host}/api/v3` : "https://api.github.com")
  ).replace(/\/+$/, "");
  let parsedApi: URL;
  try {
    parsedApi = new URL(apiBase);
  } catch {
    throw new GitProjectionError("GITHUB_API_URL must be an absolute URL");
  }
  if (parsedApi.protocol !== "https:" && parsedApi.protocol !== "http:") {
    throw new GitProjectionError("GITHUB_API_URL must use http or https");
  }

  return { owner, name, token: trimmedToken, apiBase };
}

function intEnv(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (!value?.trim()) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

// ---------------------------------------------------------------------------
// Path and commit-message helpers
// ---------------------------------------------------------------------------

function safeRelativePath(value: string, label: string): string {
  const text = value;
  if (
    !text ||
    text.length > 500 ||
    text.startsWith("/") ||
    text.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(text)
  ) {
    throw new GitProjectionError(`${label} is not a safe repository path`);
  }
  const parts = text.split("/");
  if (
    parts.some((part) => {
      const lowered = part.toLowerCase();
      return (
        !part ||
        part === "." ||
        part === ".." ||
        lowered === ".git" ||
        lowered === ".gitattributes" ||
        lowered === ".gitmodules"
      );
    })
  ) {
    throw new GitProjectionError(`${label} is not a safe repository path`);
  }
  return parts.join("/");
}

function safeSlug(value: string): string {
  const slug = value;
  if (
    !slug ||
    slug.length > 200 ||
    slug === "." ||
    slug === ".." ||
    slug.startsWith(".") ||
    slug.includes("/") ||
    slug.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(slug)
  ) {
    throw new GitProjectionError("item slug is not a safe repository path segment");
  }
  return slug;
}

function assertBranchName(value: string): string {
  if (
    !value ||
    value.length > 200 ||
    value === "HEAD" ||
    !/^[A-Za-z0-9._/-]+$/.test(value) ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.startsWith(".") ||
    value.split("/").some((part) => part.startsWith(".")) ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{")
  ) {
    throw new GitProjectionError("GIT_BRANCH is not a valid branch name");
  }
  return value;
}

function oneLine(value: string): string {
  return value
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function trailerValue(value: string | null): string {
  return oneLine(value ?? "").slice(0, 200) || "none";
}

/** The exact trailer shape from the architecture: one token per line. */
export function buildCommitMessage(input: CommitMessageInput): string {
  const slug = oneLine(input.slug).slice(0, 200) || "briefing";
  const changesetId = oneLine(input.changesetId).slice(0, 64);
  const subject =
    oneLine(input.message ?? "").slice(0, 120) ||
    `changeset ${changesetId.slice(0, 8)}`;
  return [
    `${slug}: ${subject}`,
    "",
    `Briefing: ${trailerValue(slug)}`,
    `Agent: ${trailerValue(input.agentKeyId)}`,
    `Run: ${trailerValue(input.runId)}`,
    `Model: ${trailerValue(input.model)}`,
    `Prompt-SHA: ${trailerValue(input.promptHash)}`,
    `Changeset: ${changesetId}`,
  ].join("\n");
}

function hasChangesetTrailer(message: string, changesetId: string): boolean {
  return message
    .split(/\r?\n/)
    .some((line) => line.trim() === `Changeset: ${changesetId}`);
}

// ---------------------------------------------------------------------------
// Manifest diff / rollback helpers
// ---------------------------------------------------------------------------

/**
 * Compare two immutable manifests. Used by the Workbench diff and the CLI
 * rollback preview; projection itself always writes the full manifest.
 */
export function diffManifests(
  previous: readonly ManifestFile[],
  next: readonly ManifestFile[],
): ManifestDiff {
  const before = new Map(previous.map((file) => [file.path, file]));
  const after = new Map(next.map((file) => [file.path, file]));
  const added: string[] = [];
  const removed: string[] = [];
  const modified: string[] = [];
  const unchanged: string[] = [];

  for (const [path, file] of after) {
    const old = before.get(path);
    if (!old) {
      added.push(path);
      continue;
    }
    const same =
      old.sha256 && file.sha256
        ? old.sha256 === file.sha256
        : old.blob_key === file.blob_key && old.bytes === file.bytes;
    (same ? unchanged : modified).push(path);
  }
  for (const path of before.keys()) {
    if (!after.has(path)) removed.push(path);
  }

  added.sort();
  removed.sort();
  modified.sort();
  unchanged.sort();
  return { added, removed, modified, unchanged };
}

// ---------------------------------------------------------------------------
// Materialisation
// ---------------------------------------------------------------------------

function parseManifest(value: unknown): ManifestFile[] {
  let entries: unknown = value;
  if (typeof value === "string") {
    try {
      entries = JSON.parse(value) as unknown;
    } catch {
      throw new GitProjectionError("changeset manifest is not valid JSON");
    }
  }
  if (!Array.isArray(entries)) {
    throw new GitProjectionError("changeset manifest is not an array");
  }

  const files: ManifestFile[] = [];
  for (const entry of entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new GitProjectionError("changeset manifest contains an invalid file entry");
    }
    const record = entry as Record<string, unknown>;
    const path = typeof record.path === "string" ? record.path : "";
    const blobKey = typeof record.blob_key === "string" ? record.blob_key : "";
    if (!path || !blobKey) {
      throw new GitProjectionError("changeset manifest file is missing path or blob_key");
    }
    const bytes =
      typeof record.bytes === "number" && Number.isFinite(record.bytes) ? record.bytes : 0;
    files.push({
      path,
      blob_key: blobKey,
      sha256: typeof record.sha256 === "string" ? record.sha256 : "",
      bytes,
      contentType: typeof record.contentType === "string" ? record.contentType : undefined,
      change: typeof record.change === "string" ? record.change : undefined,
    });
  }
  return files;
}

/**
 * Read every manifest blob into memory, verify its hash and size, and compute
 * the repository path. A mismatch fails the changeset visibly; Git must never
 * record bytes that differ from the changeset's content address.
 */
export async function materializeManifest(input: {
  changesetId: string;
  slug: string;
  manifest: unknown;
  contentRoot: string;
  maxBytes: number;
  readBytes?: ReadBytes;
}): Promise<ProjectedFile[]> {
  const files = parseManifest(input.manifest);
  if (files.length === 0) {
    throw new GitProjectionError(`changeset ${input.changesetId} has no files`);
  }
  const slug = safeSlug(input.slug);
  const contentRoot = safeRelativePath(input.contentRoot, "GIT_CONTENT_ROOT");
  const readBytes = input.readBytes ?? storageGetBytes;
  const seen = new Set<string>();
  const seenFolded = new Set<string>();
  const projected: ProjectedFile[] = [];
  let total = 0;

  for (const file of files) {
    const path = safeRelativePath(file.path, "manifest path");
    const folded = path.toLowerCase();
    if (seen.has(path) || seenFolded.has(folded)) {
      throw new GitProjectionError(`changeset ${input.changesetId} has a duplicate path: ${path}`);
    }
    seen.add(path);
    seenFolded.add(folded);
    if (file.bytes > 0 && total + file.bytes > input.maxBytes) {
      throw new GitProjectionError(
        `changeset ${input.changesetId} exceeds the projection byte limit`,
      );
    }

    let data: Uint8Array | null = null;
    try {
      data = await readBytes(file.blob_key);
    } catch (error) {
      throw new GitProjectionError(
        `storage read failed for ${path}: ${sanitizeProjectionMessage(errorMessage(error))}`,
      );
    }
    if (!(data instanceof Uint8Array)) {
      throw new GitProjectionError(`storage returned a non-byte value for ${path}`);
    }

    total += data.byteLength;
    if (total > input.maxBytes) {
      throw new GitProjectionError(
        `changeset ${input.changesetId} exceeds the projection byte limit`,
      );
    }
    if (file.bytes > 0 && file.bytes !== data.byteLength) {
      throw new GitProjectionError(`blob size mismatch for ${path}`);
    }
    const digest = createHash("sha256").update(data).digest("hex");
    if (/^[a-f0-9]{64}$/i.test(file.sha256) && digest !== file.sha256.toLowerCase()) {
      throw new GitProjectionError(`blob hash mismatch for ${path}`);
    }

    projected.push({
      path,
      repoPath: `${contentRoot}/${slug}/${path}`,
      data,
      sha256: digest,
      bytes: data.byteLength,
      contentType: file.contentType,
    });
  }

  return projected;
}

// ---------------------------------------------------------------------------
// Command runner and local bare repository target
// ---------------------------------------------------------------------------

/** Child-process runner with a bounded buffer and no interactive prompts. */
export const execFileRunner: CommandRunner = (command, args, options = {}) => {
  const env = (options.replaceEnv
    ? { ...options.env }
    : { ...process.env, ...options.env }) as NodeJS.ProcessEnv;
  // Never let an enclosing Git environment redirect a projection command.
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  ]) {
    delete env[key];
  }
  return new Promise<CommandResult>((resolveResult) => {
    execFile(
      command,
      [...args],
      {
        cwd: options.cwd,
        env,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const failure = error as
          | { code?: unknown; killed?: boolean; message?: string }
          | null;
        const rawCode = failure?.code;
        const exitCode = failure
          ? failure.killed
            ? 124
            : typeof rawCode === "number"
              ? rawCode
              : 1
          : 0;
        resolveResult({
          stdout: typeof stdout === "string" ? stdout : "",
          stderr:
            typeof stderr === "string" && stderr
              ? stderr
              : failure?.message ?? "",
          exitCode,
        });
      },
    );
  });
};

class LocalBareRepoTarget implements ProjectionTarget {
  readonly kind = "local" as const;

  constructor(
    private readonly local: LocalProjectionConfig,
    private readonly config: ProjectionConfig,
    private readonly runner: CommandRunner,
  ) {}

  async findCommit(changesetId: string): Promise<string | null> {
    const info = await stat(this.local.repoPath).catch(() => null);
    if (!info) return null;
    if (!info.isDirectory()) {
      throw new GitProjectionError("GIT_REPO must be a directory for GIT_PROVIDER=local");
    }
    const headFile = await stat(join(this.local.repoPath, "HEAD")).catch(() => null);
    const objects = await stat(join(this.local.repoPath, "objects")).catch(() => null);
    if (!headFile || !objects) return null;

    const result = await this.git([
      "--git-dir",
      this.local.repoPath,
      "log",
      `refs/heads/${this.config.branch}`,
      "--format=%H",
      "--fixed-strings",
      `--grep=Changeset: ${changesetId}`,
      "-n",
      "1",
    ]);
    if (result.exitCode !== 0) {
      if (
        /does not have any commits|bad (?:default )?revision|unknown revision|your current branch/i.test(
          result.stderr,
        )
      ) {
        return null;
      }
      throw new GitProjectionError(`git log failed: ${this.detail(result)}`);
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find(Boolean) ?? null;
  }

  async commit(input: CommitInput): Promise<string> {
    if (input.files.length === 0) {
      throw new GitProjectionError("changeset has no files");
    }
    await this.ensureRepo();
    const worktree = await mkdtemp(join(tmpdir(), "brief-git-"));
    try {
      const clone = await this.git([
        "clone",
        "--quiet",
        "--shared",
        this.local.repoPath,
        worktree,
      ]);
      if (clone.exitCode !== 0) {
        throw new GitProjectionError(`git clone failed: ${this.detail(clone)}`);
      }

      const remoteRef = `refs/remotes/origin/${this.config.branch}`;
      const verify = await this.git(["rev-parse", "--verify", remoteRef], worktree);
      if (verify.exitCode === 0 && verify.stdout.trim()) {
        await this.mustGit(
          ["checkout", "--quiet", "-B", this.config.branch, remoteRef],
          worktree,
        );
      } else {
        await this.mustGit(["checkout", "--quiet", "-B", this.config.branch], worktree);
      }

      await this.writeTree(worktree, input.slug, input.files);
      const itemPath = `${this.config.contentRoot}/${safeSlug(input.slug)}`;
      await this.mustGit(["add", "--all", "--force", "--", `./${itemPath}`], worktree);
      await this.mustGit(
        [
          "commit",
          "--no-verify",
          "--allow-empty",
          "--no-gpg-sign",
          "-m",
          input.message,
        ],
        worktree,
      );
      await this.mustGit(
        [
          "push",
          "--quiet",
          "--no-verify",
          "origin",
          `HEAD:refs/heads/${this.config.branch}`,
        ],
        worktree,
      );
      const head = await this.mustGit(["rev-parse", "HEAD"], worktree);
      const sha = head.trim();
      if (!/^[a-f0-9]{7,64}$/i.test(sha)) {
        throw new GitProjectionError("git did not return a commit hash");
      }
      return sha;
    } finally {
      await rm(worktree, { recursive: true, force: true }).catch(() => {
        // The commit result (or the original error) is the useful signal.
      });
    }
  }

  private async ensureRepo(): Promise<void> {
    const info = await stat(this.local.repoPath).catch(() => null);
    if (info && !info.isDirectory()) {
      throw new GitProjectionError("GIT_REPO must be a directory for GIT_PROVIDER=local");
    }

    const existingEntries = info ? await readdir(this.local.repoPath) : [];
    const needsInit = !info || existingEntries.length === 0;
    if (needsInit) {
      if (!this.local.createIfMissing) {
        throw new GitProjectionError(
          "local GIT_REPO does not exist and GIT_CREATE_REPO is disabled",
        );
      }
      await mkdir(dirname(this.local.repoPath), { recursive: true });
      const init = await this.git(["init", "--bare", this.local.repoPath]);
      if (init.exitCode !== 0) {
        throw new GitProjectionError(`git init failed: ${this.detail(init)}`);
      }
      const headRef = await this.git([
        "--git-dir",
        this.local.repoPath,
        "symbolic-ref",
        "HEAD",
        `refs/heads/${this.config.branch}`,
      ]);
      if (headRef.exitCode !== 0) {
        throw new GitProjectionError(`git symbolic-ref failed: ${this.detail(headRef)}`);
      }
    }

    const bare = await this.git([
      "--git-dir",
      this.local.repoPath,
      "rev-parse",
      "--is-bare-repository",
    ]);
    if (bare.exitCode !== 0 || bare.stdout.trim() !== "true") {
      throw new GitProjectionError(
        "GIT_REPO must be a bare Git repository for GIT_PROVIDER=local",
      );
    }

    const branchRef = await this.git([
      "--git-dir",
      this.local.repoPath,
      "rev-parse",
      "--verify",
      `refs/heads/${this.config.branch}`,
    ]);
    if (branchRef.exitCode !== 0) {
      const anyBranch = await this.git([
        "--git-dir",
        this.local.repoPath,
        "for-each-ref",
        "--count=1",
        "refs/heads",
      ]);
      if (anyBranch.exitCode === 0 && anyBranch.stdout.trim()) {
        throw new GitProjectionError(
          `GIT_BRANCH ${this.config.branch} does not exist in the local repository`,
        );
      }
    }
  }

  private async writeTree(
    worktree: string,
    slugValue: string,
    files: readonly ProjectedFile[],
  ): Promise<void> {
    const root = resolve(worktree);
    const slug = safeSlug(slugValue);
    const itemRoot = resolve(root, this.config.contentRoot, slug);
    if (!itemRoot.startsWith(`${root}${sep}`)) {
      throw new GitProjectionError("item path escapes the worktree");
    }
    await rm(itemRoot, { recursive: true, force: true });

    const prefix = `${this.config.contentRoot}/${slug}/`;
    for (const file of files) {
      const repoPath = safeRelativePath(file.repoPath, "projected file path");
      if (repoPath !== file.repoPath || !repoPath.startsWith(prefix)) {
        throw new GitProjectionError("manifest path is outside the item");
      }
      const target = resolve(root, repoPath);
      if (!target.startsWith(`${root}${sep}`)) {
        throw new GitProjectionError("manifest path escapes the worktree");
      }
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, file.data);
    }
  }

  private git(args: readonly string[], cwd?: string): Promise<CommandResult> {
    return this.runner(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.autocrlf=false",
        "-c",
        "core.safecrlf=false",
        "-c",
        `user.name=${this.config.authorName}`,
        "-c",
        `user.email=${this.config.authorEmail}`,
        "-c",
        "advice.detachedHead=false",
        ...args,
      ],
      {
        cwd,
        // Git never needs the portal's secrets. A replace-env keeps the
        // worker DSN/token out of every child process.
        replaceEnv: true,
        env: {
          PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
          HOME: process.env.HOME || tmpdir(),
          GIT_TERMINAL_PROMPT: "0",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
        timeoutMs: 180_000,
      },
    );
  }

  private async mustGit(args: readonly string[], cwd?: string): Promise<string> {
    const result = await this.git(args, cwd);
    if (result.exitCode !== 0) {
      throw new GitProjectionError(`git ${args[0] ?? "command"} failed: ${this.detail(result)}`);
    }
    return result.stdout;
  }

  private detail(result: CommandResult): string {
    return sanitizeProjectionMessage(
      result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`,
    );
  }
}

// ---------------------------------------------------------------------------
// GitHub target (Git Data API)
// ---------------------------------------------------------------------------

type GitHubTreeEntry = {
  path: string;
  mode: "100644";
  type: "blob";
  sha: string | null;
};

class GitHubApiError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

class GitHubTarget implements ProjectionTarget {
  readonly kind = "github" as const;
  private readonly ownerPath: string;
  private readonly branchPath: string;

  constructor(
    private readonly github: GitHubProjectionConfig,
    private readonly config: ProjectionConfig,
    private readonly fetchImpl: typeof fetch,
  ) {
    this.ownerPath = `${encodeURIComponent(github.owner)}/${encodeURIComponent(github.name)}`;
    this.branchPath = config.branch.split("/").map(encodeURIComponent).join("/");
  }

  async findCommit(changesetId: string): Promise<string | null> {
    try {
      const commits = await this.request<
        Array<{ sha?: unknown; commit?: { message?: unknown } }>
      >(
        "GET",
        `/repos/${this.ownerPath}/commits?sha=${encodeURIComponent(
          this.config.branch,
        )}&per_page=100`,
      );
      if (!Array.isArray(commits)) return null;
      for (const item of commits) {
        const message = item.commit?.message;
        if (
          typeof item.sha === "string" &&
          typeof message === "string" &&
          hasChangesetTrailer(message, changesetId)
        ) {
          return item.sha;
        }
      }
      return null;
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 409)) {
        return null;
      }
      throw error;
    }
  }

  async commit(input: CommitInput): Promise<string> {
    if (input.files.length === 0) {
      throw new GitProjectionError("changeset has no files");
    }
    const head = await this.readHeadOrThrow();
    let baseTree: string | null = null;
    const existing = new Set<string>();
    const prefix = `${this.config.contentRoot}/${safeSlug(input.slug)}/`;

    if (head) {
      const commit = await this.request<{ tree?: { sha?: unknown } }>(
        "GET",
        `/repos/${this.ownerPath}/git/commits/${head}`,
      );
      const treeSha = commit.tree?.sha;
      if (typeof treeSha !== "string") {
        throw new GitProjectionError("GitHub commit has no tree");
      }
      baseTree = treeSha;

      const tree = await this.request<{
        tree?: Array<{ path?: unknown; type?: unknown }>;
        truncated?: unknown;
      }>("GET", `/repos/${this.ownerPath}/git/trees/${treeSha}?recursive=1`);
      if (tree.truncated === true) {
        throw new GitProjectionError(
          "GitHub tree is truncated; refusing to compute file removals",
        );
      }
      for (const entry of tree.tree ?? []) {
        if (
          entry.type === "blob" &&
          typeof entry.path === "string" &&
          entry.path.startsWith(prefix)
        ) {
          existing.add(entry.path);
        }
      }
    }

    const blobShas = new Map<string, string>();
    const entries: GitHubTreeEntry[] = [];
    for (const file of input.files) {
      const repoPath = safeRelativePath(file.repoPath, "projected file path");
      if (repoPath !== file.repoPath || !repoPath.startsWith(prefix)) {
        throw new GitProjectionError("manifest path is outside the item");
      }
      let blobSha = blobShas.get(file.sha256);
      if (!blobSha) {
        const blob = await this.request<{ sha?: unknown }>(
          "POST",
          `/repos/${this.ownerPath}/git/blobs`,
          {
            content: Buffer.from(
              file.data.buffer,
              file.data.byteOffset,
              file.data.byteLength,
            ).toString("base64"),
            encoding: "base64",
          },
        );
        const created = blob.sha;
        if (typeof created !== "string") {
          throw new GitProjectionError("GitHub did not return a blob hash");
        }
        blobSha = created;
        blobShas.set(file.sha256, blobSha);
      }
      entries.push({
        path: repoPath,
        mode: "100644",
        type: "blob",
        sha: blobSha,
      });
    }

    const nextPaths = new Set(entries.map((entry) => entry.path));
    for (const path of existing) {
      if (!nextPaths.has(path)) {
        entries.push({ path, mode: "100644", type: "blob", sha: null });
      }
    }

    const treeBody: { tree: GitHubTreeEntry[]; base_tree?: string } = { tree: entries };
    if (baseTree) treeBody.base_tree = baseTree;
    const newTree = await this.request<{ sha?: unknown }>(
      "POST",
      `/repos/${this.ownerPath}/git/trees`,
      treeBody,
    );
    const newTreeSha = newTree.sha;
    if (typeof newTreeSha !== "string") {
      throw new GitProjectionError("GitHub did not return a tree hash");
    }

    const commit = await this.request<{ sha?: unknown }>(
      "POST",
      `/repos/${this.ownerPath}/git/commits`,
      {
        message: input.message,
        tree: newTreeSha,
        parents: head ? [head] : [],
      },
    );
    const commitSha = commit.sha;
    if (typeof commitSha !== "string") {
      throw new GitProjectionError("GitHub did not return a commit hash");
    }

    if (head) {
      await this.request(
        "PATCH",
        `/repos/${this.ownerPath}/git/refs/heads/${this.branchPath}`,
        { sha: commitSha, force: false },
      );
    } else {
      await this.request("POST", `/repos/${this.ownerPath}/git/refs`, {
        ref: `refs/heads/${this.config.branch}`,
        sha: commitSha,
      });
    }
    return commitSha;
  }

  /**
   * A missing ref means either an empty repository or a misconfigured branch.
   * Distinguish them so projection never creates an orphan root commit on a
   * repository that already has history.
   */
  private async readHeadOrThrow(): Promise<string | null> {
    try {
      const ref = await this.request<{ object?: { sha?: unknown } }>(
        "GET",
        `/repos/${this.ownerPath}/git/ref/heads/${this.branchPath}`,
      );
      const sha = ref.object?.sha;
      if (typeof sha === "string") return sha;
    } catch (error) {
      if (!(error instanceof GitHubApiError) || (error.status !== 404 && error.status !== 409)) {
        throw error;
      }
    }

    try {
      const commits = await this.request<unknown[]>(
        "GET",
        `/repos/${this.ownerPath}/commits?per_page=1`,
      );
      if (Array.isArray(commits) && commits.length > 0) {
        throw new GitProjectionError(
          `GIT_BRANCH ${this.config.branch} does not exist in the GitHub repository`,
        );
      }
    } catch (error) {
      if (error instanceof GitHubApiError && (error.status === 404 || error.status === 409)) {
        return null;
      }
      throw error;
    }
    return null;
  }

  private async request<T>(
    method: string,
    route: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.github.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "brief-portal-git-projection",
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";

    const response = await this.fetchImpl(`${this.github.apiBase}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await response.text();

    if (!response.ok) {
      let detail = text;
      try {
        const parsed = JSON.parse(text) as { message?: unknown };
        if (typeof parsed.message === "string") detail = parsed.message;
      } catch {
        // The raw body is the best available detail.
      }
      throw new GitHubApiError(
        response.status,
        sanitizeProjectionMessage(detail || `HTTP ${response.status}`),
      );
    }
    if (!text) return undefined as T;
    return JSON.parse(text) as T;
  }
}

export function createProjectionTarget(
  config: ProjectionConfig,
  deps: { commandRunner?: CommandRunner; fetchImpl?: typeof fetch } = {},
): ProjectionTarget {
  if (config.provider === "local") {
    if (!config.local) throw new GitProjectionError("local projection config is missing");
    return new LocalBareRepoTarget(
      config.local,
      config,
      deps.commandRunner ?? execFileRunner,
    );
  }
  if (!config.github) throw new GitProjectionError("GitHub projection config is missing");
  return new GitHubTarget(config.github, config, deps.fetchImpl ?? fetch);
}

// ---------------------------------------------------------------------------
// Database reads/writes
// ---------------------------------------------------------------------------

type ChangesetRow = {
  id: string;
  slug: string;
  parent_id: string | null;
  agent_key_id: string | null;
  run_id: string | null;
  model: string | null;
  prompt_hash: string | null;
  message: string | null;
  files: unknown;
  is_fork: boolean;
};

type ChangesetDetailRow = {
  id: string;
  item_id: string;
  slug: string;
  parent_id: string | null;
  files: unknown;
  current_changeset_id: string | null;
};

const CHANGESET_COLUMNS = `
  c.id, i.slug, c.parent_id, c.agent_key_id,
  c.run_id, c.model, c.prompt_hash, c.message, c.files, c.is_fork
`;

async function withClient<T>(
  databaseUrl: string,
  work: (client: Client) => Promise<T>,
): Promise<T> {
  const client = new Client({
    connectionString: databaseUrl,
    application_name: "brief-portal-git-projection",
    connectionTimeoutMillis: 10_000,
    statement_timeout: 20_000,
  });
  // A dropped connection must reject the next query, not crash the process
  // with an unhandled 'error' event.
  client.on("error", () => {
    // The next query or connection use reports the failure.
  });
  try {
    await client.connect();
    return await work(client);
  } catch (error) {
    if (error instanceof GitProjectionError) throw error;
    throw new GitProjectionError(
      sanitizeProjectionMessage(errorMessage(error), [databaseUrl]),
    );
  } finally {
    await client.end().catch(() => {
      // The original result or error is the useful one.
    });
  }
}

async function loadRows(
  client: Client,
  limit: number,
  changesetId: string | undefined,
): Promise<ChangesetRow[]> {
  if (changesetId) {
    const result = await client.query(
      `select ${CHANGESET_COLUMNS}
         from public.changesets c
         join public.items i on i.id = c.item_id
        where c.id = $1::uuid`,
      [changesetId],
    );
    return result.rows as ChangesetRow[];
  }
  const result = await client.query(
    `select ${CHANGESET_COLUMNS}
       from public.changesets c
       join public.items i on i.id = c.item_id
      where c.git_status in ('pending', 'failed')
      order by case when c.git_status = 'pending' then 0 else 1 end,
               c.created_at asc, c.id asc
      limit $1`,
    [limit],
  );
  return result.rows as ChangesetRow[];
}

async function markCommitted(client: Client, id: string, commit: string): Promise<void> {
  const result = await client.query(
    `update public.changesets
        set git_commit = $2, git_status = 'committed'
      where id = $1::uuid`,
    [id, commit],
  );
  if ((result.rowCount ?? 0) === 0) {
    throw new GitProjectionError("changeset disappeared before its status update");
  }
}

async function markFailed(client: Client, id: string): Promise<void> {
  await client.query(
    `update public.changesets
        set git_status = 'failed'
      where id = $1::uuid and git_status <> 'committed'`,
    [id],
  );
}

async function hasCommittedSibling(
  client: Client,
  row: ChangesetRow,
): Promise<boolean> {
  if (!row.parent_id) return false;
  const result = await client.query(
    `select 1
       from public.changesets
      where parent_id = $1::uuid
        and id <> $2::uuid
        and git_status = 'committed'
        and not is_fork
      limit 1`,
    [row.parent_id, row.id],
  );
  return (result.rowCount ?? 0) > 0;
}

async function tryLock(client: Client, id: string): Promise<boolean> {
  const result = await client.query(
    "select pg_try_advisory_lock(hashtext('brief-git:' || $1::text)::bigint) as locked",
    [id],
  );
  const row = result.rows[0] as { locked?: unknown } | undefined;
  return row?.locked === true;
}

async function unlock(client: Client, id: string): Promise<void> {
  await client.query(
    "select pg_advisory_unlock(hashtext('brief-git:' || $1::text)::bigint)",
    [id],
  );
}

function defaultLogger(entry: ProjectionLogEntry): void {
  const scope = entry.changesetId ? ` changeset=${entry.changesetId}` : "";
  const line = `git-projection: ${entry.message}${scope}`;
  if (entry.level === "error") console.error(line);
  else if (entry.level === "warn") console.warn(line);
  else console.info(line);
}

// ---------------------------------------------------------------------------
// Projection run
// ---------------------------------------------------------------------------

/**
 * Project pending and failed changesets. This never runs on the read path and
 * never lets one bad changeset stop the batch.
 */
export async function projectPendingChangesets(
  options: ProjectionRunOptions,
): Promise<ProjectionRunResult> {
  const config = options.config;
  if (!options.dryRun && !config && !options.target) {
    throw new GitProjectionError("git projection is not configured");
  }
  const logger = options.logger ?? defaultLogger;
  const secrets = [
    config?.github?.token,
    process.env.GITHUB_TOKEN,
    options.databaseUrl,
    process.env.BLOB_READ_WRITE_TOKEN,
  ].filter((value): value is string => typeof value === "string" && value.length > 0);
  const log = (entry: ProjectionLogEntry): void => {
    try {
      logger({
        ...entry,
        message: sanitizeProjectionMessage(oneLine(entry.message), secrets),
      });
    } catch {
      // Logging must never change the projection outcome.
    }
  };
  const readBytes = options.readBytes ?? storageGetBytes;
  const limit = Math.min(
    50,
    Math.max(1, options.limit ?? config?.maxPerRun ?? DEFAULT_MAX_PER_RUN),
  );
  const maxBytes = config?.maxBytes ?? DEFAULT_MAX_BYTES;
  const target = options.dryRun
    ? null
    : options.target ??
      (config
        ? createProjectionTarget(config, {
            commandRunner: options.commandRunner,
            fetchImpl: options.fetchImpl,
          })
        : null);
  return withClient(options.databaseUrl, async (client) => {
    const rows = await loadRows(client, limit, options.changesetId);
    if (options.changesetId && rows.length === 0) {
      throw new GitProjectionError("changeset not found");
    }
    const results: ProjectionItemResult[] = [];

    for (const row of rows) {
      const base = { id: row.id, slug: row.slug };
      const locked = options.dryRun ? true : await tryLock(client, row.id);
      if (!locked) {
        results.push({ ...base, status: "skipped", reason: "locked by another projection worker" });
        log({
          level: "warn",
          message: `skipped ${row.slug}: locked by another projection worker`,
          changesetId: row.id,
          slug: row.slug,
        });
        continue;
      }

      try {
        if (!options.dryRun && target) {
          if (row.parent_id && !row.is_fork && (await hasCommittedSibling(client, row))) {
            throw new GitProjectionError(
              "a sibling changeset is already committed; mark this changeset as a fork to project it",
            );
          }
          const existing = await target.findCommit(row.id);
          if (existing) {
            await markCommitted(client, row.id, existing);
            results.push({ ...base, status: "committed", commit: existing, reused: true });
            log({
              level: "info",
              message: `repaired ${row.slug}: commit ${existing} already existed`,
              changesetId: row.id,
              slug: row.slug,
            });
            continue;
          }
        }

        const files = await materializeManifest({
          changesetId: row.id,
          slug: row.slug,
          manifest: row.files,
          contentRoot: config?.contentRoot ?? DEFAULT_CONTENT_ROOT,
          maxBytes,
          readBytes,
        });

        if (options.dryRun || !target) {
          results.push({ ...base, status: "verified", files: files.length });
          log({
            level: "info",
            message: `verified ${row.slug}: ${files.length} file(s)`,
            changesetId: row.id,
            slug: row.slug,
          });
          continue;
        }

        const commit = await target.commit({
          slug: row.slug,
          files,
          message: buildCommitMessage({
            slug: row.slug,
            changesetId: row.id,
            message: row.message,
            agentKeyId: row.agent_key_id,
            runId: row.run_id,
            model: row.model,
            promptHash: row.prompt_hash,
          }),
        });
        await markCommitted(client, row.id, commit);
        results.push({ ...base, status: "committed", commit, files: files.length });
        log({
          level: "info",
          message: `committed ${row.slug}: ${commit}`,
          changesetId: row.id,
          slug: row.slug,
        });
      } catch (error) {
        let reason =
          sanitizeProjectionMessage(oneLine(errorMessage(error)), secrets) ||
          "projection failed";
        if (!options.dryRun) {
          try {
            await markFailed(client, row.id);
          } catch (statusError) {
            reason += `; status update failed: ${sanitizeProjectionMessage(
              oneLine(errorMessage(statusError)),
              secrets,
            )}`;
          }
        }
        results.push({ ...base, status: "failed", reason });
        log({
          level: "error",
          message: `failed ${row.slug}: ${reason}`,
          changesetId: row.id,
          slug: row.slug,
        });
      } finally {
        if (!options.dryRun) {
          await unlock(client, row.id).catch(() => {
            // The connection releases the advisory lock when it closes.
          });
        }
      }
    }

    const committed = results.filter((item) => item.status === "committed").length;
    const failed = results.filter((item) => item.status === "failed").length;
    const skipped = results.filter((item) => item.status === "skipped").length;

    return {
      provider: target?.kind ?? config?.provider ?? null,
      branch: config?.branch ?? null,
      dryRun: options.dryRun === true,
      attempted: results.length,
      committed,
      failed,
      skipped,
      results,
    };
  });
}

// ---------------------------------------------------------------------------
// Diff and rollback reads (CLI / Workbench helpers)
// ---------------------------------------------------------------------------

async function loadChangesetDetail(
  client: Client,
  id: string,
): Promise<ChangesetDetailRow | null> {
  const result = await client.query(
    `select c.id, c.item_id, i.slug, c.parent_id, c.files,
            i.current_changeset_id
       from public.changesets c
       join public.items i on i.id = c.item_id
      where c.id = $1::uuid`,
    [id],
  );
  return (result.rows[0] as ChangesetDetailRow | undefined) ?? null;
}

async function loadFiles(client: Client, id: string): Promise<ManifestFile[] | null> {
  const result = await client.query(
    "select files from public.changesets where id = $1::uuid",
    [id],
  );
  const row = result.rows[0] as { files?: unknown } | undefined;
  if (!row) return null;
  return parseManifest(row.files);
}

/** Diff a changeset against its parent manifest. */
export async function loadChangesetDiff(
  databaseUrl: string,
  changesetId: string,
): Promise<ChangesetDiff> {
  return withClient(databaseUrl, async (client) => {
    const target = await loadChangesetDetail(client, changesetId);
    if (!target) throw new GitProjectionError("changeset not found");
    const targetFiles = parseManifest(target.files);
    let parentFiles: ManifestFile[] = [];
    if (target.parent_id) {
      const loaded = await loadFiles(client, target.parent_id);
      if (!loaded) throw new GitProjectionError("parent changeset not found");
      parentFiles = loaded;
    }
    return {
      changesetId: target.id,
      parentId: target.parent_id,
      slug: target.slug,
      diff: diffManifests(parentFiles, targetFiles),
    };
  });
}

/**
 * Preview a rollback: the app's rollback action creates a new changeset that
 * restores the target manifest; this computes exactly what that would change
 * against the item's current tree.
 */
export async function loadRollbackPlan(
  databaseUrl: string,
  targetChangesetId: string,
): Promise<RollbackPlan> {
  return withClient(databaseUrl, async (client) => {
    const target = await loadChangesetDetail(client, targetChangesetId);
    if (!target) throw new GitProjectionError("changeset not found");
    const targetFiles = parseManifest(target.files);

    let currentFiles: ManifestFile[] = [];
    if (target.current_changeset_id === targetChangesetId) {
      currentFiles = targetFiles;
    } else if (target.current_changeset_id) {
      const loaded = await loadFiles(client, target.current_changeset_id);
      if (!loaded) throw new GitProjectionError("current changeset not found");
      currentFiles = loaded;
    }

    return {
      targetChangesetId: target.id,
      itemId: target.item_id,
      slug: target.slug,
      currentChangesetId: target.current_changeset_id,
      message: `Rollback to ${target.id}`,
      diff: diffManifests(currentFiles, targetFiles),
    };
  });
}

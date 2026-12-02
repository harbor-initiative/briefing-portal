/**
 * Changeset Git projection CLI.
 *
 * Local bare repository (no cloud credentials):
 *   pnpm exec tsx scripts/project-git.ts --limit 5
 *
 * GitHub provider:
 *   GIT_PROVIDER=github GIT_REPO=owner/name pnpm exec tsx scripts/project-git.ts
 *
 * Preview:
 *   pnpm exec tsx scripts/project-git.ts --diff <changeset-id>
 *   pnpm exec tsx scripts/project-git.ts --rollback <changeset-id>
 */

import {
  loadChangesetDiff,
  loadRollbackPlan,
  projectPendingChangesets,
  projectionDatabaseUrl,
  readProjectionConfig,
  sanitizeProjectionMessage,
  type ManifestDiff,
  type ProjectionConfig,
  type ProjectionLogger,
  type ProjectionRunResult,
} from "../lib/git-projection";

const logToStderr: ProjectionLogger = (entry) => {
  const scope = entry.changesetId ? ` changeset=${entry.changesetId}` : "";
  console.error(`git-projection: ${entry.message}${scope}`);
};

const USAGE = `Usage: pnpm exec tsx scripts/project-git.ts [options]

  --limit <n>        max changesets this run (default GIT_MAX_PER_RUN or 5)
  --changeset <id>   project one changeset regardless of its current status
  --dry-run          verify storage manifests without committing or updating the DB
  --diff <id>        print the manifest diff against the parent
  --rollback <id>    print the rollback plan against the current tree
  --json             machine-readable output
  --help             this text

Env:
  GIT_PROVIDER=local|github, GIT_REPO, GIT_BRANCH (default main),
  GIT_CONTENT_ROOT (default briefings), GIT_DATABASE_URL or INGEST_DATABASE_URL.
  GIT_PROVIDER=github also needs GITHUB_TOKEN. CRON_SECRET is only for the
  /api/cron/git route.`;

type CliOptions = {
  limit?: number;
  changesetId?: string;
  dryRun: boolean;
  json: boolean;
  diffId?: string;
  rollbackId?: string;
  help: boolean;
};

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuid(value: string, flag: string): string {
  if (!UUID_PATTERN.test(value)) throw new Error(`${flag} must be a UUID`);
  return value;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const options: CliOptions = {
    dryRun: false,
    json: false,
    help: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--help":
      case "-h":
        options.help = true;
        break;
      case "--json":
        options.json = true;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      case "--limit": {
        const value = argv[++index];
        if (!value) throw new Error("--limit needs a value");
        const parsed = Number.parseInt(value, 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          throw new Error("--limit must be a positive integer");
        }
        options.limit = parsed;
        break;
      }
      case "--changeset": {
        const value = argv[++index];
        if (!value) throw new Error("--changeset needs a value");
        options.changesetId = uuid(value, "--changeset");
        break;
      }
      case "--diff": {
        const value = argv[++index];
        if (!value) throw new Error("--diff needs a value");
        options.diffId = uuid(value, "--diff");
        break;
      }
      case "--rollback": {
        const value = argv[++index];
        if (!value) throw new Error("--rollback needs a value");
        options.rollbackId = uuid(value, "--rollback");
        break;
      }
      default:
        throw new Error(`unknown argument: ${arg}`);
    }
  }

  const selected = [options.changesetId, options.diffId, options.rollbackId].filter(Boolean);
  if (selected.length > 1) {
    throw new Error("choose only one of --changeset, --diff or --rollback");
  }
  return options;
}

function printDiff(diff: ManifestDiff): void {
  if (diff.added.length > 0) console.log(`  added: ${diff.added.join(", ")}`);
  if (diff.removed.length > 0) console.log(`  removed: ${diff.removed.join(", ")}`);
  if (diff.modified.length > 0) console.log(`  modified: ${diff.modified.join(", ")}`);
  console.log(`  unchanged: ${diff.unchanged.length}`);
}

function printProjection(result: ProjectionRunResult): void {
  const provider = result.provider ?? "none";
  const branch = result.branch ?? "none";
  const mode = result.dryRun ? ", dry-run" : "";
  console.log(
    `git projection (${provider}/${branch}${mode}): attempted=${result.attempted} ` +
      `committed=${result.committed} failed=${result.failed} skipped=${result.skipped}`,
  );
  for (const item of result.results) {
    const suffix = ` (${item.id})`;
    if (item.status === "committed") {
      console.log(`  committed ${item.slug} ${item.commit ?? "?"}${suffix}`);
    } else if (item.status === "verified") {
      console.log(`  verified ${item.slug}: ${item.files ?? 0} file(s)${suffix}`);
    } else if (item.status === "failed") {
      console.log(`  failed ${item.slug}: ${item.reason ?? "unknown error"}${suffix}`);
    } else {
      console.log(`  skipped ${item.slug}: ${item.reason ?? "not attempted"}${suffix}`);
    }
  }
}

async function main(): Promise<number> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log(USAGE);
    return 0;
  }

  const databaseUrl = projectionDatabaseUrl();
  if (!databaseUrl) {
    throw new Error("GIT_DATABASE_URL or INGEST_DATABASE_URL is required");
  }

  if (options.diffId) {
    const diff = await loadChangesetDiff(databaseUrl, options.diffId);
    if (options.json) {
      console.log(JSON.stringify(diff, null, 2));
    } else {
      console.log(
        `changeset ${diff.changesetId} (${diff.slug}) vs parent ${diff.parentId ?? "none"}`,
      );
      printDiff(diff.diff);
    }
    return 0;
  }

  if (options.rollbackId) {
    const plan = await loadRollbackPlan(databaseUrl, options.rollbackId);
    if (options.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(`rollback target ${plan.targetChangesetId} for ${plan.slug}`);
      console.log(`current changeset: ${plan.currentChangesetId ?? "none"}`);
      console.log(`message: ${plan.message}`);
      printDiff(plan.diff);
    }
    return 0;
  }

  let config: ProjectionConfig | null = null;
  try {
    config = readProjectionConfig();
  } catch (error) {
    if (!options.dryRun) throw error;
  }
  if (!options.dryRun && !config) {
    throw new Error("git projection is not configured (GIT_PROVIDER and GIT_REPO)");
  }

  const result = await projectPendingChangesets({
    databaseUrl,
    config,
    limit: options.limit,
    changesetId: options.changesetId,
    dryRun: options.dryRun,
    logger: logToStderr,
  });

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    printProjection(result);
  }
  return result.failed > 0 ? 1 : 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const detail = sanitizeProjectionMessage(
      error instanceof Error ? error.message : String(error),
      [
        projectionDatabaseUrl() ?? "",
        process.env.GITHUB_TOKEN?.trim() ?? "",
        process.env.BLOB_READ_WRITE_TOKEN?.trim() ?? "",
      ],
    );
    console.error(`project-git failed: ${detail}`);
    process.exitCode = 2;
  },
);

/**
 * Export one Briefing Portal item into a briefing artifact.
 *
 * Usage (from `web/`):
 *
 *   MIGRATE_DATABASE_URL=... pnpm export:briefing --slug <slug> [options]
 *
 * The export is read-only. It opens one `read only` transaction under the
 * export database role, reads the item and its changeset, reads each declared
 * blob from the configured storage driver, verifies every digest, writes the
 * artifact directory and its deterministic `.briefing.tar` bundle, then
 * verifies the written artifact again before it prints the result.
 *
 * A non-published item refuses unless `--allow-draft` is passed. An archived
 * item always refuses. The artifact layout is documented in
 * `docs/briefing-artifact.md`.
 *
 * This script never writes to the database, never mints a share link, and
 * never touches the portal reader or its content origin.
 */
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Client } from "pg";
import {
  ArtifactError,
  bundlePathFor,
  packArtifactTar,
  readArtifactTar,
  sha256Hex,
  writeArtifact,
  type ArtifactSource,
  type PortalChangesetFile,
} from "../lib/briefing-artifact";
import { contentTypeForKey, storageGetBytes } from "../lib/storage";

type ItemRow = {
  slug: string;
  title: string;
  summary: string;
  type: string;
  category: string;
  tags: unknown;
  theme: string | null;
  interactive: boolean;
  status: string;
  content_kind: string | null;
  schema_version: number | null;
  entry_path: string | null;
  published_at: Date | null;
  created_at: Date | null;
  changeset_id: string;
  changeset_created_at: Date | null;
  files: unknown;
  run_id: string | null;
  model: string | null;
  prompt_hash: string | null;
  pattern_slug: string | null;
  pattern_version: number | null;
};

type Options = {
  slug: string;
  changeset: string | null;
  outDir: string;
  bundle: string | null;
  force: boolean;
  allowDraft: boolean;
  json: boolean;
  databaseUrl: string | null;
  databaseRole: string;
};

const ROLE_RE = /^[a-z_][a-z0-9_]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function usage(): string {
  return [
    "usage: pnpm export:briefing --slug <slug> [options]",
    "",
    "Required:",
    "  --slug <slug>              item slug to export",
    "",
    "Optional:",
    "  --changeset <uuid>         changeset to export (default: the current one)",
    "  --out <dir>                artifact directory root (default: .briefing-artifacts)",
    "  --bundle <path>            bundle path (default: <out>/<artifact_id>.briefing.tar)",
    "  --no-bundle                write the directory only",
    "  --force                    replace an existing artifact directory",
    "  --allow-draft              export a draft item",
    "  --json                     print the result as JSON",
    "  --database-url <url>       default: MIGRATE_DATABASE_URL",
    "  --database-role <role>     read role to assume (default: ingest_runtime)",
    "",
    "Environment: MIGRATE_DATABASE_URL, STORAGE_DRIVER, STORAGE_LOCAL_ROOT,",
    "BLOB_READ_WRITE_TOKEN when STORAGE_DRIVER=vercel-blob.",
  ].join("\n");
}

function parseOptions(argv: ReadonlyArray<string>): Options {
  if (argv.length === 0) throw new ArtifactError(usage());
  const values: Record<string, string> = {};
  const flags = new Set<string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (!arg.startsWith("--")) throw new ArtifactError(`unexpected argument: ${arg}`);
    if (arg === "--force" || arg === "--allow-draft" || arg === "--json" || arg === "--no-bundle") {
      flags.add(arg);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined) throw new ArtifactError(`${arg} needs a value`);
    values[arg] = next;
    index += 1;
  }
  const known = new Set([
    "--slug",
    "--changeset",
    "--out",
    "--bundle",
    "--database-url",
    "--database-role",
  ]);
  for (const key of Object.keys(values)) {
    if (!known.has(key)) throw new ArtifactError(`unknown option: ${key}`);
  }
  const slug = values["--slug"]?.trim() ?? "";
  if (slug === "") throw new ArtifactError("--slug is required");
  const changeset = values["--changeset"]?.trim() ?? null;
  if (changeset !== null && !UUID_RE.test(changeset)) {
    throw new ArtifactError("--changeset must be a UUID");
  }
  const outDir = values["--out"]?.trim() ?? ".briefing-artifacts";
  const bundle = flags.has("--no-bundle") ? null : (values["--bundle"]?.trim() ?? "");
  const databaseUrl = values["--database-url"]?.trim() ?? process.env.MIGRATE_DATABASE_URL?.trim() ?? null;
  const databaseRole = values["--database-role"]?.trim() ?? process.env.BRIEFING_EXPORT_DATABASE_ROLE?.trim() ?? "ingest_runtime";
  if (!ROLE_RE.test(databaseRole)) throw new ArtifactError("--database-role must be a lowercase SQL role name");
  return {
    slug,
    changeset,
    outDir,
    bundle,
    force: flags.has("--force"),
    allowDraft: flags.has("--allow-draft"),
    json: flags.has("--json"),
    databaseUrl,
    databaseRole,
  };
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

function asFiles(value: unknown): PortalChangesetFile[] {
  if (!Array.isArray(value)) throw new ArtifactError("changeset files is not an array");
  return value.map((entry, index) => {
    if (entry === null || typeof entry !== "object") {
      throw new ArtifactError(`changeset file ${index} is not an object`);
    }
    const file = entry as Record<string, unknown>;
    const path = file.path;
    const blobKey = file.blob_key;
    const sha256 = file.sha256;
    const bytes = file.bytes;
    if (typeof path !== "string" || path === "") throw new ArtifactError(`changeset file ${index} has no path`);
    if (typeof blobKey !== "string" || blobKey === "") throw new ArtifactError(`changeset file ${path} has no blob key`);
    if (typeof sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new ArtifactError(`changeset file ${path} has no sha256`);
    }
    if (typeof bytes !== "number" || !Number.isSafeInteger(bytes) || bytes < 0) {
      throw new ArtifactError(`changeset file ${path} has no byte count`);
    }
    const declaredType = typeof file.contentType === "string" && file.contentType !== "" ? file.contentType : contentTypeForKey(path);
    return {
      path,
      blobKey,
      sha256: sha256.toLowerCase(),
      bytes,
      contentType: declaredType,
      change: typeof file.change === "string" && file.change !== "" ? file.change : "modified",
    };
  });
}

async function readSource(options: Options): Promise<ArtifactSource> {
  if (options.databaseUrl === null) {
    throw new ArtifactError("MIGRATE_DATABASE_URL is not set; pass --database-url or set the environment variable");
  }
  const client = new Client({ connectionString: options.databaseUrl, application_name: "briefing-export" });
  await client.connect();
  try {
    await client.query("begin read only");
    try {
      await client.query(`set local role ${options.databaseRole}`);
      const result = await client.query<ItemRow>(
        `select i.slug, i.title, i.summary, i.type, i.category, i.tags, i.theme,
                i.interactive, i.status, i.content_kind, i.schema_version,
                i.entry_path, i.published_at, i.created_at,
                c.id as changeset_id, c.created_at as changeset_created_at,
                c.files,
                c.run_id, c.model, c.prompt_hash, c.pattern_slug, c.pattern_version
           from public.items i
           join public.changesets c
             on c.id = coalesce($2::uuid, i.current_changeset_id)
          where i.slug = $1
            and i.tombstoned_at is null
          limit 1`,
        [options.slug, options.changeset],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new ArtifactError(
          options.changeset === null
            ? `no live item with slug ${JSON.stringify(options.slug)}`
            : `item ${JSON.stringify(options.slug)} has no changeset ${options.changeset}`,
        );
      }
      const files = asFiles(row.files);
      const source: ArtifactSource = {
        item: {
          slug: row.slug,
          title: row.title,
          summary: row.summary,
          type: row.type,
          category: row.category,
          tags: asStringArray(row.tags),
          theme: row.theme,
          interactive: row.interactive === true,
          status: row.status,
          contentKind: row.content_kind ?? "legacy",
          schemaVersion: row.schema_version,
          entryPath: row.entry_path,
          publishedAt: row.published_at ? row.published_at.toISOString() : null,
          createdAt: row.created_at ? row.created_at.toISOString() : null,
        },
        changeset: {
          id: row.changeset_id,
          createdAt: row.changeset_created_at ? row.changeset_created_at.toISOString() : null,
          provenance: {
            runId: row.run_id,
            model: row.model,
            promptHash: row.prompt_hash,
            patternSlug: row.pattern_slug,
            patternVersion: row.pattern_version,
          },
          files,
        },
      };
      return source;
    } finally {
      await client.query("rollback");
    }
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function readBlobs(
  files: ReadonlyArray<PortalChangesetFile>,
): Promise<Map<string, Uint8Array>> {
  const blobs = new Map<string, Uint8Array>();
  for (const file of files) {
    const bytes = await storageGetBytes(file.blobKey);
    blobs.set(file.path, bytes);
  }
  return blobs;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(usage());
    return;
  }
  const options = parseOptions(argv);
  const source = await readSource(options);
  const blobs = await readBlobs(source.changeset.files);
  const written = await writeArtifact({
    source,
    outDir: resolve(options.outDir),
    blobs,
    allowDraft: options.allowDraft,
    force: options.force,
  });
  let bundle: { path: string; bytes: number; sha256: string } | null = null;
  if (options.bundle !== null) {
    const target = options.bundle === "" ? bundlePathFor(resolve(options.outDir), written.manifest) : resolve(options.bundle);
    const tar = packArtifactTar({ manifest: written.manifest, files: written.bytes });
    const readBack = readArtifactTar(tar);
    if (readBack.length !== written.manifest.files.length + 2) {
      throw new ArtifactError("bundle round-trip lost an artifact member");
    }
    await writeFile(target, tar);
    bundle = {
      path: target,
      bytes: tar.byteLength,
      sha256: sha256Hex(tar),
    };
  }
  const summary = {
    artifact_id: written.manifest.artifact_id,
    digest: written.manifest.digest,
    item_slug: written.manifest.item.slug,
    item_status: written.manifest.item.status,
    changeset_id: written.manifest.changeset.id,
    files: written.manifest.totals.files,
    bytes: written.manifest.totals.bytes,
    dir: written.dir,
    bundle,
  };
  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
    return;
  }
  console.log(`exported ${summary.artifact_id} (${summary.files} files, ${summary.bytes} bytes)`);
  console.log(`  item:      ${summary.item_slug} [${summary.item_status}]`);
  console.log(`  changeset: ${summary.changeset_id}`);
  console.log(`  digest:    ${summary.digest}`);
  console.log(`  directory: ${summary.dir}`);
  if (bundle !== null) {
    console.log(`  bundle:    ${bundle.path} (${bundle.bytes} bytes, sha256 ${bundle.sha256})`);
    console.log(`  next:      briefing-publish --bundle ${bundle.path} --target org`);
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`briefing-export failed: ${message}`);
  process.exitCode = 1;
});

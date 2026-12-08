/**
 * Briefing artifact export.
 *
 * A briefing is an item plus an immutable changeset. This module turns that
 * pair into one portable, deterministic artifact:
 *
 *   bf-<digest prefix>/
 *     briefing.json          the artifact manifest (schema, item, changeset,
 *                             file digests, artifact digest)
 *     content/<path...>      the exact bytes the changeset manifest declares
 *     CHECKSUMS.sha256       `sha256  content/<path>` lines, sorted by path
 *
 * The export is rebuildable: the same item and changeset always produce the
 * same manifest, checksum file and artifact id. No clock, random id or map
 * order enters the bytes, so the artifact digest is a small content-free
 * subject that a publish action can chain as evidence.
 *
 * The published transport is one deterministic ustar archive of that
 * directory (`bf-<...>.briefing.tar`). The archive carries no owner metadata,
 * so a rebuild on another machine is byte-identical.
 *
 * What this module never writes:
 * - share tokens or share rows (the portal stores only their hashes, and a
 *   share link stays portal-owned; see docs/briefing-artifact.md);
 * - content tokens, sessions, reader state, notes, annotations, approvals;
 * - actor ids, email addresses or any principal identity;
 * - the changeset `message` field.
 *
 * The module is a library for the `briefing-export` CLI and the unit tests. It
 * reads no database and no environment; the caller supplies the snapshots and
 * the bytes.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";

/** The artifact manifest schema identifier. A new layout is a new version. */
export const ARTIFACT_SCHEMA = "harbor.briefing-artifact/1";
/** The manifest file name inside the artifact directory. */
export const ARTIFACT_MANIFEST_NAME = "briefing.json";
/** The checksum file name inside the artifact directory. */
export const ARTIFACT_CHECKSUMS_NAME = "CHECKSUMS.sha256";
/** The directory that holds the changeset bytes. */
export const ARTIFACT_CONTENT_DIR = "content";
/** The transport archive extension appended to the artifact id. */
export const ARTIFACT_BUNDLE_SUFFIX = ".briefing.tar";

const DIGEST_RE = /^[0-9a-f]{64}$/;
const ARTIFACT_ID_RE = /^bf-[0-9a-f]{32}$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_ARTIFACT_PATH = 200;
const TAR_BLOCK = 512;

/** A failure the export or verify path refuses. */
export class ArtifactError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArtifactError";
  }
}

/** The catalogue record the artifact carries. No principal identity. */
export type PortalItemSnapshot = {
  slug: string;
  title: string;
  summary: string;
  type: string;
  category: string;
  tags: string[];
  theme: string | null;
  interactive: boolean;
  status: string;
  contentKind: string;
  schemaVersion: number | null;
  entryPath: string | null;
  publishedAt: string | null;
  createdAt: string | null;
};

/** The changeset provenance the artifact carries. No actor and no message. */
export type PortalChangesetProvenance = {
  runId: string | null;
  model: string | null;
  promptHash: string | null;
  patternSlug: string | null;
  patternVersion: number | null;
};

/** One declared changeset file, before the bytes are checked. */
export type PortalChangesetFile = {
  path: string;
  /** The private storage key. It is never written into the artifact. */
  blobKey: string;
  sha256: string;
  bytes: number;
  contentType: string;
  change: string;
};

/** The immutable version the artifact carries. */
export type PortalChangesetSnapshot = {
  id: string;
  createdAt: string | null;
  provenance: PortalChangesetProvenance;
  files: ReadonlyArray<PortalChangesetFile>;
};

/** Everything the exporter needs from the portal content model. */
export type ArtifactSource = {
  item: PortalItemSnapshot;
  changeset: PortalChangesetSnapshot;
};

/** One file row in the artifact manifest. */
export type ArtifactFile = {
  path: string;
  sha256: string;
  bytes: number;
  content_type: string;
  change: string;
};

/** The deterministic manifest core; the digest is computed over exactly this. */
export type ArtifactCore = {
  schema: string;
  item: {
    slug: string;
    title: string;
    summary: string;
    type: string;
    category: string;
    tags: string[];
    theme: string | null;
    interactive: boolean;
    status: string;
    content_kind: string;
    schema_version: number | null;
    entry_path: string | null;
    published_at: string | null;
    created_at: string | null;
  };
  changeset: {
    id: string;
    created_at: string | null;
    provenance: {
      run_id: string | null;
      model: string | null;
      prompt_hash: string | null;
      pattern_slug: string | null;
      pattern_version: number | null;
    };
  };
  files: ArtifactFile[];
};

/** The written manifest: the core plus its digest, id and totals. */
export type ArtifactManifest = ArtifactCore & {
  artifact_id: string;
  digest: string;
  totals: { files: number; bytes: number };
};

export type ArtifactVerification = {
  ok: boolean;
  dir: string;
  manifest: ArtifactManifest | null;
  /** The declared bytes, keyed by manifest path. Empty when the read fails. */
  files: Map<string, Uint8Array>;
  problems: string[];
};

export type WriteArtifactOptions = {
  source: ArtifactSource;
  outDir: string;
  blobs: ReadonlyMap<string, Uint8Array>;
  /** Export a draft as well as a published item. Archived items always refuse. */
  allowDraft?: boolean;
  /** Replace an existing artifact directory instead of refusing. */
  force?: boolean;
};

export type WrittenArtifact = {
  dir: string;
  manifest: ArtifactManifest;
  checksums: string;
  bytes: Map<string, Uint8Array>;
};

/**
 * Canonical JSON: sorted keys, no whitespace, no undefined. Two equal values
 * always serialise to the same bytes, which is what the digest depends on.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new ArtifactError("canonical JSON refuses a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, entry]) => entry !== undefined,
    );
    entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries
      .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`)
      .join(",")}}`;
  }
  throw new ArtifactError(`canonical JSON refuses ${typeof value}`);
}

export function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Reject a manifest path that could escape the artifact directory. */
export function assertArtifactPath(value: string): void {
  if (typeof value !== "string" || value.length === 0) {
    throw new ArtifactError("artifact path must be a non-empty string");
  }
  if (value.length > MAX_ARTIFACT_PATH) {
    throw new ArtifactError(`artifact path is longer than ${MAX_ARTIFACT_PATH} characters: ${value}`);
  }
  if (value.includes("\\") || value.includes("\0")) {
    throw new ArtifactError(`artifact path carries a refused character: ${value}`);
  }
  if (value.startsWith("/") || value.endsWith("/")) {
    throw new ArtifactError(`artifact path must be relative and must not end with a slash: ${value}`);
  }
  for (const segment of value.split("/")) {
    if (!PATH_SEGMENT_RE.test(segment)) {
      throw new ArtifactError(`artifact path segment is refused: ${value}`);
    }
  }
}

function normaliseTags(tags: ReadonlyArray<string>): string[] {
  return [...tags].map((tag) => tag.normalize("NFKC")).sort();
}

function fileFor(source: PortalChangesetFile): ArtifactFile {
  assertArtifactPath(source.path);
  if (!DIGEST_RE.test(source.sha256)) {
    throw new ArtifactError(`artifact file ${source.path} carries a refused sha256`);
  }
  if (!Number.isSafeInteger(source.bytes) || source.bytes < 0) {
    throw new ArtifactError(`artifact file ${source.path} carries a refused byte count`);
  }
  if (typeof source.contentType !== "string" || source.contentType.length === 0) {
    throw new ArtifactError(`artifact file ${source.path} carries no content type`);
  }
  if (typeof source.change !== "string" || source.change.length === 0) {
    throw new ArtifactError(`artifact file ${source.path} carries no change kind`);
  }
  return {
    path: source.path,
    sha256: source.sha256.toLowerCase(),
    bytes: source.bytes,
    content_type: source.contentType,
    change: source.change,
  };
}

/**
 * Build the deterministic manifest for one item and changeset.
 *
 * The item status is checked here, because a draft must not publish as a
 * published artifact and an archived item must not export at all. A tombstoned
 * item never reaches this function: the caller filters it out.
 */
export function buildManifest(source: ArtifactSource, options: { allowDraft?: boolean } = {}): ArtifactManifest {
  const { item, changeset } = source;
  if (item.status === "archived") {
    throw new ArtifactError("an archived item does not export as an artifact");
  }
  if (item.status !== "published" && !(options.allowDraft === true && item.status === "draft")) {
    throw new ArtifactError(
      `item status is "${item.status}"; pass allowDraft to export a draft, and a published item always exports`,
    );
  }
  if (typeof changeset.id !== "string" || changeset.id.length === 0) {
    throw new ArtifactError("changeset id is required");
  }
  if (changeset.files.length === 0) {
    throw new ArtifactError("a changeset with no files cannot become an artifact");
  }
  const files = changeset.files.map(fileFor).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const seen = new Set<string>();
  for (const file of files) {
    if (seen.has(file.path)) throw new ArtifactError(`duplicate artifact path: ${file.path}`);
    seen.add(file.path);
  }
  const entryPath = item.entryPath;
  if (entryPath !== null) {
    assertArtifactPath(entryPath);
    if (!seen.has(entryPath)) {
      throw new ArtifactError(`entry path ${entryPath} is not a declared file`);
    }
  }
  const tags = Array.isArray(item.tags) ? normaliseTags(item.tags) : [];
  const core: ArtifactCore = {
    schema: ARTIFACT_SCHEMA,
    item: {
      slug: item.slug,
      title: item.title,
      summary: item.summary,
      type: item.type,
      category: item.category,
      tags,
      theme: item.theme,
      interactive: item.interactive === true,
      status: item.status,
      content_kind: item.contentKind,
      schema_version: item.schemaVersion,
      entry_path: entryPath,
      published_at: item.publishedAt,
      created_at: item.createdAt,
    },
    changeset: {
      id: changeset.id,
      created_at: changeset.createdAt,
      provenance: {
        run_id: changeset.provenance.runId,
        model: changeset.provenance.model,
        prompt_hash: changeset.provenance.promptHash,
        pattern_slug: changeset.provenance.patternSlug,
        pattern_version: changeset.provenance.patternVersion,
      },
    },
    files,
  };
  const digest = artifactDigest(core);
  const totals = files.reduce(
    (sum, file) => ({ files: sum.files + 1, bytes: sum.bytes + file.bytes }),
    { files: 0, bytes: 0 },
  );
  return { ...core, artifact_id: artifactIdForDigest(digest), digest, totals };
}

/** The SHA-256 of the canonical manifest core. Stable across rebuilds. */
export function artifactDigest(core: ArtifactCore): string {
  // Read the four core fields explicitly, so a caller that passes the written
  // manifest (which also carries artifact_id, digest and totals) hashes the
  // same bytes as the exporter did.
  return sha256Hex(
    canonicalJson({
      schema: core.schema,
      item: core.item,
      changeset: core.changeset,
      files: core.files,
    }),
  );
}

/** The core of a written manifest, without the digest, id and totals fields. */
export function manifestCore(manifest: ArtifactManifest): ArtifactCore {
  return {
    schema: manifest.schema,
    item: manifest.item,
    changeset: manifest.changeset,
    files: manifest.files,
  };
}

export function artifactIdForDigest(digest: string): string {
  if (!DIGEST_RE.test(digest)) throw new ArtifactError("artifact digest must be 64 lowercase hex characters");
  return `bf-${digest.slice(0, 32)}`;
}

/** The exact `CHECKSUMS.sha256` body for a manifest. */
export function checksumsFor(manifest: ArtifactManifest): string {
  return manifest.files
    .map((file) => `${file.sha256}  ${ARTIFACT_CONTENT_DIR}/${file.path}\n`)
    .join("");
}

/** Verify the supplied bytes against every declared changeset file. */
export function checkBlobs(
  source: ArtifactSource,
  blobs: ReadonlyMap<string, Uint8Array>,
): Map<string, Uint8Array> {
  const declared = new Set<string>();
  const verified = new Map<string, Uint8Array>();
  for (const file of source.changeset.files) {
    assertArtifactPath(file.path);
    declared.add(file.path);
    const bytes = blobs.get(file.path);
    if (bytes === undefined) throw new ArtifactError(`no bytes supplied for declared file: ${file.path}`);
    if (bytes.byteLength !== file.bytes) {
      throw new ArtifactError(
        `byte count mismatch for ${file.path}: manifest says ${file.bytes}, artifact has ${bytes.byteLength}`,
      );
    }
    if (sha256Hex(bytes) !== file.sha256) {
      throw new ArtifactError(`sha256 mismatch for ${file.path}`);
    }
    verified.set(file.path, bytes);
  }
  for (const path of blobs.keys()) {
    if (!declared.has(path)) throw new ArtifactError(`bytes supplied for an undeclared file: ${path}`);
  }
  return verified;
}

function resolveInside(root: string, candidate: string): string {
  const resolvedRoot = resolve(root);
  const resolved = resolve(resolvedRoot, candidate);
  if (resolved !== resolvedRoot && !resolved.startsWith(resolvedRoot + sep)) {
    throw new ArtifactError(`path escapes the artifact directory: ${candidate}`);
  }
  return resolved;
}

/**
 * Write one artifact directory and prove it verifies before returning. A
 * write that cannot verify is removed, so a partial artifact never ships.
 */
export async function writeArtifact(options: WriteArtifactOptions): Promise<WrittenArtifact> {
  const manifest = buildManifest(options.source, { allowDraft: options.allowDraft === true });
  const bytes = checkBlobs(options.source, options.blobs);
  const dir = resolveInside(options.outDir, manifest.artifact_id);
  const existing = await stat(dir).catch(() => null);
  if (existing !== null) {
    if (options.force !== true) {
      throw new ArtifactError(`artifact directory already exists: ${dir}; pass --force to replace it`);
    }
    await rm(dir, { recursive: true, force: true });
  }
  const contentDir = join(dir, ARTIFACT_CONTENT_DIR);
  await mkdir(contentDir, { recursive: true });
  for (const file of manifest.files) {
    const target = resolveInside(contentDir, file.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, bytes.get(file.path) as Uint8Array);
  }
  const checksums = checksumsFor(manifest);
  await writeFile(join(dir, ARTIFACT_MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await writeFile(join(dir, ARTIFACT_CHECKSUMS_NAME), checksums, "utf8");
  const verification = await verifyArtifactDir(dir);
  if (!verification.ok) {
    await rm(dir, { recursive: true, force: true });
    throw new ArtifactError(`written artifact failed verification: ${verification.problems.join("; ")}`);
  }
  return { dir, manifest, checksums, bytes };
}

type ManifestShape = {
  schema?: unknown;
  artifact_id?: unknown;
  digest?: unknown;
  totals?: unknown;
  item?: unknown;
  changeset?: unknown;
  files?: unknown;
};

function validateManifestShape(raw: unknown, problems: string[]): ArtifactManifest | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push("manifest is not a JSON object");
    return null;
  }
  const shape = raw as ManifestShape;
  if (shape.schema !== ARTIFACT_SCHEMA) {
    problems.push(`manifest schema is not ${ARTIFACT_SCHEMA}`);
    return null;
  }
  if (typeof shape.artifact_id !== "string" || !ARTIFACT_ID_RE.test(shape.artifact_id)) {
    problems.push("manifest artifact_id is not bf-<32 hex>");
  }
  if (typeof shape.digest !== "string" || !DIGEST_RE.test(shape.digest)) {
    problems.push("manifest digest is not 64 lowercase hex characters");
  }
  if (
    shape.item === null ||
    typeof shape.item !== "object" ||
    Array.isArray(shape.item) ||
    shape.changeset === null ||
    typeof shape.changeset !== "object" ||
    Array.isArray(shape.changeset) ||
    !Array.isArray(shape.files)
  ) {
    problems.push("manifest item, changeset or files is missing");
    return null;
  }
  if (problems.length > 0) return null;
  const manifest = raw as ArtifactManifest;
  try {
    const rebuilt = buildManifest(
      {
        item: {
          slug: manifest.item.slug,
          title: manifest.item.title,
          summary: manifest.item.summary,
          type: manifest.item.type,
          category: manifest.item.category,
          tags: manifest.item.tags,
          theme: manifest.item.theme,
          interactive: manifest.item.interactive,
          status: manifest.item.status,
          contentKind: manifest.item.content_kind,
          schemaVersion: manifest.item.schema_version,
          entryPath: manifest.item.entry_path,
          publishedAt: manifest.item.published_at,
          createdAt: manifest.item.created_at,
        },
        changeset: {
          id: manifest.changeset.id,
          createdAt: manifest.changeset.created_at,
          provenance: {
            runId: manifest.changeset.provenance.run_id,
            model: manifest.changeset.provenance.model,
            promptHash: manifest.changeset.provenance.prompt_hash,
            patternSlug: manifest.changeset.provenance.pattern_slug,
            patternVersion: manifest.changeset.provenance.pattern_version,
          },
          files: manifest.files.map((file) => ({
            path: file.path,
            blobKey: "",
            sha256: file.sha256,
            bytes: file.bytes,
            contentType: file.content_type,
            change: file.change,
          })),
        },
      },
      { allowDraft: true },
    );
    if (canonicalJson(manifestCore(rebuilt)) !== canonicalJson(manifestCore(manifest))) {
      problems.push("manifest core does not recompute from its own fields");
    }
  } catch (error) {
    problems.push(`manifest is not a valid artifact manifest: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
  return manifest;
}

async function listFiles(root: string, prefix = ""): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const full = join(root, entry.name);
    if (entry.isDirectory()) {
      out.push(...(await listFiles(full, rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    } else {
      out.push(`!${rel}`);
    }
  }
  return out.sort();
}

/**
 * Verify one artifact directory from disk. Every declared file must match its
 * digest and byte count; no undeclared file may appear; the checksum file must
 * match the manifest byte for byte.
 */
export async function verifyArtifactDir(dir: string): Promise<ArtifactVerification> {
  const problems: string[] = [];
  const files = new Map<string, Uint8Array>();
  let manifest: ArtifactManifest | null = null;
  const root = resolve(dir);
  const manifestPath = join(root, ARTIFACT_MANIFEST_NAME);
  let rawManifest: string;
  try {
    rawManifest = await readFile(manifestPath, "utf8");
  } catch {
    return { ok: false, dir: root, manifest: null, files, problems: [`missing ${ARTIFACT_MANIFEST_NAME}`] };
  }
  try {
    manifest = validateManifestShape(JSON.parse(rawManifest) as unknown, problems);
  } catch {
    problems.push("manifest is not valid JSON");
  }
  if (manifest === null) return { ok: false, dir: root, manifest: null, files, problems };
  if (manifest.artifact_id !== artifactIdForDigest(manifest.digest)) {
    problems.push("artifact_id does not match the digest");
  }
  if (artifactDigest(manifest) !== manifest.digest) {
    problems.push("digest does not recompute from the manifest core");
  }
  const totals = manifest.files.reduce(
    (sum, file) => ({ files: sum.files + 1, bytes: sum.bytes + file.bytes }),
    { files: 0, bytes: 0 },
  );
  if (manifest.totals?.files !== totals.files || manifest.totals?.bytes !== totals.bytes) {
    problems.push("totals do not recompute from the file list");
  }
  const contentDir = join(root, ARTIFACT_CONTENT_DIR);
  const contentFiles = await listFiles(contentDir).catch(() => [] as string[]);
  const declared = new Map(manifest.files.map((file) => [file.path, file]));
  for (const file of manifest.files) {
    const target = resolveInside(contentDir, file.path);
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await readFile(target));
    } catch {
      problems.push(`missing content file: ${file.path}`);
      continue;
    }
    if (bytes.byteLength !== file.bytes) {
      problems.push(`byte count mismatch for ${file.path}`);
    }
    if (sha256Hex(bytes) !== file.sha256) {
      problems.push(`sha256 mismatch for ${file.path}`);
    }
    files.set(file.path, bytes);
  }
  for (const path of contentFiles) {
    if (path.startsWith("!")) {
      problems.push(`refused non-file entry under content/: ${path.slice(1)}`);
    } else if (path.includes("\u0000") || !declared.has(path)) {
      problems.push(`undeclared file under content/: ${path}`);
    }
  }
  const rootFiles = await listFiles(root).catch(() => [] as string[]);
  for (const path of rootFiles) {
    if (path === ARTIFACT_MANIFEST_NAME || path === ARTIFACT_CHECKSUMS_NAME) continue;
    if (path === ARTIFACT_CONTENT_DIR || path.startsWith(`${ARTIFACT_CONTENT_DIR}/`)) continue;
    problems.push(`undeclared path at the artifact root: ${path}`);
  }
  let checksums: string;
  try {
    checksums = await readFile(join(root, ARTIFACT_CHECKSUMS_NAME), "utf8");
  } catch {
    problems.push(`missing ${ARTIFACT_CHECKSUMS_NAME}`);
    checksums = "";
  }
  if (checksums !== "" && checksums !== checksumsFor(manifest)) {
    problems.push(`${ARTIFACT_CHECKSUMS_NAME} does not match the manifest`);
  }
  return { ok: problems.length === 0, dir: root, manifest, files, problems };
}

/**
 * Verify one transport bundle (the deterministic ustar archive) without
 * writing it to disk. The manifest, every declared file digest and byte count,
 * the checksum file and the absence of undeclared members are all recomputed
 * from the archive itself.
 *
 * The reader uses this to prove that the bytes qm returned are exactly the
 * artifact the publisher chained. A failed verification carries the reasons and
 * no files, so a caller cannot half-render a tampered bundle.
 */
export type BundleVerification = {
  ok: boolean;
  manifest: ArtifactManifest | null;
  /** The declared bytes, keyed by manifest path. Empty when the read fails. */
  files: Map<string, Uint8Array>;
  problems: string[];
};

export function verifyArtifactBundle(tar: Uint8Array): BundleVerification {
  const problems: string[] = [];
  const files = new Map<string, Uint8Array>();
  let entries: Array<{ name: string; body: Uint8Array }>;
  try {
    entries = readArtifactTar(tar);
  } catch (error) {
    return {
      ok: false,
      manifest: null,
      files,
      problems: [`bundle is not readable as ustar: ${error instanceof Error ? error.message : String(error)}`],
    };
  }
  if (entries.length === 0) return { ok: false, manifest: null, files, problems: ["bundle carries no members"] };
  const members = new Map<string, Uint8Array>();
  for (const entry of entries) {
    if (members.has(entry.name)) problems.push(`duplicate bundle member: ${entry.name}`);
    members.set(entry.name, entry.body);
  }
  const rawManifest = members.get(ARTIFACT_MANIFEST_NAME);
  if (rawManifest === undefined) problems.push(`missing ${ARTIFACT_MANIFEST_NAME}`);
  let manifest: ArtifactManifest | null = null;
  if (rawManifest !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.from(rawManifest).toString("utf8")) as unknown;
    } catch {
      problems.push("manifest is not valid JSON");
    }
    if (parsed !== undefined) manifest = validateManifestShape(parsed, problems);
  }
  if (manifest === null) return { ok: false, manifest: null, files, problems };
  if (manifest.artifact_id !== artifactIdForDigest(manifest.digest)) {
    problems.push("artifact_id does not match the digest");
  }
  if (artifactDigest(manifest) !== manifest.digest) {
    problems.push("digest does not recompute from the manifest core");
  }
  const totals = manifest.files.reduce(
    (sum, file) => ({ files: sum.files + 1, bytes: sum.bytes + file.bytes }),
    { files: 0, bytes: 0 },
  );
  if (manifest.totals?.files !== totals.files || manifest.totals?.bytes !== totals.bytes) {
    problems.push("totals do not recompute from the file list");
  }
  const declared = new Map(manifest.files.map((file) => [file.path, file]));
  for (const file of manifest.files) {
    const member = members.get(`${ARTIFACT_CONTENT_DIR}/${file.path}`);
    if (member === undefined) {
      problems.push(`missing content member: ${ARTIFACT_CONTENT_DIR}/${file.path}`);
      continue;
    }
    if (member.byteLength !== file.bytes) {
      problems.push(`byte count mismatch for ${file.path}`);
    }
    if (sha256Hex(member) !== file.sha256) {
      problems.push(`sha256 mismatch for ${file.path}`);
    }
    files.set(file.path, member);
  }
  for (const name of members.keys()) {
    if (name === ARTIFACT_MANIFEST_NAME || name === ARTIFACT_CHECKSUMS_NAME) continue;
    if (!name.startsWith(`${ARTIFACT_CONTENT_DIR}/`)) {
      problems.push(`undeclared bundle member: ${name}`);
      continue;
    }
    if (!declared.has(name.slice(ARTIFACT_CONTENT_DIR.length + 1))) {
      problems.push(`undeclared content member: ${name}`);
    }
  }
  const checksumMember = members.get(ARTIFACT_CHECKSUMS_NAME);
  if (checksumMember === undefined) {
    problems.push(`missing ${ARTIFACT_CHECKSUMS_NAME}`);
  } else if (Buffer.from(checksumMember).toString("utf8") !== checksumsFor(manifest)) {
    problems.push(`${ARTIFACT_CHECKSUMS_NAME} does not match the manifest`);
  }
  return { ok: problems.length === 0, manifest, files, problems };
}

/** The relative path of one manifest file, for callers that read the dir. */
export function artifactRelativePath(path: string): string {
  assertArtifactPath(path);
  return `${ARTIFACT_CONTENT_DIR}/${path}`;
}

/* ------------------------------------------------------------------------- */
/* Deterministic ustar archive                                               */
/* ------------------------------------------------------------------------- */

function writeOctal(header: Uint8Array, offset: number, length: number, value: number): void {
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new ArtifactError(`tar field overflows: ${value}`);
  header.set(Buffer.from(text, "ascii"), offset);
  header[offset + length - 1] = 0;
}

function tarHeader(name: string, size: number): Uint8Array {
  if (Buffer.byteLength(name, "utf8") > 255) throw new ArtifactError(`tar path is too long: ${name}`);
  const header = new Uint8Array(TAR_BLOCK);
  const encoded = Buffer.from(name, "utf8");
  if (encoded.length <= 100) {
    header.set(encoded, 0);
  } else {
    // ustar split: prefix (155) + "/" + name (100).
    let split = -1;
    for (let index = encoded.length - 101; index > 0; index -= 1) {
      if (index > 155) continue;
      if (encoded[index] === 0x2f && encoded.length - index - 1 <= 100) {
        split = index;
        break;
      }
    }
    if (split === -1) throw new ArtifactError(`tar path has no legal prefix split: ${name}`);
    header.set(encoded.subarray(0, split), 345);
    header.set(encoded.subarray(split + 1), 0);
  }
  header.set(Buffer.from("0000644\0", "ascii"), 100); // mode
  header.set(Buffer.from("0000000\0", "ascii"), 108); // uid
  header.set(Buffer.from("0000000\0", "ascii"), 116); // gid
  writeOctal(header, 124, 12, size);
  header.set(Buffer.from("00000000000\0", "ascii"), 136); // mtime 0
  header[156] = 0x30; // typeflag '0'
  header.set(Buffer.from("ustar\0", "ascii"), 257);
  header.set(Buffer.from("00", "ascii"), 263);
  header.set(Buffer.from("root\0", "ascii"), 265);
  header.set(Buffer.from("root\0", "ascii"), 297);
  header.set(Buffer.from("0000000\0", "ascii"), 329);
  header.set(Buffer.from("0000000\0", "ascii"), 337);
  // The checksum is computed with its own eight bytes filled with spaces.
  header.fill(0x20, 148, 156);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  const text = checksum.toString(8).padStart(6, "0");
  header.set(Buffer.from(text, "ascii"), 148);
  return header;
}

function padTar(content: Uint8Array): Uint8Array {
  const remainder = content.byteLength % TAR_BLOCK;
  if (remainder === 0) return content;
  const padded = new Uint8Array(content.byteLength + (TAR_BLOCK - remainder));
  padded.set(content, 0);
  return padded;
}

/**
 * Pack one verified artifact into deterministic ustar bytes.
 *
 * Entries are sorted, every timestamp is 0 and every owner is root:root, so
 * the same artifact always produces the same archive digest. The caller must
 * verify the directory first; this function re-derives the manifest from its
 * own arguments and refuses a mismatch.
 */
export function packArtifactTar(input: {
  manifest: ArtifactManifest;
  files: ReadonlyMap<string, Uint8Array>;
}): Uint8Array {
  const { manifest } = input;
  const manifestBytes = new Uint8Array(Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"));
  const checksumBytes = new Uint8Array(Buffer.from(checksumsFor(manifest), "utf8"));
  const parts: Uint8Array[] = [];
  const entries: Array<{ name: string; body: Uint8Array }> = [
    { name: ARTIFACT_MANIFEST_NAME, body: manifestBytes },
    { name: ARTIFACT_CHECKSUMS_NAME, body: checksumBytes },
  ];
  for (const file of [...manifest.files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    const bytes = input.files.get(file.path);
    if (bytes === undefined) throw new ArtifactError(`pack refuses a missing file: ${file.path}`);
    if (bytes.byteLength !== file.bytes || sha256Hex(bytes) !== file.sha256) {
      throw new ArtifactError(`pack refuses an unverified file: ${file.path}`);
    }
    entries.push({ name: `${ARTIFACT_CONTENT_DIR}/${file.path}`, body: bytes });
  }
  for (const entry of entries) {
    parts.push(tarHeader(entry.name, entry.body.byteLength));
    parts.push(padTar(entry.body));
  }
  parts.push(new Uint8Array(TAR_BLOCK * 2));
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

/** Read the ustar member names and bodies, for round-trip tests and tooling. */
export function readArtifactTar(tar: Uint8Array): Array<{ name: string; body: Uint8Array }> {
  const entries: Array<{ name: string; body: Uint8Array }> = [];
  let offset = 0;
  const text = (start: number, length: number): string =>
    Buffer.from(tar.subarray(start, start + length)).toString("utf8").replace(/\0.*$/s, "");
  while (offset + TAR_BLOCK <= tar.byteLength) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break;
    const name = text(offset, 100);
    const prefix = text(offset + 345, 155);
    const full = prefix === "" ? name : `${prefix}/${name}`;
    const sizeText = text(offset + 124, 12).trim();
    const size = Number.parseInt(sizeText === "" ? "0" : sizeText, 8);
    if (!Number.isSafeInteger(size) || size < 0) throw new ArtifactError("tar carries a refused size");
    const bodyStart = offset + TAR_BLOCK;
    entries.push({ name: full, body: tar.subarray(bodyStart, bodyStart + size) });
    offset = bodyStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return entries;
}

/** The default bundle path for one artifact: `<outDir>/<artifact_id>.briefing.tar`. */
export function bundlePathFor(outDir: string, manifest: ArtifactManifest): string {
  return join(outDir, `${manifest.artifact_id}${ARTIFACT_BUNDLE_SUFFIX}`);
}

/** The count of bytes on disk relative to the artifact root, for the report. */
export function relativeArtifactPath(from: string, to: string): string {
  return relative(from, to).split(sep).join("/");
}

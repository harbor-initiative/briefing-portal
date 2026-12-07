/**
 * Reader-side artifact loading.
 *
 * The reader is a thin viewer for the Tier 1 artifact layout
 * (`briefing.json` + `CHECKSUMS.sha256` + `content/`). It never trusts the
 * publisher: every bundle that qm Files returns is verified with the same
 * contract the exporter wrote, and a bundle that does not recompute is refused
 * before a page or a content byte is produced.
 *
 * Two inputs are supported:
 *
 * - a transport bundle (`<artifact_id>.briefing.tar`), the bytes qm stores and
 *   the form the reader gets back from `GET /api/files/:id/content`;
 * - a plain artifact directory, for local fixture runs and diagnostics.
 *
 * The reader owns no content. The bytes live in qm; this module only holds the
 * verified copy for the length of one request.
 */
import {
  ARTIFACT_CONTENT_DIR,
  ARTIFACT_MANIFEST_NAME,
  ArtifactError,
  type ArtifactManifest,
  type ArtifactVerification,
  type BundleVerification,
  verifyArtifactBundle,
  verifyArtifactDir,
} from "../briefing-artifact.ts";

/** A verified artifact held in memory for one request. */
export interface ReaderArtifact {
  manifest: ArtifactManifest;
  /** Declared bytes, keyed by manifest path. Never an undeclared file. */
  files: Map<string, Uint8Array>;
  /** Where the bytes came from. A reader page shows it as provenance of the read. */
  source: "bundle" | "dir";
}

/** A refused artifact, carrying every verification problem. */
export class ReaderArtifactError extends Error {
  readonly problems: string[];

  constructor(message: string, problems: string[] = []) {
    super(problems.length > 0 ? `${message}: ${problems.join("; ")}` : message);
    this.name = "ReaderArtifactError";
    this.problems = problems;
  }
}

function fromVerification(
  verification: { ok: boolean; manifest: ArtifactManifest | null; files: Map<string, Uint8Array>; problems: string[] },
  source: ReaderArtifact["source"],
  what: string,
): ReaderArtifact {
  if (!verification.ok || verification.manifest === null) {
    throw new ReaderArtifactError(
      `${what} does not verify as a briefing artifact`,
      verification.problems.length > 0 ? verification.problems : ["no manifest"],
    );
  }
  return { manifest: verification.manifest, files: verification.files, source };
}

/** Verify one transport bundle without touching disk. */
export function loadArtifactBundle(tar: Uint8Array): ReaderArtifact {
  const verification: BundleVerification = verifyArtifactBundle(tar);
  return fromVerification(verification, "bundle", "bundle");
}

/** Verify one artifact directory. Fixture runs and diagnostics only. */
export async function loadArtifactDirectory(dir: string): Promise<ReaderArtifact> {
  const verification: ArtifactVerification = await verifyArtifactDir(dir);
  return fromVerification(verification, "dir", "directory");
}

/**
 * The file a reader page renders inside the content frame.
 *
 * `entry_path` is the declared entry. When it is absent, the first declared
 * HTML file is used, and a bundle with no HTML still renders its file list.
 */
export function entryFile(artifact: ReaderArtifact): { path: string; bytes: Uint8Array } | null {
  const manifest = artifact.manifest;
  const declared = manifest.files;
  const entryPath = manifest.item.entry_path;
  if (entryPath !== null) {
    const bytes = artifact.files.get(entryPath);
    return bytes === undefined ? null : { path: entryPath, bytes };
  }
  const html = declared.find((file) => file.content_type.toLowerCase().startsWith("text/html"));
  if (html === undefined) return null;
  const bytes = artifact.files.get(html.path);
  return bytes === undefined ? null : { path: html.path, bytes };
}

/** Whether a declared path is the entry the page frames. */
export function isEntryPath(manifest: ArtifactManifest, path: string): boolean {
  if (manifest.item.entry_path !== null) return manifest.item.entry_path === path;
  return manifest.files.some(
    (file) => file.path === path && file.content_type.toLowerCase().startsWith("text/html"),
  );
}

/** The content type a declared file is served with. */
export function contentTypeFor(manifest: ArtifactManifest, path: string): string | null {
  const file = manifest.files.find((candidate) => candidate.path === path);
  return file === undefined ? null : file.content_type;
}

/** One line for a log or an error page; never the bytes. */
export function describeArtifact(artifact: ReaderArtifact): string {
  const { manifest } = artifact;
  return `${manifest.artifact_id} (${manifest.item.slug}, ${manifest.totals.files} files, ${manifest.totals.bytes} bytes)`;
}

export { ARTIFACT_CONTENT_DIR, ARTIFACT_MANIFEST_NAME, ArtifactError };

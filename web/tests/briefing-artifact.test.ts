/**
 * Briefing artifact export: layout, checksums, determinism and refusals.
 *
 * The fixture in `tests/fixtures/briefing-artifact/` is one real-shape brief:
 * a synthetic semantic report with three declared files (HTML, stylesheet and
 * SVG asset), a published item, an immutable changeset and agent provenance.
 * The fixture's own digests are checked here too, so a fixture edit cannot
 * weaken a test silently.
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ARTIFACT_CHECKSUMS_NAME,
  ARTIFACT_MANIFEST_NAME,
  ARTIFACT_SCHEMA,
  ArtifactError,
  buildManifest,
  canonicalJson,
  checksumsFor,
  packArtifactTar,
  readArtifactTar,
  sha256Hex,
  verifyArtifactBundle,
  verifyArtifactDir,
  writeArtifact,
  type ArtifactManifest,
  type ArtifactSource,
  type PortalChangesetFile,
} from "../lib/briefing-artifact";

type FixtureExport = {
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
    contentKind: string;
    schemaVersion: number | null;
    entryPath: string | null;
    publishedAt: string | null;
    createdAt: string | null;
  };
  changeset: {
    id: string;
    createdAt: string | null;
    provenance: {
      runId: string | null;
      model: string | null;
      promptHash: string | null;
      patternSlug: string | null;
      patternVersion: number | null;
    };
    files: Array<{
      path: string;
      blob_key: string;
      sha256: string;
      bytes: number;
      contentType: string;
      change: string;
    }>;
  };
};

const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures/briefing-artifact");
const created: string[] = [];

afterEach(async () => {
  while (created.length > 0) {
    const dir = created.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function loadFixture(): Promise<{ source: ArtifactSource; export: FixtureExport; blobs: Map<string, Uint8Array> }> {
  const raw = JSON.parse(await readFile(join(FIXTURE_DIR, "portal-export.json"), "utf8")) as FixtureExport;
  const blobs = new Map<string, Uint8Array>();
  const files: PortalChangesetFile[] = [];
  for (const file of raw.changeset.files) {
    const bytes = new Uint8Array(await readFile(join(FIXTURE_DIR, "content", file.path)));
    blobs.set(file.path, bytes);
    files.push({
      path: file.path,
      blobKey: file.blob_key,
      sha256: file.sha256,
      bytes: file.bytes,
      contentType: file.contentType,
      change: file.change,
    });
  }
  return {
    export: raw,
    source: {
      item: { ...raw.item },
      changeset: {
        id: raw.changeset.id,
        createdAt: raw.changeset.createdAt,
        provenance: { ...raw.changeset.provenance },
        files,
      },
    },
    blobs,
  };
}

async function outDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `${prefix}-`));
  created.push(dir);
  return dir;
}

function collectKeys(value: unknown, keys: string[] = []): string[] {
  if (value === null || typeof value !== "object") return keys;
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, keys);
    return keys;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    keys.push(key);
    collectKeys(entry, keys);
  }
  return keys;
}

describe("the fixture brief", () => {
  it("declares the real digests of its own content bytes", async () => {
    const { export: fixture } = await loadFixture();
    expect(fixture.changeset.files.length).toBe(3);
    for (const file of fixture.changeset.files) {
      const bytes = await readFile(join(FIXTURE_DIR, "content", file.path));
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(file.sha256);
      expect(bytes.byteLength).toBe(file.bytes);
    }
  });
});

describe("buildManifest", () => {
  it("produces a deterministic manifest and artifact id from one item and changeset", async () => {
    const { source } = await loadFixture();
    const first = buildManifest(source);
    const second = buildManifest(source);
    expect(second).toEqual(first);
    expect(first.schema).toBe(ARTIFACT_SCHEMA);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(first.artifact_id).toBe(`bf-${first.digest.slice(0, 32)}`);
    expect(first.files.map((file) => file.path)).toEqual([
      "artifact.css",
      "assets/scorecard.svg",
      "document.html",
    ]);
    expect(first.totals.files).toBe(3);
    expect(first.totals.bytes).toBe(
      first.files.reduce((sum, file) => sum + file.bytes, 0),
    );
  });

  it("carries no storage key, actor, share token or reader state", async () => {
    const { source } = await loadFixture();
    const manifest = buildManifest(source);
    const keys = collectKeys(manifest);
    for (const refused of [
      "blob_key",
      "blobKey",
      "actor_id",
      "actorId",
      "created_by",
      "createdBy",
      "token",
      "token_hash",
      "share",
      "shares",
      "email",
      "user_id",
      "session",
      "notes",
    ]) {
      expect(keys).not.toContain(refused);
    }
    const text = canonicalJson(manifest);
    expect(text).not.toContain(source.changeset.files[0]?.blobKey);
  });

  it("refuses a draft unless the export allows it, and always refuses an archived item", async () => {
    const { source } = await loadFixture();
    const draft: ArtifactSource = { ...source, item: { ...source.item, status: "draft" } };
    expect(() => buildManifest(draft)).toThrow(/allowDraft/);
    expect(() => buildManifest(draft, { allowDraft: true })).not.toThrow();
    const archived: ArtifactSource = { ...source, item: { ...source.item, status: "archived" } };
    expect(() => buildManifest(archived, { allowDraft: true })).toThrow(/archived/);
  });

  it("refuses a path traversal, a duplicate path and an entry path that is not declared", async () => {
    const { source } = await loadFixture();
    const first = source.changeset.files[0] as PortalChangesetFile;
    const traversal: ArtifactSource = {
      ...source,
      changeset: { ...source.changeset, files: [{ ...first, path: "../escape.html" }] },
    };
    expect(() => buildManifest(traversal)).toThrow(/refused/);
    const duplicate: ArtifactSource = {
      ...source,
      changeset: { ...source.changeset, files: [first, { ...first }] },
    };
    expect(() => buildManifest(duplicate)).toThrow(/duplicate/);
    const badEntry: ArtifactSource = {
      ...source,
      item: { ...source.item, entryPath: "missing.html" },
    };
    expect(() => buildManifest(badEntry)).toThrow(/not a declared file/);
  });
});

describe("writeArtifact and verifyArtifactDir", () => {
  it("writes a verifiable artifact with a checksum file and matching bytes", async () => {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact");
    const written = await writeArtifact({ source, outDir: root, blobs });
    expect(written.dir.endsWith(written.manifest.artifact_id)).toBe(true);
    const verified = await verifyArtifactDir(written.dir);
    expect(verified.problems).toEqual([]);
    expect(verified.ok).toBe(true);
    expect(verified.manifest?.digest).toBe(written.manifest.digest);
    expect(verified.files.size).toBe(3);

    const checksums = await readFile(join(written.dir, ARTIFACT_CHECKSUMS_NAME), "utf8");
    expect(checksums).toBe(checksumsFor(written.manifest));
    expect(checksums).toContain(`  content/document.html`);

    const manifestText = await readFile(join(written.dir, ARTIFACT_MANIFEST_NAME), "utf8");
    expect(manifestText.endsWith("\n")).toBe(true);
    expect(JSON.parse(manifestText)).toEqual(written.manifest);

    const onDisk = await readdir(join(written.dir, "content"));
    expect(onDisk.sort()).toEqual(["artifact.css", "assets", "document.html"]);
  });

  it("rebuilds the identical manifest and archive from the same item and changeset", async () => {
    const { source, blobs } = await loadFixture();
    const firstRoot = await outDir("briefing-artifact-a");
    const secondRoot = await outDir("briefing-artifact-b");
    const first = await writeArtifact({ source, outDir: firstRoot, blobs });
    const second = await writeArtifact({ source, outDir: secondRoot, blobs });
    expect(second.manifest).toEqual(first.manifest);
    expect(await readFile(join(first.dir, ARTIFACT_MANIFEST_NAME), "utf8")).toBe(
      await readFile(join(second.dir, ARTIFACT_MANIFEST_NAME), "utf8"),
    );
    const tarA = packArtifactTar({ manifest: first.manifest, files: first.bytes });
    const tarB = packArtifactTar({ manifest: second.manifest, files: second.bytes });
    expect(sha256Hex(tarA)).toBe(sha256Hex(tarB));
    expect(Buffer.from(tarA).equals(Buffer.from(tarB))).toBe(true);
  });

  it("refuses an existing directory without --force and replaces it with --force", async () => {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact-force");
    const first = await writeArtifact({ source, outDir: root, blobs });
    await expect(writeArtifact({ source, outDir: root, blobs })).rejects.toBeInstanceOf(ArtifactError);
    const second = await writeArtifact({ source, outDir: root, blobs, force: true });
    expect(second.manifest.digest).toBe(first.manifest.digest);
  });

  it("refuses bytes that do not match the declared changeset", async () => {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact-bytes");
    const original = blobs.get("document.html") as Uint8Array;
    const flipped = new Uint8Array(original);
    flipped[0] = (flipped[0] ?? 0) ^ 0xff;
    const tampered = new Map(blobs);
    tampered.set("document.html", flipped);
    await expect(writeArtifact({ source, outDir: root, blobs: tampered })).rejects.toThrow(/sha256 mismatch/);
    const incomplete = new Map(blobs);
    incomplete.delete("artifact.css");
    await expect(writeArtifact({ source, outDir: root, blobs: incomplete })).rejects.toThrow(/no bytes/);
    const extra = new Map(blobs);
    extra.set("extra.txt", new Uint8Array([1]));
    await expect(writeArtifact({ source, outDir: root, blobs: extra })).rejects.toThrow(/undeclared/);
  });
});

describe("verifyArtifactDir refusals", () => {
  async function written(): Promise<{ dir: string; manifest: ArtifactManifest }> {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact-tamper");
    const written = await writeArtifact({ source, outDir: root, blobs });
    return { dir: written.dir, manifest: written.manifest };
  }

  it("reports a tampered content file", async () => {
    const { dir } = await written();
    await writeFile(join(dir, "content", "document.html"), "<article>changed</article>\n");
    const verified = await verifyArtifactDir(dir);
    expect(verified.ok).toBe(false);
    expect(verified.problems.join(" ")).toMatch(/sha256 mismatch for document.html/);
  });

  it("reports a missing content file and an undeclared extra file", async () => {
    const { dir } = await written();
    await rm(join(dir, "content", "artifact.css"));
    await writeFile(join(dir, "content", "stray.txt"), "stray\n");
    const verified = await verifyArtifactDir(dir);
    expect(verified.ok).toBe(false);
    expect(verified.problems.join(" ")).toMatch(/missing content file: artifact.css/);
    expect(verified.problems.join(" ")).toMatch(/undeclared file under content\/: stray.txt/);
  });

  it("reports a manifest whose digest does not recompute", async () => {
    const { dir, manifest } = await written();
    const forged = { ...manifest, title: "forged", digest: "0".repeat(64) };
    await writeFile(join(dir, ARTIFACT_MANIFEST_NAME), `${JSON.stringify(forged, null, 2)}\n`);
    const verified = await verifyArtifactDir(dir);
    expect(verified.ok).toBe(false);
    expect(verified.problems.join(" ")).toMatch(/digest does not recompute|artifact_id does not match/);
  });
});

describe("the transport archive", () => {
  it("packs a deterministic tar whose members re-read to the same bytes", async () => {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact-tar");
    const written = await writeArtifact({ source, outDir: root, blobs });
    const tar = packArtifactTar({ manifest: written.manifest, files: written.bytes });
    const entries = readArtifactTar(tar);
    expect(entries.map((entry) => entry.name)).toEqual([
      ARTIFACT_MANIFEST_NAME,
      ARTIFACT_CHECKSUMS_NAME,
      "content/artifact.css",
      "content/assets/scorecard.svg",
      "content/document.html",
    ]);
    const manifestEntry = entries.find((entry) => entry.name === ARTIFACT_MANIFEST_NAME);
    expect(JSON.parse(Buffer.from(manifestEntry?.body ?? []).toString("utf8"))).toEqual(written.manifest);
    for (const file of written.manifest.files) {
      const entry = entries.find((candidate) => candidate.name === `content/${file.path}`);
      expect(entry).toBeDefined();
      expect(sha256Hex(entry?.body as Uint8Array)).toBe(file.sha256);
    }
  });

  it("refuses to pack an unverified file", async () => {
    const { source, blobs } = await loadFixture();
    const manifest = buildManifest(source);
    const forged = new Map(blobs);
    forged.set("document.html", new TextEncoder().encode("<article>changed</article>"));
    expect(() => packArtifactTar({ manifest, files: forged })).toThrow(/unverified/);
  });
});

/** Rebuild a ustar archive from arbitrary members, independent of the exporter. */
function buildTar(members: ReadonlyArray<{ name: string; body: Uint8Array }>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const member of members) {
    const header = new Uint8Array(512);
    header.set(Buffer.from(member.name, "utf8").subarray(0, 100), 0);
    header.set(Buffer.from(`${member.body.byteLength.toString(8).padStart(11, "0")}\0`, "ascii"), 124);
    header[156] = 0x30;
    header.set(Buffer.from("ustar\0", "ascii"), 257);
    header.set(Buffer.from("00", "ascii"), 263);
    header.fill(0x20, 148, 156);
    let checksum = 0;
    for (const byte of header) checksum += byte;
    header.set(Buffer.from(checksum.toString(8).padStart(6, "0"), "ascii"), 148);
    const padded = new Uint8Array(Math.ceil(member.body.byteLength / 512) * 512);
    padded.set(member.body, 0);
    blocks.push(header, padded);
  }
  blocks.push(new Uint8Array(1024));
  const out = new Uint8Array(blocks.reduce((sum, block) => sum + block.byteLength, 0));
  let offset = 0;
  for (const block of blocks) {
    out.set(block, offset);
    offset += block.byteLength;
  }
  return out;
}

describe("the transport bundle verifier", () => {
  async function verifiedBundle(): Promise<{ tar: Uint8Array; manifest: ArtifactManifest }> {
    const { source, blobs } = await loadFixture();
    const root = await outDir("briefing-artifact-bundle");
    const written = await writeArtifact({ source, outDir: root, blobs });
    return { tar: packArtifactTar({ manifest: written.manifest, files: written.bytes }), manifest: written.manifest };
  }

  it("verifies a bundle and returns the manifest and every declared file", async () => {
    const { tar, manifest } = await verifiedBundle();
    const verified = verifyArtifactBundle(tar);
    expect(verified.ok).toBe(true);
    expect(verified.problems).toEqual([]);
    expect(verified.manifest).toEqual(manifest);
    expect([...verified.files.keys()].sort()).toEqual(["artifact.css", "assets/scorecard.svg", "document.html"]);
    for (const file of manifest.files) {
      expect(sha256Hex(verified.files.get(file.path) as Uint8Array)).toBe(file.sha256);
    }
  });

  it("refuses an empty, non-tar or tampered bundle", async () => {
    expect(verifyArtifactBundle(new Uint8Array(0)).problems.join(" ")).toMatch(/carries no members/);
    const { tar } = await verifiedBundle();
    const members = readArtifactTar(tar).map((entry) => ({ ...entry }));
    const html = members.find((entry) => entry.name === "content/document.html");
    expect(html).toBeDefined();
    (html as { body: Uint8Array }).body = new TextEncoder().encode("<article>changed</article>");
    const verified = verifyArtifactBundle(buildTar(members));
    expect(verified.ok).toBe(false);
    expect(verified.problems.join(" ")).toMatch(/sha256 mismatch for document\.html|byte count mismatch for document\.html/);
  });

  it("refuses a missing content member and an undeclared member", async () => {
    const { tar } = await verifiedBundle();
    const members = readArtifactTar(tar);
    const missing = members.filter((entry) => entry.name !== "content/artifact.css");
    expect(verifyArtifactBundle(buildTar(missing)).problems.join(" ")).toMatch(/missing content member: content\/artifact\.css/);
    const undeclared = [...members, { name: "content/secret.txt", body: new TextEncoder().encode("x") }];
    expect(verifyArtifactBundle(buildTar(undeclared)).problems.join(" ")).toMatch(/undeclared content member/);
  });

  it("refuses a forged digest and a checksum file that does not match", async () => {
    const { tar } = await verifiedBundle();
    const members = readArtifactTar(tar).map((entry) => ({ ...entry }));
    const manifestEntry = members.find((entry) => entry.name === ARTIFACT_MANIFEST_NAME);
    expect(manifestEntry).toBeDefined();
    const forged = JSON.parse(Buffer.from((manifestEntry as { body: Uint8Array }).body).toString("utf8")) as ArtifactManifest;
    forged.digest = "0".repeat(64);
    (manifestEntry as { body: Uint8Array }).body = new TextEncoder().encode(`${JSON.stringify(forged, null, 2)}\n`);
    const forgedProblems = verifyArtifactBundle(buildTar(members)).problems.join(" ");
    expect(forgedProblems).toMatch(/artifact_id does not match the digest/);
    expect(forgedProblems).toMatch(/digest does not recompute/);

    const { tar: clean } = await verifiedBundle();
    const altered = readArtifactTar(clean).map((entry) => ({ ...entry }));
    const checksums = altered.find((entry) => entry.name === ARTIFACT_CHECKSUMS_NAME);
    expect(checksums).toBeDefined();
    (checksums as { body: Uint8Array }).body = new TextEncoder().encode("0".repeat(64) + "  content/document.html\n");
    expect(verifyArtifactBundle(buildTar(altered)).problems.join(" ")).toMatch(/CHECKSUMS\.sha256 does not match/);
  });
});

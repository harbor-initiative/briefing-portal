import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { DEMO_ITEMS } from "../scripts/demo-content";
import { DEMO_CORPUS } from "../scripts/demo-corpus";
import { demoChangesetDigest, type DbFile } from "../scripts/demo-seed-lib";

const CORPUS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "demo-pages",
  "html-effectiveness",
);
const PUBLIC_DIR = path.resolve(CORPUS_DIR, "../..", "public");

const bySlug = new Map(DEMO_CORPUS.map((item) => [item.slug, item]));
const incident = bySlug.get("html-effectiveness-incident-report")!;
const explainer = bySlug.get("html-effectiveness-consistent-hashing")!;
const incidentBody = incident.files[0].body;
const explainerBody = explainer.files[0].body;

describe("html-effectiveness demo corpus", () => {
  it("has exactly the two adapted pages with the expected kinds", () => {
    expect(DEMO_CORPUS).toHaveLength(2);
    expect(incident.contentKind).toBe("legacy");
    expect(incident.interactive).toBe(false);
    expect(explainer.contentKind).toBe("interactive");
    expect(explainer.interactive).toBe(true);
    expect(DEMO_ITEMS).toHaveLength(8);
    expect(DEMO_ITEMS.filter((item) => bySlug.has(item.slug))).toHaveLength(2);
  });

  it("keeps every corpus body free of external http(s) requests", () => {
    for (const item of DEMO_CORPUS) {
      for (const file of item.files) {
        expect(file.body).not.toMatch(/https?:\/\//i);
      }
    }
  });

  it("keeps its files in the tracked corpus rather than web/public", () => {
    expect(CORPUS_DIR.startsWith(PUBLIC_DIR + path.sep)).toBe(false);
    for (const name of [
      "12-incident-report.html",
      "15-research-concept-explainer.html",
      "ATTRIBUTION.md",
      "LICENSE",
    ]) {
      expect(existsSync(path.join(CORPUS_DIR, name))).toBe(true);
    }
    for (const item of DEMO_CORPUS) {
      expect(item.entryPath).toBe("index.html");
      expect(item.files.some((file) => file.path === item.entryPath)).toBe(true);
      for (const file of item.files) {
        expect(path.isAbsolute(file.path)).toBe(false);
        expect(file.path.split("/")).not.toContain("..");
      }
    }
  });

  it("marks only the explainer as script-bearing", () => {
    expect(incidentBody).not.toMatch(/<script[\s>]/i);
    expect(explainerBody).toMatch(/<script[\s>]/i);
  });
});

describe("demo changeset identity", () => {
  const file = (filePath: string, body: string): DbFile => ({
    path: filePath,
    blob_key: `demo/example/${filePath}`,
    sha256: createHash("sha256").update(body).digest("hex"),
    bytes: Buffer.byteLength(body),
    contentType: "text/html; charset=utf-8",
    change: "added",
  });
  const item = (dbFiles: DbFile[]) => ({
    dbFiles,
    blocks: [{ id: "summary", kind: "summary" as const }],
    contentKind: "legacy" as const,
  });

  it("reuses one digest for identical content regardless of file order", () => {
    const index = file("index.html", "one");
    const notes = file("notes.txt", "two");
    expect(demoChangesetDigest(item([index, notes]), null)).toBe(
      demoChangesetDigest(item([notes, index]), null),
    );
  });

  it("changes the digest when a file body changes", () => {
    expect(demoChangesetDigest(item([file("index.html", "one")]), null)).not.toBe(
      demoChangesetDigest(item([file("index.html", "two")]), null),
    );
  });

  it("changes the digest with the content kind or schema version", () => {
    const files = [file("index.html", "one")];
    expect(demoChangesetDigest(item(files), null)).not.toBe(
      demoChangesetDigest({ ...item(files), contentKind: "semantic" }, null),
    );
    expect(demoChangesetDigest(item(files), null)).not.toBe(
      demoChangesetDigest(item(files), 1),
    );
  });
});

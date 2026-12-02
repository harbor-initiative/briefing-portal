import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CONTENT_TYPES } from "../lib/content-contract";
import {
  DEMO_COLLECTIONS,
  DEMO_HTML_EFFECTIVENESS_COLLECTION,
  DEMO_ITEMS,
} from "../scripts/demo-content";
import { DEMO_CORPUS } from "../scripts/demo-corpus";
import { demoChangesetDigest, type DbFile } from "../scripts/demo-seed-lib";

const CORPUS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "demo-pages",
  "html-effectiveness",
);
const PUBLIC_DIR = path.resolve(CORPUS_DIR, "../..", "public");

const SOURCE_COMMIT = "1787245d94aa680edf18b52027e3f859032776ba";

const NUMBERED_SOURCES = [
  "01-exploration-code-approaches.html",
  "02-exploration-visual-designs.html",
  "03-code-review-pr.html",
  "04-code-understanding.html",
  "05-design-system.html",
  "06-component-variants.html",
  "07-prototype-animation.html",
  "08-prototype-interaction.html",
  "09-slide-deck.html",
  "10-svg-illustrations.html",
  "11-status-report.html",
  "12-incident-report.html",
  "13-flowchart-diagram.html",
  "14-research-feature-explainer.html",
  "15-research-concept-explainer.html",
  "16-implementation-plan.html",
  "17-pr-writeup.html",
  "18-editor-triage-board.html",
  "19-editor-feature-flags.html",
  "20-editor-prompt-tuner.html",
];

const UNKNOWN_SOURCES = [
  "01-blindspot-pass.html",
  "02-color-grading-explainer.html",
  "03-design-directions.html",
  "04-toolbar-mock.html",
  "05-churn-brainstorm.html",
  "06-interview.html",
  "07-reference-port.html",
  "08-implementation-plan.html",
  "09-implementation-notes.html",
  "10-pitch-doc.html",
  "11-change-quiz.html",
].map((name) => `unknowns/${name}`);

const EXPECTED_SOURCES = [...NUMBERED_SOURCES, ...UNKNOWN_SOURCES];

const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
const DISPLAY_URL = "https://brief.harborgovcon.com";

const bySlug = new Map(DEMO_CORPUS.map((item) => [item.slug, item]));
const bodies = DEMO_CORPUS.map((item) => ({
  slug: item.slug,
  body: item.files[0].body,
}));

describe("html-effectiveness demo corpus", () => {
  it("seeds all 31 source pages as items", () => {
    expect(DEMO_CORPUS).toHaveLength(31);
    expect(new Set(DEMO_CORPUS.map((item) => item.slug)).size).toBe(31);
    expect(
      DEMO_CORPUS.map((item) => item.provenance?.originalPath),
    ).toEqual(EXPECTED_SOURCES);
    expect(DEMO_ITEMS.filter((item) => bySlug.has(item.slug))).toHaveLength(31);
    expect(DEMO_ITEMS.length).toBe(37);
  });

  it("derives every slug from the source stem with unknowns namespaced", () => {
    for (const item of DEMO_CORPUS) {
      const original = String(item.provenance?.originalPath);
      const stem = path.basename(original, ".html");
      const expected = original.startsWith("unknowns/")
        ? `html-effectiveness-unknown-${stem}`
        : `html-effectiveness-${stem}`;
      expect(item.slug).toBe(expected);
      expect(item.slug).toMatch(/^html-effectiveness-(unknown-)?[a-z0-9-]+$/);
    }
  });

  it("classifies 25 script-bearing pages as interactive and 6 as static", () => {
    const interactive = DEMO_CORPUS.filter((item) => item.interactive);
    const staticItems = DEMO_CORPUS.filter((item) => !item.interactive);
    expect(interactive).toHaveLength(25);
    expect(staticItems).toHaveLength(6);

    for (const { slug, body } of bodies) {
      const item = bySlug.get(slug)!;
      const hasScript = /<script[\s>]/i.test(body);
      expect(item.interactive).toBe(hasScript);
      expect(item.contentKind).toBe(hasScript ? "interactive" : "legacy");
      expect(item.tags).toContain(item.contentKind);
      expect(CONTENT_TYPES).toContain(item.type);
    }

    for (const { body } of bodies) {
      if (/<script[\s>]/i.test(body)) continue;
      expect(body).not.toMatch(/<form[\s>]/i);
    }
  });

  it("keeps every corpus body free of external http(s) requests", () => {
    const allowedUrls = new Set([SVG_NAMESPACE, DISPLAY_URL]);
    for (const { slug, body } of bodies) {
      for (const match of body.matchAll(/https?:\/\/[^"' )<]+/g)) {
        expect(allowedUrls.has(match[0]), `${slug}: ${match[0]}`).toBe(true);
      }

      expect(body, slug).not.toMatch(
        /\b(?:src|href|action|srcset)\s*=\s*["'](?:https?:)?\/\//i,
      );
      expect(body, slug).not.toMatch(/url\(\s*["']?(?:https?:)?\/\//i);
      expect(body, slug).not.toMatch(
        /@import\s+(?:url\()?["']?(?:https?:)?\/\//i,
      );
    }
  });

  it("preserves the original filenames, license and attribution", () => {
    for (const source of EXPECTED_SOURCES) {
      expect(existsSync(path.join(CORPUS_DIR, source))).toBe(true);
    }
    for (const name of ["ATTRIBUTION.md", "LICENSE", "index.html"]) {
      expect(existsSync(path.join(CORPUS_DIR, name))).toBe(true);
    }
    expect(existsSync(path.join(CORPUS_DIR, "unknowns", "index.html"))).toBe(
      true,
    );
    expect(existsSync(path.join(CORPUS_DIR, "README.md"))).toBe(false);

    for (const item of DEMO_CORPUS) {
      expect(item.category).toBe("HTML effectiveness");
      expect(item.entryPath).toBe("index.html");
      expect(item.mime).toBe("text/html");
      expect(item.files).toHaveLength(1);
      expect(item.files[0].path).toBe("index.html");
      expect(item.files[0].contentType).toBe("text/html");
      expect(item.provenance?.commit).toBe(SOURCE_COMMIT);
      expect(item.provenance?.license).toBe("Apache-2.0");
      expect(item.provenance?.copyright).toBe("Copyright 2026 Anthropic PBC");
      expect(item.files[0].body.startsWith(
        "<!-- Copyright 2026 Anthropic PBC · SPDX-License-Identifier: Apache-2.0 -->",
      )).toBe(true);
      expect(item.files[0].body).not.toMatch(/acme|claude/i);
    }
  });

  it("tracks the corpus outside web/public and keeps bundle paths relative", () => {
    expect(CORPUS_DIR.startsWith(PUBLIC_DIR + path.sep)).toBe(false);
    for (const item of DEMO_CORPUS) {
      expect(item.files.some((file) => file.path === item.entryPath)).toBe(true);
      for (const file of item.files) {
        expect(path.isAbsolute(file.path)).toBe(false);
        expect(file.path.split("/")).not.toContain("..");
      }
    }
  });

  it("copies the index pages but does not seed them as standalone items", () => {
    const originalPaths = DEMO_CORPUS.map((item) =>
      String(item.provenance?.originalPath),
    );
    expect(originalPaths).not.toContain("index.html");
    expect(originalPaths).not.toContain("unknowns/index.html");
    expect(DEMO_CORPUS.map((item) => item.slug)).not.toContain(
      "html-effectiveness-index",
    );
  });

  it("exports an ordered collection descriptor for the seeder", () => {
    expect(DEMO_HTML_EFFECTIVENESS_COLLECTION.name).toBe("HTML effectiveness");
    expect(DEMO_HTML_EFFECTIVENESS_COLLECTION.query).toEqual({
      category: "HTML effectiveness",
      sort: "title",
    });
    expect(DEMO_HTML_EFFECTIVENESS_COLLECTION.members).toEqual(
      DEMO_CORPUS.map((item) => item.slug),
    );
    expect(DEMO_HTML_EFFECTIVENESS_COLLECTION.members).toHaveLength(31);
  });

  it("exports stable collection descriptors with ordered members", () => {
    expect(DEMO_COLLECTIONS.map((collection) => collection.slug)).toEqual([
      "demo-library",
      "html-effectiveness",
    ]);
    expect(
      new Set(DEMO_COLLECTIONS.map((collection) => collection.slug)).size,
    ).toBe(DEMO_COLLECTIONS.length);

    const library = DEMO_COLLECTIONS[0]!;
    const html = DEMO_COLLECTIONS[1]!;
    expect(library.name).toBe("Demo library");
    expect(library.members).toEqual(DEMO_ITEMS.map((item) => item.slug));
    expect(library.members).toHaveLength(37);
    expect(html.name).toBe("HTML effectiveness");
    expect(html.members).toEqual(DEMO_CORPUS.map((item) => item.slug));
    expect(html.members).toHaveLength(31);

    const known = new Set(DEMO_ITEMS.map((item) => item.slug));
    for (const collection of DEMO_COLLECTIONS) {
      for (const slug of collection.members) {
        expect(known.has(slug), `${collection.slug}: ${slug}`).toBe(true);
      }
    }

    const synthetic = DEMO_ITEMS.map((item) => item.slug).filter(
      (slug) => !bySlug.has(slug),
    );
    expect(synthetic).toHaveLength(6);
    for (const slug of synthetic) {
      expect(html.members).not.toContain(slug);
    }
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

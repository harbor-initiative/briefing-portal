/**
 * File-backed demo corpus.
 *
 * The two pages under `web/demo-pages/html-effectiveness/` are adapted from the
 * public Apache-2.0 `html-effectiveness` examples; see the ATTRIBUTION.md and
 * LICENSE files in that directory. This loader reads only that tracked corpus,
 * anchored to this module, so seeding never depends on the untracked
 * `reference/` checkout.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DemoItem } from "./demo-content";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const CORPUS_DIR = path.resolve(MODULE_DIR, "..", "demo-pages", "html-effectiveness");

const HTML_MIME = "text/html";
const ENTRY_PATH = "index.html";

const CORPUS_PROVENANCE = {
  demo: true,
  source: "html-effectiveness",
  repository: "ThariqS/html-effectiveness",
  commit: "1787245d94aa680edf18b52027e3f859032776ba",
  license: "Apache-2.0",
  copyright: "Copyright 2026 Anthropic PBC",
  adapted: true,
} as const;

/** Load the tracked HTML-effectiveness corpus as demo items. Synchronous by design. */
export function loadDemoCorpus(): DemoItem[] {
  const incidentFile = "12-incident-report.html";
  const explainerFile = "15-research-concept-explainer.html";
  return [
    {
      slug: "html-effectiveness-incident-report",
      title: "Incident report: elevated 502s on task sync",
      summary:
        "Adapted HTML-effectiveness incident report describing a task-sync outage, its timeline and remediation.",
      type: "report",
      category: "HTML effectiveness",
      tags: ["html-effectiveness", "legacy", "report"],
      contentKind: "legacy",
      interactive: false,
      entryPath: ENTRY_PATH,
      mime: HTML_MIME,
      blocks: [],
      files: [
        {
          path: ENTRY_PATH,
          body: readFileSync(path.join(CORPUS_DIR, incidentFile), "utf8"),
          contentType: HTML_MIME,
        },
      ],
      provenance: { ...CORPUS_PROVENANCE, originalPath: incidentFile },
    },
    {
      slug: "html-effectiveness-consistent-hashing",
      title: "Consistent hashing — an interactive explainer",
      summary:
        "Adapted HTML-effectiveness interactive explainer of consistent hashing, with an in-page script.",
      type: "explainer",
      category: "HTML effectiveness",
      tags: ["html-effectiveness", "interactive", "explainer"],
      contentKind: "interactive",
      interactive: true,
      entryPath: ENTRY_PATH,
      mime: HTML_MIME,
      blocks: [],
      files: [
        {
          path: ENTRY_PATH,
          body: readFileSync(path.join(CORPUS_DIR, explainerFile), "utf8"),
          contentType: HTML_MIME,
        },
      ],
      provenance: { ...CORPUS_PROVENANCE, originalPath: explainerFile },
    },
  ];
}

export const DEMO_CORPUS: readonly DemoItem[] = loadDemoCorpus();

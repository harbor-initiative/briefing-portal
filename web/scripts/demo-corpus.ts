/**
 * File-backed demo corpus.
 *
 * Every page under `web/demo-pages/html-effectiveness/` is adapted from the
 * public Apache-2.0 `html-effectiveness` examples; see the ATTRIBUTION.md and
 * LICENSE files in that directory. This loader reads only that tracked corpus,
 * anchored to this module, so seeding never depends on the untracked
 * `reference/` checkout.
 *
 * The 20 numbered pages and the 11 `unknowns/` pages are seeded as 31 items.
 * The two `index.html` browsing pages are tracked for attribution and local
 * browsing, but are not seeded as standalone items because their relative
 * links only resolve inside this directory.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ContentType } from "../lib/content-contract";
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

type CorpusSource = {
  /** Filename without the extension, in its tracked directory. */
  stem: string;
  /** Path relative to the corpus directory. */
  originalPath: string;
  unknown: boolean;
  title: string;
  summary: string;
  type: ContentType;
  tags: string[];
  interactive: boolean;
};

/**
 * Source order matches the browsing indexes: the 20 numbered examples first,
 * then the 11 `unknowns/` pages.
 */
const CORPUS_SOURCES: readonly CorpusSource[] = [
  {
    stem: "01-exploration-code-approaches",
    originalPath: "01-exploration-code-approaches.html",
    unknown: false,
    title: "Three ways to implement debounced search",
    summary:
      "Side-by-side comparison of three debounce approaches for a search input, with trade-offs and migration notes.",
    type: "explainer",
    tags: ["html-effectiveness", "legacy", "explainer", "exploration"],
    interactive: false,
  },
  {
    stem: "02-exploration-visual-designs",
    originalPath: "02-exploration-visual-designs.html",
    unknown: false,
    title: "Four visual directions for the “no tasks yet” state",
    summary:
      "Four empty-state directions rendered as live specimens, with a light and dark stage switch.",
    type: "design-system",
    tags: ["html-effectiveness", "interactive", "design-system", "exploration"],
    interactive: true,
  },
  {
    stem: "03-code-review-pr",
    originalPath: "03-code-review-pr.html",
    unknown: false,
    title: "PR #247 — Add optimistic updates to task list mutations",
    summary:
      "Code review of optimistic task updates, with blocking findings, a diff and a review checklist.",
    type: "code-review",
    tags: ["html-effectiveness", "interactive", "code-review"],
    interactive: true,
  },
  {
    stem: "04-code-understanding",
    originalPath: "04-code-understanding.html",
    unknown: false,
    title: "How authentication flows through the codebase",
    summary:
      "Annotated architecture walkthrough of cookie sessions and token verification across the request path.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "architecture"],
    interactive: true,
  },
  {
    stem: "05-design-system",
    originalPath: "05-design-system.html",
    unknown: false,
    title: "Harbor design system",
    summary:
      "Portable design-system reference covering tokens, type scale, buttons, badges, inputs and the accent palette.",
    type: "design-system",
    tags: ["html-effectiveness", "interactive", "design-system"],
    interactive: true,
  },
  {
    stem: "06-component-variants",
    originalPath: "06-component-variants.html",
    unknown: false,
    title: "Card variant matrix",
    summary:
      "Six structural card treatments with live controls for density, border and shadow.",
    type: "design-system",
    tags: ["html-effectiveness", "interactive", "design-system", "components"],
    interactive: true,
  },
  {
    stem: "07-prototype-animation",
    originalPath: "07-prototype-animation.html",
    unknown: false,
    title: "Task completed",
    summary:
      "Micro-interaction prototype for completing a task, with easing controls and replayable states.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "prototype"],
    interactive: true,
  },
  {
    stem: "08-prototype-interaction",
    originalPath: "08-prototype-interaction.html",
    unknown: false,
    title: "Sidebar drag-to-reorder",
    summary:
      "Throwaway drag-to-reorder sidebar built on native drag events, with no libraries.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "prototype"],
    interactive: true,
  },
  {
    stem: "09-slide-deck",
    originalPath: "09-slide-deck.html",
    unknown: false,
    title: "Platform Eng — Week of Mar 10",
    summary:
      "Weekly platform engineering deck covering shipped work, in-flight items and one decision ask.",
    type: "deck",
    tags: ["html-effectiveness", "interactive", "deck"],
    interactive: true,
  },
  {
    stem: "10-svg-illustrations",
    originalPath: "10-svg-illustrations.html",
    unknown: false,
    title: "Background jobs — header illustrations",
    summary:
      "Three hand-drawn SVG header illustrations for a docs section, each exportable standalone.",
    type: "design-system",
    tags: ["html-effectiveness", "interactive", "design-system", "illustration"],
    interactive: true,
  },
  {
    stem: "11-status-report",
    originalPath: "11-status-report.html",
    unknown: false,
    title: "Engineering Status — Week 11",
    summary:
      "Week 11 engineering status report with shipped, in-flight and at-risk work.",
    type: "report",
    tags: ["html-effectiveness", "legacy", "report", "status"],
    interactive: false,
  },
  {
    stem: "12-incident-report",
    originalPath: "12-incident-report.html",
    unknown: false,
    title: "INC-2025-0412 — Elevated 502s on task sync",
    summary:
      "Incident report on elevated 502s after a connection-pool limit change, with timeline and remediation.",
    type: "report",
    tags: ["html-effectiveness", "legacy", "report", "incident"],
    interactive: false,
  },
  {
    stem: "13-flowchart-diagram",
    originalPath: "13-flowchart-diagram.html",
    unknown: false,
    title: "What happens when you git push",
    summary:
      "Annotated deploy-pipeline flowchart whose steps expand to show commands, timings and short-circuits.",
    type: "diagram",
    tags: ["html-effectiveness", "interactive", "diagram", "deploy"],
    interactive: true,
  },
  {
    stem: "14-research-feature-explainer",
    originalPath: "14-research-feature-explainer.html",
    unknown: false,
    title: "How rate limiting works in harbor/api",
    summary:
      "Step-by-step explainer of API rate limiting with expandable code and response tabs.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "research"],
    interactive: true,
  },
  {
    stem: "15-research-concept-explainer",
    originalPath: "15-research-concept-explainer.html",
    unknown: false,
    title: "Consistent hashing, in one ring",
    summary:
      "Interactive consistent-hashing explainer with a key ring, node sliders and key-movement counts.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "research"],
    interactive: true,
  },
  {
    stem: "16-implementation-plan",
    originalPath: "16-implementation-plan.html",
    unknown: false,
    title: "Comment threads on task cards",
    summary:
      "Four-slice implementation plan for comment threads, each slice reviewable behind a flag.",
    type: "other",
    tags: ["html-effectiveness", "legacy", "other", "planning"],
    interactive: false,
  },
  {
    stem: "17-pr-writeup",
    originalPath: "17-pr-writeup.html",
    unknown: false,
    title: "PR #312 — Move notification delivery onto a queue",
    summary:
      "PR writeup moving notification delivery onto a queue, with rollout stages and monitoring.",
    type: "report",
    tags: ["html-effectiveness", "legacy", "report", "pull-request"],
    interactive: false,
  },
  {
    stem: "18-editor-triage-board",
    originalPath: "18-editor-triage-board.html",
    unknown: false,
    title: "Cycle 14 triage",
    summary:
      "Drag-and-drop triage board for 24 tickets with Now/Next/Later/Cut columns and markdown copy.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "editor"],
    interactive: true,
  },
  {
    stem: "19-editor-feature-flags",
    originalPath: "19-editor-feature-flags.html",
    unknown: false,
    title: "flags.production.json",
    summary:
      "Form-based editor for the production feature-flag config, with dependency warnings and diff copy.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "editor"],
    interactive: true,
  },
  {
    stem: "20-editor-prompt-tuner",
    originalPath: "20-editor-prompt-tuner.html",
    unknown: false,
    title: "Support reply draft prompt",
    summary:
      "Support-reply prompt tuner that re-renders three sample tickets live as the prompt is edited.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "editor"],
    interactive: true,
  },
  {
    stem: "01-blindspot-pass",
    originalPath: "unknowns/01-blindspot-pass.html",
    unknown: true,
    title: "Blindspot pass",
    summary:
      "Surfaces unknown unknowns in an unfamiliar auth module, with a prompt and reviewable output.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "unknowns"],
    interactive: true,
  },
  {
    stem: "02-color-grading-explainer",
    originalPath: "unknowns/02-color-grading-explainer.html",
    unknown: true,
    title: "Teach me my unknowns",
    summary:
      "Teaches the vocabulary of color grading through a live split-screen comparison and prompt.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "unknowns"],
    interactive: true,
  },
  {
    stem: "03-design-directions",
    originalPath: "unknowns/03-design-directions.html",
    unknown: true,
    title: "Four design directions",
    summary:
      "Four incompatible design directions rendered live for a review-queue dashboard.",
    type: "design-system",
    tags: ["html-effectiveness", "interactive", "design-system", "unknowns"],
    interactive: true,
  },
  {
    stem: "04-toolbar-mock",
    originalPath: "unknowns/04-toolbar-mock.html",
    unknown: true,
    title: "Mock before you wire",
    summary:
      "Throwaway HTML mock of a frame-annotation toolbar for reacting to layout before wiring code.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "unknowns"],
    interactive: true,
  },
  {
    stem: "05-churn-brainstorm",
    originalPath: "unknowns/05-churn-brainstorm.html",
    unknown: true,
    title: "Brainstorm the intervention",
    summary:
      "Grounded brainstorm of ten post-onboarding churn interventions, ordered from cheapest to most ambitious.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "unknowns"],
    interactive: true,
  },
  {
    stem: "06-interview",
    originalPath: "unknowns/06-interview.html",
    unknown: true,
    title: "The interview",
    summary:
      "One-question-at-a-time interview that resolves ambiguous requirements by architectural impact.",
    type: "other",
    tags: ["html-effectiveness", "interactive", "other", "unknowns"],
    interactive: true,
  },
  {
    stem: "07-reference-port",
    originalPath: "unknowns/07-reference-port.html",
    unknown: true,
    title: "Point at a reference",
    summary:
      "Semantics map that proves an agent understood a Rust reference implementation before porting it.",
    type: "explainer",
    tags: ["html-effectiveness", "interactive", "explainer", "unknowns"],
    interactive: true,
  },
  {
    stem: "08-implementation-plan",
    originalPath: "unknowns/08-implementation-plan.html",
    unknown: true,
    title: "The tweakable plan",
    summary:
      "Implementation plan sorted by likelihood of change, with tunable assumptions instead of execution order.",
    type: "other",
    tags: ["html-effectiveness", "interactive", "other", "unknowns"],
    interactive: true,
  },
  {
    stem: "09-implementation-notes",
    originalPath: "unknowns/09-implementation-notes.html",
    unknown: true,
    title: "Implementation notes",
    summary:
      "Running implementation log that captures every deviation from the plan as it happens.",
    type: "report",
    tags: ["html-effectiveness", "interactive", "report", "unknowns"],
    interactive: true,
  },
  {
    stem: "10-pitch-doc",
    originalPath: "unknowns/10-pitch-doc.html",
    unknown: true,
    title: "The buy-in doc",
    summary:
      "Buy-in doc that packages a prototype, spec and implementation notes into one skimmable pitch.",
    type: "other",
    tags: ["html-effectiveness", "interactive", "other", "unknowns"],
    interactive: true,
  },
  {
    stem: "11-change-quiz",
    originalPath: "unknowns/11-change-quiz.html",
    unknown: true,
    title: "Quiz me before I merge",
    summary:
      "Change quiz that verifies understanding of a diff before merge instead of a skimmed report.",
    type: "tool",
    tags: ["html-effectiveness", "interactive", "tool", "unknowns"],
    interactive: true,
  },
];

function slugFor(source: CorpusSource): string {
  return source.unknown
    ? `html-effectiveness-unknown-${source.stem}`
    : `html-effectiveness-${source.stem}`;
}

function toDemoItem(source: CorpusSource): DemoItem {
  return {
    slug: slugFor(source),
    title: source.title,
    summary: source.summary,
    type: source.type,
    category: "HTML effectiveness",
    tags: source.tags,
    contentKind: source.interactive ? "interactive" : "legacy",
    interactive: source.interactive,
    entryPath: ENTRY_PATH,
    mime: HTML_MIME,
    blocks: [],
    files: [
      {
        path: ENTRY_PATH,
        body: readFileSync(path.join(CORPUS_DIR, source.originalPath), "utf8"),
        contentType: HTML_MIME,
      },
    ],
    provenance: { ...CORPUS_PROVENANCE, originalPath: source.originalPath },
  };
}

/** Load the tracked HTML-effectiveness corpus as demo items. Synchronous by design. */
export function loadDemoCorpus(): DemoItem[] {
  return CORPUS_SOURCES.map(toDemoItem);
}

export const DEMO_CORPUS: readonly DemoItem[] = loadDemoCorpus();

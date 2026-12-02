import type { CSSProperties } from "react";
import { withUser } from "@/lib/db";
import { isMaterialSlug, materialFor, type MaterialSlug } from "@/lib/materials";
import type { ItemType } from "@/lib/types";

/**
 * Pattern Studio contract.
 *
 * A pattern is data: a manifest with slots, a default material, a body template
 * and scoped CSS. The same module renders the human preview, the created item
 * and the copy-for-agent contract so those three surfaces cannot drift.
 *
 * Templates are static HTML. Slot values are escaped and formatted here; the
 * pattern never carries scripts, and created items still run under the static
 * content-origin CSP.
 */

export type PatternSlotFormat = "text" | "paragraphs" | "list" | "table" | "code" | "date";

export type PatternSlot = {
  key: string;
  label: string;
  format: PatternSlotFormat;
  required: boolean;
  maxLength: number;
  description: string;
  example: string;
};

export type PatternManifest = {
  schema: number;
  slug: string;
  name: string;
  type: ItemType;
  description: string;
  version: number;
  license: string;
  attribution: string;
  defaultTheme: MaterialSlug;
  preview: {
    kind: "live" | "fallback";
    summary: string;
  };
  slots: PatternSlot[];
  files: { path: string; role: string }[];
  template: string;
  css: string;
};

export type PatternRecord = {
  id: string;
  slug: string;
  name: string;
  type: ItemType;
  description: string;
  manifest: PatternManifest;
  version: number;
  license: string;
  attribution: string;
  previewBlob: string | null;
};

export class PatternInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PatternInputError";
  }
}

// ---------------------------------------------------------------------------
// Theme tokens
// ---------------------------------------------------------------------------

export type PatternThemeTokens = {
  bg: string;
  surface: string;
  surface2: string;
  fg: string;
  muted: string;
  border: string;
  accent: string;
  accentFg: string;
  accentSoft: string;
};

type ThemePair = { light: PatternThemeTokens; dark: PatternThemeTokens };

/** Mirrors the eight materials in `globals.css`; content themes are separate. */
export const PATTERN_THEMES: Record<MaterialSlug, ThemePair> = {
  atelier: {
    light: {
      bg: "#faf8f3", surface: "#ffffff", surface2: "#f2eee6", fg: "#1b1a17",
      muted: "#6a655c", border: "#ded8cc", accent: "#9c4526", accentFg: "#ffffff",
      accentSoft: "#f3e1d7",
    },
    dark: {
      bg: "#14130f", surface: "#1c1a15", surface2: "#26231c", fg: "#f1ede4",
      muted: "#b0aa9e", border: "#353129", accent: "#e08a63", accentFg: "#1b120c",
      accentSoft: "#3a2418",
    },
  },
  almanac: {
    light: {
      bg: "#f7f7f4", surface: "#ffffff", surface2: "#ecece7", fg: "#17191c",
      muted: "#5d6268", border: "#d6d9d6", accent: "#8c2a5a", accentFg: "#ffffff",
      accentSoft: "#f2dfe8",
    },
    dark: {
      bg: "#14181c", surface: "#1b2025", surface2: "#232a30", fg: "#eef1f3",
      muted: "#a4aeb7", border: "#303941", accent: "#f08bb8", accentFg: "#24101a",
      accentSoft: "#3a1f2d",
    },
  },
  cobalt: {
    light: {
      bg: "#f7f9fc", surface: "#ffffff", surface2: "#edf1f7", fg: "#141a24",
      muted: "#5c6675", border: "#d5dde8", accent: "#1f4f9c", accentFg: "#ffffff",
      accentSoft: "#dce8f8",
    },
    dark: {
      bg: "#0e1420", surface: "#151d2c", surface2: "#1d2739", fg: "#edf2fa",
      muted: "#9aa8bd", border: "#2a364a", accent: "#7fb0ff", accentFg: "#0b1220",
      accentSoft: "#233552",
    },
  },
  garden: {
    light: {
      bg: "#f8f6ee", surface: "#fffdf7", surface2: "#efecdf", fg: "#1d211a",
      muted: "#626a5c", border: "#dddccd", accent: "#2f6b43", accentFg: "#ffffff",
      accentSoft: "#e0ecdf",
    },
    dark: {
      bg: "#121711", surface: "#1a2118", surface2: "#232b20", fg: "#eef0e7",
      muted: "#a1ab95", border: "#333d2f", accent: "#9ccf9f", accentFg: "#102012",
      accentSoft: "#2b3829",
    },
  },
  ink: {
    light: {
      bg: "#ffffff", surface: "#ffffff", surface2: "#f4f4f2", fg: "#101010",
      muted: "#5f5f5c", border: "#dcdcd8", accent: "#0f635e", accentFg: "#ffffff",
      accentSoft: "#e0f0ee",
    },
    dark: {
      bg: "#0e0e0d", surface: "#171716", surface2: "#20201f", fg: "#f2f2ee",
      muted: "#a5a5a0", border: "#333332", accent: "#6fd0c7", accentFg: "#08201e",
      accentSoft: "#1d3a37",
    },
  },
  console: {
    light: {
      bg: "#f4f5f4", surface: "#ffffff", surface2: "#e9ebe9", fg: "#16181a",
      muted: "#5b6266", border: "#d4d8d7", accent: "#8a5a00", accentFg: "#ffffff",
      accentSoft: "#f3e6c9",
    },
    dark: {
      bg: "#111314", surface: "#191c1d", surface2: "#222627", fg: "#edf0ef",
      muted: "#98a0a1", border: "#313738", accent: "#f0b34f", accentFg: "#1e1400",
      accentSoft: "#342a17",
    },
  },
  midnight: {
    light: {
      bg: "#f4f7fb", surface: "#ffffff", surface2: "#e7edf6", fg: "#121a2a",
      muted: "#56647a", border: "#d3dce9", accent: "#1d4e8f", accentFg: "#ffffff",
      accentSoft: "#dbe8f8",
    },
    dark: {
      bg: "#0a0f1a", surface: "#101827", surface2: "#182234", fg: "#edf2fb",
      muted: "#9aa8bf", border: "#253249", accent: "#8db6ff", accentFg: "#081120",
      accentSoft: "#1f304d",
    },
  },
  "ink-midnight": {
    light: {
      bg: "#ffffff", surface: "#ffffff", surface2: "#f4f4f2", fg: "#101010",
      muted: "#5f5f5c", border: "#dcdcd8", accent: "#0f635e", accentFg: "#ffffff",
      accentSoft: "#e0f0ee",
    },
    dark: {
      bg: "#0a0f1a", surface: "#101827", surface2: "#182234", fg: "#edf2fb",
      muted: "#9aa8bf", border: "#253249", accent: "#8db6ff", accentFg: "#081120",
      accentSoft: "#1f304d",
    },
  },
};

export type ResolvedPatternTheme = {
  slug: MaterialSlug;
  name: string;
  mode: "light" | "dark";
  tokens: PatternThemeTokens;
};

export function resolvePatternTheme(
  theme: unknown,
  mode: unknown = "light",
): ResolvedPatternTheme {
  const slug: MaterialSlug = isMaterialSlug(theme) ? theme : "ink-midnight";
  const resolvedMode = mode === "dark" ? "dark" : "light";
  return {
    slug,
    name: materialFor(slug).name,
    mode: resolvedMode,
    tokens: PATTERN_THEMES[slug][resolvedMode],
  };
}

function themeVariables(tokens: PatternThemeTokens): string {
  return `--p-bg:${tokens.bg};--p-surface:${tokens.surface};--p-surface-2:${tokens.surface2};` +
    `--p-fg:${tokens.fg};--p-muted:${tokens.muted};--p-border:${tokens.border};` +
    `--p-accent:${tokens.accent};--p-accent-fg:${tokens.accentFg};--p-accent-soft:${tokens.accentSoft};`;
}

export function themeStyle(tokens: PatternThemeTokens): CSSProperties {
  return {
    "--p-bg": tokens.bg,
    "--p-surface": tokens.surface,
    "--p-surface-2": tokens.surface2,
    "--p-fg": tokens.fg,
    "--p-muted": tokens.muted,
    "--p-border": tokens.border,
    "--p-accent": tokens.accent,
    "--p-accent-fg": tokens.accentFg,
    "--p-accent-soft": tokens.accentSoft,
  } as unknown as CSSProperties;
}

/** Base rules only; every pattern selector is scoped under `.pattern-live`. */
export const PATTERN_BASE_CSS = `
.pattern-live{box-sizing:border-box;background:var(--p-bg);color:var(--p-fg);font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;font-size:15px;line-height:1.6;padding:clamp(20px,5vw,52px);min-height:100%;}
.pattern-live *{box-sizing:border-box;}
.pattern-live h1,.pattern-live h2,.pattern-live h3{font-family:ui-serif,Georgia,"Times New Roman",serif;line-height:1.18;margin:0 0 .5em;font-weight:600;}
.pattern-live h1{font-size:clamp(1.6rem,4vw,2.5rem);letter-spacing:-.01em;}
.pattern-live h2{font-size:1.05rem;margin-top:0;color:var(--p-fg);}
.pattern-live h3{font-size:.95rem;}
.pattern-live p{margin:0 0 1em;}
.pattern-live p:last-child,.pattern-live ul:last-child{margin-bottom:0;}
.pattern-live ul,.pattern-live ol{margin:0 0 1em;padding-left:1.15em;}
.pattern-live li{margin:0 0 .35em;}
.pattern-live a{color:var(--p-accent);}
.pattern-live table{border-collapse:collapse;width:100%;font-size:.925em;}
.pattern-live th,.pattern-live td{border-bottom:1px solid var(--p-border);padding:.55em .6em;text-align:left;vertical-align:top;}
.pattern-live th{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.72em;letter-spacing:.04em;text-transform:uppercase;color:var(--p-muted);}
.pattern-live pre{margin:0 0 1em;padding:14px 16px;overflow:auto;border:1px solid var(--p-border);border-radius:8px;background:var(--p-surface-2);}
.pattern-live code{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.86em;}
.pattern-live .p-meta{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.72rem;line-height:1.5;color:var(--p-muted);}
.pattern-live .p-kicker{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.7rem;letter-spacing:.08em;text-transform:uppercase;color:var(--p-accent);margin:0 0 .75em;}
.pattern-live .p-card{border:1px solid var(--p-border);border-radius:10px;background:var(--p-surface);padding:16px 18px;}
.pattern-live .p-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px;margin:0 0 18px;}
.pattern-live .p-callout{border-left:3px solid var(--p-accent);background:var(--p-accent-soft);padding:14px 16px;border-radius:0 8px 8px 0;margin:0 0 18px;}
.pattern-live .p-muted{color:var(--p-muted);}
`;

const SLOT_TOKEN = /\{\{([a-zA-Z0-9_-]+)\}\}/g;

const SLOT_FORMATS: Record<string, PatternSlotFormat> = {
  text: "text",
  paragraphs: "paragraphs",
  list: "list",
  table: "table",
  code: "code",
  date: "date",
};

const ITEM_TYPES: Record<string, ItemType> = {
  report: "report",
  deck: "deck",
  diagram: "diagram",
  tool: "tool",
  "code-review": "code-review",
  "design-system": "design-system",
  explainer: "explainer",
  data: "data",
  letter: "letter",
  answer: "answer",
  other: "other",
};

export function escapePatternHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-*]\s+/, "").trim())
    .filter(Boolean);
}

function formatSlot(value: string, format: PatternSlotFormat): string {
  const trimmed = value.replace(/\r\n?/g, "\n").trim();
  if (!trimmed) {
    if (format === "list" || format === "table") return '<p class="p-muted">None noted.</p>';
    if (format === "paragraphs") return '<p class="p-muted">Not provided.</p>';
    return "";
  }
  if (format === "paragraphs") {
    return trimmed
      .split(/\n\s*\n/)
      .map((paragraph) => `<p>${escapePatternHtml(paragraph).replace(/\n/g, "<br>")}</p>`)
      .join("");
  }
  if (format === "list") {
    return `<ul>${lines(trimmed)
      .map((line) => `<li>${escapePatternHtml(line)}</li>`)
      .join("")}</ul>`;
  }
  if (format === "table") {
    return `<table><tbody>${lines(trimmed)
      .map((line) => {
        const cells = line.split("|").map((cell) => cell.trim());
        return `<tr>${cells.map((cell) => `<td>${escapePatternHtml(cell)}</td>`).join("")}</tr>`;
      })
      .join("")}</tbody></table>`;
  }
  if (format === "code") {
    return `<pre><code>${escapePatternHtml(trimmed)}</code></pre>`;
  }
  if (format === "date") return escapePatternHtml(trimmed);
  return escapePatternHtml(trimmed).replace(/\n/g, "<br>");
}

/**
 * Validate and normalize caller slots. Unknown keys are ignored; required slots
 * fail with a field-specific message instead of rendering an empty section.
 */
export function patternSlotValues(
  manifest: PatternManifest,
  input: Record<string, string> | undefined,
  options: { strict?: boolean } = {},
): Record<string, string> {
  const strict = options.strict !== false;
  const values: Record<string, string> = {};
  const source = input ?? {};
  for (const slot of manifest.slots) {
    const raw = source[slot.key];
    const value = typeof raw === "string" ? raw.trim() : "";
    if (strict && slot.required && !value) {
      throw new PatternInputError(`Slot "${slot.label}" is required.`);
    }
    if (value.length > slot.maxLength) {
      throw new PatternInputError(
        `Slot "${slot.label}" is limited to ${slot.maxLength.toLocaleString("en-US")} characters.`,
      );
    }
    values[slot.key] = value;
  }
  return values;
}

export function renderPatternBody(
  manifest: PatternManifest,
  values: Record<string, string>,
): string {
  const formats = new Map<string, PatternSlotFormat>(
    manifest.slots.map((slot) => [slot.key, slot.format] as const),
  );
  return manifest.template.replace(SLOT_TOKEN, (_match, key: string) => {
    const format = formats.get(key) ?? "text";
    return formatSlot(values[key] ?? "", format);
  });
}

export function previewSlotValues(manifest: PatternManifest): Record<string, string> {
  const values: Record<string, string> = {};
  for (const slot of manifest.slots) {
    values[slot.key] = slot.example || slot.label;
  }
  return values;
}

export type PatternPreview = {
  body: string;
  css: string;
  theme: ResolvedPatternTheme;
};

/** A preview fragment; the detail page sanitizes it before injecting into `.pattern-live`. */
export function renderPatternPreview(
  manifest: PatternManifest,
  theme: unknown,
  mode: unknown,
): PatternPreview {
  const resolved = resolvePatternTheme(theme, mode);
  return {
    body: renderPatternBody(manifest, previewSlotValues(manifest)),
    css: `${PATTERN_BASE_CSS}${manifest.css}`,
    theme: resolved,
  };
}

export type RenderedPattern = {
  html: string;
  theme: ResolvedPatternTheme;
};

/** A complete static document for a created item. */
export function renderPatternDocument(
  manifest: PatternManifest,
  input: Record<string, string> | undefined,
  theme: unknown = manifest.defaultTheme,
): RenderedPattern {
  if (!manifest.template.trim()) {
    throw new PatternInputError("This pattern has no runnable template.");
  }
  const values = patternSlotValues(manifest, input, { strict: true });
  const resolved = resolvePatternTheme(theme, "light");
  const title = values.title || manifest.name;
  const pair = PATTERN_THEMES[resolved.slug];
  const css = manifest.css.replace(/<\/style/gi, "<\\/style");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapePatternHtml(title || "Pattern")}</title>
<style>
:root{${themeVariables(pair.light)}}
@media (prefers-color-scheme: dark){:root{${themeVariables(pair.dark)}}}
html,body{margin:0;padding:0;background:var(--p-bg);}
${PATTERN_BASE_CSS}
${css}
</style>
</head>
<body>
<main class="pattern-live">${renderPatternBody(manifest, values)}</main>
</body>
</html>`;
  return { html, theme: resolved };
}

/** The copyable contract shown in Studio and returned by the pattern API. */
export function patternAgentContract(manifest: PatternManifest): string {
  const slots: Record<string, string> = {};
  for (const slot of manifest.slots) {
    slots[slot.key] = slot.example || `<${slot.format}>`;
  }
  return JSON.stringify(
    {
      pattern: manifest.slug,
      version: manifest.version,
      license: manifest.license,
      attribution: manifest.attribution,
      default_theme: manifest.defaultTheme,
      api: {
        get: `GET /api/v1/patterns/${manifest.slug}`,
        create: `POST /api/v1/patterns/${manifest.slug}/create`,
        auth: "Authorization: Bearer <agent-key>",
      },
      slot_contract: manifest.slots.map((slot) => ({
        key: slot.key,
        label: slot.label,
        format: slot.format,
        required: slot.required,
        max_length: slot.maxLength,
        description: slot.description,
      })),
      body: {
        title: "<string, required>",
        theme: manifest.defaultTheme,
        slots,
      },
    },
    null,
    2,
  );
}

// ---------------------------------------------------------------------------
// Manifest parsing and reads
// ---------------------------------------------------------------------------

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function itemType(value: unknown): ItemType {
  return typeof value === "string" && ITEM_TYPES[value] ? ITEM_TYPES[value] : "report";
}

function parseSlot(value: unknown): PatternSlot | null {
  const raw = record(value);
  const key = text(raw.key).trim();
  if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(key)) return null;
  const label = text(raw.label).trim() || key;
  const format = SLOT_FORMATS[text(raw.format)] ?? "text";
  const maxLength = Number(raw.maxLength);
  return {
    key,
    label,
    format,
    required: raw.required === true,
    maxLength:
      Number.isFinite(maxLength) && maxLength >= 1 && maxLength <= 200_000
        ? Math.trunc(maxLength)
        : 20_000,
    description: text(raw.description),
    example: text(raw.example),
  };
}

export function parsePatternManifest(value: unknown): PatternManifest | null {
  let input = value;
  if (typeof input === "string") {
    try {
      input = JSON.parse(input) as unknown;
    } catch {
      return null;
    }
  }
  const raw = record(input);
  const slug = text(raw.slug).trim();
  const template = text(raw.template);
  if (!/^[a-z0-9][a-z0-9-]{0,79}$/.test(slug)) return null;

  const slots: PatternSlot[] = [];
  if (Array.isArray(raw.slots)) {
    for (const entry of raw.slots) {
      const slot = parseSlot(entry);
      if (slot) slots.push(slot);
    }
  }
  const files: { path: string; role: string }[] = [];
  if (Array.isArray(raw.files)) {
    for (const entry of raw.files) {
      const file = record(entry);
      const path = text(file.path).trim();
      if (path) files.push({ path, role: text(file.role) || "file" });
    }
  }
  const preview = record(raw.preview);
  const version = Number(raw.version);
  return {
    schema: Number(raw.schema) || 1,
    slug,
    name: text(raw.name).trim() || slug,
    type: itemType(raw.type),
    description: text(raw.description),
    version: Number.isFinite(version) && version >= 1 ? Math.trunc(version) : 1,
    license: text(raw.license) || "unknown",
    attribution: text(raw.attribution),
    defaultTheme: isMaterialSlug(raw.defaultTheme) ? raw.defaultTheme : "ink-midnight",
    preview: {
      kind: preview.kind === "live" ? "live" : "fallback",
      summary: text(preview.summary),
    },
    slots,
    files,
    template,
    css: text(raw.css),
  };
}

export type PatternRow = {
  id: string;
  slug: string;
  name: string;
  type: string;
  description: string;
  manifest: unknown;
  preview_blob: string | null;
  version: number | string;
  license: string | null;
  attribution: string | null;
};

export function patternFromRow(row: PatternRow): PatternRecord {
  const parsed = parsePatternManifest(row.manifest);
  const manifest: PatternManifest =
    parsed ??
    {
      schema: 1,
      slug: row.slug,
      name: row.name,
      type: itemType(row.type),
      description: row.description,
      version: Math.max(1, Number(row.version) || 1),
      license: row.license ?? "unknown",
      attribution: row.attribution ?? "",
      defaultTheme: "ink-midnight",
      preview: { kind: "fallback", summary: "This pattern has no runnable manifest." },
      slots: [],
      files: [],
      template: "",
      css: "",
    };
  return {
    id: row.id,
    slug: row.slug,
    name: row.name || manifest.name,
    type: manifest.type,
    description: row.description || manifest.description,
    manifest,
    version: Math.max(1, Number(row.version) || manifest.version),
    license: row.license ?? manifest.license,
    attribution: row.attribution ?? manifest.attribution,
    previewBlob: row.preview_blob,
  };
}

/** Read a runnable pattern under the caller's RLS session. */
export async function getPatternBySlug(
  userId: string,
  slug: string,
): Promise<PatternRecord | null> {
  return withUser(userId, async (client) => {
    const result = await client.query<PatternRow>(
      `select id, slug, name, type, description, manifest, preview_blob,
              version, license, attribution
         from patterns
        where slug = $1
        limit 1`,
      [slug],
    );
    const row = result.rows[0];
    return row ? patternFromRow(row) : null;
  });
}

// ---------------------------------------------------------------------------
// Seed set (docs/patterns.md Pattern Studio)
// ---------------------------------------------------------------------------

function slot(
  key: string,
  label: string,
  format: PatternSlotFormat,
  input: {
    required?: boolean;
    maxLength?: number;
    description?: string;
    example?: string;
  } = {},
): PatternSlot {
  return {
    key,
    label,
    format,
    required: input.required === true,
    maxLength: input.maxLength ?? 20_000,
    description: input.description ?? "",
    example: input.example ?? "",
  };
}

const MIT = "MIT";
const ATTRIBUTION = "Brief Portal pattern library, original work (2026)";

export const SEED_PATTERNS: readonly PatternManifest[] = [
  {
    schema: 1,
    slug: "executive-brief",
    name: "Executive brief",
    type: "report",
    description: "One page: bottom line, decisions, risks and next steps.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "ink-midnight",
    preview: { kind: "live", summary: "A decision-first page for an executive reader." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, description: "The brief's headline.", example: "Q3 platform decision" }),
      slot("audience", "Audience", "text", { maxLength: 160, description: "Who this is written for.", example: "Operating committee" }),
      slot("date", "Date", "date", { maxLength: 40, description: "Issue date.", example: "3 December 2026" }),
      slot("bottom_line", "Bottom line", "paragraphs", { required: true, maxLength: 3000, description: "The single point the reader must leave with.", example: "Approve the migration in January. The current path adds two weeks of delivery risk each quarter." }),
      slot("decisions", "Decisions requested", "list", { description: "One decision per line.", example: "Approve the January migration window\nName the rollback owner" }),
      slot("risks", "Risks", "list", { description: "One risk per line.", example: "Vendor cutover slips two weeks\nSupport coverage is thin during launch" }),
      slot("next_steps", "Next steps", "list", { description: "One action per line.", example: "Lock the window with the vendor\nPublish the rollback checklist" }),
      slot("owner", "Owner", "text", { maxLength: 120, description: "Accountable person.", example: "A. Morgan, Platform" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="border-bottom:2px solid var(--p-accent);margin-bottom:22px;padding-bottom:16px;">
<p class="p-kicker">Executive brief</p>
<h1>{{title}}</h1>
<p class="p-meta">{{audience}} / {{date}}</p>
</header>
<section class="p-callout"><h2>Bottom line</h2>{{bottom_line}}</section>
<div class="p-grid">
<section><h2>Decisions requested</h2>{{decisions}}</section>
<section><h2>Risks</h2>{{risks}}</section>
</div>
<section><h2>Next steps</h2>{{next_steps}}</section>
<footer class="p-meta" style="margin-top:22px;">Owner / {{owner}}</footer>`,
    css: `.pattern-live .p-callout p{font-size:1.05rem;}
.pattern-live section{margin-bottom:18px;}
.pattern-live footer{padding-top:12px;border-top:1px solid var(--p-border);}`,
  },
  {
    schema: 1,
    slug: "status-report",
    name: "Status report",
    type: "report",
    description: "Periodic status with accomplishments, issues and the next period.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "atelier",
    preview: { kind: "live", summary: "A calm weekly or monthly update for a delivery team." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Platform delivery status" }),
      slot("period", "Period", "text", { maxLength: 80, example: "Week of 30 November 2026" }),
      slot("status", "Overall status", "text", { maxLength: 40, example: "On track" }),
      slot("owner", "Owner", "text", { maxLength: 120, example: "Delivery lead" }),
      slot("summary", "Summary", "paragraphs", { required: true, maxLength: 3000, example: "The migration rehearsal completed. Two open issues remain before the January window." }),
      slot("accomplishments", "Accomplishments", "list", { example: "Rehearsed the database cutover\nClosed four security findings" }),
      slot("issues", "Issues", "list", { example: "Vendor support response is slower than agreed" }),
      slot("next_period", "Next period", "list", { example: "Freeze scope on 12 December\nRun the second rehearsal" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Status report</p>
<div style="display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:10px;">
<h1 style="margin-bottom:4px;">{{title}}</h1>
<span class="p-card" style="padding:6px 12px;font-size:.8rem;">{{status}}</span>
</div>
<p class="p-meta">{{period}} / {{owner}}</p>
</header>
<section><h2>Summary</h2>{{summary}}</section>
<div class="p-grid">
<section class="p-card"><h2>Accomplishments</h2>{{accomplishments}}</section>
<section class="p-card"><h2>Issues</h2>{{issues}}</section>
</div>
<section><h2>Next period</h2>{{next_period}}</section>`,
    css: `.pattern-live .p-grid .p-card h2{color:var(--p-accent);}
.pattern-live section{margin-bottom:18px;}`,
  },
  {
    schema: 1,
    slug: "incident-report",
    name: "Incident report",
    type: "report",
    description: "Severity, impact, timeline and corrective actions after an incident.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "console",
    preview: { kind: "live", summary: "A blameless incident record that ends in owned actions." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 140, example: "Publishing delay on 28 November" }),
      slot("severity", "Severity", "text", { maxLength: 40, example: "SEV-2" }),
      slot("detected_at", "Detected", "date", { maxLength: 80, example: "28 Nov 2026, 09:14 UTC" }),
      slot("resolved_at", "Resolved", "date", { maxLength: 80, example: "28 Nov 2026, 10:02 UTC" }),
      slot("impact", "Impact", "paragraphs", { required: true, maxLength: 3000, example: "Draft publishing was unavailable for 48 minutes. No published item was lost." }),
      slot("timeline", "Timeline", "list", { example: "09:14 Alert fired\n09:21 On-call acknowledged\n10:02 Rollback completed" }),
      slot("root_cause", "Root cause", "paragraphs", { maxLength: 3000, example: "A migration ran without its advisory lock after a manual retry." }),
      slot("corrective_actions", "Corrective actions", "list", { example: "Add a lock assertion to the deploy check\nRehearse the rollback in staging" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Incident report / {{severity}}</p>
<h1>{{title}}</h1>
<p class="p-meta">Detected {{detected_at}} / Resolved {{resolved_at}}</p>
</header>
<section class="p-callout"><h2>Impact</h2>{{impact}}</section>
<section><h2>Timeline</h2>{{timeline}}</section>
<section><h2>Root cause</h2>{{root_cause}}</section>
<section><h2>Corrective actions</h2>{{corrective_actions}}</section>`,
    css: `.pattern-live .p-kicker{color:var(--p-accent);}
.pattern-live section{margin-bottom:18px;}`,
  },
  {
    schema: 1,
    slug: "slide-deck",
    name: "Slide deck",
    type: "deck",
    description: "A short static deck with numbered slides and speaker notes.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "cobalt",
    preview: { kind: "live", summary: "A printable deck for a review or decision meeting." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Migration readiness" }),
      slot("subtitle", "Subtitle", "text", { maxLength: 180, example: "Review for the operating committee" }),
      slot("slides", "Slides", "list", { required: true, maxLength: 4000, description: "One slide title per line.", example: "Where we are\nWhat changes in January\nRisks and mitigations\nDecision" }),
      slot("notes", "Speaker notes", "paragraphs", { maxLength: 3000, example: "Keep this to ten minutes. Leave the last five for the decision." }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Slide deck</p>
<h1>{{title}}</h1>
<p class="p-meta">{{subtitle}}</p>
</header>
<section><h2>Slides</h2>{{slides}}</section>
<section class="p-card" style="margin-top:18px;"><h2>Speaker notes</h2>{{notes}}</section>`,
    css: `.pattern-live section ul{list-style:none;padding:0;display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:12px;}
.pattern-live section ul li{margin:0;padding:28px 18px;border:1px solid var(--p-border);border-radius:10px;background:var(--p-surface);font-family:ui-serif,Georgia,serif;font-size:1.15rem;counter-increment:slide;}
.pattern-live section ul li::before{content:counter(slide,decimal-leading-zero);display:block;margin-bottom:10px;font-family:ui-monospace,Menlo,monospace;font-size:.7rem;color:var(--p-accent);}
.pattern-live section ul{counter-reset:slide;}`,
  },
  {
    schema: 1,
    slug: "flowchart",
    name: "Flowchart",
    type: "diagram",
    description: "A linear process with a decision point and branch outcomes.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "ink",
    preview: { kind: "live", summary: "A static flow an agent can fill without a diagram tool." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Draft review flow" }),
      slot("purpose", "Purpose", "paragraphs", { maxLength: 2000, example: "How a draft moves from agent output to the published library." }),
      slot("steps", "Steps", "list", { required: true, maxLength: 3000, description: "One step per line, in order.", example: "Agent creates a draft\nOwner reviews the diff\nOwner publishes" }),
      slot("decision", "Decision", "text", { maxLength: 200, example: "Does the diff match the request?" }),
      slot("branches", "Branches", "list", { maxLength: 2000, description: "One outcome per line.", example: "Yes / publish\nNo / request changes" }),
      slot("outcome", "Outcome", "text", { maxLength: 200, example: "Published briefing" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Flowchart</p>
<h1>{{title}}</h1>
{{purpose}}
</header>
<section><h2>Steps</h2>{{steps}}</section>
<section class="p-card" style="margin:18px 0;"><h2>Decision</h2><p>{{decision}}</p></section>
<section><h2>Branches</h2>{{branches}}</section>
<section class="p-callout"><h2>Outcome</h2><p>{{outcome}}</p></section>`,
    css: `.pattern-live section ul{list-style:none;padding:0;display:flex;flex-direction:column;gap:8px;}
.pattern-live section ul li{position:relative;margin:0;padding:12px 16px;border:1px solid var(--p-border);border-radius:8px;background:var(--p-surface);}
.pattern-live section ul li::after{content:"↓";display:block;margin-top:8px;margin-left:6px;color:var(--p-muted);}
.pattern-live section ul li:last-child::after{content:"";}`,
  },
  {
    schema: 1,
    slug: "code-review",
    name: "Code review",
    type: "code-review",
    description: "Findings, blocking issues and a clear verdict for a change.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "console",
    preview: { kind: "live", summary: "A review record with blockers separated from suggestions." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 140, example: "Review: idempotent publish route" }),
      slot("repository", "Repository", "text", { maxLength: 160, example: "briefing-portal/web" }),
      slot("change_summary", "Change summary", "paragraphs", { required: true, maxLength: 3000, example: "Adds an idempotency reservation around publish and stores a redacted replay body." }),
      slot("findings", "Findings", "list", { example: "Reservation is released on failure\nReplay body is redacted" }),
      slot("blocking", "Blocking", "list", { example: "No test covers a stale idempotency key" }),
      slot("suggestions", "Suggestions", "list", { example: "Name the reservation helper after the invariant" }),
      slot("verdict", "Verdict", "text", { maxLength: 120, example: "Approve with one blocker" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Code review</p>
<h1>{{title}}</h1>
<p class="p-meta">{{repository}} / {{verdict}}</p>
</header>
<section><h2>Change summary</h2>{{change_summary}}</section>
<div class="p-grid">
<section><h2>Findings</h2>{{findings}}</section>
<section><h2>Suggestions</h2>{{suggestions}}</section>
</div>
<section class="p-callout"><h2>Blocking</h2>{{blocking}}</section>`,
    css: `.pattern-live .p-callout{background:color-mix(in srgb,var(--p-accent-soft) 70%,var(--p-surface));}
.pattern-live section{margin-bottom:18px;}`,
  },
  {
    schema: 1,
    slug: "design-system",
    name: "Design system notes",
    type: "design-system",
    description: "Principles, tokens, components and accessibility in one reference.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "almanac",
    preview: { kind: "live", summary: "A compact reference page for a product design system." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Portal design system" }),
      slot("version", "Version", "text", { maxLength: 40, example: "1.4" }),
      slot("principles", "Principles", "list", { example: "Content before chrome\nOne primary action per screen" }),
      slot("tokens", "Tokens", "list", { example: "--bg / page surface\n--accent / primary action\n--radius / 10px" }),
      slot("components", "Components", "list", { example: "Shelf card\nReader bar\nHandoff composer" }),
      slot("accessibility", "Accessibility", "paragraphs", { example: "Every control is reachable by keyboard. Status is never conveyed by colour alone." }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Design system / v{{version}}</p>
<h1>{{title}}</h1>
</header>
<div class="p-grid">
<section><h2>Principles</h2>{{principles}}</section>
<section><h2>Tokens</h2>{{tokens}}</section>
</div>
<section><h2>Components</h2>{{components}}</section>
<section class="p-card" style="margin-top:18px;"><h2>Accessibility</h2>{{accessibility}}</section>`,
    css: `.pattern-live .p-grid section{padding:16px 18px;border:1px solid var(--p-border);border-radius:10px;background:var(--p-surface);}
.pattern-live section{margin-bottom:18px;}`,
  },
  {
    schema: 1,
    slug: "research-explainer",
    name: "Research explainer",
    type: "explainer",
    description: "A question, a plain answer, the evidence and its limits.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "garden",
    preview: { kind: "live", summary: "A reading-first explainer with sources and caveats." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 140, example: "What changed in the vendor contract" }),
      slot("question", "Question", "text", { maxLength: 300, example: "Which obligations start in January?" }),
      slot("answer", "Answer", "paragraphs", { required: true, maxLength: 5000, example: "Two obligations start in January: the support window and the data residency commitment." }),
      slot("evidence", "Evidence", "list", { example: "Contract schedule 3.2\nVendor security addendum" }),
      slot("caveats", "Caveats", "list", { example: "The residency annex is still unsigned" }),
      slot("sources", "Sources", "list", { example: "Vendor contract, 12 Nov 2026\nSecurity review, 20 Nov 2026" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Research explainer</p>
<h1>{{title}}</h1>
<p class="p-meta">Question / {{question}}</p>
</header>
<section><h2>Answer</h2>{{answer}}</section>
<div class="p-grid">
<section><h2>Evidence</h2>{{evidence}}</section>
<section><h2>Caveats</h2>{{caveats}}</section>
</div>
<section class="p-card"><h2>Sources</h2>{{sources}}</section>`,
    css: `.pattern-live section{margin-bottom:18px;}
.pattern-live .p-grid section{padding:16px 18px;border-left:2px solid var(--p-accent);background:var(--p-surface-2);border-radius:0 8px 8px 0;}`,
  },
  {
    schema: 1,
    slug: "triage-board",
    name: "Triage board",
    type: "tool",
    description: "Three columns for urgent, waiting and done work.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "atelier",
    preview: { kind: "live", summary: "A static board for a small queue, with no drag or script." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Agent queue triage" }),
      slot("urgent", "Urgent", "list", { example: "Publish the security note\nReview the failed projection" }),
      slot("waiting", "Waiting", "list", { example: "Vendor reply on residency\nOwner sign-off on pattern set" }),
      slot("done", "Done", "list", { example: "Rehearsed the migration\nClosed four findings" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Triage board</p>
<h1>{{title}}</h1>
</header>
<div class="p-grid">
<section class="p-card"><h2>Urgent</h2>{{urgent}}</section>
<section class="p-card"><h2>Waiting</h2>{{waiting}}</section>
<section class="p-card"><h2>Done</h2>{{done}}</section>
</div>`,
    css: `.pattern-live .p-grid{grid-template-columns:repeat(3,minmax(0,1fr));}
.pattern-live .p-grid section{border-top:3px solid var(--p-accent);}
@media (max-width:640px){.pattern-live .p-grid{grid-template-columns:1fr;}}`,
  },
  {
    schema: 1,
    slug: "prompt-tuner",
    name: "Prompt tuner",
    type: "tool",
    description: "A prompt, its variables, checks and notes.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "midnight",
    preview: { kind: "live", summary: "A review sheet for an agent prompt before it ships." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Prompt: weekly digest" }),
      slot("goal", "Goal", "paragraphs", { maxLength: 2000, example: "Summarize new library items without inventing numbers." }),
      slot("prompt", "Prompt", "code", { required: true, maxLength: 10_000, example: "Write a weekly digest for {{owner}}.\nUse only items in the inbox.\nReturn one paragraph per item." }),
      slot("variables", "Variables", "list", { example: "owner / account email\nweek / ISO week" }),
      slot("checks", "Checks", "list", { example: "No invented counts\nEvery item links to a slug" }),
      slot("notes", "Notes", "paragraphs", { maxLength: 3000, example: "Run this against the last two weeks before changing the default." }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Prompt tuner</p>
<h1>{{title}}</h1>
{{goal}}
</header>
<section><h2>Prompt</h2>{{prompt}}</section>
<div class="p-grid">
<section><h2>Variables</h2>{{variables}}</section>
<section><h2>Checks</h2>{{checks}}</section>
</div>
<section class="p-card" style="margin-top:18px;"><h2>Notes</h2>{{notes}}</section>`,
    css: `.pattern-live pre{background:var(--p-surface);border-color:var(--p-accent);}
.pattern-live section{margin-bottom:18px;}`,
  },
  {
    schema: 1,
    slug: "data-table",
    name: "Data table",
    type: "data",
    description: "A caption, columns, rows and footnotes for a small dataset.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "cobalt",
    preview: { kind: "live", summary: "A readable table for figures that fit on one page." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 120, example: "Agent activity, November" }),
      slot("caption", "Caption", "text", { maxLength: 300, example: "Changesets created by key. Counts are exact." }),
      slot("columns", "Columns", "list", { required: true, maxLength: 500, description: "One column name per line.", example: "Agent\nChangesets\nDrafts\nPublished" }),
      slot("rows", "Rows", "table", { required: true, maxLength: 6000, description: "One row per line, cells separated by |.", example: "Digest bot | 12 | 3 | 2\nIngest bot | 8 | 8 | 0" }),
      slot("notes", "Notes", "paragraphs", { maxLength: 2000, example: "Counts exclude archived items." }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<header style="margin-bottom:22px;">
<p class="p-kicker">Data table</p>
<h1>{{title}}</h1>
<p class="p-meta">{{caption}}</p>
</header>
<section>{{columns}}{{rows}}</section>
<section class="p-meta" style="margin-top:18px;">{{notes}}</section>`,
    css: `.pattern-live section ul{display:flex;flex-wrap:wrap;gap:0;list-style:none;padding:0;margin:0;border-bottom:1px solid var(--p-border);font-family:ui-monospace,Menlo,monospace;font-size:.72rem;text-transform:uppercase;letter-spacing:.04em;color:var(--p-muted);}
.pattern-live section ul li{flex:1 1 0;min-width:90px;margin:0;padding:8px 10px;}
.pattern-live section table td{font-variant-numeric:tabular-nums;}
.pattern-live section table tr:nth-child(even){background:var(--p-surface-2);}`,
  },
  {
    schema: 1,
    slug: "letter-memo",
    name: "Letter or memo",
    type: "letter",
    description: "A dated letter or memo with recipient, subject and closing.",
    version: 1,
    license: MIT,
    attribution: ATTRIBUTION,
    defaultTheme: "almanac",
    preview: { kind: "live", summary: "A quiet one-page letter for a formal audience." },
    slots: [
      slot("title", "Title", "text", { required: true, maxLength: 140, example: "Memo: January migration window" }),
      slot("recipient", "Recipient", "text", { maxLength: 200, example: "Operating committee" }),
      slot("sender", "Sender", "text", { maxLength: 160, example: "A. Morgan, Platform" }),
      slot("date", "Date", "date", { maxLength: 40, example: "1 December 2026" }),
      slot("subject", "Subject", "text", { maxLength: 200, example: "Approval of the January migration window" }),
      slot("body", "Body", "paragraphs", { required: true, maxLength: 8000, example: "We are ready to move the migration to 10 January.\n\nThe rehearsal completed on 27 November with no data loss." }),
      slot("closing", "Closing", "text", { maxLength: 120, example: "Regards" }),
    ],
    files: [{ path: "index.html", role: "entry" }, { path: "pattern.css", role: "style" }],
    template: `<article style="max-width:66ch;">
<header style="margin-bottom:24px;">
<p class="p-kicker">Memo</p>
<h1>{{title}}</h1>
<p class="p-meta">To {{recipient}} / From {{sender}} / {{date}}</p>
<p><strong>Subject:</strong> {{subject}}</p>
</header>
{{body}}
<p style="margin-top:28px;">{{closing}}</p>
<p class="p-meta">{{sender}}</p>
</article>`,
    css: `.pattern-live article p{font-family:ui-serif,Georgia,serif;font-size:1.02rem;}
.pattern-live article .p-meta{font-family:ui-monospace,Menlo,monospace;font-size:.72rem;}`,
  },
];

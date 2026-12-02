import sanitizeHtml from "sanitize-html";
import { z } from "zod";
import { isMaterialSlug } from "./materials";

/**
 * The semantic content contract.
 *
 * New agent-authored items are a package: a manifest, one semantic HTML
 * document, an optional scoped stylesheet and any declared assets. This module
 * is the single validator shared by HTTP, MCP, the UI and tests. It is
 * deliberately pure: no database, storage or environment access, so the same
 * input always produces the same errors.
 *
 * Legacy HTML and interactive artifacts are not validated here. Legacy content
 * stays original-only and interactive content remains an isolated capability
 * artifact; `contentKind` only classifies, it never upgrades either.
 */

export const CONTENT_CONTRACT_SCHEMA_VERSION = 1 as const;

export const CONTENT_TYPES = [
  "report",
  "deck",
  "diagram",
  "tool",
  "code-review",
  "design-system",
  "explainer",
  "data",
  "letter",
  "answer",
  "other",
] as const;

export type ContentType = (typeof CONTENT_TYPES)[number];

export const BLOCK_KINDS = [
  "summary",
  "introduction",
  "concept",
  "body",
  "context",
  "findings",
  "evidence",
  "options",
  "recommendation",
  "next-actions",
  "risks",
  "timeline",
  "metrics",
  "slide",
  "figure",
  "explanation",
  "legend",
  "steps",
  "overview",
  "usage",
  "examples",
  "parameters",
  "output",
  "comparison",
  "diff",
  "verdict",
  "checklist",
  "tokens",
  "specimens",
  "components",
  "patterns",
  "methodology",
  "dataset",
  "analysis",
  "table",
  "totals",
  "conclusion",
  "caveats",
  "salutation",
  "closing",
  "signature",
  "references",
  "appendix",
  "notes",
  "code",
  "quote",
  "callout",
  "metadata",
  "other",
] as const;

export type BlockKind = (typeof BLOCK_KINDS)[number];

const BLOCK_KIND_LOOKUP: Record<string, true> = Object.fromEntries(
  BLOCK_KINDS.map((kind) => [kind, true] as const),
);

export type BlockPolicy = {
  required: readonly BlockKind[];
  optional: readonly BlockKind[];
};

/**
 * The full content atlas. Each type has at least one required block and an
 * explicit optional allowlist, so a type can neither be empty nor silently
 * acquire a block policy it does not declare.
 */
export const BLOCK_POLICIES: Record<ContentType, BlockPolicy> = {
  report: {
    required: ["summary", "body"],
    optional: [
      "context", "findings", "evidence", "options", "recommendation",
      "next-actions", "risks", "timeline", "metrics", "figure", "table",
      "callout", "quote", "code", "notes", "references", "appendix",
    ],
  },
  deck: {
    required: ["slide"],
    optional: ["summary", "quote", "figure", "table", "code", "notes"],
  },
  diagram: {
    required: ["figure", "explanation"],
    optional: ["summary", "legend", "steps", "notes", "references"],
  },
  tool: {
    required: ["overview", "usage"],
    optional: [
      "summary", "examples", "parameters", "output", "comparison", "code",
      "table", "notes",
    ],
  },
  "code-review": {
    required: ["summary", "findings"],
    optional: [
      "diff", "verdict", "checklist", "recommendation", "risks", "code",
      "table", "notes",
    ],
  },
  "design-system": {
    required: ["tokens", "components"],
    optional: [
      "overview", "specimens", "patterns", "examples", "code", "table",
      "notes",
    ],
  },
  explainer: {
    required: ["introduction", "explanation"],
    optional: [
      "summary", "concept", "figure", "examples", "caveats", "conclusion",
      "references", "notes",
    ],
  },
  data: {
    required: ["summary", "dataset"],
    optional: [
      "methodology", "analysis", "table", "figure", "totals", "conclusion",
      "notes",
    ],
  },
  letter: {
    required: ["salutation", "body", "closing"],
    optional: ["metadata", "signature", "notes"],
  },
  answer: {
    required: ["summary", "body", "references"],
    optional: [
      "introduction", "context", "evidence", "options", "recommendation",
      "next-actions", "risks", "caveats", "conclusion", "quote", "callout",
      "table", "code", "notes", "appendix",
    ],
  },
  other: {
    required: ["body"],
    optional: BLOCK_KINDS.filter((kind) => kind !== "body"),
  },
};

export type ContentContractErrorCode =
  | "manifest_invalid"
  | "schema_version_unsupported"
  | "type_unknown"
  | "theme_unknown"
  | "license_missing"
  | "interactive_forbidden"
  | "capability_invalid"
  | "entry_path_invalid"
  | "entry_path_missing"
  | "entry_mime_invalid"
  | "file_invalid"
  | "file_duplicate"
  | "attribution_missing"
  | "block_invalid"
  | "block_id_invalid"
  | "block_id_duplicate"
  | "block_id_missing"
  | "block_element_invalid"
  | "block_kind_missing"
  | "block_kind_unknown"
  | "block_kind_not_allowed"
  | "block_required_missing"
  | "block_missing"
  | "block_undeclared"
  | "block_kind_mismatch"
  | "outline_invalid"
  | "outline_block_unknown"
  | "html_root_missing"
  | "html_root_multiple"
  | "html_root_not_root"
  | "html_root_extra"
  | "html_schema_missing"
  | "html_schema_mismatch"
  | "html_type_missing"
  | "html_type_mismatch"
  | "h1_missing"
  | "h1_multiple"
  | "h1_outside_article"
  | "title_mismatch"
  | "script_forbidden"
  | "inline_style_forbidden"
  | "event_handler_forbidden"
  | "form_forbidden"
  | "active_content_forbidden"
  | "external_navigation"
  | "asset_url_unsafe"
  | "asset_not_declared"
  | "section_heading_missing"
  | "css_import_forbidden"
  | "css_unsafe_value"
  | "css_url_unsafe"
  | "css_global_selector";

export type ContentContractError = {
  code: ContentContractErrorCode;
  message: string;
  suggestion: string;
  path: string;
};

export type SemanticValidationResult = {
  ok: boolean;
  errors: ContentContractError[];
};

const BLOCK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/i;
const MIME_PATTERN = /^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*(?:\s*;\s*[a-z0-9=._-]+)*$/i;
const HEADING_PATTERN = /^h([1-6])$/;
const ANNOTATABLE_TAGS: Record<string, true> = {
  section: true, figure: true, table: true, pre: true, blockquote: true,
  div: true, aside: true, header: true, footer: true, ul: true, ol: true,
  dl: true, details: true, picture: true, p: true, li: true, dt: true,
  dd: true, figcaption: true, caption: true, td: true, th: true,
};
const FORBIDDEN_ACTIVE_TAGS: Record<string, true> = {
  iframe: true, frame: true, frameset: true, object: true, embed: true,
  applet: true, base: true, portal: true,
  animate: true, animatetransform: true, animatemotion: true, set: true,
  discard: true,
};
const FORM_TAGS: Record<string, true> = {
  form: true, input: true, button: true, select: true, textarea: true,
  option: true, optgroup: true, datalist: true, fieldset: true, label: true,
  output: true, keygen: true,
};
const ASSET_ATTRIBUTES: Record<string, readonly string[]> = {
  img: ["src", "srcset"],
  source: ["src", "srcset"],
  video: ["src", "poster"],
  audio: ["src"],
  track: ["src"],
  link: ["href", "imagesrcset"],
  use: ["href", "xlink:href"],
  image: ["href", "xlink:href"],
};

function isSafeBundlePath(value: string): boolean {
  if (!value || value.startsWith("/") || value.includes("\\") || value.includes("\0")) {
    return false;
  }
  return value
    .split("/")
    .every(
      (segment) =>
        segment.length > 0 &&
        segment !== "." &&
        segment !== "..",
    );
}

function decodeBundlePath(value: string): string {
  if (!value.includes("%")) return value;
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const bundlePathSchema = z
  .string()
  .min(1)
  .max(240)
  .refine(isSafeBundlePath, "Use a relative bundle path without '..', a leading slash or backslashes.");

export const manifestFileSchema = z
  .object({
    path: bundlePathSchema,
    sha256: z.string().regex(SHA256_PATTERN, "Use a 64-character SHA-256 hex digest."),
    bytes: z.number().int().nonnegative(),
    mime: z.string().regex(MIME_PATTERN, "Use a MIME type such as text/html; charset=utf-8."),
    role: z.string().trim().min(1).max(40).optional(),
  })
  .strict();

export const manifestBlockSchema = z
  .object({
    id: z.string().regex(BLOCK_ID_PATTERN, "Use lowercase letters, digits, '.', '_' or '-'."),
    kind: z.enum(BLOCK_KINDS).optional(),
    heading: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const outlineEntrySchema = z
  .object({
    id: z.string().regex(BLOCK_ID_PATTERN, "Use lowercase letters, digits, '.', '_' or '-'."),
    level: z.number().int().min(1).max(6),
    text: z.string().trim().min(1).max(300),
  })
  .strict();

export const capabilitiesSchema = z
  .object({
    scripts: z.boolean().default(false),
    forms: z.boolean().default(false),
    externalNavigation: z.boolean().default(false),
    network: z.boolean().default(false),
    annotations: z.boolean().default(false),
  })
  .strict();

/**
 * The single manifest schema. Unknown keys are rejected so a typo cannot
 * silently change the contract, and `interactive` is a literal false because
 * artifacts with scripts are a different content kind.
 */
export const semanticManifestSchema = z
  .object({
    schemaVersion: z.literal(CONTENT_CONTRACT_SCHEMA_VERSION),
    title: z.string().trim().min(1).max(200),
    summary: z.string().trim().min(1).max(2000),
    type: z.enum(CONTENT_TYPES),
    category: z.string().trim().max(80).default(""),
    tags: z.array(z.string().trim().min(1).max(40)).max(50).default([]),
    theme: z.string().trim().min(1).max(80).nullable().optional(),
    interactive: z.literal(false).default(false),
    entryPath: bundlePathSchema,
    files: z.array(manifestFileSchema).min(1).max(200),
    blocks: z.array(manifestBlockSchema).max(200).optional(),
    outline: z.array(outlineEntrySchema).max(400).optional(),
    capabilities: capabilitiesSchema.default({
      scripts: false,
      forms: false,
      externalNavigation: false,
      network: false,
      annotations: false,
    }),
    license: z.string().trim().min(1).max(120),
    attribution: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export type SemanticManifest = z.infer<typeof semanticManifestSchema>;
export type ManifestBlock = z.infer<typeof manifestBlockSchema>;
export type OutlineEntry = z.infer<typeof outlineEntrySchema>;

export type ExtractedBlock = {
  id: string;
  heading: string | null;
};

export type ExtractedOutlineEntry = {
  id: string | null;
  level: number;
  text: string;
};

export type ContentKind = "legacy" | "semantic" | "interactive";

function error(
  code: ContentContractErrorCode,
  message: string,
  suggestion: string,
  path: string,
): ContentContractError {
  return { code, message, suggestion, path };
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function formatPath(path: readonly PropertyKey[]): string {
  let out = "manifest";
  for (const part of path) {
    if (typeof part === "number") out += `[${part}]`;
    else out += `.${String(part)}`;
  }
  return out;
}

function zodErrorCode(path: readonly PropertyKey[]): ContentContractErrorCode {
  const head = String(path[0] ?? "");
  if (head === "schemaVersion") return "schema_version_unsupported";
  if (head === "type") return "type_unknown";
  if (head === "interactive") return "interactive_forbidden";
  if (head === "capabilities") return "capability_invalid";
  if (head === "entryPath") return "entry_path_invalid";
  if (head === "files") return "file_invalid";
  if (head === "blocks") {
    if (path.includes("kind")) return "block_kind_unknown";
    if (path.includes("id")) return "block_id_invalid";
    return "block_invalid";
  }
  if (head === "outline") return "outline_invalid";
  if (head === "license") return "license_missing";
  if (head === "attribution") return "attribution_missing";
  if (head === "theme") return "theme_unknown";
  return "manifest_invalid";
}

function zodSuggestion(code: ContentContractErrorCode): string {
  switch (code) {
    case "schema_version_unsupported":
      return `Set schemaVersion to ${CONTENT_CONTRACT_SCHEMA_VERSION}.`;
    case "type_unknown":
      return `Use one of: ${CONTENT_TYPES.join(", ")}.`;
    case "interactive_forbidden":
      return "Set interactive to false; scripted artifacts are a separate interactive package.";
    case "capability_invalid":
      return "Declare honest capability booleans; semantic documents cannot claim scripts, forms, external navigation or network access.";
    case "entry_path_invalid":
      return "Use a relative path such as document.html.";
    case "file_invalid":
      return "Give every file a safe relative path, a SHA-256 digest, a byte count and a MIME type.";
    case "block_invalid":
      return "Declare each block with a stable id and a kind from the content atlas.";
    case "block_kind_unknown":
      return `Use one of: ${BLOCK_KINDS.join(", ")}.`;
    case "block_id_invalid":
      return "Use lowercase letters, digits, '.', '_' or '-', starting with a letter or digit.";
    case "outline_invalid":
      return "Give each outline entry a declared block id, a level from 1 to 6 and non-empty text.";
    case "theme_unknown":
      return "Use a known material slug or null for the instance default.";
    case "license_missing":
      return "Add a non-empty license identifier for the package.";
    case "attribution_missing":
      return "Add attribution for the package's assets.";
    default:
      return "Correct the manifest field and validate again.";
  }
}

function scanHtml(html: string): HtmlScan {
  const scan: HtmlScan = {
    topLevelTags: [],
    articles: [],
    h1s: [],
    headings: [],
    blocks: [],
    blockIdDuplicates: [],
    blockIdInvalid: [],
    blockIdOnUnsupportedElement: [],
    blockKindUnknown: [],
    sectionsWithoutBlockId: 0,
    sectionsWithoutHeading: [],
    scripts: 0,
    inlineStyles: 0,
    eventHandlers: [],
    forms: [],
    activeTags: [],
    metaRefresh: 0,
    navigation: [],
    assetRefs: [],
    inlineStyleValues: [],
  };

  type SectionState = { headingCount: number; blockId: string | null };
  type StackEntry = {
    tag: string;
    block: InternalBlock | null;
    section: SectionState | null;
    article: boolean;
  };
  type PendingHeading = {
    tag: string;
    level: number;
    block: InternalBlock | null;
    inArticle: boolean;
  };
  type InternalBlock = {
    id: string;
    kind: string | null;
    heading: string | null;
  };

  const stack: StackEntry[] = [];
  const pendingHeadings: PendingHeading[] = [];

  const nearestBlock = (): InternalBlock | null => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].block) return stack[i].block;
    }
    return null;
  };

  const nearestSection = (): SectionState | null => {
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].section) return stack[i].section;
    }
    return null;
  };

  sanitizeHtml(html, {
    allowedTags: false,
    allowedAttributes: false,
    allowedSchemes: false,
    allowVulnerableTags: true,
    enforceHtmlBoundary: false,
    parseStyleAttributes: false,
    onOpenTag: (name, attribs) => {
      const topLevel = stack.length === 0;
      if (topLevel) scan.topLevelTags.push(name);
      if (name === "article") {
        scan.articles.push({ attributes: { ...attribs }, topLevel });
      }

      const rawBlockId = attribs["data-block-id"];
      const rawBlockKind = attribs["data-block-kind"]?.trim();
      let block: InternalBlock | null = null;

      if (rawBlockId !== undefined) {
        if (ANNOTATABLE_TAGS[name] !== true) {
          scan.blockIdOnUnsupportedElement.push({ id: rawBlockId, tag: name });
        } else if (!BLOCK_ID_PATTERN.test(rawBlockId)) {
          scan.blockIdInvalid.push({ id: rawBlockId, tag: name });
        } else {
          block = {
            id: rawBlockId,
            kind: rawBlockKind ?? null,
            heading: null,
          };
          scan.blocks.push(block);
          if (rawBlockKind && BLOCK_KIND_LOOKUP[rawBlockKind] !== true) {
            scan.blockKindUnknown.push({ id: rawBlockId, kind: rawBlockKind });
          }
        }
      }

      let section: SectionState | null = null;
      if (name === "section") {
        if (rawBlockId === undefined) scan.sectionsWithoutBlockId += 1;
        section = { headingCount: 0, blockId: rawBlockId ?? null };
      }

      for (const [attr] of Object.entries(attribs)) {
        const local = attr.slice(attr.lastIndexOf(":") + 1);
        if (/^on[a-z]/i.test(local)) {
          scan.eventHandlers.push({ tag: name, attr });
        }
      }

      if (name === "script") scan.scripts += 1;
      if (name === "style") scan.inlineStyles += 1;
      if (FORM_TAGS[name] === true) scan.forms.push({ tag: name });
      if (FORBIDDEN_ACTIVE_TAGS[name] === true) scan.activeTags.push({ tag: name });
      if (
        name === "meta" &&
        String(attribs["http-equiv"] ?? "").trim().toLowerCase() === "refresh"
      ) {
        scan.metaRefresh += 1;
      }

      if (name === "a" || name === "area") {
        if (attribs.href !== undefined) {
          scan.navigation.push({ tag: name, attr: "href", value: attribs.href });
        }
        if (attribs["xlink:href"] !== undefined) {
          scan.navigation.push({ tag: name, attr: "xlink:href", value: attribs["xlink:href"] });
        }
        const target = attribs.target;
        if (target && target.trim().toLowerCase() !== "_self") {
          scan.navigation.push({ tag: name, attr: "target", value: target });
        }
      }

      for (const attr of ASSET_ATTRIBUTES[name] ?? []) {
        const value = attribs[attr];
        if (value === undefined) continue;
        if (attr === "srcset" || attr === "imagesrcset") {
          for (const candidate of parseSrcset(value)) {
            scan.assetRefs.push({ tag: name, attr, value: candidate });
          }
        } else {
          scan.assetRefs.push({ tag: name, attr, value });
        }
      }

      if (attribs.style !== undefined) {
        scan.inlineStyleValues.push(attribs.style);
      }

      const heading = HEADING_PATTERN.exec(name);
      if (heading) {
        const level = Number(heading[1]);
        const inSection = stack.some((entry) => entry.section !== null);
        if (inSection) {
          const sectionState = nearestSection();
          if (sectionState) sectionState.headingCount += 1;
        }
        pendingHeadings.push({
          tag: name,
          level,
          block: nearestBlock(),
          inArticle: stack.some((entry) => entry.article),
        });
      }

      stack.push({
        tag: name,
        block,
        section,
        article: name === "article",
      });
    },
    onCloseTag: (name) => {
      let index = -1;
      for (let i = stack.length - 1; i >= 0; i -= 1) {
        if (stack[i].tag === name) {
          index = i;
          break;
        }
      }
      if (index < 0) return;
      const entry = stack[index];
      if (entry.section && entry.section.headingCount === 0) {
        scan.sectionsWithoutHeading.push({ blockId: entry.section.blockId });
      }
      stack.length = index;
    },
    exclusiveFilter: (frame) => {
      if (HEADING_PATTERN.test(frame.tag)) {
        let index = -1;
        for (let i = pendingHeadings.length - 1; i >= 0; i -= 1) {
          if (pendingHeadings[i].tag === frame.tag) {
            index = i;
            break;
          }
        }
        if (index >= 0) {
          const pending = pendingHeadings[index];
          pendingHeadings.splice(index, 1);
          const text = normalizeText(frame.text ?? "");
          const heading: ScannedHeading = {
            id: pending.block?.id ?? null,
            level: pending.level,
            text,
          };
          scan.headings.push(heading);
          if (pending.level === 1) {
            scan.h1s.push({ ...heading, inArticle: pending.inArticle });
          }
          if (pending.block && pending.block.heading === null) {
            pending.block.heading = text;
          }
        }
      }
      return false;
    },
  });

  const seen = new Set<string>();
  for (const block of scan.blocks) {
    if (seen.has(block.id)) scan.blockIdDuplicates.push(block.id);
    else seen.add(block.id);
  }

  return scan;
}

type ScannedHeading = {
  id: string | null;
  level: number;
  text: string;
};

type ScannedH1 = ScannedHeading & { inArticle: boolean };

type HtmlScan = {
  topLevelTags: string[];
  articles: { attributes: sanitizeHtml.Attributes; topLevel: boolean }[];
  h1s: ScannedH1[];
  headings: ScannedHeading[];
  blocks: {
    id: string;
    kind: string | null;
    heading: string | null;
  }[];
  blockIdDuplicates: string[];
  blockIdInvalid: { id: string; tag: string }[];
  blockIdOnUnsupportedElement: { id: string; tag: string }[];
  blockKindUnknown: { id: string; kind: string }[];
  sectionsWithoutBlockId: number;
  sectionsWithoutHeading: { blockId: string | null }[];
  scripts: number;
  inlineStyles: number;
  eventHandlers: { tag: string; attr: string }[];
  forms: { tag: string }[];
  activeTags: { tag: string }[];
  metaRefresh: number;
  navigation: { tag: string; attr: string; value: string }[];
  assetRefs: { tag: string; attr: string; value: string }[];
  inlineStyleValues: string[];
};

function parseSrcset(value: string): string[] {
  const urls: string[] = [];
  for (const candidate of value.split(",")) {
    const url = candidate.trim().split(/\s+/)[0];
    if (url) urls.push(url);
  }
  return urls;
}

function isSafeNavigation(value: string): boolean {
  const href = value.trim();
  if (!href) return false;
  if (href.startsWith("#")) return true;
  const compact = href.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return false;
  if (compact.startsWith("//") || href.startsWith("/")) return false;
  const path = decodeBundlePath(href.split(/[?#]/, 1)[0] ?? "");
  return path.length > 0 && isSafeBundlePath(path.replace(/^(?:\.\/)+/, ""));
}

function safeAssetPath(value: string): string | null {
  const raw = value.trim();
  if (!raw) return null;
  if (raw.startsWith("#")) return null;
  const compact = raw.replace(/[\u0000-\u0020\u007f]+/g, "");
  if (/^[a-z][a-z0-9+.-]*:/i.test(compact)) return null;
  if (compact.startsWith("//")) return null;
  const withoutRoot = raw.replace(/^\/+/, "").replace(/^(?:\.\/)+/, "");
  const path = decodeBundlePath(withoutRoot.split(/[?#]/, 1)[0] ?? "");
  return isSafeBundlePath(path) ? path : null;
}

function splitSelectorList(selector: string): string[] {
  const parts: string[] = [];
  let current = "";
  let parens = 0;
  let brackets = 0;
  let quote: string | null = null;
  for (let i = 0; i < selector.length; i += 1) {
    const char = selector[i];
    if (quote) {
      current += char;
      if (char === quote && selector[i - 1] !== "\\") quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      current += char;
      continue;
    }
    if (char === "(") parens += 1;
    if (char === ")") parens = Math.max(0, parens - 1);
    if (char === "[") brackets += 1;
    if (char === "]") brackets = Math.max(0, brackets - 1);
    if (char === "," && parens === 0 && brackets === 0) {
      parts.push(current.trim());
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function isScopedSelector(selector: string): boolean {
  const value = selector.trim();
  if (!value) return false;
  // A selector that starts with a combinator is relative to its parent rule.
  if (/^[>+~]\s*/.test(value)) return true;
  if (/^[&.#]/.test(value) || value.startsWith("[")) return true;
  if (/^:host(?:-context)?\b/i.test(value)) return true;
  if (/^::slotted\(/i.test(value)) return true;
  if (/^:(where|is)\(/i.test(value)) {
    return /[.#\[&]/.test(value);
  }
  return false;
}

function validateCssValue(
  value: string,
  path: string,
  declaredFiles: ReadonlySet<string> | null,
): ContentContractError[] {
  const errors: ContentContractError[] = [];
  if (
    /(?:expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|(?:^|[;{\s])behavior\s*:)/i.test(
      value,
    )
  ) {
    errors.push(
      error(
        "css_unsafe_value",
        "The stylesheet contains a value that can execute code or load a legacy behavior.",
        "Remove expression(), javascript:, vbscript:, behavior and -moz-binding from CSS.",
        path,
      ),
    );
  }

  const urlPattern = /url\s*\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s][^)]*))\s*\)/gi;
  for (const match of value.matchAll(urlPattern)) {
    const raw = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (raw.startsWith("#")) continue;
    const assetPath = safeAssetPath(raw);
    if (!assetPath) {
      errors.push(
        error(
          "css_url_unsafe",
          `CSS url(${raw}) is not a safe bundle-relative asset.`,
          "Use a relative path to a declared asset; do not use data:, javascript:, http(s): or protocol-relative URLs.",
          path,
        ),
      );
      continue;
    }
    if (declaredFiles && !declaredFiles.has(assetPath)) {
      errors.push(
        error(
          "asset_not_declared",
          `CSS references "${assetPath}", which is not in manifest.files.`,
          "Add the asset to manifest.files with its digest, byte count and MIME type.",
          path,
        ),
      );
    }
  }

  return errors;
}

function validateScopedCss(
  css: string,
  declaredFiles: ReadonlySet<string> | null,
): ContentContractError[] {
  const errors: ContentContractError[] = [];
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");

  if (/@import\b/i.test(source)) {
    errors.push(
      error(
        "css_import_forbidden",
        "artifact.css may not use @import.",
        "Inline the rules you need or declare the referenced asset in manifest.files and use a bundle-relative url().",
        "css",
      ),
    );
  }

  errors.push(...validateCssValue(source, "css", declaredFiles));

  const stack: ("rules" | "declarations" | "keyframes")[] = ["rules"];
  let prelude = "";
  let parens = 0;
  let quote: string | null = null;
  let selectorIndex = 0;

  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === quote && source[i - 1] !== "\\") quote = null;
      prelude += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      prelude += char;
      continue;
    }
    if (char === "(") parens += 1;
    if (char === ")") parens = Math.max(0, parens - 1);

    if (char === ";" && parens === 0) {
      prelude = "";
      continue;
    }

    if (char === "{" && parens === 0) {
      const text = prelude.trim();
      prelude = "";
      const context = stack[stack.length - 1] ?? "rules";

      if (text.startsWith("@")) {
        const name = /^@([a-z-]+)/i.exec(text)?.[1]?.toLowerCase() ?? "";
        if (name === "keyframes" || name === "-webkit-keyframes") {
          stack.push("keyframes");
        } else if (
          name === "media" ||
          name === "supports" ||
          name === "layer" ||
          name === "container" ||
          name === "scope" ||
          name === "document"
        ) {
          stack.push("rules");
        } else {
          stack.push("declarations");
        }
        continue;
      }

      if (context !== "keyframes") {
        for (const selector of splitSelectorList(text)) {
          if (!isScopedSelector(selector)) {
            errors.push(
              error(
                "css_global_selector",
                `The selector "${selector || "(empty)"}" is not scoped to the document.`,
                "Start every selector with a class, id, attribute selector or CSS-nesting '&'; do not style html, body, :root or bare elements.",
                `css.selector[${selectorIndex}]`,
              ),
            );
          }
          selectorIndex += 1;
        }
      }
      stack.push("declarations");
      continue;
    }

    if (char === "}" && parens === 0) {
      stack.pop();
      if (stack.length === 0) stack.push("rules");
      prelude = "";
      continue;
    }

    prelude += char;
  }

  return errors;
}

type EffectiveBlock = {
  id: string;
  kind: string | null;
  declaredIndex: number | null;
};

function resolveBlocks(
  manifest: SemanticManifest,
  scan: HtmlScan,
  errors: ContentContractError[],
): EffectiveBlock[] {
  const htmlById = new Map<string, HtmlScan["blocks"][number]>();
  for (const block of scan.blocks) {
    if (!htmlById.has(block.id)) htmlById.set(block.id, block);
  }

  const effective: EffectiveBlock[] = [];
  const declared = manifest.blocks ?? [];

  if (declared.length > 0) {
    const declaredIds = new Set(declared.map((block) => block.id));
    for (let index = 0; index < declared.length; index += 1) {
      const block = declared[index];
      const found = htmlById.get(block.id);
      if (!found) {
        errors.push(
          error(
            "block_missing",
            `manifest.blocks declares "${block.id}", but document.html has no element with that data-block-id.`,
            `Add data-block-id="${block.id}" to the matching section, or remove it from manifest.blocks.`,
            `manifest.blocks[${index}].id`,
          ),
        );
        continue;
      }
      let kind: string | null = block.kind ?? (isBlockKind(block.id) ? block.id : null);
      if (!kind && found.kind) kind = found.kind;
      if (block.kind && found.kind && found.kind !== block.kind) {
        errors.push(
          error(
            "block_kind_mismatch",
            `Block "${block.id}" is declared as "${block.kind}" but the document labels it "${found.kind}".`,
            `Use the same data-block-kind and manifest block kind for "${block.id}".`,
            `manifest.blocks[${index}].kind`,
          ),
        );
      }
      if (!kind) {
        errors.push(
          error(
            "block_kind_missing",
            `Block "${block.id}" has no kind and its id is not a block kind.`,
            `Add a kind to manifest.blocks or data-block-kind="${block.id}" to the element.`,
            `manifest.blocks[${index}].kind`,
          ),
        );
      }
      effective.push({
        id: block.id,
        kind,
        declaredIndex: index,
      });
    }

    for (const block of scan.blocks) {
      if (!declaredIds.has(block.id)) {
        errors.push(
          error(
            "block_undeclared",
            `document.html contains data-block-id "${block.id}", which is not declared in manifest.blocks.`,
            "Declare every annotatable block in manifest.blocks so block IDs and outline stay stable.",
            `html.blocks[${block.id}]`,
          ),
        );
      }
    }
  } else {
    for (const block of scan.blocks) {
      let kind = block.kind && block.kind.length > 0 ? block.kind : null;
      if (!kind && isBlockKind(block.id)) kind = block.id;
      if (!kind) {
        errors.push(
          error(
            "block_kind_missing",
            `Block "${block.id}" has no data-block-kind and is not declared in manifest.blocks.`,
            `Add data-block-kind to the block or declare its kind in manifest.blocks.`,
            `html.blocks[${block.id}].kind`,
          ),
        );
      }
      effective.push({
        id: block.id,
        kind,
        declaredIndex: null,
      });
    }
  }

  return effective;
}

function validateHtml(
  manifest: SemanticManifest,
  scan: HtmlScan,
  errors: ContentContractError[],
): void {
  if (scan.articles.length === 0) {
    errors.push(
      error(
        "html_root_missing",
        "document.html must contain exactly one <article> root.",
        'Wrap the document in <article data-schema="1" data-briefing-type="...">.',
        "html.article",
      ),
    );
  } else if (scan.articles.length > 1) {
    errors.push(
      error(
        "html_root_multiple",
        "document.html contains more than one <article> root.",
        "Keep one <article> root and use <section> elements inside it.",
        "html.article",
      ),
    );
  }

  const article = scan.articles[0];
  if (article && !article.topLevel) {
    errors.push(
      error(
        "html_root_not_root",
        "The <article> must be the single top-level root of document.html.",
        "Remove html, head, body or wrapper elements around the article.",
        "html.article",
      ),
    );
    for (const tag of scan.topLevelTags) {
      if (tag === "article") continue;
      errors.push(
        error(
          "html_root_extra",
          `document.html has an extra top-level <${tag}> element.`,
          "Move everything except the single <article> inside the article root.",
          `html.${tag}`,
        ),
      );
    }
  } else if (article && scan.topLevelTags.length > 1) {
    for (const tag of scan.topLevelTags) {
      if (tag === "article") continue;
      errors.push(
        error(
          "html_root_extra",
          `document.html has an extra top-level <${tag}> element.`,
          "Move everything except the single <article> inside the article root.",
          `html.${tag}`,
        ),
      );
    }
  }

  if (article) {
    const schema = article.attributes["data-schema"];
    if (schema === undefined || schema.trim() === "") {
      errors.push(
        error(
          "html_schema_missing",
          "The article root is missing data-schema.",
          `Add data-schema="${CONTENT_CONTRACT_SCHEMA_VERSION}" to the article root.`,
          "html.article.data-schema",
        ),
      );
    } else if (schema.trim() !== String(manifest.schemaVersion)) {
      errors.push(
        error(
          "html_schema_mismatch",
          `The article root declares data-schema="${schema}", but the manifest schemaVersion is ${manifest.schemaVersion}.`,
          `Set data-schema="${manifest.schemaVersion}" on the article root.`,
          "html.article.data-schema",
        ),
      );
    }

    const type = article.attributes["data-briefing-type"];
    if (type === undefined || type.trim() === "") {
      errors.push(
        error(
          "html_type_missing",
          "The article root is missing data-briefing-type.",
          `Add data-briefing-type="${manifest.type}" to the article root.`,
          "html.article.data-briefing-type",
        ),
      );
    } else if (type.trim() !== manifest.type) {
      errors.push(
        error(
          "html_type_mismatch",
          `The article root declares type "${type}", but the manifest type is "${manifest.type}".`,
          `Set data-briefing-type="${manifest.type}" or change the manifest type.`,
          "html.article.data-briefing-type",
        ),
      );
    }
  }

  if (scan.h1s.length === 0) {
    errors.push(
      error(
        "h1_missing",
        "document.html must contain one <h1> matching the manifest title.",
        `Add <h1>${manifest.title}</h1> inside the article.`,
        "html.h1",
      ),
    );
  } else if (scan.h1s.length > 1) {
    errors.push(
      error(
        "h1_multiple",
        "document.html contains more than one <h1>.",
        "Keep exactly one <h1> and use <h2>–<h6> for sections.",
        "html.h1",
      ),
    );
  } else {
    const h1 = scan.h1s[0];
    if (!h1.inArticle) {
      errors.push(
        error(
          "h1_outside_article",
          "The <h1> must be inside the article root.",
          "Move the h1 inside the article, before the first section.",
          "html.h1",
        ),
      );
    }
    if (h1.text !== normalizeText(manifest.title)) {
      errors.push(
        error(
          "title_mismatch",
          `The <h1> text "${h1.text}" does not match the manifest title "${manifest.title}".`,
          "Make the h1 text identical to the manifest title (whitespace is normalized).",
          "html.h1",
        ),
      );
    }
  }

  if (scan.scripts > 0) {
    errors.push(
      error(
        "script_forbidden",
        "Semantic documents may not contain <script> elements.",
        "Remove scripts; scripted work is an interactive artifact, not a semantic document.",
        "html.script",
      ),
    );
  }

  if (scan.inlineStyles > 0) {
    errors.push(
      error(
        "inline_style_forbidden",
        "Semantic documents may not contain inline <style> blocks.",
        "Put styles in the optional scoped artifact.css and declare it in manifest.files.",
        "html.style",
      ),
    );
  }

  for (const handler of scan.eventHandlers) {
    errors.push(
      error(
        "event_handler_forbidden",
        `The <${handler.tag}> element has an event-handler attribute "${handler.attr}".`,
        "Remove event-handler attributes; semantic documents do not execute author script.",
        `html.${handler.tag}[${handler.attr}]`,
      ),
    );
  }

  for (const form of scan.forms) {
    errors.push(
      error(
        "form_forbidden",
        `Semantic documents may not contain <${form.tag}>.`,
        "Use static text, tables and links instead of forms or form controls.",
        `html.${form.tag}`,
      ),
    );
  }

  for (const active of scan.activeTags) {
    errors.push(
      error(
        "active_content_forbidden",
        `Semantic documents may not contain <${active.tag}>.`,
        "Remove embedded documents, plugins and base URLs; use declared image, audio or video assets.",
        `html.${active.tag}`,
      ),
    );
  }

  if (scan.metaRefresh > 0) {
    errors.push(
      error(
        "active_content_forbidden",
        "Semantic documents may not use meta refresh.",
        "Remove the refresh; navigation is controlled by the host reader.",
        "html.meta",
      ),
    );
  }

  for (const nav of scan.navigation) {
    if (nav.attr === "target" || !isSafeNavigation(nav.value)) {
      errors.push(
        error(
          "external_navigation",
          `The <${nav.tag}> ${nav.attr} value "${nav.value}" leaves the document.`,
          "Use a fragment link (#block-id) or a relative bundle path; remove target attributes.",
          `html.${nav.tag}[${nav.attr}]`,
        ),
      );
    }
  }

  if (scan.sectionsWithoutBlockId > 0) {
    errors.push(
      error(
        "block_id_missing",
        `${scan.sectionsWithoutBlockId} <section> element(s) have no data-block-id.`,
        'Give every section a stable data-block-id such as "summary" or "findings".',
        "html.section",
      ),
    );
  }

  for (const invalid of scan.blockIdInvalid) {
    errors.push(
      error(
        "block_id_invalid",
        `Block id "${invalid.id}" on <${invalid.tag}> is not a stable lowercase id.`,
        "Use lowercase letters, digits, '.', '_' or '-' and start with a letter or digit.",
        `html.${invalid.tag}.data-block-id`,
      ),
    );
  }

  for (const unsupported of scan.blockIdOnUnsupportedElement) {
    errors.push(
      error(
        "block_element_invalid",
        `data-block-id "${unsupported.id}" is on <${unsupported.tag}>, which is not an annotatable block.`,
        "Put data-block-id on a section, figure, table, pre, blockquote, list or other block container.",
        `html.${unsupported.tag}.data-block-id`,
      ),
    );
  }

  for (const duplicate of new Set(scan.blockIdDuplicates)) {
    errors.push(
      error(
        "block_id_duplicate",
        `Block id "${duplicate}" appears more than once in document.html.`,
        "Block IDs are anchors for annotations and progress; make every data-block-id unique.",
        `html.blocks[${duplicate}]`,
      ),
    );
  }

  for (const unknown of scan.blockKindUnknown) {
    errors.push(
      error(
        "block_kind_unknown",
        `Block "${unknown.id}" uses unknown data-block-kind "${unknown.kind}".`,
        `Use one of: ${BLOCK_KINDS.join(", ")}.`,
        `html.blocks[${unknown.id}].kind`,
      ),
    );
  }

  for (const section of scan.sectionsWithoutHeading) {
    errors.push(
      error(
        "section_heading_missing",
        section.blockId
          ? `The section "${section.blockId}" has no heading.`
          : "A section has no heading.",
        "Give every <section> an <h2>–<h6> heading.",
        section.blockId ? `html.blocks[${section.blockId}].heading` : "html.section",
      ),
    );
  }

  const declaredFiles = new Set(manifest.files.map((file) => file.path));
  for (const asset of scan.assetRefs) {
    if (asset.tag === "use" && asset.value.trim().startsWith("#")) continue;
    const assetPath = safeAssetPath(asset.value);
    if (!assetPath) {
      errors.push(
        error(
          "asset_url_unsafe",
          `The <${asset.tag}> ${asset.attr} value "${asset.value}" is not a safe bundle-relative asset.`,
          "Use a relative path to a declared asset; do not use data:, javascript:, http(s): or protocol-relative URLs.",
          `html.${asset.tag}[${asset.attr}]`,
        ),
      );
      continue;
    }
    if (!declaredFiles.has(assetPath)) {
      errors.push(
        error(
          "asset_not_declared",
          `The <${asset.tag}> ${asset.attr} references "${assetPath}", which is not in manifest.files.`,
          "Add the asset to manifest.files with its digest, byte count and MIME type.",
          `html.${asset.tag}[${asset.attr}]`,
        ),
      );
    }
  }

  if (scan.inlineStyleValues.length > 0) {
    errors.push(
      error(
        "inline_style_forbidden",
        "Semantic documents may not use inline style attributes.",
        "Remove style attributes; the host renders the validated document with its own typography.",
        "html.style-attribute",
      ),
    );
  }
}

function validateBlocks(
  manifest: SemanticManifest,
  effective: EffectiveBlock[],
  errors: ContentContractError[],
): void {
  const policy = BLOCK_POLICIES[manifest.type];
  const allowed = new Set<string>([...policy.required, ...policy.optional]);
  const present = new Set<string>();

  for (let index = 0; index < (manifest.blocks ?? []).length; index += 1) {
    const kind = manifest.blocks?.[index]?.kind;
    if (!kind || allowed.has(kind)) continue;
    errors.push(
      error(
        "block_kind_not_allowed",
        `The "${kind}" block is not allowed for a ${manifest.type}.`,
        `Use only the blocks declared for ${manifest.type}: ${[...allowed].join(", ")}.`,
        `manifest.blocks[${index}].kind`,
      ),
    );
  }

  for (const block of effective) {
    if (!block.kind || BLOCK_KIND_LOOKUP[block.kind] !== true) continue;
    present.add(block.kind);
    if (!allowed.has(block.kind)) {
      errors.push(
        error(
          "block_kind_not_allowed",
          `The "${block.kind}" block is not allowed for a ${manifest.type}.`,
          `Use only the blocks declared for ${manifest.type}: ${[...allowed].join(", ")}.`,
          block.declaredIndex === null
            ? `html.blocks[${block.id}].kind`
            : `manifest.blocks[${block.declaredIndex}].kind`,
        ),
      );
    }
  }

  for (const kind of policy.required) {
    if (present.has(kind)) continue;
    errors.push(
      error(
        "block_required_missing",
        `A ${manifest.type} requires at least one "${kind}" block.`,
        `Add a section with data-block-id and data-block-kind="${kind}" and declare it in manifest.blocks.`,
        "manifest.blocks",
      ),
    );
  }
}

function validateManifestSemantics(
  manifest: SemanticManifest,
  errors: ContentContractError[],
): void {
  if (manifest.theme !== undefined && manifest.theme !== null && !isMaterialSlug(manifest.theme)) {
    errors.push(
      error(
        "theme_unknown",
        `Unknown content theme "${manifest.theme}".`,
        "Use a known material slug or null for the instance default.",
        "manifest.theme",
      ),
    );
  }

  const filePaths = new Set<string>();
  for (let index = 0; index < manifest.files.length; index += 1) {
    const file = manifest.files[index];
    if (/^(?:application|text)\/(?:java|ecma)script\b/i.test(file.mime)) {
      errors.push(
        error(
          "file_invalid",
          `manifest.files includes a script file "${file.path}".`,
          "Semantic packages cannot include executable scripts; use an interactive artifact for scripted work.",
          `manifest.files[${index}].mime`,
        ),
      );
    }
    if (filePaths.has(file.path)) {
      errors.push(
        error(
          "file_duplicate",
          `manifest.files contains "${file.path}" more than once.`,
          "Use one manifest entry per bundle path.",
          `manifest.files[${index}].path`,
        ),
      );
    } else {
      filePaths.add(file.path);
    }
  }

  const entry = manifest.files.find((file) => file.path === manifest.entryPath);
  if (!entry) {
    errors.push(
      error(
        "entry_path_missing",
        `manifest.entryPath "${manifest.entryPath}" is not present in manifest.files.`,
        "Declare the semantic HTML document in manifest.files.",
        "manifest.entryPath",
      ),
    );
  } else if (!/^(?:text\/html|application\/xhtml\+xml)\b/i.test(entry.mime)) {
    errors.push(
      error(
        "entry_mime_invalid",
        `The entry file "${entry.path}" has MIME type "${entry.mime}", not an HTML MIME type.`,
        "Give the entry document text/html or application/xhtml+xml.",
        "manifest.entryPath",
      ),
    );
  } else if (!/\.(html?|xhtml)$/i.test(entry.path)) {
    errors.push(
      error(
        "entry_path_invalid",
        `The entry file "${entry.path}" is not an HTML document.`,
        "Use an .html, .htm or .xhtml entry path such as document.html.",
        "manifest.entryPath",
      ),
    );
  }

  const hasAssets = manifest.files.some(
    (file) =>
      file.path !== manifest.entryPath &&
      (file.role === "asset" ||
        (file.role !== "stylesheet" &&
          file.role !== "document" &&
          !/^text\/(css|html)\b/i.test(file.mime))),
  );
  if (hasAssets && !manifest.attribution) {
    errors.push(
      error(
        "attribution_missing",
        "The package includes assets but the manifest has no attribution.",
        "Add license attribution for the included assets.",
        "manifest.attribution",
      ),
    );
  }

  for (const [name, value] of Object.entries(manifest.capabilities)) {
    if (name === "annotations") continue;
    if (value !== false) {
      errors.push(
        error(
          "capability_invalid",
          `Semantic documents cannot claim capability "${name}".`,
          "Set every executable or network capability to false.",
          `manifest.capabilities.${name}`,
        ),
      );
    }
  }

  const blockIds = new Set<string>();
  for (let index = 0; index < (manifest.blocks ?? []).length; index += 1) {
    const block = manifest.blocks?.[index];
    if (!block) continue;
    if (blockIds.has(block.id)) {
      errors.push(
        error(
          "block_id_duplicate",
          `manifest.blocks declares "${block.id}" more than once.`,
          "Give every block a unique id.",
          `manifest.blocks[${index}].id`,
        ),
      );
    } else {
      blockIds.add(block.id);
    }
  }
}

function validateOutline(
  manifest: SemanticManifest,
  effective: EffectiveBlock[],
  errors: ContentContractError[],
): void {
  const declared = manifest.blocks ?? [];
  const known = new Set(
    declared.length > 0
      ? declared.map((block) => block.id)
      : effective.map((block) => block.id),
  );
  for (let index = 0; index < (manifest.outline ?? []).length; index += 1) {
    const entry = manifest.outline?.[index];
    if (!entry) continue;
    if (!known.has(entry.id)) {
      errors.push(
        error(
          "outline_block_unknown",
          `The outline entry "${entry.id}" does not match a block in the document.`,
          "Use a block id from manifest.blocks or document.html, or omit outline and let the host derive it.",
          `manifest.outline[${index}].id`,
        ),
      );
    }
  }
}

/**
 * Validate one complete semantic package. Errors are stable, actionable and
 * deterministic: the same input produces the same order and text.
 */
export function validateSemanticDocument(input: {
  manifest: unknown;
  html: string;
  css?: string | null;
}): SemanticValidationResult {
  const errors: ContentContractError[] = [];
  const parsed = semanticManifestSchema.safeParse(input.manifest);

  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const path = formatPath(issue.path);
      const code = zodErrorCode(issue.path);
      errors.push(error(code, issue.message, zodSuggestion(code), path));
    }
    return { ok: false, errors: dedupeErrors(errors) };
  }

  const manifest = parsed.data;
  validateManifestSemantics(manifest, errors);

  const scan = scanHtml(input.html);
  validateHtml(manifest, scan, errors);
  const effective = resolveBlocks(manifest, scan, errors);
  validateBlocks(manifest, effective, errors);
  validateOutline(manifest, effective, errors);

  if (input.css) {
    const declaredFiles = new Set(manifest.files.map((file) => file.path));
    errors.push(...validateScopedCss(input.css, declaredFiles));
  }

  const deduped = dedupeErrors(errors);
  return { ok: deduped.length === 0, errors: deduped };
}

function dedupeErrors(errors: ContentContractError[]): ContentContractError[] {
  const seen = new Set<string>();
  const result: ContentContractError[] = [];
  for (const item of errors) {
    const key = `${item.code}\u0000${item.path}\u0000${item.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result;
}

/** Extract annotatable blocks in document order, including their heading text. */
export function extractBlocks(html: string): ExtractedBlock[] {
  return scanHtml(html).blocks.map((block) => ({
    id: block.id,
    heading: block.heading,
  }));
}

/** Extract the document outline: every heading with its enclosing block id. */
export function extractOutline(html: string): ExtractedOutlineEntry[] {
  return scanHtml(html).headings.map((heading) => ({
    id: heading.id,
    level: heading.level,
    text: heading.text,
  }));
}

/** Short alias used by surface integrations. */
export const outline = extractOutline;

export function isBlockKind(value: unknown): value is BlockKind {
  return typeof value === "string" && BLOCK_KIND_LOOKUP[value] === true;
}

/**
 * Classify content for the reader and validator. Interactive is declared, never
 * inferred from markup, so a legacy document with scripts is not silently
 * promoted to a capability artifact.
 */
export function contentKind(input: {
  manifest?: unknown;
  html?: string;
  interactive?: boolean;
}): ContentKind {
  if (input.interactive === true) return "interactive";
  const manifest = input.manifest;
  if (typeof manifest === "object" && manifest !== null && !Array.isArray(manifest)) {
    if ("interactive" in manifest && manifest.interactive === true) {
      return "interactive";
    }
    if ("schemaVersion" in manifest || "type" in manifest) {
      return "semantic";
    }
  }
  if (input.html) {
    const scan = scanHtml(input.html);
    if (scan.articles.some((article) => article.attributes["data-schema"] !== undefined)) {
      return "semantic";
    }
  }
  return "legacy";
}

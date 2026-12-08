/**
 * Reader pages.
 *
 * Server-rendered HTML only: no client JavaScript, no inline style, no inline
 * script. That keeps the page CSP at `default-src 'none'; style-src 'self'` and
 * means a reader page depends on nothing but the reader's own CSS.
 *
 * The brief itself is framed from the artifact's declared entry file. The
 * frame carries an opaque-origin sandbox: a static brief gets `sandbox=""`
 * (no scripts), an interactive brief gets `sandbox="allow-scripts"` without
 * `allow-same-origin`, so a bundle's HTML never shares the reader's origin,
 * cookies or DOM. That is the same posture qm applies to untrusted file
 * content (`src/api/http.ts:76-77`).
 */
import type { ArtifactManifest } from "../briefing-artifact.ts";
import type { ReaderArtifact } from "./artifact.ts";
import { contentTypeFor, entryFile, isEntryPath } from "./artifact.ts";
import type { ReaderArtifactEntry } from "./library.ts";
import type { ReaderSession } from "./session.ts";

const MAX_TITLE = 160;
const MAX_SUMMARY = 400;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function truncate(value: string, max: number): string {
  const text = value.trim();
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function dateLabel(iso: string | null): string {
  if (iso === null) return "unknown";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toISOString().slice(0, 10);
}

function attribute(value: string): string {
  return escapeHtml(value);
}

/** Render one page shell. Every page uses the same structural contract. */
export function renderPage(input: {
  title: string;
  body: string;
  session: ReaderSession;
  basePath: string;
}): string {
  const viewer = input.session.displayName ?? input.session.viewerId;
  const company = input.session.companyName ?? input.session.orgId ?? "HARBOR";
  return [
    "<!doctype html>",
    '<html lang="en">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<meta name="robots" content="noindex, nofollow">',
    `<title>${escapeHtml(truncate(input.title, MAX_TITLE))} · Briefing reader</title>`,
    `<link rel="stylesheet" href="${attribute(input.basePath)}/reader.css">`,
    "</head>",
    "<body>",
    '<a class="skip" href="#main">Skip to content</a>',
    '<header class="shell">',
    `<a class="brand" href="${attribute(input.basePath)}/">Briefing reader</a>`,
    `<span class="who">${escapeHtml(viewer)} · ${escapeHtml(company)}</span>`,
    "</header>",
    '<main id="main" tabindex="-1">',
    input.body,
    "</main>",
    '<footer class="shell foot">',
    "<span>Read-only view. Content is served from qm Files and verified on every read.</span>",
    `<span>Tenant ${escapeHtml(input.session.tenantId)}</span>`,
    "</footer>",
    "</body>",
    "</html>",
    "",
  ].join("\n");
}

/** The library page: the artifacts this session may read. */
export function renderLibrary(input: {
  entries: ReaderArtifactEntry[];
  session: ReaderSession;
  basePath: string;
}): string {
  const base = input.basePath;
  const rows =
    input.entries.length === 0
      ? '<p class="empty">No briefing artifacts are shared with you yet. A published briefing appears here after it is shared into this tenant.</p>'
      : [
          '<ul class="library">',
          ...input.entries.map(
            (entry) => [
              "<li>",
              `<a href="${attribute(base)}/b/${attribute(entry.artifactId)}">${escapeHtml(entry.artifactId)}</a>`,
              `<span class="meta">${escapeHtml(entry.scopeId)} · ${escapeHtml(dateLabel(new Date(entry.createdAt).toISOString()))} · ${entry.sizeBytes} bytes</span>`,
              "</li>",
            ].join(""),
          ),
          "</ul>",
        ].join("\n");
  return renderPage({
    title: "Library",
    session: input.session,
    basePath: base,
    body: [
      '<h1 id="library">Published briefings</h1>',
      '<p class="lede">Each entry is one verified Tier 1 artifact. The viewer renders the manifest and frames the brief from its declared entry file.</p>',
      rows,
    ].join("\n"),
  });
}

/** The artifact page: manifest summary plus the framed brief. */
export function renderArtifact(input: {
  artifact: ReaderArtifact;
  entry: ReaderArtifactEntry;
  session: ReaderSession;
  basePath: string;
}): string {
  const { manifest } = input.artifact;
  const { item } = manifest;
  const base = input.basePath;
  const entryPath = entryFile(input.artifact)?.path ?? null;
  const frameSrc = entryPath === null ? null : `${base}/b/${input.entry.artifactId}/content/${entryPath}`;
  const sandbox = item.interactive ? 'sandbox="allow-scripts allow-forms allow-popups"' : 'sandbox=""';
  const fileRows = manifest.files
    .map((file) => {
      const raw = `${base}/b/${input.entry.artifactId}/content/${file.path}`;
      const label = isEntryPath(manifest, file.path) ? `${file.path} (entry)` : file.path;
      return `<li><a href="${attribute(raw)}">${escapeHtml(label)}</a><span class="meta">${escapeHtml(file.content_type)} · ${file.bytes} bytes</span></li>`;
    })
    .join("");
  const provenance = manifest.changeset.provenance;
  const meta: Array<[string, string]> = [
    ["Type", `${item.type}${item.category ? ` · ${item.category}` : ""}`],
    ["Status", item.status],
    ["Published", dateLabel(item.published_at)],
    ["Changeset", manifest.changeset.id],
    ["Model", provenance.model ?? "not recorded"],
    ["Run", provenance.run_id ?? "not recorded"],
    ["Pattern", provenance.pattern_slug ?? "not recorded"],
    ["Artifact", manifest.artifact_id],
    ["Digest", manifest.digest],
  ];
  const metaRows = meta
    .map(([key, value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(value)}</dd></div>`)
    .join("");
  const tags =
    item.tags.length === 0
      ? ""
      : `<p class="tags">${item.tags.map((tag) => `<span>${escapeHtml(tag)}</span>`).join("")}</p>`;
  const frame =
    frameSrc === null
      ? '<p class="empty">This artifact declares no HTML entry file. Open a file from the list below.</p>'
      : `<iframe class="brief" title="${attribute(item.title)}" ${sandbox} src="${attribute(frameSrc)}"></iframe>`;
  return renderPage({
    title: item.title,
    session: input.session,
    basePath: base,
    body: [
      `<h1>${escapeHtml(item.title)}</h1>`,
      `<p class="lede">${escapeHtml(truncate(item.summary, MAX_SUMMARY))}</p>`,
      tags,
      `<p class="scope">Scope ${escapeHtml(input.entry.scopeId)} · verified from ${input.artifact.source}</p>`,
      frame,
      '<section class="details">',
      `<h2>Provenance</h2><dl class="meta-grid">${metaRows}</dl>`,
      `<h2>Files (${manifest.totals.files} · ${manifest.totals.bytes} bytes)</h2><ul class="files">${fileRows}</ul>`,
      "</section>",
    ].join("\n"),
  });
}

/** A page that explains a refusal without echoing request input. */
export function renderError(input: {
  status: number;
  title: string;
  message: string;
  session?: ReaderSession | null;
  basePath: string;
}): string {
  const session: ReaderSession =
    input.session ?? { viewerId: "unknown", displayName: null, companyName: null, orgId: null, tenantId: "unknown" };
  return renderPage({
    title: input.title,
    session,
    basePath: input.basePath,
    body: [
      `<h1>${escapeHtml(input.title)}</h1>`,
      `<p class="lede">${escapeHtml(input.message)}</p>`,
      `<p class="empty">HTTP ${input.status}</p>`,
    ].join("\n"),
  });
}

/** The content type a declared path is served with, as a safe header value. */
export function contentHeaders(manifest: ArtifactManifest, path: string): Record<string, string> | null {
  const contentType = contentTypeFor(manifest, path);
  if (contentType === null) return null;
  const interactive = manifest.item.interactive;
  return {
    "content-type": contentType,
    // A bundle's HTML never runs on the reader's origin: the sandbox directive
    // gives it an opaque origin even when it is opened directly, not framed.
    "content-security-policy": interactive
      ? "sandbox allow-scripts allow-forms allow-popups allow-downloads; default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'"
      : "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
    "content-disposition": `inline; filename*=UTF-8''${encodeURIComponent(path.split("/").pop() ?? "file")}`,
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "private, no-store",
  };
}

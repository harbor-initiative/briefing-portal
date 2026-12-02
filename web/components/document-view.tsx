import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import { DocumentFrame } from "@/components/document-frame";
import { PdfViewer } from "@/components/pdf-viewer";
import { SemanticDocumentBody } from "@/components/reader/semantic-document";
import readerStyles from "@/components/reader/reader.module.css";
import { contentUrl } from "@/lib/content";
import { storageGet, storageGetBytes } from "@/lib/storage";
import { readAppearance } from "@/lib/theme";
import type { Annotation } from "@/lib/annotations";
import type { ContentKind, ManifestFile } from "@/lib/types";

const READER_RULES: sanitizeHtml.IOptions = {
  allowedTags: [
    ...sanitizeHtml.defaults.allowedTags,
    "img",
    "figure",
    "figcaption",
    "mark",
    "table",
    "thead",
    "tbody",
    "tr",
    "th",
    "td",
    "hr",
    "del",
    "sup",
    "sub",
  ],
  allowedAttributes: {
    a: ["href", "title"],
    img: ["src", "alt", "title", "width", "height"],
    th: ["scope", "colspan", "rowspan"],
    td: ["colspan", "rowspan"],
  },
  allowedSchemes: ["http", "https", "mailto"],
};

/**
 * Semantic packages are validated on ingest, but the reader still sanitizes
 * before host-rendering. Unlike the legacy reader pass this keeps the
 * contract's block anchors (`data-block-id`/`data-block-kind`), the article
 * root attributes, and media elements. Authored classes and inline styles are
 * always dropped: the host owns typography and no authored CSS runs on the
 * app origin.
 */
const SEMANTIC_RULES: sanitizeHtml.IOptions = {
    allowedTags: [
      ...sanitizeHtml.defaults.allowedTags,
      "img",
      "figure",
      "figcaption",
      "mark",
      "table",
      "thead",
      "tbody",
      "tfoot",
      "tr",
      "th",
      "td",
      "hr",
      "del",
      "sup",
      "sub",
      "small",
      "picture",
      "source",
      "video",
      "audio",
      "track",
      "details",
      "summary",
    ],
    allowedAttributes: {
      "*": [
        "id",
        "title",
        "lang",
        "dir",
        "role",
        "aria-label",
        "aria-labelledby",
        "aria-describedby",
        "aria-hidden",
        "data-block-id",
        "data-block-kind",
        "data-schema",
        "data-briefing-type",
        "data-briefing-theme",
      ],
      a: ["href", "title", "rel"],
      img: ["src", "srcset", "sizes", "alt", "title", "width", "height", "loading", "decoding"],
      source: ["src", "srcset", "sizes", "type", "media"],
      video: [
        "src",
        "poster",
        "controls",
        "loop",
        "muted",
        "playsinline",
        "preload",
        "width",
        "height",
      ],
      audio: ["src", "controls", "loop", "muted", "preload"],
      track: ["src", "kind", "srclang", "label", "default"],
      th: ["scope", "colspan", "rowspan", "abbr"],
      td: ["colspan", "rowspan", "headers"],
      ol: ["start", "reversed", "type"],
      li: ["value"],
      time: ["datetime"],
      blockquote: ["cite"],
    },
    allowedSchemes: ["http", "https", "mailto"],
};

function baseMime(mime: string | null, file: ManifestFile | undefined): string {
  const raw = (mime || file?.contentType || "").split(";", 1)[0].trim().toLowerCase();
  if (raw) return raw;
  const path = file?.path ?? "";
  if (/\.(html?|xhtml)$/i.test(path)) return "text/html";
  if (/\.md$/i.test(path)) return "text/markdown";
  if (/\.pdf$/i.test(path)) return "application/pdf";
  if (/\.csv$/i.test(path)) return "text/csv";
  if (/\.tsv$/i.test(path)) return "text/tab-separated-values";
  if (/\.xlsx$/i.test(path)) {
    return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  }
  if (/\.xls$/i.test(path)) return "application/vnd.ms-excel";
  return "application/octet-stream";
}

function resolveRelative(path: string, entryPath: string): string {
  if (path.startsWith("/")) return path.slice(1);
  const segments = entryPath.split("/");
  segments.pop();
  for (const segment of path.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") segments.pop();
    else segments.push(segment);
  }
  return segments.join("/");
}

function withoutDuplicateHeading(html: string, title: string): string {
  const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return html.replace(
    new RegExp(`^\\s*<h1\\b[^>]*>\\s*${escaped}\\s*</h1>\\s*`, "i"),
    "",
  );
}

function rewriteAssetUrl(value: string, token: string, entryPath: string): string {
  if (/^(https?:|data:|mailto:|#)/i.test(value)) return value;
  return contentUrl(token, resolveRelative(value, entryPath));
}

function rewriteSources(
  html: string,
  token: string | null,
  entryPath: string,
): string {
  if (!token) return html;
  return html
    .replace(
      /\s(src|href|poster)="([^"]+)"/g,
      (_match, attribute: string, value: string) =>
        ` ${attribute}="${rewriteAssetUrl(value, token, entryPath)}"`,
    )
    .replace(/\ssrcset="([^"]+)"/g, (_match, value: string) => {
      const rewritten = value
        .split(",")
        .map((candidate) => {
          const parts = candidate.trim().split(/\s+/);
          const url = parts.shift();
          if (!url) return "";
          return [rewriteAssetUrl(url, token, entryPath), ...parts].join(" ");
        })
        .filter(Boolean)
        .join(", ");
      return ` srcset="${rewritten}"`;
    });
}

/**
 * Same-origin PDF route. The content origin's `CSP: sandbox` stops browser PDF
 * viewers, so the reader fetches the bytes through the app route that resolves
 * this content token instead.
 */
function pdfRouteUrl(token: string, path: string): string {
  const encodedPath = path
    .replace(/^\/+/, "")
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/api/pdf/${encodeURIComponent(token)}/${encodedPath}`;
}

function fileNameOf(path: string, fallback: string): string {
  const name = path.split("/").pop()?.trim();
  return name || fallback;
}

const DATA_PREVIEW_MAX_BYTES = 256 * 1024;
const DATA_PREVIEW_MAX_ROWS = 40;
const DATA_PREVIEW_MAX_COLUMNS = 10;
const DATA_CELL_MAX_CHARS = 240;

type DataPreview = {
  header: string[];
  rows: string[][];
  truncated: boolean;
};

/**
 * Read only the head of a data file. Unlike the Reader path, a CSV may be
 * arbitrarily large and a preview must never pull the whole object into memory.
 */
async function readHeadText(
  blobKey: string,
  maxBytes: number,
): Promise<{ text: string; truncated: boolean }> {
  const { stream } = await storageGet(blobKey);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let truncated = false;
  try {
    while (length <= maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const room = maxBytes - length;
      if (value.byteLength > room) {
        if (room > 0) {
          chunks.push(value.subarray(0, room));
          length += room;
        }
        truncated = true;
        break;
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

function detectDelimiter(text: string): string {
  const lineEnd = text.search(/[\r\n]/);
  const line = lineEnd >= 0 ? text.slice(0, lineEnd) : text;
  let best = ",";
  let bestCount = 0;
  for (const candidate of [",", "\t", ";"]) {
    let count = 0;
    for (const character of line) {
      if (character === candidate) count += 1;
    }
    if (count > bestCount) {
      best = candidate;
      bestCount = count;
    }
  }
  return best;
}

/** Bounded parser: quotes, CRLF, a BOM, and a hard row/column cap. */
function parseDataPreview(
  sourceText: string,
  delimiter: string,
  inputTruncated: boolean,
): DataPreview {
  const source = sourceText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let hitLimit = false;
  let columnsTruncated = false;

  const pushCell = () => {
    if (row.length < DATA_PREVIEW_MAX_COLUMNS) {
      row.push(cell.replace(/\s+/g, " ").trim().slice(0, DATA_CELL_MAX_CHARS));
    } else {
      columnsTruncated = true;
    }
    cell = "";
  };
  const pushRow = () => {
    pushCell();
    if (row.some((value) => value.length > 0)) rows.push(row);
    row = [];
    if (rows.length >= DATA_PREVIEW_MAX_ROWS + 1) hitLimit = true;
  };

  for (let index = 0; index < source.length && !hitLimit; index += 1) {
    const character = source[index];
    if (quoted) {
      if (character === '"') {
        if (source[index + 1] === '"') {
          cell += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        cell += character;
      }
      continue;
    }
    if (character === '"' && cell.length === 0) {
      quoted = true;
      continue;
    }
    if (character === delimiter) {
      pushCell();
      continue;
    }
    if (character === "\n" || character === "\r") {
      if (character === "\r" && source[index + 1] === "\n") index += 1;
      pushRow();
      continue;
    }
    cell += character;
  }

  // A byte cap can cut the last row mid-cell; drop that partial row instead of
  // showing a value the file does not contain.
  if (!hitLimit && !inputTruncated && (cell.length > 0 || row.length > 0)) {
    pushRow();
  }

  const header = rows[0] ?? [];
  return {
    header,
    rows: rows.slice(1),
    truncated: inputTruncated || hitLimit || columnsTruncated,
  };
}

async function loadDataPreview(file: ManifestFile): Promise<DataPreview> {
  const head = await readHeadText(file.blob_key, DATA_PREVIEW_MAX_BYTES);
  const delimiter = detectDelimiter(head.text);
  return parseDataPreview(
    head.text,
    delimiter,
    head.truncated || file.bytes > DATA_PREVIEW_MAX_BYTES,
  );
}

function DownloadFallback({
  entryPath,
  download,
  message,
}: {
  entryPath: string;
  download: string | null;
  message: string;
}) {
  return (
    <div className="notice">
      <p>
        <strong style={{ overflowWrap: "anywhere" }}>{fileNameOf(entryPath, "file")}</strong>
      </p>
      <p>{message}</p>
      {download ? (
        <p>
          <a className="btn btn--primary" href={download} rel="noreferrer">
            Download original
          </a>
        </p>
      ) : (
        <p className="inline-error" role="alert">
          The original file is not available.
        </p>
      )}
    </div>
  );
}

function DataTable({
  title,
  entryPath,
  note,
  header,
  rows,
  truncated,
  download,
}: {
  title: string;
  entryPath: string;
  note: string;
  header: string[];
  rows: string[][];
  truncated: boolean;
  download: string | null;
}) {
  const columns = Math.max(header.length, ...rows.map((row) => row.length), 0);
  if (columns === 0 || rows.length === 0) {
    return (
      <DownloadFallback
        entryPath={entryPath}
        download={download}
        message="This data file has no rows to preview. Download the original instead."
      />
    );
  }

  return (
    <section
      className="card"
      aria-label={`${title}, data preview`}
      style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
    >
      <p className="meta">
        {note}
        {truncated ? ` Preview limited to ${rows.length} rows and ${columns} columns.` : ""}
      </p>
      <div className="reading" style={{ padding: 0, maxWidth: "100%" }}>
        <div style={{ overflowX: "auto" }}>
          <table style={{ minWidth: columns > 4 ? "40rem" : undefined }}>
            <thead>
              <tr>
                {Array.from({ length: columns }, (_, index) => (
                  <th key={index} scope="col">
                    {header[index] || `Column ${index + 1}`}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => (
                <tr key={rowIndex}>
                  {Array.from({ length: columns }, (_, index) => (
                    <td key={index}>{row[index] ?? ""}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      {download ? (
        <p style={{ margin: 0 }}>
          <a className="btn btn--ghost" href={download} rel="noreferrer">
            Download original
          </a>
        </p>
      ) : (
        <p className="inline-error" role="alert">
          The original file is not available.
        </p>
      )}
    </section>
  );
}

type Props = {
  title: string;
  entryPath: string | null;
  mime: string | null;
  files: ManifestFile[];
  interactive: boolean;
  contentToken: string | null;
  view: "original" | "reader";
  /** Defaults to legacy so the public share page keeps its sandboxed rendering. */
  contentKind?: ContentKind;
  /** The member reader owns the viewport; a shared page keeps the framed height. */
  immersive?: boolean;
  /** Present only in the signed-in reader; PDF progress is saved by the viewer. */
  progress?: { slug: string; itemId: string; initial: number };
  annotations?: Annotation[];
  changesetId?: string | null;
};

export async function DocumentView({
  title,
  entryPath,
  mime,
  files,
  interactive,
  contentToken,
  view,
  contentKind = "legacy",
  immersive = false,
  progress,
  annotations = [],
  changesetId = null,
}: Props) {
  if (!entryPath) {
    return (
      <div className="notice">
        This item has no entry document yet, so there is nothing to open.
      </div>
    );
  }

  const file = files.find((candidate) => candidate.path === entryPath);
  const type = baseMime(mime, file);
  const isHtml = type === "text/html" || type === "application/xhtml+xml";
  const isMarkdown = type === "text/markdown";
  const isPdf = type === "application/pdf";
  const isAudio = type.startsWith("audio/");
  const isVideo = type.startsWith("video/");
  const isCsv =
    type === "text/csv" ||
    type === "application/csv" ||
    type === "text/tab-separated-values" ||
    /\.(csv|tsv)$/i.test(entryPath);
  const isSpreadsheet =
    /\.(xlsx|xls)$/i.test(entryPath) || /spreadsheetml|ms-excel/i.test(type);
  // XLSX is a zip archive, not text. When the bundle carries a CSV derivative
  // with the same base name (the documented ingest shape), preview that;
  // otherwise download the sheet.
  const spreadsheetStem = fileNameOf(entryPath, "")
    .replace(/\.(xlsx|xls)$/i, "")
    .toLowerCase();
  const csvDerivative =
    !isCsv && isSpreadsheet && spreadsheetStem
      ? files.find(
          (candidate) =>
            /\.csv$/i.test(candidate.path) &&
            fileNameOf(candidate.path, "").replace(/\.csv$/i, "").toLowerCase() ===
              spreadsheetStem,
        )
      : undefined;
  /*
   * Semantic documents are host-rendered in both views with host typography.
   * Authored CSS, classes and style attributes are never applied here.
   * Every data-block-id survives this pass, which is what annotations anchor to.
   */
  if (contentKind === "semantic" && !file) {
    return (
      <div className="notice" role="alert">
        The semantic document&rsquo;s entry file is missing from this changeset, so it cannot be
        host-rendered.
      </div>
    );
  }

  if (contentKind === "semantic" && file && (isHtml || isMarkdown)) {
    let content: string;
    try {
      const bytes = await storageGetBytes(file.blob_key);
      content = new TextDecoder().decode(bytes);
    } catch {
      return (
        <div className="notice" role="alert">
          The semantic document could not be loaded from storage. Try the original, or download
          the file.
        </div>
      );
    }
    const html = isMarkdown ? await marked.parse(content) : content;
    const clean = sanitizeHtml(
      rewriteSources(html, contentToken, entryPath),
      SEMANTIC_RULES,
    );
    return <SemanticDocumentBody html={clean} view={view} />;
  }

  // Legacy Markdown can still be host-rendered in Reader mode, but it has no
  // block anchors and therefore no annotation surface.
  const wantsReader = view === "reader" && Boolean(file) && isMarkdown;

  if (wantsReader && file) {
    let content: string;
    try {
      const bytes = await storageGetBytes(file.blob_key);
      content = new TextDecoder().decode(bytes);
    } catch {
      return (
        <div className="notice" role="alert">
          The document could not be loaded from storage. Try the original, or download the file.
        </div>
      );
    }
    const html = await marked.parse(content);
    const clean = withoutDuplicateHeading(
      sanitizeHtml(rewriteSources(html, contentToken, entryPath), READER_RULES),
      title,
    );
    return (
      <article
        className="reading"
        aria-label={`${title}, reader mode`}
        dangerouslySetInnerHTML={{ __html: clean }}
      />
    );
  }

  if (isHtml) {
    if (!contentToken) {
      return <div className="notice">The original document is not available for this view.</div>;
    }
    const appearance = await readAppearance();
    const frame = (
      <DocumentFrame
        src={contentUrl(contentToken, entryPath)}
        title={`${title}, original document`}
        interactive={interactive}
        initialTheme={appearance.theme}
      />
    );
    const download = contentUrl(contentToken, entryPath);
    if (!immersive) {
      return (
        <div>
          <p style={{ margin: "0 0 var(--space-2)" }}>
            <a className="btn btn--ghost" href={download} rel="noreferrer">
              Download original
            </a>
          </p>
          <div className="reader-frame">{frame}</div>
        </div>
      );
    }
    return (
      <div
        className={`reader-frame ${readerStyles.frameFull}`}
        style={{
          height: "calc(100dvh - 56px - env(safe-area-inset-top, 0px))",
          border: 0,
          borderRadius: 0,
        }}
      >
        <p className={readerStyles.frameBadge}>
          <strong>{interactive ? "Interactive artifact" : "Read-only original"}</strong>
          <span>
            {interactive
              ? "Runs sandboxed on the content origin. No reading progress or annotations."
              : "Legacy HTML is shown as authored. Progress is opened or read."}
          </span>
          <a href={download} rel="noreferrer">
            Download original
          </a>
        </p>
        {frame}
      </div>
    );
  }

  if (isPdf) {
    if (!contentToken) {
      return (
        <div className="notice" role="alert">
          The PDF is not available for this view.
        </div>
      );
    }
    const source = pdfRouteUrl(contentToken, entryPath);
    return (
      <PdfViewer
        title={title}
        source={source}
        downloadName={fileNameOf(entryPath, "document.pdf")}
        reading={progress}
        annotations={annotations}
        changesetId={changesetId}
      />
    );
  }

  if (isAudio || isVideo) {
    if (!contentToken) {
      return (
        <div className="notice" role="alert">
          The original media file is not available.
        </div>
      );
    }
    const source = contentUrl(contentToken, entryPath);
    return (
      <div
        className="card"
        style={{ display: "flex", flexDirection: "column", gap: "var(--space-3)" }}
      >
        <p className="meta">
          <span>{isAudio ? "Audio" : "Video"}</span>
          <span>{fileNameOf(entryPath, "media")}</span>
        </p>
        {isAudio ? (
          <audio
            controls
            preload="metadata"
            src={source}
            aria-label={`${title}, audio`}
            style={{ display: "block", width: "100%" }}
          />
        ) : (
          <video
            controls
            playsInline
            preload="metadata"
            src={source}
            aria-label={`${title}, video`}
            style={{ display: "block", width: "100%", maxHeight: "70vh" }}
          />
        )}
        <p style={{ margin: 0 }}>
          <a className="btn btn--ghost" href={source} rel="noreferrer">
            Download original
          </a>
        </p>
      </div>
    );
  }

  const download = contentToken ? contentUrl(contentToken, entryPath) : null;
  const dataFile = isCsv ? file : csvDerivative;

  if (isCsv || csvDerivative) {
    if (!dataFile) {
      return (
        <DownloadFallback
          entryPath={entryPath}
          download={download}
          message="The data file is listed but its manifest entry is missing. Download the original instead."
        />
      );
    }
    let preview: DataPreview | null = null;
    try {
      preview = await loadDataPreview(dataFile);
    } catch {
      preview = null;
    }
    if (!preview) {
      return (
        <DownloadFallback
          entryPath={entryPath}
          download={download}
          message="The data preview could not be read from storage. Download the original instead."
        />
      );
    }
    return (
      <DataTable
        title={title}
        entryPath={entryPath}
        note={
          csvDerivative
            ? `CSV preview of ${fileNameOf(entryPath, "the spreadsheet")}`
            : "Data preview"
        }
        header={preview.header}
        rows={preview.rows}
        truncated={preview.truncated}
        download={download}
      />
    );
  }

  if (isSpreadsheet) {
    return (
      <DownloadFallback
        entryPath={entryPath}
        download={download}
        message="This spreadsheet has no CSV derivative in the bundle, so it cannot be previewed inline. Download the original instead."
      />
    );
  }

  return (
    <DownloadFallback
      entryPath={entryPath}
      download={download}
      message={
        isMarkdown
          ? "This Markdown document is not rendered inline in the original view. Download it instead."
          : "This file type is not rendered inline in the original view. Download it instead."
      }
    />
  );
}

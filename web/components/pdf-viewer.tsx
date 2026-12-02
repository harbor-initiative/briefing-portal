"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { PDFDocumentLoadingTask } from "pdfjs-dist";
import type { Annotation } from "@/lib/annotations";

/**
 * A small inline PDF reader (see the roadmap's PDF/media/data items).
 *
 * The bytes come from the same-origin `GET /api/pdf/<content-token>/<path>`
 * route, which resolves the 10-minute content token, refuses anything that is
 * not `application/pdf`, and answers `no-store`. The content origin is not used
 * for PDFs because its `CSP: sandbox` response stops browser PDF viewers.
 *
 * PDF parsing runs in the main thread instead of a separate worker. The worker
 * build ships as an ES module without an asset URL, so importing it keeps the
 * reader independent of bundler-specific `new URL(..., import.meta.url)` asset
 * handling and avoids adding a public worker file. `pdf.js` reads the
 * `WorkerMessageHandler` we put on `globalThis.pdfjsWorker` exactly as it does
 * for its own "fake worker" fallback. Everything is imported lazily in an
 * effect, so the PDF library never runs during server rendering.
 */

/*
 * The import is dynamic on purpose. `pdf.js` runs a top-level Node-only branch
 * that requires the optional native `@napi-rs/canvas`, so a static import would
 * execute it during server rendering. Loading it inside the effect keeps it in
 * the browser only and out of the server bundle's evaluation path.
 */
async function loadPdfjs() {
  const pdfjs = await import("pdfjs-dist");
  // The worker build has no type declarations. It is imported for its
  // `WorkerMessageHandler` export, which `pdf.js` reads from `globalThis` to run
  // the parser on the main thread without a worker URL.
  // @ts-expect-error - pdfjs-dist/build/pdf.worker.mjs ships without types.
  const worker = (await import("pdfjs-dist/build/pdf.worker.mjs")) as {
    WorkerMessageHandler: unknown;
  };
  (
    globalThis as typeof globalThis & { pdfjsWorker?: { WorkerMessageHandler: unknown } }
  ).pdfjsWorker = worker;
  return pdfjs;
}

type PdfViewerProps = {
  title: string;
  /** Same-origin route for the PDF bytes, e.g. `/api/pdf/<token>/report.pdf`. */
  source: string;
  downloadName: string;
  /** Present on the signed-in reader; omitted on the public share page. */
  reading?: { slug: string; itemId: string; initial: number };
  annotations?: Annotation[];
  changesetId?: string | null;
};

type Status = "loading" | "ready" | "error";

const PAGE_SCALE = 1.35;

export function PdfViewer({
  title,
  source,
  downloadName,
  reading,
  annotations = [],
  changesetId = null,
}: PdfViewerProps) {
  const [status, setStatus] = useState<Status>("loading");
  const [progress, setProgress] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);
  const pagesRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // The element is mounted when this effect runs, so the cleanup can hold the
    // node directly instead of re-reading a ref whose value may have changed.
    const container = pagesRef.current;
    let cancelled = false;
    let loadingTask: PDFDocumentLoadingTask | null = null;
    let observer: IntersectionObserver | null = null;
    let lastSavedPage = 0;

    async function renderPages() {
      setStatus("loading");
      setProgress(0);
      try {
        const pdfjs = await loadPdfjs();
        if (cancelled) return;

        const task = pdfjs.getDocument({
          url: source,
          // The app CSP allows only same-origin fonts, so render glyphs as
          // canvas paths instead of injected `@font-face` data URLs.
          disableFontFace: true,
        });
        loadingTask = task;
        task.onProgress = ({ loaded, total }: { loaded: number; total: number }) => {
          if (!cancelled && total > 0) {
            setProgress(Math.min(95, Math.round((loaded / total) * 90)));
          }
        };

        const loaded = await task.promise;
        if (cancelled || !container) return;
        container.replaceChildren();

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        for (let number = 1; number <= loaded.numPages; number += 1) {
          const page = await loaded.getPage(number);
          if (cancelled) return;

          const logical = page.getViewport({ scale: PAGE_SCALE });
          const viewport = page.getViewport({ scale: PAGE_SCALE * dpr });

          const canvas = window.document.createElement("canvas");
          canvas.className = "pdf-page";
          canvas.width = Math.max(1, Math.round(viewport.width));
          canvas.height = Math.max(1, Math.round(viewport.height));
          canvas.style.display = "block";
          canvas.style.width = "100%";
          canvas.style.height = "auto";
          canvas.style.maxWidth = `${Math.round(logical.width)}px`;
          canvas.setAttribute("role", "img");
          canvas.setAttribute("aria-label", `${title}, page ${number} of ${loaded.numPages}`);
          canvas.dataset.page = String(number);
          container.appendChild(canvas);

          await page.render({ canvas, viewport }).promise;
          page.cleanup();
          if (cancelled) return;
          setProgress(Math.round(90 + (number / loaded.numPages) * 10));
        }

        if (!cancelled) {
          if (reading && reading.initial > 0) {
            const page = Math.min(
              loaded.numPages,
              Math.max(1, Math.ceil(reading.initial * loaded.numPages)),
            );
            const target = container.querySelector<HTMLCanvasElement>(
              `canvas[data-page="${page}"]`,
            );
            target?.scrollIntoView({ block: "start" });
          }
          if (reading) {
            let saveTimer: number | undefined;
            let visiblePage = 1;
            observer = new IntersectionObserver(
              (entries) => {
                const visible = entries
                  .filter((entry) => entry.isIntersecting)
                  .sort((left, right) => right.intersectionRatio - left.intersectionRatio)[0];
                const rawPage = visible?.target instanceof HTMLElement
                  ? Number(visible.target.dataset.page)
                  : 0;
                if (!Number.isFinite(rawPage) || rawPage < 1) return;
                if (rawPage !== visiblePage) {
                  visiblePage = rawPage;
                  setCurrentPage(rawPage);
                }
                if (rawPage === lastSavedPage) return;
                lastSavedPage = rawPage;
                const value = Math.max(0, Math.min(1, rawPage / loaded.numPages));
                if (saveTimer !== undefined) window.clearTimeout(saveTimer);
                saveTimer = window.setTimeout(() => {
                  if (cancelled) return;
                  void fetch("/api/reader/progress", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({
                      slug: reading.slug,
                      itemId: reading.itemId,
                      progress: value,
                      position: `pdf:${rawPage}`,
                    }),
                    keepalive: true,
                  }).catch(() => undefined);
                }, 900);
              },
              { root: null, threshold: [0.1, 0.5, 0.9] },
            );
            for (const page of container.querySelectorAll("canvas[data-page]")) {
              observer.observe(page);
            }
          }
          setStatus("ready");
          setProgress(100);
        }
      } catch {
        if (!cancelled) setStatus("error");
      }
    }

    void renderPages();

    return () => {
      cancelled = true;
      // `PDFDocumentProxy` has no `destroy()`; destroying the loading task tears
      // down the document and any pages still rendering. Ignore a rejection
      // from an already-cancelled load.
      void loadingTask?.destroy().catch(() => undefined);
      observer?.disconnect();
      container?.replaceChildren();
    };
  }, [reading, source, title]);

  return (
    <section className="pdf-reader" aria-label={`${title}, PDF`}>
      <div className="pdf-reader__bar">
        <p className="meta" role="status">
          {status === "loading"
            ? `Loading PDF… ${Math.max(0, Math.min(100, progress))}%`
            : status === "ready"
              ? "PDF"
              : "PDF unavailable"}
        </p>
        <a className="btn btn--ghost" href={source} download={downloadName} rel="noreferrer">
          Download PDF
        </a>
      </div>

      {status === "error" ? (
        <div className="notice" role="alert">
          <p>This PDF could not be rendered in the browser. Download the original file instead.</p>
          <a className="btn btn--primary" href={source} download={downloadName} rel="noreferrer">
            Download PDF
          </a>
        </div>
      ) : null}

      <div
        ref={pagesRef}
        className="pdf-reader__pages"
        style={{
          display: status === "error" ? "none" : "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: "1rem",
          overflowX: "auto",
          padding: "1rem 0",
          background: "#f3f3f3",
          borderRadius: "var(--radius)",
        }}
      />
      {reading && changesetId && status === "ready" ? (
        <PdfPageNotes
          page={currentPage}
          itemId={reading.itemId}
          changesetId={changesetId}
          annotations={annotations}
        />
      ) : null}
    </section>
  );
}

function PdfPageNotes({
  page,
  itemId,
  changesetId,
  annotations,
}: {
  page: number;
  itemId: string;
  changesetId: string;
  annotations: readonly Annotation[];
}) {
  const [body, setBody] = useState("");
  const [saved, setSaved] = useState<Annotation[]>([]);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const blockId = `pdf-page-${page}`;
  const notes = [...annotations, ...saved].filter(
    (annotation) => annotation.blockId === blockId && annotation.orphaned !== true,
  );

  async function save() {
    if (!body.trim()) {
      setError("Write a note first.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const response = await fetch("/api/annotations", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          itemId,
          changesetId,
          blockId,
          kind: "note",
          body,
          visibility: "private",
        }),
      });
      if (!response.ok) {
        const failure = (await response.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        throw new Error(failure?.error?.message ?? "The note could not be saved.");
      }
      const result = (await response.json()) as { data?: Annotation };
      if (result.data) setSaved((current) => [...current, result.data!]);
      setBody("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The note could not be saved.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="card" aria-labelledby="pdf-page-notes-title" style={{ marginTop: "1rem" }}>
      <h2 id="pdf-page-notes-title" className="section-title">
        Page {page} notes
      </h2>
      {notes.length > 0 ? (
        <ul className="plain-list">
          {notes.map((note) => (
            <li key={note.id}>
              <p>{note.body}</p>
              <p className="meta">{new Date(note.createdAt).toLocaleDateString()}</p>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No private page notes yet.</p>
      )}
      <label className="label" htmlFor="pdf-page-note">
        Add a private note to page {page}
      </label>
      <textarea
        className="input"
        id="pdf-page-note"
        value={body}
        maxLength={10000}
        onChange={(event) => setBody(event.currentTarget.value)}
        rows={3}
      />
      <p style={{ marginTop: "var(--space-3)" }}>
        <button className="btn btn--secondary" type="button" disabled={saving} onClick={() => void save()}>
          {saving ? "Saving…" : "Save page note"}
        </button>
      </p>
      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Keeps an opened share usable past the 10-minute content-token lifetime.
 *
 * The server page validates the content-token cookie before rendering this
 * component and passes the remaining lifetime, computed from the database
 * transaction time rather than a clock read during render. Before the token
 * expires the browser asks `POST /api/share/<share-token>/refresh`, which
 * proves possession of the content token to the database, mints a fresh one
 * without spending the share again, and replaces the HttpOnly cookie. The
 * following `router.refresh()` re-renders the server page so it reads the new
 * cookie. A failed refresh is not retried in a loop: the token simply expires
 * and the next full load shows the explicit open button or the unavailable
 * state.
 */
export function ShareSession({
  shareToken,
  refreshInMs,
}: {
  shareToken: string;
  /** Milliseconds until the client should refresh; 0 means immediately. */
  refreshInMs: number;
}) {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    let refreshing = false;
    // Clock reads stay inside the effect; the server supplies only a relative
    // delay, so the initial render and hydration cannot diverge.
    const delay = Math.max(0, Math.floor(refreshInMs));
    const refreshAt = Date.now() + delay;

    async function refresh() {
      if (cancelled || refreshing) return;
      refreshing = true;
      try {
        const response = await fetch(
          `/api/share/${encodeURIComponent(shareToken)}/refresh`,
          {
            method: "POST",
            credentials: "same-origin",
            cache: "no-store",
            headers: { accept: "application/json" },
          },
        );
        // A 404 is definitive: the route cleared the stale proof cookie, so
        // refresh into the open/unavailable state. A 503 is transient; keep
        // the proof and let a later reload retry instead of destroying it.
        if (!cancelled && (response.ok || response.status === 404)) router.refresh();
      } catch {
        // The token expires on its own; a reload renders the open button.
      } finally {
        refreshing = false;
      }
    }

    const timer = setTimeout(() => {
      void refresh();
    }, delay);

    // Background tabs throttle timers. Refresh once the scheduled time has
    // passed and the tab is visible again, rather than early on every switch.
    function onVisibilityChange() {
      if (window.document.visibilityState === "visible" && Date.now() >= refreshAt) {
        void refresh();
      }
    }
    window.document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [shareToken, refreshInMs, router]);

  return null;
}

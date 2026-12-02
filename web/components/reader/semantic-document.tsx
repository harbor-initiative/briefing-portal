"use client";

import {
  useEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { useReaderContext } from "@/components/reader/reader-context";
import styles from "@/components/reader/reader.module.css";
import type { Annotation } from "@/lib/annotations";

type Props = {
  html: string;
  view: "original" | "reader";
};

function annotationCounts(annotations: Annotation[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const annotation of annotations) {
    if (annotation.orphaned === true) continue;
    counts.set(annotation.blockId, (counts.get(annotation.blockId) ?? 0) + 1);
  }
  return counts;
}

/**
 * Content that must keep its own semantics when a block is focused. A button
 * role would flatten links, form controls and embedded documents into the
 * block's accessible name, so those blocks stay named containers.
 */
const INTERACTIVE_SELECTOR =
  "a, button, summary, select, textarea, input, form, iframe, " +
  "video[controls], audio[controls], [contenteditable='true']";

/** Mirrors the content contract's block id grammar. */
const BLOCK_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Decode a fragment without letting a malformed escape throw, and reject
 * anything that is not a legal block id before it reaches a selector.
 */
function hashBlockId(): string | null {
  const raw = window.location.hash;
  if (raw.length < 2) return null;
  const value = raw.slice(1);
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    decoded = value;
  }
  return BLOCK_ID_PATTERN.test(decoded) ? decoded : null;
}

/**
 * Host-rendered validated semantic HTML.
 *
 * The document is already sanitized on the server. This component only adds
 * host behavior: block ids become visible/focusable annotation anchors, and
 * existing annotations mark their block. Authored CSS and style attributes
 * never reach this component, so both views use host typography.
 */
export function SemanticDocumentBody({ html, view }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const { canAnnotate, showAnchors, activeBlockId, annotations, openBlock } =
    useReaderContext();

  const counts = useMemo(() => annotationCounts(annotations), [annotations]);
  // A fragment is landed once per mounted document. Strict mode replays the
  // effect, so the marker is set by the frame callback rather than the setup.
  const landedHashRef = useRef<string | null>(null);
  // The interactive-descendant scan only depends on the document markup, not
  // on annotations or the active block, so it is cached per rendered html.
  const interactiveCacheRef = useRef<{ html: string; ids: Set<string> } | null>(null);

  useEffect(() => {
    const root = ref.current;
    if (!root) return;

    const blocks = root.querySelectorAll<HTMLElement>("[data-block-id]");
    const cached =
      interactiveCacheRef.current?.html === html ? interactiveCacheRef.current.ids : null;
    let interactiveIds: Set<string>;
    if (cached) {
      interactiveIds = cached;
    } else {
      interactiveIds = new Set<string>();
      for (const block of blocks) {
        const id = block.dataset.blockId;
        if (!id) continue;
        if (
          block.matches(INTERACTIVE_SELECTOR) ||
          block.querySelector(INTERACTIVE_SELECTOR) !== null
        ) {
          interactiveIds.add(id);
        }
      }
      interactiveCacheRef.current = { html, ids: interactiveIds };
    }

    for (const block of blocks) {
      const id = block.dataset.blockId;
      if (!id) continue;
      // Stable anchor for `/b/slug#block` links from Today and notes.
      if (block.id !== id) block.id = id;

      const count = counts.get(id) ?? 0;
      block.dataset.bpAnnotated = count > 0 ? "true" : "false";
      if (count > 0) block.dataset.bpAnnotationCount = String(count);
      else delete block.dataset.bpAnnotationCount;
      block.dataset.bpActive = activeBlockId === id ? "true" : "false";

      if (!canAnnotate) {
        // Only retract attributes this component added. A read-only surface
        // (such as a public share) may carry authored ARIA that must survive.
        if (block.dataset.bpAnnotatable === "true") {
          block.removeAttribute("tabindex");
          block.removeAttribute("aria-haspopup");
          block.removeAttribute("aria-describedby");
          block.removeAttribute("aria-label");
          delete block.dataset.bpAnnotatable;
        }
        if (block.dataset.bpRole === "button") {
          block.removeAttribute("role");
          delete block.dataset.bpRole;
        }
        continue;
      }

      const hasInteractive = interactiveIds.has(id);
      block.dataset.bpAnnotatable = "true";
      block.tabIndex = 0;
      block.setAttribute("aria-haspopup", "dialog");
      const authoredDescription = (block.getAttribute("aria-describedby") ?? "")
        .split(/\s+/)
        .filter((token) => token && token !== "reader-block-instructions")
        .join(" ");
      block.setAttribute(
        "aria-describedby",
        authoredDescription
          ? `${authoredDescription} reader-block-instructions`
          : "reader-block-instructions",
      );
      block.setAttribute(
        "aria-label",
        `Block ${id}, ${count} annotation${count === 1 ? "" : "s"}. Open highlights and notes.`,
      );
      // Only a block without interactive descendants can act as a button;
      // the rest stay named, focusable containers so links and forms inside
      // keep their own roles and names.
      if (hasInteractive) {
        if (block.dataset.bpRole === "button") {
          block.removeAttribute("role");
          delete block.dataset.bpRole;
        }
      } else {
        block.setAttribute("role", "button");
        block.dataset.bpRole = "button";
      }
    }
  }, [activeBlockId, canAnnotate, counts, html]);

  // Land fragment links (`/b/slug#block`). The ids above are attached on the
  // client, so the browser and the router cannot resolve the target on their
  // own; progress restore yields to the hash for the same reason.
  useEffect(() => {
    const root = ref.current;
    if (!root) return;
    const id = hashBlockId();
    if (!id || landedHashRef.current === id) return;
    const target = root.querySelector<HTMLElement>(
      `[data-block-id="${id.replace(/["\\]/g, "\\$&")}"]`,
    );
    if (!target) return;

    const frame = window.requestAnimationFrame(() => {
      landedHashRef.current = id;
      if (!target.isConnected) return;
      target.scrollIntoView({ block: "start" });
      if (canAnnotate) target.focus({ preventScroll: true });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [canAnnotate, html]);

  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!canAnnotate) return;
    const target = event.target as HTMLElement | null;
    if (!target) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;
    if (window.getSelection()?.toString()) return;
    const block = target.closest<HTMLElement>("[data-block-id]");
    const id = block?.dataset.blockId;
    if (id) openBlock(id);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!canAnnotate) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    const target = event.target as HTMLElement | null;
    if (!target || target.dataset.blockId === undefined) return;
    if (target.closest(INTERACTIVE_SELECTOR)) return;
    const id = target.dataset.blockId;
    if (!id) return;
    event.preventDefault();
    openBlock(id);
  };

  return (
    <div
      ref={ref}
      className={`${styles.semantic} ${view === "reader" ? styles.readerView : styles.originalView}`}
      data-anchors={showAnchors ? "true" : "false"}
      data-annotatable={canAnnotate ? "true" : "false"}
      data-reader-document=""
      data-view={view}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      {canAnnotate ? (
        <p id="reader-block-instructions" className={styles.srOnly}>
          Block anchors. Press Enter or Space on a block to open its highlights and notes.
        </p>
      ) : null}
      <div
        className={styles.semanticBody}
        dangerouslySetInnerHTML={{ __html: html }}
      />
    </div>
  );
}

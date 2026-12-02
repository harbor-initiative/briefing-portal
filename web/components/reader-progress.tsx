"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/**
 * Reader progress.
 *
 * Semantic documents save a fine-grained fraction and the scroll position. A
 * legacy document is coarse by contract: it records that it was opened and an
 * explicit "read", never a percentage the document cannot report. Interactive
 * artifacts pass `track: false, coarse: false` and never write read state.
 */

export type ReaderProgressOptions = {
  slug: string;
  itemId: string;
  initialProgress: number;
  initialPosition: string | null;
  track: boolean;
  coarse: boolean;
  scrollRef: RefObject<HTMLElement | null>;
};

export type ReaderProgress = {
  progress: number;
  status: string | null;
  saving: boolean;
  error: string | null;
  markRead: () => void;
  markUnread: () => void;
};

const SAVE_THROTTLE_MS = 900;

function clamp(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(1, Math.max(0, value));
}

function percent(value: number): string {
  return `${Math.round(clamp(value) * 100)}%`;
}

export function useReaderProgress({
  slug,
  itemId,
  initialProgress,
  initialPosition,
  track,
  coarse,
  scrollRef,
}: ReaderProgressOptions): ReaderProgress {
  const [progress, setProgress] = useState(() => clamp(initialProgress));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activeRef = useRef(true);
  const restoredRef = useRef(false);
  const didRestoreRef = useRef(false);
  const didOpenRef = useRef(false);
  const markedReadRef = useRef(clamp(initialProgress) >= 1);
  // An explicit "Mark unread" pins the item at zero until it is marked read
  // again. Every writer (commit, flush, unmount cleanup) consults this ref so a
  // later scroll or teardown cannot resurrect progress the member cleared.
  const unreadRef = useRef(false);
  // Until the member actually scrolls, the restore owns both values. Recording
  // them lets every writer replay the restored state instead of recomputing a
  // fraction from layout that may have shifted after the offset was written.
  const restoredScrollTopRef = useRef<number | null>(null);
  const restoredProgressRef = useRef<number | null>(null);
  const lastSentRef = useRef<string | null>(null);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  const send = useCallback(
    (value: number, position: number | null) => {
      const next = clamp(value);
      const key = `${next.toFixed(4)}|${position === null ? "" : Math.round(position)}`;
      if (lastSentRef.current === key) return;
      lastSentRef.current = key;
      if (activeRef.current) setSaving(true);
      void fetch("/api/reader/progress", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          slug,
          itemId,
          progress: next,
          position: position === null ? null : String(Math.max(0, Math.round(position))),
        }),
        keepalive: true,
      })
        .then((response) => {
          if (!response.ok) throw new Error("progress request failed");
          if (activeRef.current) setError(null);
        })
        .catch(() => {
          if (!activeRef.current) return;
          lastSentRef.current = null;
          setError("Progress was not saved.");
        })
        .finally(() => {
          if (activeRef.current) setSaving(false);
        });
    },
    [itemId, slug],
  );

  // Restore the saved position before any scroll handler is allowed to write.
  useEffect(() => {
    if (!track || didRestoreRef.current) return;
    const element = scrollRef.current;
    if (!element) {
      didRestoreRef.current = true;
      restoredRef.current = true;
      return;
    }

    // A fragment link (`/b/slug#block`) owns the initial scroll. The document
    // jumps to the semantic block itself; replaying the saved pixel offset
    // here would overwrite that landing and write a position the member never
    // chose.
    if (window.location.hash.length > 1) {
      didRestoreRef.current = true;
      restoredRef.current = true;
      return;
    }

    let first = 0;
    let second = 0;
    first = window.requestAnimationFrame(() => {
      second = window.requestAnimationFrame(() => {
        const hasPosition = initialPosition !== null && initialPosition.trim() !== "";
        const saved = hasPosition ? Number(initialPosition) : Number.NaN;
        if (unreadRef.current) {
          element.scrollTop = 0;
        } else if (Number.isFinite(saved) && saved >= 0) {
          element.scrollTop = saved;
        } else if (initialProgress > 0) {
          const max = element.scrollHeight - element.clientHeight;
          element.scrollTop = max > 0 ? max * clamp(initialProgress) : 0;
        }
        const value = unreadRef.current ? 0 : clamp(initialProgress);
        const position = unreadRef.current ? 0 : element.scrollTop;
        restoredScrollTopRef.current = element.scrollTop;
        restoredProgressRef.current = value;
        setProgress(value);
        restoredRef.current = true;
        didRestoreRef.current = true;
        send(value, position);
      });
    });

    return () => {
      window.cancelAnimationFrame(first);
      window.cancelAnimationFrame(second);
    };
  }, [initialPosition, initialProgress, scrollRef, send, track]);

  // Coarse legacy state: open (or leave an existing read alone) exactly once.
  useEffect(() => {
    if (!coarse || track || didOpenRef.current) return;
    didOpenRef.current = true;
    send(
      markedReadRef.current || clamp(initialProgress) >= 1 ? 1 : 0,
      null,
    );
  }, [coarse, initialProgress, send, track]);

  useEffect(() => {
    if (!track) return;
    const element = scrollRef.current;
    if (!element) return;

    let frame = 0;
    let timer: number | undefined;

    const compute = () => {
      const max = element.scrollHeight - element.clientHeight;
      return max > 0 ? clamp(element.scrollTop / max) : 0;
    };

    // Re-evaluated at write time: an explicit unread pin or a mark-read may
    // have changed while a throttled save was pending.
    const currentProgress = () => {
      if (unreadRef.current) return 0;
      if (markedReadRef.current) return 1;
      if (restoredScrollTopRef.current !== null && restoredProgressRef.current !== null) {
        return restoredProgressRef.current;
      }
      return compute();
    };
    const currentPosition = () => {
      if (unreadRef.current) return 0;
      return restoredScrollTopRef.current ?? element.scrollTop;
    };

    const commit = () => {
      if (!restoredRef.current) return;
      setProgress(currentProgress());
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = undefined;
        if (!restoredRef.current) return;
        send(currentProgress(), currentPosition());
      }, SAVE_THROTTLE_MS);
    };

    const onScroll = () => {
      if (frame) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        // A scroll event at the restored offset was produced by the programmatic
        // restore. Ignore it so the recorder keeps replaying the restored
        // state; only a different offset means the member took over.
        const restoredTop = restoredScrollTopRef.current;
        if (restoredTop !== null) {
          if (Math.abs(element.scrollTop - restoredTop) <= 1) return;
          restoredScrollTopRef.current = null;
          restoredProgressRef.current = null;
        }
        commit();
      });
    };

    const flush = () => {
      if (!activeRef.current || !restoredRef.current) return;
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
      const next = currentProgress();
      setProgress(next);
      send(next, currentPosition());
    };

    const onVisibility = () => {
      if (document.visibilityState === "hidden") flush();
    };

    element.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      element.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", flush);
      document.removeEventListener("visibilitychange", onVisibility);
      if (frame) window.cancelAnimationFrame(frame);
      if (timer !== undefined) window.clearTimeout(timer);
      if (restoredRef.current) {
        if (unreadRef.current) {
          send(0, 0);
        } else {
          send(currentProgress(), currentPosition());
        }
      }
    };
  }, [scrollRef, send, track]);

  const markRead = useCallback(() => {
    unreadRef.current = false;
    markedReadRef.current = true;
    restoredScrollTopRef.current = null;
    restoredProgressRef.current = null;
    setProgress(1);
    send(1, track ? scrollRef.current?.scrollTop ?? null : null);
  }, [scrollRef, send, track]);

  const markUnread = useCallback(() => {
    unreadRef.current = true;
    markedReadRef.current = false;
    restoredScrollTopRef.current = null;
    restoredProgressRef.current = null;
    setProgress(0);
    // Persist the cleared progress together with an explicit zero position.
    // The API keeps the previous offset when the position is null, which is
    // how an unread item came back at its old scroll position. This explicit
    // action always writes, even if the last recorded key happened to match.
    lastSentRef.current = null;
    send(0, 0);
  }, [send]);

  const status = !track && !coarse ? null : track ? percent(progress) : progress >= 1 ? "Read" : "Opened";

  return { progress, status, saving, error, markRead, markUnread };
}

/**
 * A 2 px progress line for the compact reader bar. It is decorative; the
 * accessible percentage lives in the details sheet and the reader status.
 */
export function ReaderProgressLine({
  progress,
  label,
}: {
  progress: number;
  label: string;
}) {
  const value = clamp(progress);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(value * 100)}
      style={{
        position: "absolute",
        insetInline: 0,
        bottom: 0,
        height: "2px",
        background: "var(--border)",
        overflow: "hidden",
      }}
    >
      <div
        aria-hidden="true"
        style={{
          width: `${value * 100}%`,
          height: "100%",
          background: "var(--accent)",
          transition: "width 120ms linear",
        }}
      />
    </div>
  );
}

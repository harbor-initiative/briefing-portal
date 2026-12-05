"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  useEffect,
  useRef,
  useState,
  useTransition,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  Badge,
  Button,
  IconButton,
  Menu,
  SegmentedControl,
  Sheet,
  useBodyScrollLock,
  type MenuItem,
} from "@brief-portal/ui";
import {
  setReaderModeAction,
  setReaderScaleAction,
  setReaderThemeAction,
} from "@/app/reader-actions";
import { BlockPanel, NotesPanel } from "@/components/reader/annotations-panel";
import { RecentReaderCache } from "@/components/offline-cache";
import { ReaderContext, type ReaderView } from "@/components/reader/reader-context";
import {
  ThemeToggle,
  readThemePreview,
  writeThemePreview,
} from "@/components/theme/theme-toggle";
import styles from "@/components/reader/reader.module.css";
import { ReaderProgressLine, useReaderProgress } from "@/components/reader-progress";
import { ChangesetHistory } from "@/components/reader-session";
import { formatDate, formatText, shouldShowOriginally } from "@/components/format";
import { ShareForm } from "@/components/share-form";
import { ItemControls, ShareList, SourceDateControl } from "@/components/share-list";
import type { Annotation } from "@/lib/annotations";
import type { PreferenceTheme, UserPreferences } from "@/lib/preferences-shared";
import type {
  ContentKind,
  ItemChangeset,
  Note,
  ReadState,
  ShareSummary,
} from "@/lib/types";

export type ReaderDetails = {
  date: string;
  summary: string;
  category: string;
  typeLabel: string;
  relPath: string | null;
  entryPath: string | null;
  mime: string | null;
  agentName: string | null;
  updatedAt: string;
  tags: string[];
  status: string;
  schemaVersion: number | null;
  gitStatus: string | null;
  /** The activity key (0017); the "Originally" line compares against it. */
  activityAt: string;
  /** Recorded source write time (0020); null when the switch is off. */
  sourceDate: string | null;
  /** Source file write time as the ingester last saw it; null without one. */
  sourceMtime: string | null;
  /** The per-item source-date switch (0020). */
  honorSourceDate: boolean;
};

export type ReaderWorkspaceProps = {
  slug: string;
  itemId: string;
  title: string;
  details: ReaderDetails;
  contentKind: ContentKind;
  view: ReaderView;
  supportsModeToggle: boolean;
  /** Hosted public demo: view-only render, no server writes or owner controls. */
  readOnly?: boolean;
  canAnnotate: boolean;
  currentChangesetId: string | null;
  annotations: Annotation[];
  notes: Note[];
  preferences: UserPreferences;
  isOwner: boolean;
  changesets: ItemChangeset[];
  shares: ShareSummary[];
  sharesNow: number;
  readState: ReadState | null;
  children: ReactNode;
};

type SheetName =
  | "details"
  | "notes"
  | "outline"
  | "block"
  | "share"
  | "history"
  | "appearance";

type OutlineHeading = {
  index: number;
  level: number;
  text: string;
};

const KIND_LABEL: Record<ContentKind, string> = {
  legacy: "Legacy content",
  semantic: "Semantic document",
  interactive: "Interactive artifact",
};

const KIND_DESCRIPTION: Record<ContentKind, string> = {
  legacy:
    "Legacy content is read-only. HTML opens as a sandboxed original; reading state is coarse and block annotations are unavailable.",
  semantic:
    "Validated semantic HTML is host-rendered. Blocks are annotatable and progress is saved as you read.",
  interactive:
    "This is a sandboxed interactive artifact. It reports no reading progress and does not accept block annotations.",
};

const SHEET_TOKENS = {
  "--bp-color-bg": "var(--bg)",
  "--bp-color-surface": "var(--surface)",
  "--bp-color-surface-2": "var(--surface-2)",
  "--bp-color-fg": "var(--fg)",
  "--bp-color-muted": "var(--muted)",
  "--bp-color-border": "var(--border)",
  "--bp-color-border-strong": "var(--border)",
  "--bp-color-accent": "var(--accent)",
  "--bp-color-accent-fg": "var(--accent-fg)",
  "--bp-color-accent-soft": "var(--accent-soft)",
  "--bp-color-error": "var(--error)",
  "--bp-color-error-soft": "var(--surface-2)",
  "--bp-color-warning": "var(--warning)",
  "--bp-color-warning-soft": "var(--surface-2)",
  "--bp-color-success": "var(--success)",
  "--bp-color-success-soft": "var(--surface-2)",
  "--bp-color-overlay": "rgb(10 10 10 / 0.44)",
  "--bp-font-body": "var(--font-body)",
  "--bp-font-display": "var(--font-display)",
  "--bp-font-meta": "var(--font-mono)",
  "--bp-shadow-overlay": "0 24px 64px rgb(0 0 0 / 0.28)",
} as unknown as CSSProperties;

function BackIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      <path
        d="M15 5 8 12l7 7"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function NotesIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      <path
        d="M6 4h12v16l-6-4-6 4V4Z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function OutlineIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      <path
        d="M5 7h14M9 12h10M9 17h10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.7"
        strokeLinecap="round"
      />
    </svg>
  );
}

function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      <circle cx="5" cy="12" r="1.6" fill="currentColor" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <circle cx="19" cy="12" r="1.6" fill="currentColor" />
    </svg>
  );
}

function ExpandIcon({ exit = false }: { exit?: boolean }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      {exit ? (
        <path
          d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : (
        <path
          d="M9 4H4v5M15 4h5v5M9 20H4v-5M15 20h5v-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}

function themeApply(theme: PreferenceTheme): "light" | "dark" {
  if (theme !== "system") return theme;
  if (typeof window === "undefined") return "light";
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

/** The stored motion preference wins alongside the OS reduced-motion query. */
function motionReduced(): boolean {
  if (typeof document === "undefined") return false;
  return (
    document.documentElement.dataset.motion === "reduced" ||
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * A menu item unmounts when its menu closes, so restoring focus to the item
 * would land on `<body>`. Resolve the menu's still-mounted trigger through the
 * menu's `aria-labelledby` instead.
 */
function resolveSheetTrigger(candidate: HTMLElement | null): HTMLElement | null {
  if (!candidate) return null;
  const menu = candidate.closest<HTMLElement>('[role="menu"]');
  const labelledBy = menu?.getAttribute("aria-labelledby");
  if (labelledBy) {
    const trigger = document.getElementById(labelledBy);
    if (trigger instanceof HTMLElement) return trigger;
  }
  return candidate;
}

export function ReaderWorkspace({
  slug,
  itemId,
  title,
  details,
  contentKind,
  view,
  supportsModeToggle,
  readOnly = false,
  canAnnotate,
  currentChangesetId,
  annotations,
  notes,
  preferences,
  isOwner,
  changesets,
  shares,
  sharesNow,
  readState,
  children,
}: ReaderWorkspaceProps) {
  const router = useRouter();
  const overlayRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // The element a sheet should return focus to. Captured when the sheet opens,
  // because Dialog's own restore can observe `<body>` after a menu unmounts.
  // Kept in state rather than a ref so menu callbacks created during render
  // never read a ref.
  const [sheetOpener, setSheetOpener] = useState<HTMLElement | null>(null);
  // Monotonic id for mode writes. Only the newest request may settle the
  // optimistic override, so a slow response cannot undo a newer toggle.
  const modeRequestRef = useRef(0);
  const [sheet, setSheet] = useState<SheetName | null>(null);
  const [activeBlockId, setActiveBlockId] = useState<string | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [copyStatus, setCopyStatus] = useState<string | null>(null);
  const [modeOverride, setModeOverride] = useState<{
    base: ReaderView;
    value: ReaderView;
  } | null>(null);
  const [theme, setTheme] = useState<PreferenceTheme>(() =>
    readOnly ? readThemePreview() ?? preferences.theme : preferences.theme,
  );
  const [scale, setScale] = useState(preferences.readerScale);
  const [showAnchors, setShowAnchors] = useState(true);
  const [headings, setHeadings] = useState<OutlineHeading[]>([]);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const scaleTimer = useRef<number | undefined>(undefined);

  const isPdf =
    (details.mime ?? "").split(";", 1)[0].trim().toLowerCase() === "application/pdf" ||
    /\.pdf$/i.test(details.entryPath ?? "");

  const progress = useReaderProgress({
    slug,
    itemId,
    initialProgress: readState?.progress ?? 0,
    initialPosition: readState?.position ?? null,
    track: !readOnly && contentKind === "semantic",
    coarse: !readOnly && contentKind === "legacy" && !isPdf,
    scrollRef,
  });

  useBodyScrollLock(true);

  // The route's `view` is the source of truth; a local override only applies
  // while it was chosen against that same route value (optimistic toggle).
  const mode =
    modeOverride !== null && modeOverride.base === view ? modeOverride.value : view;

  // The outline is derived from the rendered document, never from block ids:
  // headings keep their authored markup and the outline stores only enough to
  // re-resolve the same element by position. Extraction is scheduled after the
  // effect body so the effect itself never synchronously sets state.
  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      if (contentKind !== "semantic") {
        setHeadings((current) => (current.length === 0 ? current : []));
        setSheet((current) => (current === "outline" ? null : current));
        return;
      }
      const root = scrollRef.current?.querySelector<HTMLElement>("[data-reader-document]");
      setHeadings(
        root
          ? Array.from(root.querySelectorAll<HTMLElement>("h1, h2, h3, h4")).map(
              (heading, index) => ({
                index,
                level: Number(heading.tagName.slice(1)),
                text: (heading.textContent ?? "").replace(/\s+/g, " ").trim(),
              }),
            )
          : [],
      );
    });
    return () => {
      cancelled = true;
    };
  }, [children, contentKind, mode, slug, view]);

  // Immersive shell: the application landmarks behind the overlay are inert
  // and hidden from assistive technology, so their links and controls leave
  // the tab order. The reader's own bar and any portalled sheet keep working;
  // the reader is identified by its overlay rather than by the app shell's
  // module-scoped class names, which are not stable selectors.
  useEffect(() => {
    const reader = overlayRef.current;
    if (!reader) return;
    const chrome = Array.from(
      document.querySelectorAll<HTMLElement>(
        'header, nav, [role="banner"], [role="navigation"], a[href="#main"]',
      ),
    ).filter(
      (element) =>
        !reader.contains(element) &&
        element.closest('[role="dialog"]') === null,
    );
    const previous = chrome.map((element) => ({
      element,
      hidden: element.getAttribute("aria-hidden"),
      inert: element.hasAttribute("inert"),
    }));
    for (const element of chrome) {
      element.setAttribute("aria-hidden", "true");
      element.setAttribute("inert", "");
    }
    return () => {
      for (const entry of previous) {
        if (entry.hidden === null) entry.element.removeAttribute("aria-hidden");
        else entry.element.setAttribute("aria-hidden", entry.hidden);
        if (!entry.inert) entry.element.removeAttribute("inert");
      }
    };
  }, []);

  // The stored preference is the source of truth. Applying it here also lets
  // the chosen theme follow the member out of the reader without a reload.
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => {
      // The preference attribute is what the first-paint script and
      // AppearanceSync resolve; keep it aligned with the stored preference.
      root.dataset.themePreference = theme;
      root.dataset.theme = themeApply(theme);
    };
    apply();
    const onChange = () => {
      // The app-bar toggle may have chosen explicit light/dark since this
      // listener was created; trust the live attribute, not the captured prop.
      if (root.dataset.themePreference !== "system") return;
      root.dataset.theme = themeApply("system");
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, [theme]);

  // The bar's theme control writes the live attribute. Keep the Appearance
  // sheet's state aligned with it so both surfaces show the same choice.
  useEffect(() => {
    const root = document.documentElement;
    const read = () => {
      const value = root.dataset.themePreference;
      if (value === "light" || value === "dark" || value === "system") {
        setTheme((current) => (current === value ? current : value));
      }
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme-preference"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    return () => {
      if (scaleTimer.current !== undefined) window.clearTimeout(scaleTimer.current);
      // A mode write that settles after the reader is gone must not navigate.
      modeRequestRef.current += 1;
    };
  }, []);

  const toggleFullscreen = () => {
    if (typeof document === "undefined") return;

    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }

    const root = document.documentElement;
    if (typeof root.requestFullscreen !== "function") return;
    void root.requestFullscreen().catch(() => {
      setCopyStatus("Full screen is unavailable in this browser.");
      window.setTimeout(() => setCopyStatus(null), 2400);
    });
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopyStatus("Link copied");
    } catch {
      setCopyStatus("Could not copy the link");
    }
    window.setTimeout(() => setCopyStatus(null), 2400);
  };

  useEffect(() => {
    const onFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === document.documentElement);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key.toLowerCase() !== "f") return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
      }
      event.preventDefault();
      toggleFullscreen();
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);

  const openSheet = (name: SheetName, trigger?: HTMLElement | null) => {
    // Switching sheets keeps the original opener; only the first open captures
    // a trigger, so closing always returns to where the interaction started.
    if (sheet === null) {
      const active =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setSheetOpener(resolveSheetTrigger(trigger ?? active));
    }
    setSheet(name);
  };

  const closeSheet = (restoreFocus = true) => {
    const opener = sheetOpener;
    setSheetOpener(null);
    if (sheet === "block") setActiveBlockId(null);
    setSheet(null);
    if (!restoreFocus || !opener) return;
    // The dialog's own restore targets whatever it saw after the menu closed
    // (often `<body>`). Wait two frames so that restore has run, then focus the
    // explicit trigger so focus never falls back to the document body.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        if (opener.isConnected) opener.focus({ preventScroll: true });
      });
    });
  };

  const openBlock = (blockId: string) => {
    if (readOnly || !canAnnotate) return;
    if (sheet === null) {
      const block = scrollRef.current?.querySelector<HTMLElement>(
        `[data-block-id="${blockId.replace(/["\\]/g, "\\$&")}"]`,
      );
      setSheetOpener(
        block ??
          (document.activeElement instanceof HTMLElement ? document.activeElement : null),
      );
    }
    setActiveBlockId(blockId);
    setSheet("block");
  };

  const jumpToBlock = (blockId: string) => {
    setActiveBlockId(blockId);
    closeSheet(false);
    window.requestAnimationFrame(() => {
      const element = scrollRef.current?.querySelector<HTMLElement>(
        `[data-block-id="${blockId.replace(/["\\]/g, "\\$&")}"]`,
      );
      if (!element) return;
      element.scrollIntoView({
        block: "start",
        behavior: motionReduced() ? "auto" : "smooth",
      });
      element.focus({ preventScroll: true });
    });
  };

  const jumpToHeading = (index: number) => {
    closeSheet(false);
    // Match the sheet's two-frame focus restoration: the dialog's own cleanup
    // runs first, then the heading receives focus and the scrollport moves.
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        const scroller = scrollRef.current;
        const root = scroller?.querySelector<HTMLElement>("[data-reader-document]");
        const target = root?.querySelectorAll<HTMLElement>("h1, h2, h3, h4")[index];
        if (!scroller || !target) return;

        // Scroll the reader's own scrollport rather than the window, which the
        // fixed overlay never moves.
        const top =
          scroller.scrollTop +
          target.getBoundingClientRect().top -
          scroller.getBoundingClientRect().top;
        scroller.scrollTo({
          top: Math.max(0, top - 12),
          behavior: motionReduced() ? "auto" : "smooth",
        });

        // A heading is not focusable by default. The temporary tab stop is
        // removed on blur and leaves authored ids and block attributes alone.
        const addedTabIndex = !target.hasAttribute("tabindex");
        if (addedTabIndex) {
          target.tabIndex = -1;
          target.addEventListener(
            "blur",
            () => {
              if (target.getAttribute("tabindex") === "-1") target.removeAttribute("tabindex");
            },
            { once: true },
          );
        }
        target.focus({ preventScroll: true });
      });
    });
  };

  const changeMode = (next: string) => {
    if (next !== "original" && next !== "reader") return;
    if (next === mode) return;
    if (readOnly) {
      // The view choice lives in the URL; the demo never writes a preference.
      setModeOverride({ base: view, value: next });
      setPreferenceError(null);
      router.replace(`/b/${slug}?mode=${next}`, { scroll: false });
      return;
    }
    const request = modeRequestRef.current + 1;
    modeRequestRef.current = request;
    setModeOverride({ base: view, value: next });
    setPreferenceError(null);
    startTransition(async () => {
      const result = await setReaderModeAction(next);
      // A newer toggle already owns the optimistic state and the URL.
      if (modeRequestRef.current !== request) return;
      if (result.error) {
        setPreferenceError(result.error);
        setModeOverride(null);
        return;
      }
      router.replace(`/b/${slug}?mode=${next}`, { scroll: false });
    });
  };

  const changeTheme = (next: PreferenceTheme) => {
    setTheme(next);
    setPreferenceError(null);
    if (readOnly) {
      writeThemePreview(next);
      return;
    }
    startTransition(async () => {
      const result = await setReaderThemeAction(next);
      if (result.error) setPreferenceError(result.error);
    });
  };

  const changeScale = (next: number) => {
    setScale(next);
    setPreferenceError(null);
    if (readOnly) return;
    if (scaleTimer.current !== undefined) window.clearTimeout(scaleTimer.current);
    scaleTimer.current = window.setTimeout(() => {
      scaleTimer.current = undefined;
      startTransition(async () => {
        const result = await setReaderScaleAction(next);
        if (result.error) setPreferenceError(result.error);
      });
    }, 500);
  };

  const frameView =
    contentKind === "interactive" ||
    (contentKind === "legacy" &&
      (Boolean(details.mime?.toLowerCase().includes("html")) ||
        Boolean(details.entryPath && /\.(html?|xhtml)$/i.test(details.entryPath))));

  // On narrow bars the installed segmented control is hidden, so the same
  // choice stays available here without spending bar width.
  const modeItems: MenuItem[] = supportsModeToggle
    ? [
        {
          id: "mode-original",
          label: "Original view",
          href: `/b/${slug}?mode=original`,
        },
        {
          id: "mode-reader",
          label: "Reader view",
          href: `/b/${slug}?mode=reader`,
        },
      ]
    : [];

  const menuItems: MenuItem[] = [
    { id: "details", label: "Details", onSelect: () => openSheet("details") },
    ...modeItems,
    {
      id: "notes",
      label: `Notes & highlights (${annotations.length + notes.length})`,
      onSelect: () => openSheet("notes"),
    },
    { id: "appearance", label: "Appearance", onSelect: () => openSheet("appearance") },
    {
      id: "fullscreen",
      label: isFullscreen ? "Exit full screen" : "Full screen",
      onSelect: toggleFullscreen,
    },
    {
      id: "copy-link",
      label: "Copy link",
      onSelect: () => {
        void copyLink();
      },
    },
    {
      id: "open-tab",
      label: "Open in new tab",
      onSelect: () => window.open(window.location.href, "_blank", "noopener,noreferrer"),
    },
    {
      id: "print",
      label: "Print",
      onSelect: () => window.print(),
    },
  ];

  if (contentKind === "semantic") {
    menuItems.push(
      {
        id: "outline",
        label: "Document outline",
        onSelect: () => openSheet("outline"),
      },
      {
        id: "anchors",
        label: showAnchors ? "Hide block anchors" : "Show block anchors",
        onSelect: () => setShowAnchors((current) => !current),
      },
    );
  }

  if (contentKind !== "interactive" && !readOnly) {
    menuItems.push({
      id: "read",
      label: progress.progress >= 1 ? "Mark unread" : "Mark as read",
      onSelect: () => {
        if (progress.progress >= 1) progress.markUnread();
        else progress.markRead();
      },
    });
  }

  if (isOwner && !readOnly) {
    menuItems.push(
      { id: "share", label: "Share", onSelect: () => openSheet("share") },
      { id: "history", label: "History", separatorBefore: true, onSelect: () => openSheet("history") },
    );
  }

  const sheetTitle =
    sheet === "details"
      ? "Details"
      : sheet === "notes"
        ? "Notes & highlights"
        : sheet === "outline"
          ? "Document outline"
          : sheet === "block"
            ? activeBlockId
              ? `Block · ${activeBlockId}`
              : "Block"
            : sheet === "share"
              ? "Share"
              : sheet === "history"
                ? "History"
                : sheet === "appearance"
                  ? "Appearance"
                  : "Reader";

  const sheetDescription =
    sheet === "notes"
      ? readOnly
        ? "Existing highlights and notes, shown read-only."
        : "Private by default. Share a highlight or note with active members when it is useful."
      : sheet === "outline"
        ? "Jump to a heading in this document."
        : sheet === "block"
          ? "Highlight this block or leave a note anchored to it."
          : sheet === "appearance"
            ? "Reader size and theme apply to host-rendered reading."
            : undefined;

  const inner = (
    <div
      ref={overlayRef}
      className={styles.overlay}
      data-content-kind={contentKind}
      style={{ "--reader-scale": String(scale) } as unknown as CSSProperties}
    >
      <header className={styles.bar}>
        <Link className={styles.back} href="/" aria-label="Back to library">
          <BackIcon />
        </Link>

        <div className={styles.titleBlock}>
          {contentKind === "semantic" ? (
            <p className={styles.title} title={formatText(title)}>
              {formatText(title)}
            </p>
          ) : (
            <h1 className={styles.title} title={formatText(title)}>
              {formatText(title)}
            </h1>
          )}
          <p className={styles.barMeta}>
            {details.date ? <span>{details.date}</span> : null}
            {details.category ? <span>{details.category}</span> : null}
            <span>{KIND_LABEL[contentKind]}</span>
            {details.status !== "published" ? <span className="badge">{details.status}</span> : null}
          </p>
        </div>

        <div className={styles.barActions}>
          {supportsModeToggle ? (
            <SegmentedControl
              className={styles.modeSwitch}
              label="Reading view"
              size="sm"
              value={mode}
              onChange={changeMode}
              items={[
                { id: "original", label: "Original" },
                { id: "reader", label: "Reader" },
              ]}
            />
          ) : null}
          {contentKind === "semantic" ? (
            <span className={styles.outlineButtonWrap}>
              <IconButton
                label="Document outline"
                icon={<OutlineIcon />}
                onClick={(event) => openSheet("outline", event.currentTarget)}
              />
            </span>
          ) : null}
          <ThemeToggle persist={!readOnly} className={styles.readerTheme} />
          <IconButton
            label={isFullscreen ? "Exit full screen" : "Full screen"}
            icon={<ExpandIcon exit={isFullscreen} />}
            onClick={toggleFullscreen}
            aria-pressed={isFullscreen}
            aria-keyshortcuts="f"
            className={styles.fullscreenButton}
          />
          <IconButton
            label={`Notes and highlights (${annotations.length + notes.length})`}
            icon={<NotesIcon />}
            onClick={(event) => openSheet("notes", event.currentTarget)}
            className={styles.notesButton}
          />
          <Menu
            label={<MoreIcon />}
            ariaLabel="Reader menu"
            align="end"
            items={menuItems}
          />
        </div>

        {contentKind === "semantic" ? (
          <ReaderProgressLine progress={progress.progress} label="Reading progress" />
        ) : null}
        <span className={styles.copyStatus} role="status" aria-live="polite">
          {copyStatus}
        </span>
      </header>

      <div ref={scrollRef} className={styles.scroll}>
        <div
          className={styles.doc}
          data-view={mode}
          data-frame={frameView ? "true" : "false"}
        >
          {children}
        </div>
      </div>

      <Sheet
        open={sheet !== null}
        onClose={() => closeSheet()}
        title={sheetTitle}
        description={sheetDescription}
        side="right"
        size="md"
        className={styles.sheetPanel}
        style={SHEET_TOKENS}
      >
        {sheet === "details" ? (
          <div className={styles.sheetStack}>
            {details.summary ? <p className={styles.notice}>{details.summary}</p> : null}
            <p className={styles.notice}>{KIND_DESCRIPTION[contentKind]}</p>
            {details.gitStatus === "failed" ? (
              <p className="inline-error" role="status">
                The Git projection for this changeset failed. The item is readable, but its Git
                history is incomplete.
              </p>
            ) : null}

            <dl className={styles.detailsList}>
              {details.relPath ? (
                <div className={styles.detailsRow}>
                  <dt>Source</dt>
                  <dd>{details.relPath}</dd>
                </div>
              ) : null}
              <div className={styles.detailsRow}>
                <dt>Kind</dt>
                <dd>{details.typeLabel}</dd>
              </div>
              <div className={styles.detailsRow}>
                <dt>Content</dt>
                <dd>{KIND_LABEL[contentKind]}</dd>
              </div>
              {details.schemaVersion ? (
                <div className={styles.detailsRow}>
                  <dt>Contract</dt>
                  <dd>Version {details.schemaVersion}</dd>
                </div>
              ) : null}
              {details.mime ? (
                <div className={styles.detailsRow}>
                  <dt>Format</dt>
                  <dd>{details.mime}</dd>
                </div>
              ) : null}
              {details.agentName ? (
                <div className={styles.detailsRow}>
                  <dt>Agent</dt>
                  <dd>{details.agentName}</dd>
                </div>
              ) : null}
              <div className={styles.detailsRow}>
                <dt>Status</dt>
                <dd>{details.status}</dd>
              </div>
              <div className={styles.detailsRow}>
                <dt>Changed</dt>
                <dd>{formatDate(details.updatedAt)}</dd>
              </div>
              {details.sourceDate &&
              shouldShowOriginally(details.sourceDate, details.activityAt) ? (
                <div className={styles.detailsRow}>
                  <dt>Originally</dt>
                  <dd>{formatDate(details.sourceDate)}</dd>
                </div>
              ) : null}
              {currentChangesetId ? (
                <div className={styles.detailsRow}>
                  <dt>Changeset</dt>
                  <dd>
                    <code>{currentChangesetId}</code>
                  </dd>
                </div>
              ) : null}
            </dl>

            {details.tags.length > 0 ? (
              <p className={styles.tagRow}>
                {details.tags.map((tag) => (
                  <Badge key={tag}>{tag}</Badge>
                ))}
              </p>
            ) : null}

            {contentKind !== "interactive" && !readOnly ? (
              <section className={styles.sheetSection} aria-labelledby="reader-reading-title">
                <h3 id="reader-reading-title" className={styles.sectionTitle}>
                  Reading
                </h3>
                <p className="meta" role="status" aria-live="polite">
                  {contentKind === "semantic"
                    ? `${progress.status ?? "0%"} through this document`
                    : progress.status ?? "Opened"}
                  {progress.saving ? " · Saving…" : ""}
                </p>
                {progress.error ? (
                  <p className="inline-error" role="alert">
                    {progress.error}
                  </p>
                ) : null}
                <div className={styles.annotationActions}>
                  {progress.progress >= 1 ? (
                    <Button size="sm" variant="secondary" onClick={progress.markUnread}>
                      Mark unread
                    </Button>
                  ) : (
                    <Button size="sm" variant="primary" onClick={progress.markRead}>
                      Mark as read
                    </Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={() => openSheet("notes")}>
                    Notes
                  </Button>
                </div>
              </section>
            ) : null}

            {isOwner && !readOnly ? (
              <section className={styles.sheetSection} aria-labelledby="reader-manage-title">
                <h3 id="reader-manage-title" className={styles.sectionTitle}>
                  Manage
                </h3>
                <ItemControls
                  slug={slug}
                  status={details.status}
                  latestChangesetId={currentChangesetId}
                />
                <SourceDateControl
                  slug={slug}
                  sourceDate={details.sourceDate}
                  sourceMtime={details.sourceMtime}
                  honorSourceDate={details.honorSourceDate}
                />
              </section>
            ) : null}
          </div>
        ) : null}

        {sheet === "notes" ? (
          <NotesPanel
            slug={slug}
            itemId={itemId}
            annotations={annotations}
            notes={notes}
            canAnnotate={canAnnotate}
            isOwner={isOwner}
            readOnly={readOnly}
            onJump={jumpToBlock}
          />
        ) : null}

        {sheet === "outline" ? (
          headings.length === 0 ? (
            <p className={styles.notice}>
              This document has no headings to outline.
            </p>
          ) : (
            <nav aria-label="Document outline" className={styles.outline}>
              <ul className={styles.outlineList}>
                {headings.map((heading) => (
                  <li key={heading.index}>
                    <button
                      type="button"
                      className={styles.outlineItem}
                      data-level={heading.level}
                      onClick={() => jumpToHeading(heading.index)}
                    >
                      {heading.text || "Untitled heading"}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          )
        ) : null}

        {sheet === "block" && activeBlockId ? (
          <BlockPanel
            key={activeBlockId}
            slug={slug}
            itemId={itemId}
            changesetId={currentChangesetId}
            blockId={activeBlockId}
            annotations={annotations}
            canAnnotate={canAnnotate}
            isOwner={isOwner}
            readOnly={readOnly}
          />
        ) : null}

        {!readOnly && sheet === "share" ? (
          <div className={styles.sheetStack}>
            <ShareForm slug={slug} itemId={itemId} />
            <section className={styles.sheetSection} aria-labelledby="reader-shares-title">
              <h3 id="reader-shares-title" className={styles.sectionTitle}>
                Share links
              </h3>
              <p className={styles.notice}>
                Revoking a link stops it immediately, including any content token it opened.
              </p>
              <ShareList slug={slug} shares={shares} now={sharesNow} />
            </section>
          </div>
        ) : null}

        {!readOnly && sheet === "history" ? (
          <ChangesetHistory
            slug={slug}
            currentId={currentChangesetId}
            changesets={changesets}
          />
        ) : null}

        {sheet === "appearance" ? (
          <div className={styles.sheetStack}>
            <section className={styles.sheetSection}>
              <h3 className={styles.sectionTitle}>Theme</h3>
              <SegmentedControl
                label="Theme"
                value={theme}
                onChange={(next) => {
                  if (next === "light" || next === "dark" || next === "system") {
                    changeTheme(next);
                  }
                }}
                items={[
                  { id: "light", label: "Light" },
                  { id: "dark", label: "Dark" },
                  { id: "system", label: "System" },
                ]}
              />
            </section>

            {supportsModeToggle ? (
              <section className={styles.sheetSection}>
                <h3 className={styles.sectionTitle}>Reading view</h3>
                <SegmentedControl
                  label="Reading view"
                  value={mode}
                  onChange={changeMode}
                  items={[
                    { id: "original", label: "Original" },
                    { id: "reader", label: "Reader" },
                  ]}
                />
              </section>
            ) : null}

            <section className={styles.sheetSection}>
              <h3 className={styles.sectionTitle}>Reader size</h3>
              <label className="label" htmlFor="reader-scale">
                Text size: {Math.round(scale * 100)}%
              </label>
              <input
                className={styles.range}
                id="reader-scale"
                type="range"
                min={0.75}
                max={2.5}
                step={0.05}
                value={scale}
                onChange={(event) => changeScale(Number(event.target.value))}
              />
              <p className={styles.notice}>
                Applies to host-rendered reading, including semantic originals. Legacy HTML keeps
                the document&rsquo;s own design.
              </p>
            </section>

            {contentKind === "semantic" ? (
              <label className="check">
                <input
                  type="checkbox"
                  checked={showAnchors}
                  onChange={(event) => setShowAnchors(event.target.checked)}
                />
                <span>Show block anchors</span>
              </label>
            ) : null}

            {preferenceError ? (
              <p className="inline-error" role="alert">
                {preferenceError}
              </p>
            ) : null}
            <Badge tone="neutral">{KIND_LABEL[contentKind]}</Badge>
          </div>
        ) : null}
      </Sheet>
    </div>
  );

  return (
    <ReaderContext.Provider
      value={{
        canAnnotate,
        showAnchors,
        activeBlockId,
        annotations,
        openBlock,
      }}
    >
      <RecentReaderCache />
      {inner}
    </ReaderContext.Provider>
  );
}

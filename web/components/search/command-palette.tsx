"use client";

import { CommandMenu, type CommandGroup, type CommandItem } from "@brief-portal/ui";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { COMMAND_OPEN_EVENT } from "@/components/search/command-events";
import { workbenchVisible, type WorkbenchAccess } from "@/components/shell/types";
import { collectionHref } from "@/components/collections/links";
import styles from "@/components/search/search.module.css";
import { paletteSchema, type PaletteResponse } from "@/components/search/types";

const RECENT_KEY = "brief_recent_queries";
const RECENT_LIMIT = 8;
const MIN_QUERY = 2;
const EMPTY: PaletteResponse = { items: [], collections: [], patterns: [] };

function parseResponse(value: unknown): PaletteResponse {
  const parsed = paletteSchema.safeParse(value);
  return parsed.success ? parsed.data : EMPTY;
}

function readRecent(): string[] {
  try {
    const raw = window.localStorage.getItem(RECENT_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry): entry is string => typeof entry === "string")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0)
      .slice(0, RECENT_LIMIT);
  } catch {
    return [];
  }
}

type Props = {
  isOwner: boolean;
  workbenchAccess: WorkbenchAccess;
};

export function CommandPalette({ isOwner, workbenchAccess }: Props) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PaletteResponse>(EMPTY);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<string[]>([]);
  const requestId = useRef(0);

  const openPalette = useCallback(() => {
    setRecent(readRecent());
    setOpen(true);
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      const commandShortcut = (event.metaKey || event.ctrlKey) && key === "k";
      const slashShortcut =
        event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey;

      if (commandShortcut) {
        event.preventDefault();
        openPalette();
        return;
      }
      if (!slashShortcut) return;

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
      openPalette();
    };

    const onOpen = () => openPalette();
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener(COMMAND_OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener(COMMAND_OPEN_EVENT, onOpen);
    };
  }, [openPalette]);

  useEffect(() => {
    if (!open) return;

    const trimmed = query.trim();
    if (trimmed.length < MIN_QUERY) return;

    const controller = new AbortController();
    const current = requestId.current + 1;
    requestId.current = current;

    const timer = window.setTimeout(async () => {
      try {
        const response = await fetch(
          `/api/search?q=${encodeURIComponent(trimmed)}`,
          { signal: controller.signal, headers: { accept: "application/json" } },
        );
        if (response.status === 401) {
          setResults(EMPTY);
          setError("Your session ended. Sign in again.");
          return;
        }
        if (!response.ok) throw new Error(`search failed: ${response.status}`);
        const payload: unknown = await response.json();
        if (requestId.current !== current) return;
        setResults(parseResponse(payload));
      } catch {
        if (controller.signal.aborted || requestId.current !== current) return;
        setResults(EMPTY);
        setError("Search is unavailable right now.");
      } finally {
        if (requestId.current === current && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    }, 180);

    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, open]);

  const close = useCallback(() => {
    requestId.current += 1;
    setOpen(false);
    setQuery("");
    setResults(EMPTY);
    setError(null);
    setLoading(false);
  }, []);

  const changeQuery = useCallback((value: string) => {
    setQuery(value);
    if (value.trim().length >= MIN_QUERY) {
      setError(null);
      setLoading(true);
      return;
    }
    requestId.current += 1;
    setResults(EMPTY);
    setError(null);
    setLoading(false);
  }, []);

  const remember = useCallback((value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    setRecent((previous) => {
      const next = [trimmed, ...previous.filter((entry) => entry !== trimmed)].slice(
        0,
        RECENT_LIMIT,
      );
      try {
        window.localStorage.setItem(RECENT_KEY, JSON.stringify(next));
      } catch {
        // Storage can be unavailable in private mode; recents are optional.
      }
      return next;
    });
  }, []);

  const visit = useCallback(
    (href: string, remembered?: string) => {
      if (remembered) remember(remembered);
      router.push(href);
    },
    [remember, router],
  );

  const groups = useMemo<CommandGroup[]>(() => {
    const trimmed = query.trim();
    const navigation: CommandItem[] = [
      {
        id: "go-library",
        label: "Go to Library",
        description: "Browse the index",
        onSelect: () => visit("/"),
      },
      {
        id: "go-collections",
        label: "Open collections",
        description: "Pinned reading and saved queries",
        onSelect: () => visit("/collections"),
      },
      {
        id: "ask-library",
        label: "Ask the library",
        description: "Cited extractive answer",
        onSelect: () => visit("/ask"),
      },
      {
        id: "go-today",
        label: "Go to Today",
        description: "Continue reading",
        onSelect: () => visit("/today"),
      },
    ];

    if (workbenchVisible(workbenchAccess)) {
      navigation.push({
        id: "go-workbench",
        label: "Open Workbench",
        description: isOwner ? "Inbox and studio" : "Requests",
        onSelect: () => visit("/workbench"),
      });
      if (!isOwner) {
        navigation.push({
          id: "create-request",
          label: "Create a request",
          description: "Ask the agent for new work",
          onSelect: () => visit("/workbench"),
        });
      }
    }

    navigation.push(
      {
        id: "go-you",
        label: "Open You",
        description: "Appearance, motion, and notes",
        onSelect: () => visit("/you"),
      },
      {
        id: "change-appearance",
        label: "Change appearance",
        description: "Material, light and dark, motion",
        onSelect: () => visit("/you"),
      },
      {
        id: "open-search",
        label: "Open full search",
        description: "Deep-linkable results",
        shortcut: "/",
        onSelect: () => visit(trimmed.length >= MIN_QUERY ? `/search?q=${encodeURIComponent(trimmed)}` : "/search", trimmed),
      },
    );

    if (isOwner) {
      navigation.push(
        {
          id: "go-admin",
          label: "Open Admin",
          description: "Brand, access, materials",
          onSelect: () => visit("/admin"),
        },
        {
          id: "go-operations",
          label: "Open Operations",
          description: "Keys, gates, projection",
          onSelect: () => visit("/operations"),
        },
      );
    }

    const searchAction = navigation.find((item) => item.id === "open-search");
    const orderedActions =
      trimmed.length >= MIN_QUERY && searchAction
        ? [searchAction, ...navigation.filter((item) => item !== searchAction)]
        : navigation;

    const actionsGroup: CommandGroup = {
      id: "actions",
      label: "Actions",
      items: orderedActions,
    };

    if (trimmed.length < MIN_QUERY) {
      const recentGroup: CommandGroup = {
        id: "recent",
        label: "Recent searches",
        items: recent.map((entry, index) => ({
          id: `recent-${index}`,
          label: entry,
          description: "Recent search",
          onSelect: () =>
            visit(`/search?q=${encodeURIComponent(entry)}`, entry),
        })),
      };
      return recent.length > 0 ? [recentGroup, actionsGroup] : [actionsGroup];
    }

    const itemGroup: CommandGroup = {
      id: "items",
      label: "Items",
      items: results.items.map((item) => ({
        id: item.id,
        label: item.title,
        description: [item.type.replace("-", " "), item.category].filter(Boolean).join(" — "),
        onSelect: () => visit(`/b/${item.slug}`, trimmed),
      })),
    };

    const collectionGroup: CommandGroup = {
      id: "collections",
      label: "Collections",
      items: results.collections.map((collection) => ({
        id: collection.id,
        label: collection.name,
        description:
          collection.description ||
          `${collection.itemCount} ${collection.itemCount === 1 ? "item" : "items"}`,
        onSelect: () => visit(collectionHref(collection.id), trimmed),
      })),
    };

    const patternGroup: CommandGroup = {
      id: "patterns",
      label: "Patterns",
      items: results.patterns.map((pattern) => ({
        id: pattern.id,
        label: pattern.name,
        description: pattern.description || pattern.type,
        onSelect: () =>
          visit(
            isOwner
              ? `/workbench/patterns/${encodeURIComponent(pattern.slug)}`
              : "/workbench/studio",
            trimmed,
          ),
      })),
    };

    return [itemGroup, collectionGroup, patternGroup, actionsGroup];
  }, [
    isOwner,
    query,
    recent,
    results,
    visit,
    workbenchAccess,
  ]);

  const trimmed = query.trim();
  const resultCount =
    results.items.length + results.collections.length + results.patterns.length;
  const footer =
    error !== null ? null : trimmed.length === 1 ? (
      <span>Type one more character to search the library.</span>
    ) : trimmed.length >= MIN_QUERY && resultCount === 0 && !loading ? (
      <span>
        No matches for “{trimmed}”. Press Enter on “Open full search” to try again.
      </span>
    ) : (
      <span>Arrow keys move · Enter opens · Esc closes</span>
    );

  return (
    <>
      <button
        type="button"
        className={styles.trigger}
        onClick={openPalette}
        aria-label="Search and commands"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-keyshortcuts="Control+K Meta+K"
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={styles.icon}>
          <circle cx="11" cy="11" r="6.5" />
          <path d="m16 16 4 4" />
        </svg>
        <span className={styles.triggerLabel}>Search</span>
        <kbd className={styles.key} aria-hidden="true">
          /
        </kbd>
      </button>
      <CommandMenu
        open={open}
        onClose={close}
        label="Search and commands"
        query={query}
        onQueryChange={changeQuery}
        groups={groups}
        loading={loading}
        error={error}
        emptyMessage={`No matches for “${trimmed}”.`}
        placeholder="Search items, collections, patterns, actions"
        footer={footer}
      />
    </>
  );
}

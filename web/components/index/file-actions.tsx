"use client";

import { useRouter } from "next/navigation";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
} from "react";
import { createPortal } from "react-dom";
import styles from "@/components/index/index.module.css";

const MENU_WIDTH = 208;
const MENU_MARGIN = 8;
const MENU_GAP = 6;
const MENU_MIN_SPACE = 180;

export const CLOSE_ROW_MENUS_EVENT = "bp:close-row-menus";
export const CLOSE_FILTER_PANELS_EVENT = "bp:close-filter-panels";

const TABBABLE_SELECTOR = [
  "a[href]",
  "button:not([disabled])",
  'input:not([disabled]):not([type="hidden"])',
  "select:not([disabled])",
  "summary",
  "textarea:not([disabled])",
  '[tabindex]:not([tabindex="-1"])',
].join(",");

type MenuPosition = {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
};

type CopyStatus = { message: string; tone: "success" | "error" } | null;

function MoreIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width="18" height="18">
      <circle cx="5" cy="12" r="1.6" fill="currentColor" />
      <circle cx="12" cy="12" r="1.6" fill="currentColor" />
      <circle cx="19" cy="12" r="1.6" fill="currentColor" />
    </svg>
  );
}

function tabbableElements(): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>(TABBABLE_SELECTOR)).filter(
    (element) => {
      if (element.tabIndex < 0 && element.tagName !== "SUMMARY") return false;
      if (element.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
      const style = window.getComputedStyle(element);
      return (
        style.display !== "none" &&
        style.visibility !== "hidden" &&
        element.getClientRects().length > 0
      );
    },
  );
}

function measureMenu(rect: DOMRect): MenuPosition {
  const width = Math.min(MENU_WIDTH, window.innerWidth - MENU_MARGIN * 2);
  const left = Math.max(
    MENU_MARGIN,
    Math.min(rect.right - width, window.innerWidth - MENU_MARGIN - width),
  );
  const below = window.innerHeight - rect.bottom - MENU_GAP - MENU_MARGIN;
  const above = rect.top - MENU_GAP - MENU_MARGIN;
  const maxHeight = Math.max(80, Math.min(window.innerHeight - MENU_MARGIN * 2, 320));

  if (below < MENU_MIN_SPACE && above > below) {
    return {
      left,
      width,
      maxHeight: Math.min(maxHeight, Math.max(80, above)),
      bottom: window.innerHeight - rect.top + MENU_GAP,
    };
  }

  return {
    left,
    width,
    maxHeight: Math.min(maxHeight, Math.max(80, below)),
    top: rect.bottom + MENU_GAP,
  };
}

export function FileActions({
  slug,
  title,
  href,
}: {
  slug: string;
  title: string;
  href: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [status, setStatus] = useState<CopyStatus>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const statusTimer = useRef<number | null>(null);
  const mountedRef = useRef(true);

  const clearStatus = useCallback(() => {
    if (statusTimer.current !== null) {
      window.clearTimeout(statusTimer.current);
      statusTimer.current = null;
    }
    setStatus(null);
  }, []);

  const close = useCallback(
    (restoreFocus: boolean) => {
      setOpen(false);
      clearStatus();
      if (restoreFocus) {
        requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
      }
    },
    [clearStatus],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
    };
  }, []);

  useEffect(() => {
    const handleClose = () => close(false);
    window.addEventListener(CLOSE_ROW_MENUS_EVENT, handleClose);
    return () => window.removeEventListener(CLOSE_ROW_MENUS_EVENT, handleClose);
  }, [close]);

  useEffect(() => {
    if (!open) return;

    const updatePosition = () => {
      const rect = triggerRef.current?.getBoundingClientRect();
      if (rect) setPosition(measureMenu(rect));
    };
    updatePosition();

    window.addEventListener("resize", updatePosition);
    window.addEventListener("scroll", updatePosition, true);

    const frame = requestAnimationFrame(() => {
      menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    });

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (containerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      close(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);

    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", updatePosition);
      window.removeEventListener("scroll", updatePosition, true);
      document.removeEventListener("pointerdown", handlePointerDown);
    };
  }, [open, close]);

  const openMenu = () => {
    window.dispatchEvent(new Event(CLOSE_ROW_MENUS_EVENT));
    window.dispatchEvent(new Event(CLOSE_FILTER_PANELS_EVENT));
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) setPosition(measureMenu(rect));
    setOpen(true);
  };

  const copyLink = async () => {
    let nextStatus: CopyStatus;
    try {
      await navigator.clipboard.writeText(new URL(href, window.location.origin).toString());
      nextStatus = { message: "Link copied", tone: "success" };
    } catch {
      nextStatus = { message: "Could not copy link", tone: "error" };
    }
    if (!mountedRef.current) return;
    setStatus(nextStatus);
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current);
    statusTimer.current = window.setTimeout(() => {
      statusTimer.current = null;
      setStatus(null);
    }, 2400);
  };

  const focusTabTarget = (direction: 1 | -1) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        const trigger = triggerRef.current;
        if (!trigger) return;
        const tabbables = tabbableElements().filter(
          (element) =>
            !menuRef.current?.contains(element) && !popoverRef.current?.contains(element),
        );
        const index = tabbables.indexOf(trigger);
        const target =
          index === -1 ? trigger : (tabbables[index + direction] ?? trigger);
        target.focus({ preventScroll: true });
      });
    });
  };

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      close(true);
      return;
    }
    if (event.key === "Tab") {
      event.preventDefault();
      const direction = event.shiftKey ? -1 : 1;
      close(false);
      focusTabTarget(direction);
      return;
    }

    const entries = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>('[role="menuitem"]'),
    );
    if (entries.length === 0) return;

    const focused = document.activeElement;
    const index = focused instanceof HTMLElement ? entries.indexOf(focused) : -1;
    let nextIndex: number | null = null;

    if (event.key === "ArrowDown") nextIndex = index < 0 ? 0 : (index + 1) % entries.length;
    else if (event.key === "ArrowUp")
      nextIndex = index < 0 ? entries.length - 1 : (index - 1 + entries.length) % entries.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = entries.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      entries[nextIndex]?.focus();
    }
  };

  const menuStyle: CSSProperties | undefined = position
    ? {
        left: position.left,
        width: position.width,
        maxHeight: position.maxHeight,
        top: position.top,
        bottom: position.bottom,
      }
    : undefined;

  return (
    <div ref={containerRef} className={styles.rowActions}>
      <button
        ref={triggerRef}
        type="button"
        className={styles.actionTrigger}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={`Actions for ${title}`}
        onClick={() => {
          if (open) close(false);
          else openMenu();
        }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            if (!open) openMenu();
          } else if (open && event.key === "Escape") {
            event.preventDefault();
            close(true);
          }
        }}
      >
        <MoreIcon />
      </button>

      {open && position
        ? createPortal(
            <div
              ref={popoverRef}
              className={styles.actionMenu}
              style={menuStyle}
            >
              <div
                ref={menuRef}
                role="menu"
                aria-label={`Actions for ${title}`}
                className={styles.actionMenuList}
                onKeyDown={handleMenuKeyDown}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={styles.actionItem}
                  onClick={() => {
                    close(true);
                    router.push(`/b/${slug}`);
                  }}
                >
                  Open
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.actionItem}
                  onClick={() => {
                    close(true);
                    window.open(href, "_blank", "noopener,noreferrer");
                  }}
                >
                  Open in new tab
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.actionItem}
                  onClick={() => {
                    void copyLink();
                  }}
                >
                  Copy link
                </button>
              </div>
              <p
                className={styles.actionStatus}
                data-tone={status?.tone ?? "success"}
                role="status"
                aria-live="polite"
              >
                {status?.message ?? ""}
              </p>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

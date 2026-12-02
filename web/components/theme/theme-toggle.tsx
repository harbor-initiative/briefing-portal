"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { saveThemeAction } from "@/app/preference-actions";
import styles from "@/components/theme/theme-toggle.module.css";

export type ThemeChoice = "system" | "light" | "dark";
type Choice = ThemeChoice;

// Must match `THEME_COOKIE` in `lib/theme.ts`; that module imports
// `next/headers` and cannot be bundled into a client component.
const THEME_COOKIE = "brief_theme";
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;

/**
 * The public demo has no member to save a preference for. Its toggle still
 * previews a theme and keeps it across navigation in this browser only.
 */
export const THEME_PREVIEW_KEY = "brief_theme_preview";

export function readThemePreview(): ThemeChoice | null {
  if (typeof window === "undefined") return null;
  if (document.documentElement.dataset.demo !== "true") return null;
  try {
    const value = window.localStorage.getItem(THEME_PREVIEW_KEY);
    return value === "light" || value === "dark" || value === "system" ? value : null;
  } catch {
    return null;
  }
}

export function writeThemePreview(choice: ThemeChoice) {
  if (document.documentElement.dataset.demo !== "true") return;
  try {
    window.localStorage.setItem(THEME_PREVIEW_KEY, choice);
  } catch {
    // A blocked localStorage must not break the preview for this page.
  }
}

const OPTIONS = [
  { value: "system", label: "System" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
] as const satisfies ReadonlyArray<{ value: Choice; label: string }>;

type Props = {
  /** Skip the server action on hosts without an authenticated member. */
  persist?: boolean;
  className?: string;
};

function ThemeIcon({ name }: { name: Choice }) {
  if (name === "light") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="4" />
        <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
      </svg>
    );
  }
  if (name === "dark") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <rect x="3" y="4" width="18" height="12" rx="2" />
      <path d="M8 20h8M12 16v4" />
    </svg>
  );
}

function resolveTheme(choice: Choice, media: MediaQueryList): "light" | "dark" {
  if (choice === "system") return media.matches ? "dark" : "light";
  return choice;
}

/** Resolve the document at call time so event handlers never capture it. */
export function applyTheme(choice: Choice) {
  const root = document.documentElement;
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  root.dataset.themePreference = choice;
  root.dataset.theme = resolveTheme(choice, media);
}

function hasThemeCookie(choice: Choice): boolean {
  return document.cookie.split(/;\s*/).includes(`${THEME_COOKIE}=${choice}`);
}

function mirrorThemeCookie(choice: Choice): boolean {
  const secure = window.location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${THEME_COOKIE}=${choice}; Path=/; Max-Age=${COOKIE_MAX_AGE}; SameSite=Lax${secure}`;
  return hasThemeCookie(choice);
}

function rollBackTheme(previous: Choice) {
  applyTheme(previous);
  mirrorThemeCookie(previous);
}

function motionAllowed(): boolean {
  if (document.documentElement.dataset.motion === "reduced") return false;
  return !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function subscribePreference(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme-preference"],
  });
  return () => observer.disconnect();
}

function getPreferenceSnapshot(): Choice {
  const stored = document.documentElement.dataset.themePreference;
  return stored === "light" || stored === "dark" ? stored : "system";
}

function getPreferenceServerSnapshot(): Choice {
  return "system";
}

/**
 * Three-way theme control for the app bar and public headers.
 *
 * Subscribes to the server-resolved `data-theme-preference` attribute, so every
 * press updates the document attribute synchronously. Signed-in hosts also
 * mirror the choice into the non-httpOnly `brief_theme` cookie for first paint
 * and ask the server action to store it; public hosts only preview the theme
 * for the current document. The OS preference is consulted through `matchMedia`
 * for `system`; live OS changes are applied by `AppearanceSync`.
 */
export function ThemeToggle({ persist = true, className }: Props) {
  const preference = useSyncExternalStore(
    subscribePreference,
    getPreferenceSnapshot,
    getPreferenceServerSnapshot,
  );
  const [notice, setNotice] = useState("");
  const [systemDark, setSystemDark] = useState(false);
  const saveTicket = useRef(0);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const sync = () => setSystemDark(media.matches);
    sync();
    media.addEventListener("change", sync);
    return () => media.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    if (persist) return;
    const stored = readThemePreview();
    if (stored && getPreferenceSnapshot() !== stored) applyTheme(stored);
  }, [persist]);

  function choose(choice: Choice) {
    const previous = getPreferenceSnapshot();
    setNotice("");

    if (typeof document.startViewTransition === "function" && motionAllowed()) {
      document.startViewTransition(() => applyTheme(choice));
    } else {
      applyTheme(choice);
    }

    // Public hosts only preview the theme for this document; the year-long
    // cookie belongs to a signed-in member's persisted choice. localStorage
    // keeps the preview across navigation without minting a cookie.
    if (!persist) {
      writeThemePreview(choice);
      return;
    }

    const cookieMirrored = mirrorThemeCookie(choice);
    const ticket = ++saveTicket.current;
    void saveThemeAction(choice)
      .then((result) => {
        if (saveTicket.current !== ticket) return;
        if (result.error) {
          rollBackTheme(previous);
          setNotice(result.error);
          return;
        }
        // A legacy httpOnly cookie blocks the client write; the action's
        // Set-Cookie normally replaces it. If the choice still is not readable
        // for the next first paint, roll the document back instead of pretending.
        if (!cookieMirrored && !hasThemeCookie(choice)) {
          rollBackTheme(previous);
          setNotice(
            "Your account saved the theme, but this browser blocked the cookie that applies it on the next visit.",
          );
        }
      })
      .catch(() => {
        if (saveTicket.current !== ticket) return;
        rollBackTheme(previous);
        setNotice("Theme could not be saved. Try again.");
      });
  }

  const resolvedTheme =
    preference === "system" ? (systemDark ? "dark" : "light") : preference;
  const nextTheme = resolvedTheme === "dark" ? "light" : "dark";

  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      <div className={styles.group} role="group" aria-label="Theme">
        {OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={styles.option}
            aria-pressed={preference === option.value}
            onClick={() => choose(option.value)}
          >
            <ThemeIcon name={option.value} />
            <span className={styles.label}>{option.label}</span>
          </button>
        ))}
      </div>
      <button
        type="button"
        className={styles.compact}
        aria-label={`Switch to ${nextTheme} theme`}
        title={`Switch to ${nextTheme} theme`}
        onClick={() => choose(nextTheme)}
      >
        <ThemeIcon name={nextTheme} />
      </button>
      <span className={styles.status} role="status" aria-live="polite">
        {notice}
      </span>
    </div>
  );
}

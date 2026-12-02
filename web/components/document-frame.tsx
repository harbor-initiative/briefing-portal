"use client";

import { useEffect, useState } from "react";
import type { ContentTheme } from "@/lib/content";

type Props = {
  src: string;
  title: string;
  interactive: boolean;
  /** The server-read preference, so the first paint matches the app theme. */
  initialTheme: ContentTheme;
};

/**
 * Hand the iframe a resolved light/dark theme, never `system`. The bridge
 * exposes page-specific overrides only for `data-briefing-theme="dark"`, so
 * forwarding `system` on an OS-dark host leaves those pages half-light.
 * The live `data-theme` is kept resolved by the first-paint script and
 * AppearanceSync; fall back to the stored choice only when it is absent.
 */
function resolveTheme(preference: string | null, resolved: string | null): ContentTheme {
  if (resolved === "light" || resolved === "dark") return resolved;
  if (preference === "light" || preference === "dark") return preference;
  return "system";
}

/**
 * Sandbox the original document and pass it the current app theme. There is no
 * script bridge: the theme is a presentation-only query value, and static
 * content still runs with `script-src 'none'`.
 */
export function DocumentFrame({ src, title, interactive, initialTheme }: Props) {
  const [theme, setTheme] = useState<ContentTheme>(initialTheme);

  useEffect(() => {
    const root = document.documentElement;
    const read = () => {
      setTheme(
        resolveTheme(
          root.getAttribute("data-theme-preference"),
          root.getAttribute("data-theme"),
        ),
      );
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-preference"],
    });
    return () => observer.disconnect();
  }, []);

  const themed = new URL(src);
  themed.searchParams.set("theme", theme);

  return (
    <iframe
      src={themed.toString()}
      title={title}
      sandbox={interactive ? "allow-scripts" : ""}
      referrerPolicy="no-referrer"
      loading="lazy"
    />
  );
}

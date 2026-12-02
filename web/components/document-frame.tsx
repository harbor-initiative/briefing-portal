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

/** Keep the stored preference; `system` already follows the OS in the frame. */
function resolveTheme(preference: string | null, resolved: string | null): ContentTheme {
  if (preference === "light" || preference === "dark" || preference === "system") {
    return preference;
  }
  if (resolved === "light" || resolved === "dark") return resolved;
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

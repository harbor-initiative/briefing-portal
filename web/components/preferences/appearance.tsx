"use client";

import { useEffect } from "react";

/**
 * Keeps `data-theme` resolved after hydration. The inline first-paint script in
 * the root layout handles the initial load; this component handles OS preference
 * changes and preference updates that arrive without a full document load.
 */
export function AppearanceSync() {
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia("(prefers-color-scheme: dark)");

    const apply = () => {
      const preference = root.dataset.themePreference ?? "system";
      const resolved =
        preference === "dark" || preference === "light"
          ? preference
          : media.matches
            ? "dark"
            : "light";
      // Writing `data-theme` is itself observed below; only touch it when the
      // resolved value actually changes so the observer cannot loop.
      if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
    };

    apply();
    media.addEventListener("change", apply);

    const observer = new MutationObserver(apply);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["data-theme-preference", "data-theme"],
    });

    return () => {
      media.removeEventListener("change", apply);
      observer.disconnect();
    };
  }, []);

  return null;
}

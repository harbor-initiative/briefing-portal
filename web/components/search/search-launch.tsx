"use client";

import { openCommandPalette } from "@/components/search/command-events";
import styles from "@/components/search/search.module.css";

export function SearchLaunchButton({ label = "Search and commands" }: { label?: string }) {
  return (
    <button
      type="button"
      className={styles.launch}
      onClick={openCommandPalette}
      aria-haspopup="dialog"
      aria-keyshortcuts="Control+K Meta+K"
    >
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" className={styles.icon}>
        <circle cx="11" cy="11" r="6.5" />
        <path d="m16 16 4 4" />
      </svg>
      <span>{label}</span>
      <kbd className={styles.key} aria-hidden="true">
        /
      </kbd>
    </button>
  );
}

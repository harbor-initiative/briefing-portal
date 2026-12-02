"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useTransition } from "react";
import styles from "@/components/index/today.module.css";

const REFRESH_DEBOUNCE_MS = 30_000;

const statusStyle = {
  position: "absolute",
  width: 1,
  height: 1,
  margin: -1,
  padding: 0,
  overflow: "hidden",
  clip: "rect(0 0 0 0)",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
  border: 0,
} as const;

export function TodayRefresh() {
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const lastRefresh = useRef(0);

  const refresh = useCallback(() => {
    lastRefresh.current = Date.now();
    startRefresh(() => {
      router.refresh();
    });
  }, [router, startRefresh]);

  useEffect(() => {
    const onFocus = () => {
      if (Date.now() - lastRefresh.current < REFRESH_DEBOUNCE_MS) return;
      refresh();
    };
    const onVisibility = () => {
      if (document.visibilityState === "visible") onFocus();
    };

    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [refresh]);

  return (
    <>
      <button
        type="button"
        className={styles.refresh}
        onClick={() => {
          if (!refreshing) refresh();
        }}
        aria-disabled={refreshing || undefined}
      >
        Refresh
      </button>
      <span role="status" aria-live="polite" style={statusStyle}>
        {refreshing ? "Refreshing the library" : ""}
      </span>
    </>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";

/**
 * Workbench live freshness. The event stream only says that the authoritative
 * server data changed; the router refresh re-reads the RLS-scoped page. There
 * is no client-side feed state and no unread counter.
 */
export function WorkbenchLive() {
  const router = useRouter();
  const refreshing = useRef(false);
  const [status, setStatus] = useState<"connecting" | "live" | "offline">("connecting");

  useEffect(() => {
    if (!("EventSource" in window)) {
      const timer = globalThis.setTimeout(() => setStatus("offline"), 0);
      return () => globalThis.clearTimeout(timer);
    }
    const source = new EventSource("/api/workbench/stream");
    let refreshTimer: number | undefined;

    source.addEventListener("ready", () => setStatus("live"));
    source.addEventListener("unavailable", () => setStatus("offline"));
    source.addEventListener("changed", () => {
      if (refreshing.current) return;
      refreshing.current = true;
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        router.refresh();
        refreshing.current = false;
      }, 250);
    });
    source.onerror = () => setStatus("offline");

    return () => {
      source.close();
      if (refreshTimer !== undefined) window.clearTimeout(refreshTimer);
    };
  }, [router]);

  return (
    <p className="meta" role="status" aria-live="polite">
      {status === "live"
        ? "Live updates on"
        : status === "offline"
          ? "Live updates unavailable; use Refresh"
          : "Connecting live updates…"}
    </p>
  );
}

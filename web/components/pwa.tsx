"use client";

import { useEffect, useSyncExternalStore } from "react";

/**
 * Service worker registration and the honest offline notice.
 *
 * Registration is intentionally environment-aware: in development the worker
 * runs with `?dev=1`, which makes `public/sw.js` skip static-asset caching so
 * HMR chunks cannot go stale, while still providing the offline navigation
 * fallback. Production caches only immutable `_next/static` bytes and a small
 * allowlist of public files; pages, API responses and content tokens are never
 * written to a cache (`public/sw.js` documents the boundaries).
 */
export function Pwa() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;

    let cancelled = false;
    const register = () => {
      if (cancelled) return;
      const url = process.env.NODE_ENV === "production" ? "/sw.js" : "/sw.js?dev=1";
      navigator.serviceWorker
        .register(url, { scope: "/", updateViaCache: "none" })
        .catch(() => {
          // Registration can be refused (private mode, policy); the app remains
          // usable online and the banner still reflects the network state.
        });
    };

    if (document.readyState === "complete") register();
    else window.addEventListener("load", register, { once: true });

    return () => {
      cancelled = true;
      window.removeEventListener("load", register);
    };
  }, []);

  return null;
}

function subscribe(onChange: () => void): () => void {
  window.addEventListener("online", onChange);
  window.addEventListener("offline", onChange);
  // Some browsers do not fire `online`/`offline` while a tab is backgrounded.
  document.addEventListener("visibilitychange", onChange);
  return () => {
    window.removeEventListener("online", onChange);
    window.removeEventListener("offline", onChange);
    document.removeEventListener("visibilitychange", onChange);
  };
}

export function OfflineBanner() {
  const online = useSyncExternalStore(
    subscribe,
    () => navigator.onLine,
    // The server cannot know the network state; assume online for hydration.
    () => true,
  );
  if (online) return null;

  return (
    <div className="notice" role="status" aria-live="polite" style={{ marginBottom: "var(--space-4)" }}>
      <p>
        <strong>You are offline.</strong> New pages need a connection. Private pages are not kept in
        the offline cache.
      </p>
      <button className="btn btn--ghost" type="button" onClick={() => window.location.reload()}>
        Try again
      </button>
    </div>
  );
}

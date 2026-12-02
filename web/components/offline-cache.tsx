"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";

const RECENT_CACHE = "brief-recent-v1";
const RECENT_KEY = "brief.offline.recent";
const RECENT_MAX = 5;

type InstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
};

function recentEnabled(): boolean {
  try {
    return window.localStorage.getItem(RECENT_KEY) === "1";
  } catch {
    return false;
  }
}

/** Clear the explicit opt-in cache on sign-out or from the You control. */
export async function clearRecentReaderCache(): Promise<void> {
  try {
    await caches.delete(RECENT_CACHE);
  } catch {
    // Private mode can refuse Cache API access; the app remains usable.
  }
}

async function cacheCurrentReader(): Promise<void> {
  if (!recentEnabled() || !("caches" in window)) return;
  const url = new URL(window.location.href);
  if (!url.pathname.startsWith("/b/")) return;
  try {
    // Snapshot the rendered document directly. Fetching the same URL from the
    // page can stall behind a streaming RSC request; the DOM already contains
    // the server-rendered page and its nonce-bearing script tags.
    const html = `<!doctype html>${window.document.documentElement.outerHTML}`;
    const response = new Response(html, {
      status: 200,
      headers: { "content-type": "text/html; charset=utf-8" },
    });
    const cache = await caches.open(RECENT_CACHE);
    const key = new Request(`${url.origin}${url.pathname}`);
    await cache.put(key, response);
    const keys = await cache.keys();
    if (keys.length > RECENT_MAX) {
      await Promise.all(keys.slice(0, keys.length - RECENT_MAX).map((entry) => cache.delete(entry)));
    }
  } catch {
    // The reader stays online-only if the private cache is unavailable.
  }
}

/** Clear a previous device user's private reader cache when the login page loads. */
export function ClearOfflineCacheOnLogin() {
  useEffect(() => {
    void clearRecentReaderCache();
  }, []);
  return null;
}

/** Mounted on a reader page: refresh the opt-in snapshot after each visit. */
export function RecentReaderCache() {
  useEffect(() => {
    void cacheCurrentReader();
  }, []);
  return null;
}

/**
 * Device-local opt-in. The preference is deliberately not synced: another
 * device should not start storing private reader pages because this one did.
 */
function subscribeOfflinePreference(onChange: () => void): () => void {
  window.addEventListener("storage", onChange);
  return () => window.removeEventListener("storage", onChange);
}

export function OfflineCacheControl() {
  const stored = useSyncExternalStore(
    subscribeOfflinePreference,
    () => recentEnabled(),
    () => false,
  );
  const [override, setOverride] = useState<boolean | null>(null);
  const enabled = override ?? stored;
  const [canInstall, setCanInstall] = useState(false);
  const installPrompt = useRef<InstallPromptEvent | null>(null);

  useEffect(() => {
    function onBeforeInstall(event: Event) {
      event.preventDefault();
      installPrompt.current = event as InstallPromptEvent;
      setCanInstall(true);
    }
    window.addEventListener("beforeinstallprompt", onBeforeInstall);
    return () => window.removeEventListener("beforeinstallprompt", onBeforeInstall);
  }, []);

  async function toggle(next: boolean) {
    setOverride(next);
    try {
      if (next) window.localStorage.setItem(RECENT_KEY, "1");
      else {
        window.localStorage.removeItem(RECENT_KEY);
        await clearRecentReaderCache();
      }
    } catch {
      // Storage can be unavailable; keep the visible state truthful.
      setOverride(!next);
    }
  }

  async function install() {
    const prompt = installPrompt.current;
    if (!prompt) return;
    try {
      await prompt.prompt();
      await prompt.userChoice;
    } finally {
      installPrompt.current = null;
      setCanInstall(false);
    }
  }

  return (
    <section className="card" aria-labelledby="offline-title">
      <h2 id="offline-title" className="section-title">
        Offline reading
      </h2>
      <p className="muted">
        The app shell can work offline. This optional setting also keeps up to {RECENT_MAX} reader
        pages you open on this device. They may contain private notes and highlights, so clear them
        before sharing the device or signing out.
      </p>
      <label className="field" htmlFor="offline-recent">
        <span className="label">Keep recent reader pages on this device</span>
        <input
          id="offline-recent"
          type="checkbox"
          checked={enabled}
          onChange={(event) => void toggle(event.currentTarget.checked)}
        />
      </label>
      {canInstall ? (
        <p style={{ marginTop: "var(--space-3)" }}>
          <button className="btn btn--secondary" type="button" onClick={() => void install()}>
            Install this app
          </button>
        </p>
      ) : null}
    </section>
  );
}

/**
 * Clears the device cache before the server action redirects to sign-in. The
 * sign-out form remains a native form; a rejected Cache API call must not
 * prevent logout.
 */
export function SignOutForm({ action }: { action: () => Promise<void> }) {
  return (
    <form
      action={action}
      onSubmit={() => {
        void clearRecentReaderCache();
      }}
    >
      <button className="btn btn--ghost" type="submit">
        Sign out
      </button>
    </form>
  );
}

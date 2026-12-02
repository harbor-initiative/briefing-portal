"use client";

import { useRouter } from "next/navigation";
import { useEffect, useActionState } from "react";
import { rollbackItemAction, type ItemActionState } from "@/app/actions";
import type { GitProjectionStatus, ItemChangeset } from "@/lib/types";

/**
 * The database mints content tokens with a ten-minute lifetime
 * (`app_mint_content_token` in `db/migrations/0001_init.sql`). Refresh two
 * minutes early, then reschedule from each refresh: media, PDF range reads and
 * lazy assets on a page left open for hours keep resolving against a live
 * token. A background tab can throttle the timer, so becoming visible after
 * the due time refreshes immediately.
 */
export const READER_REFRESH_MS = 8 * 60_000;

const INITIAL_ITEM: ItemActionState = {};

const GIT_STATUS_LABELS: Record<GitProjectionStatus, string> = {
  committed: "Committed",
  pending: "Pending Git commit",
  failed: "Git projection failed",
};

/** Fixed locale and zone so the server and hydrated client render identically. */
const CHANGESET_TIME = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium",
  timeStyle: "short",
  timeZone: "UTC",
});

/**
 * Keeps the reader's server-rendered content token fresh. `router.refresh()`
 * re-renders the page, which mints the next token and rebuilds the document
 * URLs; the token id is never read, logged or stored here.
 */
export function ReaderSession({ refreshInMs = READER_REFRESH_MS }: { refreshInMs?: number }) {
  const router = useRouter();

  useEffect(() => {
    const interval = Number.isFinite(refreshInMs)
      ? Math.max(5_000, Math.floor(refreshInMs))
      : READER_REFRESH_MS;
    let cancelled = false;
    let timer: number | undefined;
    let nextRefreshAt = Date.now() + interval;

    function schedule() {
      nextRefreshAt = Date.now() + interval;
      timer = window.setTimeout(refresh, interval);
    }

    function refresh() {
      if (cancelled) return;
      clearTimeout(timer);
      timer = undefined;
      router.refresh();
      schedule();
    }

    function onVisibilityChange() {
      if (window.document.visibilityState === "visible" && Date.now() >= nextRefreshAt) {
        refresh();
      }
    }

    schedule();
    window.document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      window.document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [refreshInMs, router]);

  return null;
}

/**
 * Owner-only changeset history with a rollback target that can be picked from
 * the list. Rollback copies the selected changeset's files into a new
 * changeset, so no history row is rewritten.
 */
export function ChangesetHistory({
  slug,
  currentId,
  changesets,
}: {
  slug: string;
  currentId: string | null;
  changesets: ItemChangeset[];
}) {
  const [state, action, pending] = useActionState(rollbackItemAction, INITIAL_ITEM);

  if (changesets.length === 0) {
    return <p className="muted">No changesets recorded for this item yet.</p>;
  }

  const hasOlder = changesets.some((changeset) => changeset.id !== currentId);

  return (
    <form className="stack" action={action}>
      <input type="hidden" name="slug" value={slug} />
      <fieldset className="stack">
        <legend className="label">Roll back to an older changeset</legend>
        <ul className="plain-list">
          {changesets.map((changeset) => {
            const current = changeset.id === currentId;
            return (
              <li
                key={changeset.id}
                className="card"
                style={{ display: "grid", gap: "var(--space-2)" }}
              >
                <label className="check">
                  <input
                    type="radio"
                    name="changesetId"
                    value={changeset.id}
                    disabled={current}
                    required
                  />
                  <span>{current ? "Current changeset" : "Select this changeset"}</span>
                </label>
                <code style={{ overflowWrap: "anywhere" }}>{changeset.id}</code>
                <dl className="details">
                  <div>
                    <dt>Created (UTC)</dt>
                    <dd>{CHANGESET_TIME.format(new Date(changeset.createdAt))}</dd>
                  </div>
                  <div>
                    <dt>Git</dt>
                    <dd>{GIT_STATUS_LABELS[changeset.gitStatus]}</dd>
                  </div>
                  <div>
                    <dt>Commit</dt>
                    <dd>
                      <code>{changeset.gitCommit ?? "none"}</code>
                    </dd>
                  </div>
                  <div>
                    <dt>Parent</dt>
                    <dd>
                      {changeset.parentId ? <code>{changeset.parentId}</code> : "Root changeset"}
                    </dd>
                  </div>
                  {changeset.message ? (
                    <div>
                      <dt>Message</dt>
                      <dd>{changeset.message}</dd>
                    </div>
                  ) : null}
                </dl>
              </li>
            );
          })}
        </ul>
      </fieldset>
      <p className="meta">
        Rollback copies the selected changeset&rsquo;s files into a new changeset and revokes this
        item&rsquo;s existing content tokens. Pending means the row is saved but not yet committed
        to Git; failed means the item is readable but its Git history for that changeset is
        incomplete.
      </p>
      <label className="check">
        <input type="checkbox" name="confirm" value="on" required />
        <span>I understand this creates a new changeset and revokes old content tokens.</span>
      </label>
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p className="meta" role="status" aria-live="polite">
          {state.ok}
        </p>
      ) : null}
      {hasOlder ? null : (
        <p className="meta">This item has no older changeset to roll back to.</p>
      )}
      <button className="btn btn--ghost" type="submit" disabled={pending || !hasOlder}>
        {pending ? "Rolling back…" : "Roll back to selected changeset"}
      </button>
    </form>
  );
}

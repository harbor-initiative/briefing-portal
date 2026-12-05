"use client";

import { useActionState } from "react";
import {
  archiveItemAction,
  revokeShareAction,
  rollbackItemAction,
  unpublishItemAction,
  useSourceDateAction,
  type ItemActionState,
  type ShareListState,
} from "@/app/actions";
import { formatDate } from "@/components/format";
import type { ShareSummary } from "@/lib/types";

const INITIAL_SHARE: ShareListState = {};
const INITIAL_ITEM: ItemActionState = {};

function shareStatus(share: ShareSummary, now: number): string {
  if (share.revokedAt) return "Revoked";
  if (share.expiresAt && new Date(share.expiresAt).getTime() <= now) return "Expired";
  if (share.singleUse && share.usedAt) return "Spent";
  return "Live";
}

function ShareRow({ slug, share, now }: { slug: string; share: ShareSummary; now: number }) {
  const [state, formAction, pending] = useActionState(revokeShareAction, INITIAL_SHARE);
  const status = shareStatus(share, now);
  const dead = status !== "Live";

  return (
    <li className="draft-row">
      <div>
        <p>
          <span className={`badge ${dead ? "badge--muted" : ""}`}>{status}</span>{" "}
          {share.singleUse ? "Single use" : "Multi use"}
        </p>
        <p className="meta">
          <span>Creator {share.creatorName ?? "Owner"}</span>
          <span>Created {formatDate(share.createdAt)}</span>
          <span>Expires {share.expiresAt ? formatDate(share.expiresAt) : "never"}</span>
          <span>
            {share.accessCount} {share.accessCount === 1 ? "access" : "accesses"}
          </span>
          <span>Last access {share.lastAccessAt ? formatDate(share.lastAccessAt) : "never"}</span>
          {share.revokedAt ? <span>Revoked {formatDate(share.revokedAt)}</span> : null}
        </p>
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
      </div>
      {share.revokedAt ? null : (
        <form action={formAction}>
          <input type="hidden" name="slug" value={slug} />
          <input type="hidden" name="shareId" value={share.id} />
          <button className="btn btn--ghost" type="submit" disabled={pending}>
            {pending ? "Revoking…" : "Revoke link"}
          </button>
        </form>
      )}
    </li>
  );
}

/**
 * Owner-only list of the item's share links. The page and the revoke action
 * both refuse non-owners; this component is never rendered for them.
 */
export function ShareList({
  slug,
  shares,
  now,
}: {
  slug: string;
  shares: ShareSummary[];
  now: number;
}) {
  if (shares.length === 0) {
    return <p className="muted">No share links for this item.</p>;
  }

  return (
    <ul className="plain-list" aria-label="Share links">
      {shares.map((share) => (
        <ShareRow key={share.id} slug={slug} share={share} now={now} />
      ))}
    </ul>
  );
}

/**
 * The item-page owner control for the per-item source-date switch (0020).
 *
 * The checkbox is labelled "Use the original file date" and the value it acts
 * on is visible beside it: the recorded source date when the switch is
 * honoured, otherwise the source write time turning the switch on would use.
 * Without a source time the control is disabled and explains why; the server
 * action refuses the same case. The input is keyed on the stored state so a
 * successful flip re-renders the checkbox in its new position.
 */
export function SourceDateControl({
  slug,
  sourceDate,
  sourceMtime,
  honorSourceDate,
}: {
  slug: string;
  sourceDate: string | null;
  sourceMtime: string | null;
  honorSourceDate: boolean;
}) {
  const [state, action, pending] = useActionState(useSourceDateAction, INITIAL_ITEM);
  const hasSourceTime = sourceMtime !== null;
  const shownDate = sourceDate ?? sourceMtime;

  return (
    <form className="stack" action={action}>
      <input type="hidden" name="slug" value={slug} />
      <h3 className="section-title">Source date</h3>
      <label className="check">
        <input
          key={`source-date-honor-${honorSourceDate ? "on" : "off"}`}
          type="checkbox"
          name="honor"
          value="on"
          defaultChecked={honorSourceDate}
          disabled={!hasSourceTime}
        />
        <span>Use the original file date</span>
      </label>
      {hasSourceTime ? (
        <p className="meta">
          {shownDate
            ? `Source write time: ${formatDate(shownDate)}.`
            : "A source write time is available."}
        </p>
      ) : (
        <p className="meta">
          This item has no source file time, so there is no original date to use.
        </p>
      )}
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
      <button className="btn btn--ghost" type="submit" disabled={!hasSourceTime || pending}>
        {pending ? "Saving…" : "Save"}
      </button>
    </form>
  );
}

/**
 * Owner lifecycle controls: unpublish, archive and rollback. Rollback takes a
 * target changeset id because this surface intentionally does not build the
 * Workbench diff/history view.
 */
export function ItemControls({
  slug,
  status,
  latestChangesetId,
}: {
  slug: string;
  status: string;
  latestChangesetId: string | null;
}) {
  const [unpublishState, unpublishAction, unpublishing] = useActionState(
    unpublishItemAction,
    INITIAL_ITEM,
  );
  const [archiveState, archiveAction, archiving] = useActionState(archiveItemAction, INITIAL_ITEM);
  const [rollbackState, rollbackAction, rollingBack] = useActionState(rollbackItemAction, INITIAL_ITEM);

  return (
    <details className="sheet">
      <summary className="btn btn--ghost">Manage</summary>
      <div className="sheet__body">
        <h2 className="section-title">Item lifecycle</h2>
        <p className="meta">
          Status: {status}. These actions are owner-only and are written to the audit log.
        </p>

        {status === "published" ? (
          <form className="stack" action={unpublishAction}>
            <input type="hidden" name="slug" value={slug} />
            <p>
              Unpublishing returns the item to draft. Share links and content tokens for it stop
              serving.
            </p>
            <label className="check">
              <input type="checkbox" name="confirm" value="on" required />
              <span>I understand this removes the item from the library.</span>
            </label>
            {unpublishState.error ? (
              <p className="inline-error" role="alert">
                {unpublishState.error}
              </p>
            ) : null}
            {unpublishState.ok ? (
              <p className="meta" role="status" aria-live="polite">
                {unpublishState.ok}
              </p>
            ) : null}
            <button className="btn btn--ghost" type="submit" disabled={unpublishing}>
              {unpublishing ? "Unpublishing…" : "Unpublish"}
            </button>
          </form>
        ) : null}

        {status !== "archived" ? (
          <form className="stack" action={archiveAction}>
            <input type="hidden" name="slug" value={slug} />
            <p>Archiving keeps the item out of the reading surfaces and revokes its share links.</p>
            <label className="check">
              <input type="checkbox" name="confirm" value="on" required />
              <span>I understand this archives the item.</span>
            </label>
            {archiveState.error ? (
              <p className="inline-error" role="alert">
                {archiveState.error}
              </p>
            ) : null}
            {archiveState.ok ? (
              <p className="meta" role="status" aria-live="polite">
                {archiveState.ok}
              </p>
            ) : null}
            <button className="btn btn--ghost" type="submit" disabled={archiving}>
              {archiving ? "Archiving…" : "Archive"}
            </button>
          </form>
        ) : null}

        <form className="stack" action={rollbackAction}>
          <input type="hidden" name="slug" value={slug} />
          <h3 className="section-title">Rollback</h3>
          <p>
            Copies a target changeset&rsquo;s files into a new changeset and revokes the item&rsquo;s
            existing content tokens.
          </p>
          <div className="field">
            <label className="label" htmlFor={`rollback-changeset-${slug}`}>
              Target changeset ID
            </label>
            <input
              className="input"
              id={`rollback-changeset-${slug}`}
              name="changesetId"
              placeholder="Paste a changeset ID"
              required
            />
            <p className="meta">
              Current changeset: <code>{latestChangesetId ?? "none"}</code>. Find older changesets in
              Workbench or the agent API.
            </p>
          </div>
          <label className="check">
            <input type="checkbox" name="confirm" value="on" required />
            <span>I understand this creates a new changeset and revokes old content tokens.</span>
          </label>
          {rollbackState.error ? (
            <p className="inline-error" role="alert">
              {rollbackState.error}
            </p>
          ) : null}
          {rollbackState.ok ? (
            <p className="meta" role="status" aria-live="polite">
              {rollbackState.ok}
            </p>
          ) : null}
          <button className="btn btn--ghost" type="submit" disabled={rollingBack}>
            {rollingBack ? "Rolling back…" : "Roll back"}
          </button>
        </form>
      </div>
    </details>
  );
}

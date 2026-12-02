"use client";

import Link from "next/link";
import { useActionState, useState, type CSSProperties, type ReactNode } from "react";
import { savedViewAction, type SavedViewActionState } from "@/app/actions";
import type { SavedView } from "@/lib/types";

const INITIAL: SavedViewActionState = {};
const FILTER_KEYS = ["q", "category", "type"] as const;

type CurrentSearch = {
  q: string;
  category: string;
  type: string;
};

function viewHref(query: Record<string, string>): string {
  const search = new URLSearchParams();
  for (const key of FILTER_KEYS) {
    const value = query[key];
    if (value) search.set(key, value);
  }
  const suffix = search.toString();
  return suffix ? `/search?${suffix}` : "/search";
}

function querySummary(query: Record<string, string>): string {
  const parts: string[] = [];
  if (query.q) parts.push(`“${query.q}”`);
  if (query.category) parts.push(query.category);
  if (query.type) parts.push(query.type.replace("-", " "));
  return parts.length > 0 ? parts.join(", ") : "All items";
}

function ActionForm({
  children,
  submitLabel,
  submitClassName = "btn btn--ghost",
  style,
}: {
  children: ReactNode;
  submitLabel: string;
  submitClassName?: string;
  style?: CSSProperties;
}) {
  const [state, formAction, pending] = useActionState(savedViewAction, INITIAL);
  return (
    <form
      action={formAction}
      style={{
        display: "flex",
        flexWrap: "wrap",
        alignItems: "center",
        gap: "var(--space-2)",
        margin: 0,
        ...style,
      }}
    >
      {children}
      <button className={submitClassName} type="submit" disabled={pending}>
        {pending ? "Saving…" : submitLabel}
      </button>
      {state.error ? (
        <p className="inline-error" role="alert" style={{ flexBasis: "100%", margin: 0 }}>
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p className="meta" role="status" style={{ flexBasis: "100%", margin: 0 }}>
          {state.ok}
        </p>
      ) : null}
    </form>
  );
}

function CopyLinkButton({ href }: { href: string }) {
  const [copied, setCopied] = useState(false);

  async function copy() {
    try {
      await navigator.clipboard.writeText(new URL(href, window.location.origin).toString());
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <button className="btn btn--ghost" type="button" onClick={copy}>
      {copied ? "Link copied" : "Copy link"}
    </button>
  );
}

function SavedViewCard({ view }: { view: SavedView }) {
  const shared = view.query.shared === "1";
  const href = viewHref(view.query);
  const nameId = `saved-view-name-${view.id}`;

  return (
    <article className="card">
      <div className="key__head">
        <Link
          href={href}
          className="key__name"
          style={{ color: "var(--fg)", textDecoration: "none", overflowWrap: "anywhere" }}
        >
          {view.name}
        </Link>
        <span className="meta">{view.pinned ? "Pinned" : "Saved view"}</span>
      </div>
      <p className="meta" style={{ marginTop: "6px" }}>
        {querySummary(view.query)}
      </p>
      <div className="tags">
        {view.pinned ? <span className="badge">Pinned</span> : null}
        {shared ? (
          <span className="badge" title="Marked for link hand-off; the row stays private to your account">
            Shared
          </span>
        ) : null}
      </div>

      <details className="sheet" style={{ marginTop: "var(--space-2)" }}>
        <summary className="btn btn--ghost" aria-label={`Manage ${view.name}`}>Manage</summary>
        <div
          className="sheet__body"
          style={{
            position: "static",
            inset: "auto",
            width: "auto",
            maxHeight: "none",
            padding: "var(--space-2) 0 0",
            border: 0,
            borderRadius: 0,
            background: "transparent",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
            <ActionForm submitLabel={view.pinned ? "Unpin" : "Pin"}>
              <input type="hidden" name="op" value={view.pinned ? "unpin" : "pin"} />
              <input type="hidden" name="id" value={view.id} />
            </ActionForm>

            <ActionForm submitLabel="Rename">
              <input type="hidden" name="op" value="rename" />
              <input type="hidden" name="id" value={view.id} />
              <label className="label" htmlFor={nameId} style={{ flexBasis: "100%" }}>
                Name
              </label>
              <input
                className="input"
                id={nameId}
                name="name"
                defaultValue={view.name}
                maxLength={80}
                required
                style={{ flex: "1 1 12rem", minWidth: 0 }}
              />
            </ActionForm>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "var(--space-2)" }}>
              <ActionForm submitLabel="Duplicate">
                <input type="hidden" name="op" value="duplicate" />
                <input type="hidden" name="id" value={view.id} />
              </ActionForm>
              <ActionForm submitLabel={shared ? "Unmark shared" : "Mark shared"}>
                <input type="hidden" name="op" value={shared ? "unshare" : "share"} />
                <input type="hidden" name="id" value={view.id} />
              </ActionForm>
              <ActionForm submitLabel="Delete">
                <input type="hidden" name="op" value="delete" />
                <input type="hidden" name="id" value={view.id} />
              </ActionForm>
              <CopyLinkButton href={href} />
            </div>
          </div>
        </div>
      </details>
    </article>
  );
}

export function SavedViews({
  views,
  current,
}: {
  views: SavedView[];
  current: CurrentSearch;
}) {
  return (
    <section aria-labelledby="saved-views-title">
      <div className="section-head">
        <h2 id="saved-views-title" className="section-title">
          Saved views
        </h2>
        <p className="meta">
          {views.length === 0
            ? "None yet"
            : `${views.length} ${views.length === 1 ? "view" : "views"}`}
        </p>
      </div>

      {views.length === 0 ? (
        <p className="notice">
          Save this search to reopen it later, or pin a view to see it on Today.
        </p>
      ) : (
        <div className="items-grid">
          {views.map((view) => (
            <SavedViewCard key={view.id} view={view} />
          ))}
        </div>
      )}

      <details className="card" style={{ marginTop: "var(--space-3)" }}>
        <summary className="btn btn--primary" style={{ listStyle: "none" }}>Save this search</summary>
        <div style={{ marginTop: "var(--space-3)" }}>
          <p className="meta" style={{ marginBottom: "var(--space-2)" }}>
            Current search: {querySummary({ q: current.q, category: current.category, type: current.type })}
          </p>
          <ActionForm
            submitLabel="Save view"
            submitClassName="btn btn--primary"
            style={{ flexDirection: "column", alignItems: "stretch" }}
          >
            <input type="hidden" name="op" value="create" />
            {FILTER_KEYS.map((key) =>
              current[key] ? (
                <input key={key} type="hidden" name={key} value={current[key]} />
              ) : null,
            )}
            <label className="label" htmlFor="saved-view-create-name">
              Name
            </label>
            <input
              className="input"
              id="saved-view-create-name"
              name="name"
              placeholder="e.g. Procurement this month"
              maxLength={80}
              required
            />
            <label className="check">
              <input type="checkbox" name="shared" value="on" />
              <span>
                Mark as shared
                <span className="check__hint">
                  Adds a Shared badge and copyable link. Views stay private to your account.
                </span>
              </span>
            </label>
          </ActionForm>
        </div>
      </details>
    </section>
  );
}

"use client";

import { useActionState, useEffect, useId, useRef, useState } from "react";
import { Badge, Button, InlineError } from "@brief-portal/ui";
import {
  answerAgentFormAction,
  archiveWorkbenchItemAction,
  decideApprovalAction,
  deleteDraftsWorkbenchAction,
  markInboxHandledWorkbenchAction,
  publishDraftWorkbenchAction,
  publishDraftsWorkbenchAction,
  requestChangesAction,
  type WorkbenchActionState,
} from "@/app/workbench-actions";
import type { AgentForm } from "@/lib/forms";
import { formatDate } from "@/components/format";
import styles from "./workbench.module.css";

const INITIAL: WorkbenchActionState = {};

function Feedback({ state, live = false }: { state: WorkbenchActionState; live?: boolean }) {
  const details =
    state.details && state.details.length > 0 ? (
      <ul className={styles.feedbackDetails}>
        {state.details.map((detail) => (
          <li key={detail}>{detail}</li>
        ))}
      </ul>
    ) : null;

  if (state.error) {
    return (
      <div
        className={styles.feedback}
        role={live ? "status" : undefined}
        aria-live={live ? "assertive" : undefined}
      >
        <InlineError role={live ? "none" : undefined}>{state.error}</InlineError>
        {details}
      </div>
    );
  }
  if (state.ok) {
    return (
      <div
        className={styles.feedback}
        role={live ? "status" : undefined}
        aria-live={live ? "polite" : undefined}
      >
        <p className={styles.ok} role={live ? undefined : "status"}>
          {state.ok}
        </p>
        {details}
      </div>
    );
  }
  return null;
}

export function PublishDraftForm({ slug }: { slug: string }) {
  const [state, action, pending] = useActionState(publishDraftWorkbenchAction, INITIAL);
  return (
    <form action={action} className={styles.actionForm}>
      <input type="hidden" name="slug" value={slug} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Publishing…" : "Publish"}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

type DraftOption = {
  slug: string;
  title: string;
  category: string;
  updatedAt: string;
};

/**
 * Owner bulk publish. The draft list comes from the same getOwnerDrafts read
 * as the queue; this panel only adds selection and calls one server action.
 */
export function DraftsBulkPanel({ drafts }: { drafts: DraftOption[] }) {
  const [state, action, pending] = useActionState(publishDraftsWorkbenchAction, INITIAL);
  const [deleteState, deleteAction, deletePending] = useActionState(
    deleteDraftsWorkbenchAction,
    INITIAL,
  );
  const [selected, setSelected] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const selectAllRef = useRef<HTMLInputElement>(null);
  const deleteFormId = useId();
  const busy = pending || deletePending;

  const selectedSet = new Set(selected);
  const selectedSlugs = drafts
    .filter((draft) => selectedSet.has(draft.slug))
    .map((draft) => draft.slug);
  const allSelected = drafts.length > 0 && selectedSlugs.length === drafts.length;
  const someSelected = selectedSlugs.length > 0 && !allSelected;

  useEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);


  function toggle(slug: string, checked: boolean) {
    setConfirmDelete(false);
    setSelected((current) =>
      checked
        ? current.includes(slug)
          ? current
          : [...current, slug]
        : current.filter((entry) => entry !== slug),
    );
  }

  function selectAll(checked: boolean) {
    setConfirmDelete(false);
    setSelected(checked ? drafts.map((draft) => draft.slug) : []);
  }

  return (
    <section className={styles.draftsPanel} aria-labelledby="drafts-panel-title">
      <div className={styles.paneHead}>
        <h2 id="drafts-panel-title" className={styles.paneTitle}>
          Drafts
        </h2>
        <Badge tone="neutral">{drafts.length}</Badge>
      </div>
      <p className={styles.muted}>
        Publish or delete drafts together; the server re-checks each selection.
      </p>
      <form action={action} className={styles.draftsForm}>
        <div className={styles.draftsToolbar}>
          <label className={styles.draftsSelectAll}>
            <input
              ref={selectAllRef}
              type="checkbox"
              checked={allSelected}
              onChange={(event) => selectAll(event.currentTarget.checked)}
              disabled={drafts.length === 0 || busy}
            />
            <span>Select all</span>
          </label>
          <p className={styles.draftsCount} aria-live="polite">
            {selectedSlugs.length} selected
          </p>
          <div className={styles.draftsActions}>
            <Button
              type="button"
              variant="ghost"
              onClick={() => {
                setSelected([]);
                setConfirmDelete(false);
              }}
              disabled={selectedSlugs.length === 0 || busy}
              style={{ minWidth: "var(--tap)", padding: "0 var(--space-2)" }}
            >
              Clear
            </Button>
            <Button
              type="button"
              variant="danger"
              onClick={() => setConfirmDelete(true)}
              disabled={selectedSlugs.length === 0 || busy}
              style={{ padding: "0 var(--space-2)" }}
              aria-label="Delete selected drafts"
            >
              Delete
            </Button>
            <Button
              type="submit"
              variant="primary"
              loading={pending}
              disabled={selectedSlugs.length === 0 || busy}
              style={{ padding: "0 var(--space-3)" }}
              aria-label={pending ? "Publishing selected drafts" : "Publish selected"}
            >
              <span className={styles.publishLabel}>
                {pending ? "Publishing…" : "Publish selected"}
              </span>
              <span className={styles.publishShort} aria-hidden="true">
                {pending ? "Publishing…" : "Publish"}
              </span>
            </Button>
          </div>
        </div>
        {confirmDelete ? (
          <div className={styles.deleteConfirm} role="alert">
            <p className={styles.deleteConfirmText}>
              Permanently delete {selectedSlugs.length} selected{" "}
              {selectedSlugs.length === 1 ? "draft" : "drafts"}? Their versions,
              notes, reads, share links, and collection pins will be removed. This
              cannot be undone.
            </p>
            <div className={styles.deleteConfirmActions}>
              <Button
                type="submit"
                form={deleteFormId}
                variant="danger"
                loading={deletePending}
                disabled={selectedSlugs.length === 0 || busy}
              >
                Delete permanently
              </Button>
              <Button
                type="button"
                variant="ghost"
                onClick={() => setConfirmDelete(false)}
                disabled={deletePending}
              >
                Cancel
              </Button>
            </div>
          </div>
        ) : null}
        <Feedback state={state} live />
        <Feedback state={deleteState} live />
        {drafts.length === 0 ? (
          <p className={styles.draftsEmpty}>No drafts are waiting.</p>
        ) : (
          <ul className={styles.draftsList}>
            {drafts.map((draft) => {
              const checked = selectedSet.has(draft.slug);
              return (
                <li key={draft.slug}>
                  <label className={styles.draftRow} data-selected={checked ? "" : undefined}>
                    <input
                      type="checkbox"
                      name="slug"
                      value={draft.slug}
                      checked={checked}
                      onChange={(event) => toggle(draft.slug, event.currentTarget.checked)}
                      disabled={busy}
                    />
                    <span className={styles.draftMain}>
                      <span className={styles.draftTitle}>{draft.title}</span>
                      <span className={styles.draftMeta}>
                        <span>{draft.category || "Uncategorized"}</span>
                        <span>Updated {formatDate(draft.updatedAt)}</span>
                      </span>
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}
      </form>
      <form id={deleteFormId} action={deleteAction} className={styles.deleteForm}>
        {selectedSlugs.map((slug) => (
          <input key={slug} type="hidden" name="slug" value={slug} />
        ))}
      </form>
    </section>
  );
}

export function ArchiveItemForm({ slug }: { slug: string }) {
  const [state, action, pending] = useActionState(archiveWorkbenchItemAction, INITIAL);
  return (
    <form action={action} className={styles.actionForm}>
      <input type="hidden" name="slug" value={slug} />
      <label className={styles.check}>
        <input type="checkbox" name="confirm" required />
        <span>I understand the item leaves the library and its share links stop serving.</span>
      </label>
      <Button type="submit" variant="danger" loading={pending}>
        {pending ? "Archiving…" : "Archive"}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

export function RequestChangesForm({
  slug,
  agentKeys,
}: {
  slug: string;
  agentKeys: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(requestChangesAction, INITIAL);

  if (agentKeys.length === 0) {
    return (
      <p className={styles.muted}>
        Create an active agent key in You before requesting changes.
      </p>
    );
  }

  return (
    <form action={action} className={styles.stack}>
      <input type="hidden" name="slug" value={slug} />
      <label className={styles.label} htmlFor={`changes-key-${slug}`}>
        Agent key
      </label>
      <select className={styles.select} id={`changes-key-${slug}`} name="keyId" defaultValue={agentKeys[0]?.id}>
        {agentKeys.map((key) => (
          <option key={key.id} value={key.id}>
            {key.name}
          </option>
        ))}
      </select>
      <label className={styles.label} htmlFor={`changes-prompt-${slug}`}>
        What should change?
      </label>
      <textarea
        className={styles.textarea}
        id={`changes-prompt-${slug}`}
        name="prompt"
        rows={4}
        minLength={10}
        maxLength={4000}
        required
        placeholder="Name the section and the correction. This is a request, not an edit."
      />
      <Button type="submit" variant="secondary" loading={pending}>
        {pending ? "Queueing…" : "Request changes"}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

export function MarkHandledForm({ eventId, handled }: { eventId: string; handled: boolean }) {
  const [state, action, pending] = useActionState(markInboxHandledWorkbenchAction, INITIAL);
  if (handled) return <p className={styles.muted}>Handled.</p>;

  return (
    <form action={action} className={styles.actionForm}>
      <input type="hidden" name="eventId" value={eventId} />
      <Button type="submit" variant="ghost" size="sm" loading={pending}>
        {pending ? "Marking…" : "Mark handled"}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

export function ApprovalDecisionForm({ approvalId }: { approvalId: string }) {
  const [state, action, pending] = useActionState(decideApprovalAction, INITIAL);
  return (
    <form action={action} className={styles.stack}>
      <input type="hidden" name="approvalId" value={approvalId} />
      <label className={styles.label} htmlFor={`reason-${approvalId}`}>
        Reason (required to deny)
      </label>
      <textarea
        className={styles.textarea}
        id={`reason-${approvalId}`}
        name="reason"
        rows={2}
        maxLength={1000}
        placeholder="State the evidence for this decision."
      />
      <div className={styles.buttonRow}>
        <Button type="submit" name="decision" value="approve" variant="primary" loading={pending}>
          Approve
        </Button>
        <Button type="submit" name="decision" value="deny" variant="danger" loading={pending}>
          Deny
        </Button>
        <Button type="submit" name="decision" value="cancel" variant="ghost" loading={pending}>
          Cancel request
        </Button>
      </div>
      <Feedback state={state} />
    </form>
  );
}


export function AgentFormAnswer({ form }: { form: AgentForm }) {
  const [state, action, pending] = useActionState(answerAgentFormAction, INITIAL);

  return (
    <form action={action} className={styles.stack}>
      <input type="hidden" name="formId" value={form.id} />
      {form.fields.map((field) => {
        const id = `form-${form.id}-${field.key}`;
        const name = `field_${field.key}`;
        if (field.type === "checkbox") {
          return (
            <label key={field.key} className={styles.check} htmlFor={id}>
              <input id={id} name={name} type="checkbox" />
              <span>{field.label}</span>
            </label>
          );
        }
        if (field.type === "select") {
          return (
            <div key={field.key} className={styles.field}>
              <label className={styles.label} htmlFor={id}>
                {field.label}
              </label>
              <select
                className={styles.select}
                id={id}
                name={name}
                required={field.required}
                defaultValue=""
              >
                <option value="">Choose one</option>
                {(field.options ?? []).map((option) => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            </div>
          );
        }
        return (
          <div key={field.key} className={styles.field}>
            <label className={styles.label} htmlFor={id}>
              {field.label}
            </label>
            <textarea
              className={styles.textarea}
              id={id}
              name={name}
              rows={3}
              maxLength={4000}
              required={field.required}
            />
          </div>
        );
      })}
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Sending…" : "Send answer"}
      </Button>
      <Feedback state={state} />
    </form>
  );
}

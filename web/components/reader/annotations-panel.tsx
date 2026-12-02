"use client";

import { useActionState, useRef, useState, useTransition } from "react";
import { deleteNoteAction } from "@/app/actions";
import {
  annotationRowAction,
  createAnnotationAction,
  type ReaderActionState,
} from "@/app/reader-actions";
import { formatDate } from "@/components/format";
import { NoteForm } from "@/components/note-form";
import styles from "@/components/reader/reader.module.css";
import { Badge, Button } from "@brief-portal/ui";
import type { Annotation } from "@/lib/annotations";
import type { Note } from "@/lib/types";

const INITIAL: ReaderActionState = {};

function annotationMeta(annotation: Annotation): string {
  const bits = [formatDate(annotation.createdAt)];
  if (annotation.updatedAt && annotation.updatedAt !== annotation.createdAt) {
    bits.push(`edited ${formatDate(annotation.updatedAt)}`);
  }
  return bits.filter(Boolean).join(" · ");
}

function AnnotationComposer({
  slug,
  itemId,
  changesetId,
  blockId,
}: {
  slug: string;
  itemId: string;
  changesetId: string;
  blockId: string;
}) {
  const [state, setState] = useState<ReaderActionState>(INITIAL);
  const [pending, startTransition] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);
  const [kind, setKind] = useState<"highlight" | "note">("highlight");

  const submit = (formData: FormData) => {
    startTransition(async () => {
      const result = await createAnnotationAction(INITIAL, formData);
      setState(result);
      if (!result.ok) return;
      formRef.current?.reset();
      setKind("highlight");
    });
  };

  return (
    <form ref={formRef} action={submit} className={styles.composer}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="itemId" value={itemId} />
      <input type="hidden" name="changesetId" value={changesetId} />
      <input type="hidden" name="blockId" value={blockId} />

      <fieldset>
        <legend>Add to this block</legend>
        <div className={styles.choiceRow}>
          <label className="check">
            <input
              type="radio"
              name="kind"
              value="highlight"
              checked={kind === "highlight"}
              onChange={() => setKind("highlight")}
            />
            <span>Highlight</span>
          </label>
          <label className="check">
            <input
              type="radio"
              name="kind"
              value="note"
              checked={kind === "note"}
              onChange={() => setKind("note")}
            />
            <span>Note</span>
          </label>
        </div>
      </fieldset>

      <div className="field">
        <label className="label" htmlFor={`annotation-body-${blockId}`}>
          {kind === "note" ? "Note" : "Comment (optional)"}
        </label>
        <textarea
          className="input"
          id={`annotation-body-${blockId}`}
          name="body"
          rows={3}
          maxLength={10000}
          placeholder={kind === "note" ? "What matters about this block?" : "Optional context"}
        />
      </div>

      <div className="field">
        <label className="label" htmlFor={`annotation-visibility-${blockId}`}>
          Visibility
        </label>
        <select
          className="input"
          id={`annotation-visibility-${blockId}`}
          name="visibility"
          defaultValue="private"
        >
          <option value="private">Private</option>
          <option value="members">Share with active members</option>
        </select>
      </div>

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

      <Button type="submit" variant="primary" size="sm" loading={pending}>
        Save annotation
      </Button>
    </form>
  );
}

function AnnotationRow({
  slug,
  itemId,
  annotation,
  isOwner,
  readOnly = false,
  onJump,
}: {
  slug: string;
  itemId: string;
  annotation: Annotation;
  isOwner: boolean;
  readOnly?: boolean;
  onJump?: (blockId: string) => void;
}) {
  const [state, formAction, pending] = useActionState(annotationRowAction, INITIAL);
  const [editing, setEditing] = useState(false);
  const orphaned = annotation.orphaned === true;

  return (
    <li
      className={styles.annotationCard}
      data-orphaned={orphaned ? "true" : "false"}
    >
      <div className={styles.annotationHead}>
        <Badge tone={annotation.kind === "note" ? "accent" : "neutral"}>
          {annotation.kind === "note" ? "Note" : "Highlight"}
        </Badge>
        <Badge tone={annotation.visibility === "members" ? "success" : "neutral"}>
          {annotation.visibility === "members" ? "Shared with members" : "Private"}
        </Badge>
        {orphaned ? <Badge tone="warning">From an earlier version</Badge> : null}
        {orphaned ? (
          <span className={styles.annotationMeta}>
            Block <code>{annotation.blockId}</code>
          </span>
        ) : onJump ? (
          <button
            type="button"
            className={styles.blockLink}
            onClick={() => onJump(annotation.blockId)}
          >
            Block {annotation.blockId}
          </button>
        ) : (
          <span className={styles.annotationMeta}>
            Block <code>{annotation.blockId}</code>
          </span>
        )}
      </div>

      {!annotation.isOwn ? (
        <p className={styles.annotationMeta}>
          {annotation.authorName ?? "A member"} shared this with the instance.
        </p>
      ) : null}

      {annotation.body ? (
        <p className={styles.annotationBody}>{annotation.body}</p>
      ) : (
        <p className={styles.annotationMeta}>Highlighted block.</p>
      )}

      {orphaned ? (
        <p className={styles.annotationMeta}>
          This block is not in the current version. The annotation is kept instead of being
          silently dropped.
        </p>
      ) : null}

      <p className={styles.annotationMeta}>{annotationMeta(annotation)}</p>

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

      {!readOnly && !annotation.isOwn && annotation.visibility === "members" && isOwner ? (
        <details className={styles.ownerAction}>
          <summary>Owner moderation</summary>
          <form action={formAction} className={styles.composer}>
            <input type="hidden" name="slug" value={slug} />
            <input type="hidden" name="itemId" value={itemId} />
            <input type="hidden" name="annotationId" value={annotation.id} />
            <input type="hidden" name="intent" value="moderate" />
            <div className="field">
              <label className="label" htmlFor={`moderate-reason-${annotation.id}`}>
                Reason (recorded in the audit log)
              </label>
              <textarea
                className="input"
                id={`moderate-reason-${annotation.id}`}
                name="reason"
                rows={2}
                maxLength={500}
                required
              />
            </div>
            <Button type="submit" size="sm" variant="danger" disabled={pending}>
              Remove shared annotation
            </Button>
          </form>
        </details>
      ) : null}

      {!readOnly && annotation.isOwn ? (
        <>
          {editing ? (
            <form action={formAction} className={styles.composer}>
              <input type="hidden" name="slug" value={slug} />
              <input type="hidden" name="itemId" value={itemId} />
              <input type="hidden" name="annotationId" value={annotation.id} />
              <input type="hidden" name="intent" value="update" />
              <div className="field">
                <label className="label" htmlFor={`edit-body-${annotation.id}`}>
                  {annotation.kind === "note" ? "Note" : "Comment"}
                </label>
                <textarea
                  className="input"
                  id={`edit-body-${annotation.id}`}
                  name="body"
                  rows={3}
                  maxLength={10000}
                  defaultValue={annotation.body}
                />
              </div>
              <div className="field">
                <label className="label" htmlFor={`edit-visibility-${annotation.id}`}>
                  Visibility
                </label>
                <select
                  className="input"
                  id={`edit-visibility-${annotation.id}`}
                  name="visibility"
                  defaultValue={annotation.visibility}
                >
                  <option value="private">Private</option>
                  <option value="members">Share with active members</option>
                </select>
              </div>
              <div className={styles.annotationActions}>
                <Button type="submit" size="sm" variant="primary" loading={pending}>
                  Save changes
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </Button>
              </div>
            </form>
          ) : null}

          <div className={styles.annotationActions}>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setEditing((current) => !current)}
            >
              {editing ? "Close editor" : "Edit"}
            </Button>

            {annotation.kind === "note" ? (
              <form action={formAction}>
                <input type="hidden" name="slug" value={slug} />
                <input type="hidden" name="itemId" value={itemId} />
                <input type="hidden" name="annotationId" value={annotation.id} />
                <input type="hidden" name="intent" value="promote" />
                <Button type="submit" size="sm" variant="ghost" disabled={pending}>
                  Promote to document note
                </Button>
              </form>
            ) : null}

            <form action={formAction}>
              <input type="hidden" name="slug" value={slug} />
              <input type="hidden" name="itemId" value={itemId} />
              <input type="hidden" name="annotationId" value={annotation.id} />
              <input type="hidden" name="intent" value="delete" />
              <Button type="submit" size="sm" variant="danger" disabled={pending}>
                Delete
              </Button>
            </form>
          </div>
        </>
      ) : null}
    </li>
  );
}

export function BlockPanel({
  slug,
  itemId,
  changesetId,
  blockId,
  annotations,
  canAnnotate,
  isOwner,
  readOnly = false,
}: {
  slug: string;
  itemId: string;
  changesetId: string | null;
  blockId: string;
  annotations: Annotation[];
  canAnnotate: boolean;
  isOwner: boolean;
  readOnly?: boolean;
}) {
  const blockAnnotations = annotations.filter(
    (annotation) => annotation.blockId === blockId && annotation.orphaned !== true,
  );

  return (
    <div className={styles.sheetStack}>
      <p className={styles.annotationMeta}>
        Block <code>{blockId}</code>
      </p>

      {readOnly ? null : canAnnotate && changesetId ? (
        <AnnotationComposer
          slug={slug}
          itemId={itemId}
          changesetId={changesetId}
          blockId={blockId}
        />
      ) : (
        <p className={styles.notice}>
          This document has no current changeset to anchor an annotation to.
        </p>
      )}

      {blockAnnotations.length === 0 ? (
        <p className="muted">No annotations on this block yet.</p>
      ) : (
        <ul className={styles.annotationList}>
          {blockAnnotations.map((annotation) => (
            <AnnotationRow
              key={annotation.id}
              slug={slug}
              itemId={itemId}
              annotation={annotation}
              isOwner={isOwner}
              readOnly={readOnly}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

export function NotesPanel({
  slug,
  itemId,
  annotations,
  notes,
  canAnnotate,
  isOwner,
  readOnly = false,
  onJump,
}: {
  slug: string;
  itemId: string;
  annotations: Annotation[];
  notes: Note[];
  canAnnotate: boolean;
  isOwner: boolean;
  readOnly?: boolean;
  onJump: (blockId: string) => void;
}) {
  const current = annotations.filter((annotation) => annotation.orphaned !== true);
  const orphaned = annotations.filter((annotation) => annotation.orphaned === true);

  return (
    <div className={styles.sheetStack}>
      <p className={styles.notice}>
        {readOnly
          ? "Existing highlights and notes are shown read-only. Block anchors stay attached to the changeset version they were written on."
          : "Highlights and notes are private unless you share them with active members. Block anchors stay attached to the changeset version they were written on."}
      </p>

      <section className={styles.sheetSection} aria-labelledby="reader-annotations-title">
        <h3 id="reader-annotations-title" className={styles.sectionTitle}>
          Highlights &amp; block notes
        </h3>
        {readOnly ? null : canAnnotate ? (
          <p className={styles.annotationMeta}>
            Open any block in the document to highlight it or add a note.
          </p>
        ) : (
          <p className={styles.notice}>
            Block annotations are unavailable for this item. They require a validated semantic
            document with a current changeset.
          </p>
        )}
        {current.length === 0 ? (
          <p className="muted">No highlights or block notes yet.</p>
        ) : (
          <ul className={styles.annotationList}>
            {current.map((annotation) => (
              <AnnotationRow
                key={annotation.id}
                slug={slug}
                itemId={itemId}
                annotation={annotation}
                isOwner={isOwner}
                readOnly={readOnly}
                onJump={onJump}
              />
            ))}
          </ul>
        )}
      </section>

      {orphaned.length > 0 ? (
        <section className={styles.sheetSection} aria-labelledby="reader-orphans-title">
          <h3 id="reader-orphans-title" className={styles.sectionTitle}>
            From earlier versions
          </h3>
          <p className={styles.notice}>
            The block these annotations point at is not in the current version. They are shown
            here rather than deleted.
          </p>
          <ul className={styles.annotationList}>
            {orphaned.map((annotation) => (
              <AnnotationRow
                key={annotation.id}
                slug={slug}
                itemId={itemId}
                annotation={annotation}
                isOwner={isOwner}
                readOnly={readOnly}
              />
            ))}
          </ul>
        </section>
      ) : null}

      <section className={styles.sheetSection} aria-labelledby="reader-document-notes-title">
        <h3 id="reader-document-notes-title" className={styles.sectionTitle}>
          Document notes
        </h3>
        {notes.length === 0 ? (
          <p className="muted">No document-level notes yet.</p>
        ) : (
          <ul className={styles.annotationList}>
            {notes.map((note) => (
              <li key={note.id} className={styles.annotationCard}>
                <p className={styles.annotationBody}>{note.body}</p>
                <p className={styles.annotationMeta}>{formatDate(note.createdAt)}</p>
                {readOnly ? null : (
                  <form action={deleteNoteAction}>
                    <input type="hidden" name="slug" value={slug} />
                    <input type="hidden" name="noteId" value={note.id} />
                    <Button type="submit" size="sm" variant="ghost">
                      Delete note
                    </Button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
        {readOnly ? null : <NoteForm slug={slug} itemId={itemId} />}
      </section>
    </div>
  );
}

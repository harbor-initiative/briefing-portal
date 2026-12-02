"use client";

import { useActionState, useEffect, useRef } from "react";
import { addNoteAction, type FormState } from "@/app/actions";

const INITIAL: FormState = {};

export function NoteForm({ slug, itemId }: { slug: string; itemId: string }) {
  const [state, formAction, pending] = useActionState(addNoteAction, INITIAL);
  const textarea = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (state.ok && textarea.current) textarea.current.value = "";
  }, [state.ok]);

  return (
    <form className="note-form" action={formAction}>
      <input type="hidden" name="slug" value={slug} />
      <input type="hidden" name="itemId" value={itemId} />
      <div className="field">
        <label className="label" htmlFor="note-body">
          Add a note
        </label>
        <textarea
          ref={textarea}
          className="input"
          id="note-body"
          name="body"
          rows={4}
          maxLength={5000}
          required
        />
      </div>
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      <button className="btn btn--primary" type="submit" disabled={pending}>
        {pending ? "Saving…" : "Save note"}
      </button>
      <p className="meta" aria-live="polite">
        {state.ok ? "Note saved." : ""}
      </p>
    </form>
  );
}

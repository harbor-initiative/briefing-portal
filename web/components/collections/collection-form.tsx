"use client";

import { useActionState } from "react";
import { Button, Field, InlineError } from "@brief-portal/ui";
import {
  createCollectionAction,
  updateCollectionAction,
  type CollectionActionState,
} from "@/app/collection-actions";
import type { Collection } from "@/lib/collections";
import styles from "./collections.module.css";
import "../preferences/tokens.module.css";

const INITIAL: CollectionActionState = {};

const TYPES = [
  { value: "", label: "Any type" },
  { value: "report", label: "Report" },
  { value: "deck", label: "Deck" },
  { value: "diagram", label: "Diagram" },
  { value: "tool", label: "Tool" },
  { value: "code-review", label: "Code review" },
  { value: "design-system", label: "Design system" },
  { value: "explainer", label: "Explainer" },
  { value: "data", label: "Data" },
  { value: "letter", label: "Letter" },
  { value: "other", label: "Other" },
];

const STATUSES = [
  { value: "", label: "Any state" },
  { value: "published", label: "Published" },
  { value: "draft", label: "Draft" },
  { value: "archived", label: "Archived" },
];

const SORTS = [
  { value: "newest", label: "Newest first" },
  { value: "oldest", label: "Oldest first" },
  { value: "title", label: "Title" },
  { value: "recently-read", label: "Recently read" },
];

function QueryFields({ collection }: { collection?: Collection }) {
  const query = collection?.query ?? {};
  return (
    <fieldset className={styles.fieldset}>
      <legend className={styles.legend}>Saved query (optional)</legend>
      <p className={styles.hint}>
        Manual items stay first. The saved query adds matching items below them.
      </p>
      <div className={styles.queryGrid}>
        <Field id="collection-q" label="Text">
          <input
            className="input"
            id="collection-q"
            name="q"
            type="search"
            maxLength={120}
            defaultValue={query.q ?? ""}
            placeholder="Title or summary contains…"
          />
        </Field>
        <Field id="collection-category" label="Category">
          <input
            className="input"
            id="collection-category"
            name="category"
            maxLength={80}
            defaultValue={query.category ?? ""}
            list="collection-categories"
          />
        </Field>
        <Field id="collection-type" label="Type">
          <select className="input" id="collection-type" name="type" defaultValue={query.type ?? ""}>
            {TYPES.map((type) => (
              <option key={type.value} value={type.value}>
                {type.label}
              </option>
            ))}
          </select>
        </Field>
        <Field id="collection-status" label="State">
          <select
            className="input"
            id="collection-status"
            name="status"
            defaultValue={query.status ?? ""}
          >
            {STATUSES.map((status) => (
              <option key={status.value} value={status.value}>
                {status.label}
              </option>
            ))}
          </select>
        </Field>
        <Field id="collection-tags" label="Tags" hint="Comma separated, up to ten.">
          <input
            className="input"
            id="collection-tags"
            name="tags"
            maxLength={240}
            defaultValue={(query.tags ?? []).join(", ")}
          />
        </Field>
        <Field id="collection-sort" label="Query order">
          <select
            className="input"
            id="collection-sort"
            name="collectionSort"
            defaultValue={query.sort ?? "newest"}
          >
            {SORTS.map((sort) => (
              <option key={sort.value} value={sort.value}>
                {sort.label}
              </option>
            ))}
          </select>
        </Field>
      </div>
    </fieldset>
  );
}

function VisibilityField({ value = "private" }: { value?: string }) {
  return (
    <fieldset className={styles.fieldset}>
      <legend className={styles.legend}>Visibility</legend>
      <div className={styles.checks}>
        <label className={styles.check}>
          <input type="radio" name="visibility" value="private" defaultChecked={value !== "members"} />
          <span>
            Private
            <span className={styles.hint}>Only you can read and edit this collection.</span>
          </span>
        </label>
        <label className={styles.check}>
          <input type="radio" name="visibility" value="members" defaultChecked={value === "members"} />
          <span>
            Visible to members
            <span className={styles.hint}>
              Active members of this instance can read it. Only you can edit it.
            </span>
          </span>
        </label>
      </div>
    </fieldset>
  );
}

function Result({ state }: { state: CollectionActionState }) {
  return (
    <>
      {state.error ? <InlineError>{state.error}</InlineError> : null}
      {state.ok ? (
        <p className={styles.ok} role="status">
          {state.ok}
        </p>
      ) : null}
    </>
  );
}

export function NewCollectionForm({ categories }: { categories: string[] }) {
  const [state, formAction, pending] = useActionState(createCollectionAction, INITIAL);

  return (
    <details className={styles.disclosure}>
      <summary className={`btn btn--primary ${styles.summary}`}>New collection</summary>
      <form action={formAction} className={styles.form}>
        <datalist id="collection-categories">
          {categories.map((category) => (
            <option key={category} value={category} />
          ))}
        </datalist>

        <Field id="new-collection-name" label="Name" required>
          <input
            className="input"
            id="new-collection-name"
            name="name"
            maxLength={120}
            required
            autoComplete="off"
          />
        </Field>
        <Field id="new-collection-description" label="Description">
          <textarea
            className="input"
            id="new-collection-description"
            name="description"
            maxLength={2000}
            rows={2}
          />
        </Field>

        <VisibilityField />
        <QueryFields />

        <div className={styles.actions}>
          <Button variant="primary" type="submit" loading={pending}>
            {pending ? "Creating…" : "Create collection"}
          </Button>
        </div>
        <Result state={state} />
      </form>
    </details>
  );
}

export function EditCollectionForm({
  collection,
  categories,
}: {
  collection: Collection;
  categories: string[];
}) {
  const [state, formAction, pending] = useActionState(updateCollectionAction, INITIAL);
  const nameId = `edit-collection-name-${collection.id}`;
  const descriptionId = `edit-collection-description-${collection.id}`;

  return (
    <details className={styles.disclosure}>
      <summary className={`btn btn--ghost ${styles.summary}`}>Collection settings</summary>
      <form action={formAction} className={styles.form}>
        <input type="hidden" name="collectionId" value={collection.id} />
        <datalist id="collection-categories">
          {categories.map((category) => (
            <option key={category} value={category} />
          ))}
        </datalist>

        <Field id={nameId} label="Name" required>
          <input
            className="input"
            id={nameId}
            name="name"
            defaultValue={collection.name}
            maxLength={120}
            required
          />
        </Field>
        <Field id={descriptionId} label="Description">
          <textarea
            className="input"
            id={descriptionId}
            name="description"
            defaultValue={collection.description}
            maxLength={2000}
            rows={3}
          />
        </Field>

        <VisibilityField value={collection.visibility} />
        <QueryFields collection={collection} />

        <div className={styles.actions}>
          <Button variant="primary" type="submit" loading={pending}>
            {pending ? "Saving…" : "Save collection"}
          </Button>
        </div>
        <Result state={state} />
      </form>
    </details>
  );
}

"use client";

import { useActionState } from "react";
import { Button, Field, InlineError } from "@brief-portal/ui";
import {
  addCollectionItemAction,
  collectionItemAction,
  type CollectionItemActionState,
} from "@/app/collection-actions";
import styles from "./collections.module.css";
import "../preferences/tokens.module.css";

const INITIAL: CollectionItemActionState = {};

type AddableItem = {
  id: string;
  title: string;
  status: string;
};

export function AddCollectionItemForm({
  collectionId,
  items,
}: {
  collectionId: string;
  items: AddableItem[];
}) {
  const [state, formAction, pending] = useActionState(addCollectionItemAction, INITIAL);

  if (items.length === 0) {
    return (
      <p className={styles.hint}>
        Everything in your library is already in this collection. New items appear in the Index
        first.
      </p>
    );
  }

  return (
    <form action={formAction} className={styles.addForm}>
      <input type="hidden" name="collectionId" value={collectionId} />
      <Field id={`add-item-${collectionId}`} label="Add from the library">
        <select className="input" id={`add-item-${collectionId}`} name="itemId" required>
          <option value="">Choose an item…</option>
          {items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
              {item.status !== "published" ? ` (${item.status})` : ""}
            </option>
          ))}
        </select>
      </Field>
      <Button variant="secondary" type="submit" loading={pending}>
        {pending ? "Adding…" : "Add item"}
      </Button>
      {state.error ? <InlineError>{state.error}</InlineError> : null}
      {state.ok ? (
        <p className={styles.ok} role="status">
          {state.ok}
        </p>
      ) : null}
    </form>
  );
}

function ItemButton({
  collectionId,
  itemId,
  operation,
  label,
  variant = "ghost",
  disabled = false,
}: {
  collectionId: string;
  itemId: string;
  operation: string;
  label: string;
  variant?: "primary" | "secondary" | "ghost" | "danger";
  disabled?: boolean;
}) {
  const [state, formAction, pending] = useActionState(collectionItemAction, INITIAL);
  return (
    <form action={formAction} className={styles.inlineForm}>
      <input type="hidden" name="collectionId" value={collectionId} />
      <input type="hidden" name="itemId" value={itemId} />
      <input type="hidden" name="op" value={operation} />
      <Button variant={variant} size="sm" type="submit" loading={pending} disabled={disabled}>
        {label}
      </Button>
      {state.error ? <span className={styles.inlineError}>{state.error}</span> : null}
    </form>
  );
}

export function CollectionItemControls({
  collectionId,
  itemId,
  pinned,
  canMoveUp,
  canMoveDown,
}: {
  collectionId: string;
  itemId: string;
  pinned: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  return (
    <div className={styles.itemControls}>
      <ItemButton
        collectionId={collectionId}
        itemId={itemId}
        operation={pinned ? "unpin" : "pin"}
        label={pinned ? "Unpin" : "Pin"}
      />
      <ItemButton
        collectionId={collectionId}
        itemId={itemId}
        operation="move-up"
        label="Move up"
        disabled={!canMoveUp}
      />
      <ItemButton
        collectionId={collectionId}
        itemId={itemId}
        operation="move-down"
        label="Move down"
        disabled={!canMoveDown}
      />
      <ItemButton
        collectionId={collectionId}
        itemId={itemId}
        operation="remove"
        label="Remove"
        variant="danger"
      />
    </div>
  );
}

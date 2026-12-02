"use client";

import { useActionState, useState } from "react";
import { Button, InlineError } from "@brief-portal/ui";
import { saveAgentPolicyAction, type WorkbenchActionState } from "@/app/workbench-actions";
import styles from "./workbench.module.css";

const ACTIONS = [
  { key: "create_draft", label: "Create draft", hint: "Write a new changeset." },
  { key: "update", label: "Update", hint: "Add a changeset to an existing item." },
  { key: "publish", label: "Publish", hint: "Make an item visible in the library." },
  { key: "share", label: "Share", hint: "Mint a share link or content token." },
  { key: "interactive", label: "Interactive", hint: "Create an interactive artifact." },
  { key: "external", label: "External", hint: "Share outside the member boundary." },
] as const;

type ActionKey = (typeof ACTIONS)[number]["key"];
type Mode = "auto" | "ask" | "blocked";

export type PolicyValues = Record<ActionKey, Mode>;

const INITIAL: WorkbenchActionState = {};

export function ApprovalPolicyMatrix({
  keyId,
  policy,
}: {
  keyId: string;
  policy: PolicyValues;
}) {
  const [values, setValues] = useState<PolicyValues>(policy);
  const [state, action, pending] = useActionState(saveAgentPolicyAction, INITIAL);

  const changed = ACTIONS.filter((entry) => values[entry.key] !== policy[entry.key]);
  const preview =
    changed.length === 0
      ? "No change yet. Saving keeps the stored matrix."
      : changed
          .map((entry) => `${entry.label.toLowerCase()} becomes ${values[entry.key]}`)
          .join("; ");

  return (
    <form action={action} className={styles.policy}>
      <input type="hidden" name="keyId" value={keyId} />
      <div className={styles.matrix} role="table" aria-label="Per-key action matrix">
        <div className={styles.matrixHead} role="row">
          <span role="columnheader">Action</span>
          <span role="columnheader">Mode</span>
          <span role="columnheader">Effect</span>
        </div>
        {ACTIONS.map((entry) => (
          <div className={styles.matrixRow} role="row" key={entry.key}>
            <span role="rowheader">{entry.label}</span>
            <span role="cell">
              <select
                className={styles.select}
                name={entry.key}
                value={values[entry.key]}
                aria-label={`${entry.label} mode`}
                onChange={(event) =>
                  setValues(
                    (current) =>
                      ({
                        ...current,
                        [entry.key]: event.target.value as Mode,
                      }) as PolicyValues,
                  )
                }
              >
                <option value="auto">Auto</option>
                <option value="ask">Ask</option>
                <option value="blocked">Blocked</option>
              </select>
            </span>
            <span role="cell" className={styles.matrixHint}>
              {entry.hint}
            </span>
          </div>
        ))}
      </div>
      <p className={styles.preview} aria-live="polite">
        <strong>Preview:</strong> {preview}
      </p>
      {state.error ? <InlineError>{state.error}</InlineError> : null}
      {state.ok ? (
        <p className={styles.ok} role="status">
          {state.ok}
        </p>
      ) : null}
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save matrix"}
      </Button>
    </form>
  );
}

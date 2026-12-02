"use client";

import { useActionState } from "react";
import { Button, InlineError } from "@brief-portal/ui";
import { createMemberRequestAction, type WorkbenchActionState } from "@/app/workbench-actions";
import { MATERIALS } from "@/lib/materials";
import styles from "./workbench.module.css";

const INITIAL: WorkbenchActionState = {};

export function MemberRequestForm({
  patterns,
}: {
  patterns: { id: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(createMemberRequestAction, INITIAL);

  return (
    <form action={action} className={styles.stack}>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="member-request-pattern">
          Pattern
        </label>
        <select className={styles.select} id="member-request-pattern" name="patternId" defaultValue="">
          <option value="">No pattern</option>
          {patterns.map((pattern) => (
            <option key={pattern.id} value={pattern.id}>
              {pattern.name}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="member-request-theme">
          Material
        </label>
        <select className={styles.select} id="member-request-theme" name="theme" defaultValue="">
          <option value="">Instance default</option>
          {MATERIALS.map((material) => (
            <option key={material.slug} value={material.slug}>
              {material.name}
            </option>
          ))}
        </select>
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="member-request-prompt">
          What should the agent make?
        </label>
        <textarea
          className={styles.textarea}
          id="member-request-prompt"
          name="prompt"
          rows={5}
          minLength={10}
          maxLength={4000}
          required
        />
      </div>
      {state.error ? <InlineError>{state.error}</InlineError> : null}
      {state.ok ? (
        <p className={styles.ok} role="status">
          {state.ok}
        </p>
      ) : null}
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Sending…" : "Send request"}
      </Button>
    </form>
  );
}

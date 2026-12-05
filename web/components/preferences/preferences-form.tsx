"use client";

import { useActionState, useState } from "react";
import { Button, Field, InlineError } from "@brief-portal/ui";
import { savePreferencesAction, type PreferenceActionState } from "@/app/preference-actions";
import {
  INDEX_SORTS,
  READER_SCALE_MAX,
  READER_SCALE_MIN,
  type IndexSort,
  type UserPreferences,
} from "@/lib/preferences-shared";
import type { MaterialPreset } from "@/lib/materials";
import styles from "./preferences.module.css";
import "./tokens.module.css";

const INITIAL: PreferenceActionState = {};

const THEMES = [
  { value: "system", label: "Follow system" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

const MOTIONS = [
  { value: "system", label: "Follow system" },
  { value: "reduced", label: "Reduced" },
  { value: "full", label: "Full" },
];

// The option values are derived from INDEX_SORTS so this control cannot drift
// from the sort vocabulary; the labels stay local to the Preferences form. The
// Record forces a label for every IndexSort value, so a new sort is a compile
// error here until it is named.
const SORT_LABELS: Record<IndexSort, string> = {
  newest: "Newest first",
  oldest: "Oldest first",
  added: "Date added",
  title: "Title",
  "recently-read": "Recently read",
};

const SORTS = INDEX_SORTS.map((value) => ({ value, label: SORT_LABELS[value] }));

const READER_MODES = [
  { value: "original", label: "Original first" },
  { value: "reader", label: "Reader view first" },
];

export function PreferencesForm({
  preferences,
  materials,
  instanceMaterialName,
}: {
  preferences: UserPreferences;
  materials: readonly MaterialPreset[];
  instanceMaterialName: string;
}) {
  const [state, formAction, pending] = useActionState(savePreferencesAction, INITIAL);
  const [scale, setScale] = useState(preferences.readerScale);

  return (
    <form action={formAction} className={styles.form}>
      <div className={styles.grid}>
        <Field
          id="preference-theme"
          label="Theme"
          hint="System follows the operating system setting. Light and dark are explicit."
        >
          <select className="input" id="preference-theme" name="theme" defaultValue={preferences.theme}>
            {THEMES.map((theme) => (
              <option key={theme.value} value={theme.value}>
                {theme.label}
              </option>
            ))}
          </select>
        </Field>

        <Field
          id="preference-motion"
          label="Motion"
          hint="Reduced removes transitions. The operating system preference always wins."
        >
          <select className="input" id="preference-motion" name="motion" defaultValue={preferences.motion}>
            {MOTIONS.map((motion) => (
              <option key={motion.value} value={motion.value}>
                {motion.label}
              </option>
            ))}
          </select>
        </Field>

        <Field
          id="preference-material"
          label="Material"
          hint={`Instance default: ${instanceMaterialName}.`}
        >
          <select
            className="input"
            id="preference-material"
            name="material"
            defaultValue={preferences.material ?? ""}
          >
            <option value="">Instance default ({instanceMaterialName})</option>
            {materials.map((material) => (
              <option key={material.slug} value={material.slug}>
                {material.name}
              </option>
            ))}
          </select>
        </Field>

        <Field id="preference-sort" label="Default Index sort">
          <select className="input" id="preference-sort" name="indexSort" defaultValue={preferences.indexSort}>
            {SORTS.map((sort) => (
              <option key={sort.value} value={sort.value}>
                {sort.label}
              </option>
            ))}
          </select>
        </Field>

        <Field id="preference-reader-mode" label="Reader opening mode">
          <select
            className="input"
            id="preference-reader-mode"
            name="readerMode"
            defaultValue={preferences.readerMode}
          >
            {READER_MODES.map((mode) => (
              <option key={mode.value} value={mode.value}>
                {mode.label}
              </option>
            ))}
          </select>
        </Field>
      </div>

      <div className={styles.scale}>
        <Field
          id="preference-scale"
          label="Reader text scale"
          hint="Applies to the host reader view. Original documents keep their own typography."
        >
          <input
            id="preference-scale"
            name="readerScale"
            type="range"
            min={READER_SCALE_MIN}
            max={READER_SCALE_MAX}
            step={0.05}
            value={scale}
            onChange={(event) => setScale(Number(event.target.value))}
          />
        </Field>
        <output className={styles.scaleValue} htmlFor="preference-scale">
          {Math.round(scale * 100)}%
        </output>
      </div>

      <div className={styles.actions}>
        <Button variant="primary" type="submit" loading={pending}>
          {pending ? "Saving…" : "Save preferences"}
        </Button>
        {state.ok ? (
          <p className={styles.ok} role="status">
            {state.ok}
          </p>
        ) : null}
      </div>
      {state.error ? <InlineError>{state.error}</InlineError> : null}
    </form>
  );
}

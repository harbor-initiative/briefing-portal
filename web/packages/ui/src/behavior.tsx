"use client";

import {
  createElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CSSProperties,
  type ElementType,
  type HTMLAttributes,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { Button, Field, InlineError, fieldDescribedBy } from "./primitives";

// Layout effects are unavailable during SSR; fall back to a passive effect there.
const useSafeLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;

/* ------------------------------------------------------------------ */
/* Focus management                                                    */
/* ------------------------------------------------------------------ */

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "iframe",
  "audio[controls]",
  "video[controls]",
  "details > summary:first-of-type",
  "[contenteditable='true']",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function getFocusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute("hidden") &&
      element.getAttribute("aria-hidden") !== "true" &&
      (element.getClientRects().length > 0 || element === document.activeElement),
  );
}

export interface FocusTrapOptions {
  onEscape?: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
}

const trapStack: symbol[] = [];

export function useFocusTrap(
  active: boolean,
  containerRef: RefObject<HTMLElement | null>,
  options: FocusTrapOptions = {},
): void {
  const { onEscape, initialFocusRef, restoreFocus = true } = options;
  const escapeRef = useRef(onEscape);
  useSafeLayoutEffect(() => {
    escapeRef.current = onEscape;
  }, [onEscape]);

  useEffect(() => {
    if (!active) return;
    const container = containerRef.current;
    if (!container || typeof document === "undefined") return;

    const trapId = Symbol("bp-focus-trap");
    trapStack.push(trapId);

    const previouslyFocused =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (!container.hasAttribute("tabindex") && container.tabIndex < 0) {
      container.tabIndex = -1;
    }

    const target =
      initialFocusRef?.current ?? getFocusableElements(container)[0] ?? container;
    const frame = requestAnimationFrame(() => {
      if (target.isConnected) target.focus({ preventScroll: true });
    });

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (trapStack[trapStack.length - 1] !== trapId) return;

      if (event.key === "Escape") {
        if (escapeRef.current) {
          event.preventDefault();
          escapeRef.current();
        }
        return;
      }

      if (event.key !== "Tab") return;

      const focusable = getFocusableElements(container);
      if (focusable.length === 0) {
        event.preventDefault();
        container.focus({ preventScroll: true });
        return;
      }

      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (!first || !last) return;

      const current = document.activeElement;
      if (event.shiftKey) {
        if (current === first || !container.contains(current)) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        }
      } else if (current === last || !container.contains(current)) {
        event.preventDefault();
        first.focus({ preventScroll: true });
      }
    };

    document.addEventListener("keydown", handleKeyDown, true);

    return () => {
      document.removeEventListener("keydown", handleKeyDown, true);
      cancelAnimationFrame(frame);
      const stackIndex = trapStack.lastIndexOf(trapId);
      if (stackIndex >= 0) trapStack.splice(stackIndex, 1);
      if (restoreFocus && previouslyFocused?.isConnected) {
        previouslyFocused.focus({ preventScroll: true });
      }
    };
  }, [active, containerRef, initialFocusRef, restoreFocus]);
}

/* ------------------------------------------------------------------ */
/* Body scroll lock                                                    */
/* ------------------------------------------------------------------ */

let scrollLockCount = 0;
let previousBodyOverflow: string | null = null;

export function useBodyScrollLock(active: boolean): void {
  useEffect(() => {
    if (!active || typeof document === "undefined") return;

    if (scrollLockCount === 0) {
      previousBodyOverflow = document.body.style.overflow;
      document.body.style.overflow = "hidden";
    }
    scrollLockCount += 1;

    return () => {
      scrollLockCount = Math.max(0, scrollLockCount - 1);
      if (scrollLockCount === 0) {
        document.body.style.overflow = previousBodyOverflow ?? "";
        previousBodyOverflow = null;
      }
    };
  }, [active]);
}

/* ------------------------------------------------------------------ */
/* Prop and render utilities                                           */
/* ------------------------------------------------------------------ */

export type PropsRecord = Record<string, unknown>;

export function mergeProps<T extends object>(
  ...sources: Array<T | null | undefined | false>
): T {
  const result: PropsRecord = {};

  for (const source of sources) {
    if (!source) continue;
    const record = source as unknown as PropsRecord;
    for (const key of Object.keys(record)) {
      const value = record[key];
      if (value === undefined) continue;
      const existing = result[key];

      if (key === "className") {
        result[key] = [existing, value].filter(Boolean).join(" ");
      } else if (key === "style") {
        result[key] = {
          ...(existing as CSSProperties | undefined),
          ...(value as CSSProperties | undefined),
        };
      } else if (
        typeof existing === "function" &&
        typeof value === "function" &&
        key.startsWith("on")
      ) {
        const previous = existing as (...args: unknown[]) => unknown;
        const next = value as (...args: unknown[]) => unknown;
        result[key] = (...args: unknown[]) => {
          previous(...args);
          next(...args);
        };
      } else {
        result[key] = value;
      }
    }
  }

  return result as unknown as T;
}

export interface RenderProps {
  className?: string;
  style?: CSSProperties;
  children?: ReactNode;
  [key: string]: unknown;
}

export interface UseRenderOptions {
  as?: ElementType;
  render?: (props: RenderProps) => ReactNode;
}

export function useRender(
  options: UseRenderOptions = {},
  defaultElement: ElementType = "span",
): (props: RenderProps) => ReactNode {
  const { as, render } = options;

  return useCallback(
    (props: RenderProps) => {
      if (render) return render(props);
      return createElement(
        as ?? defaultElement,
        props as unknown as HTMLAttributes<HTMLElement>,
      );
    },
    [as, render, defaultElement],
  );
}

export interface PendingState<Args extends unknown[], Result> {
  pending: boolean;
  error: unknown;
  run: (...args: Args) => Promise<Result | undefined>;
}

export function usePendingState<Args extends unknown[], Result>(
  action: (...args: Args) => Promise<Result>,
): PendingState<Args, Result> {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const actionRef = useRef(action);
  useSafeLayoutEffect(() => {
    actionRef.current = action;
  }, [action]);

  const run = useCallback(async (...args: Args): Promise<Result | undefined> => {
    setPending(true);
    setError(null);
    try {
      return await actionRef.current(...args);
    } catch (caught) {
      setError(caught);
      return undefined;
    } finally {
      setPending(false);
    }
  }, []);

  return { pending, error, run };
}

/* ------------------------------------------------------------------ */
/* FeedScroller                                                        */
/* ------------------------------------------------------------------ */

export interface FeedScrollerProps {
  label: string;
  children: ReactNode;
  live?: boolean;
  busy?: boolean;
  maxHeight?: number | string;
  className?: string;
  style?: CSSProperties;
}

interface FeedSnapshot {
  first: Node | null;
  scrollTop: number;
  scrollHeight: number;
}

export function FeedScroller({
  label,
  children,
  live = true,
  busy = false,
  maxHeight = "60vh",
  className,
  style,
}: FeedScrollerProps) {
  const ref = useRef<HTMLDivElement>(null);
  const previous = useRef<FeedSnapshot>({ first: null, scrollTop: 0, scrollHeight: 0 });

  useSafeLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;

    const snapshot = previous.current;
    const first = element.firstElementChild;

    // Preserve the reader's viewport when newer entries are prepended above it.
    if (
      snapshot.first &&
      first &&
      snapshot.first !== first &&
      snapshot.scrollTop > 0
    ) {
      const growth = element.scrollHeight - snapshot.scrollHeight;
      if (growth > 0) element.scrollTop = snapshot.scrollTop + growth;
    }

    previous.current = {
      first,
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
    };
  });

  const handleScroll = () => {
    const element = ref.current;
    if (!element) return;
    previous.current.scrollTop = element.scrollTop;
    previous.current.scrollHeight = element.scrollHeight;
  };

  return (
    <div
      ref={ref}
      role="log"
      aria-label={label}
      aria-live={live ? "polite" : "off"}
      aria-relevant={live ? "additions" : undefined}
      aria-busy={busy || undefined}
      tabIndex={0}
      data-bp-focusable=""
      onScroll={handleScroll}
      className={className}
      style={{
        maxHeight,
        overflowY: "auto",
        overscrollBehavior: "contain",
        scrollbarGutter: "stable",
        display: "grid",
        gap: "var(--bp-space-2, 8px)",
        ...style,
      }}
    >
      {children}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Questionnaire                                                       */
/* ------------------------------------------------------------------ */

export type QuestionnaireQuestion =
  | {
      id: string;
      kind: "text";
      label: ReactNode;
      hint?: ReactNode;
      placeholder?: string;
      required?: boolean;
    }
  | {
      id: string;
      kind: "textarea";
      label: ReactNode;
      hint?: ReactNode;
      placeholder?: string;
      required?: boolean;
      rows?: number;
    }
  | {
      id: string;
      kind: "select";
      label: ReactNode;
      hint?: ReactNode;
      placeholder?: string;
      required?: boolean;
      options: ReadonlyArray<{ value: string; label: string; disabled?: boolean }>;
    }
  | {
      id: string;
      kind: "choice";
      label: ReactNode;
      hint?: ReactNode;
      required?: boolean;
      options: ReadonlyArray<{ value: string; label: string }>;
      allowOther?: boolean;
      otherLabel?: string;
    };

export interface QuestionnaireStep {
  id: string;
  title: ReactNode;
  description?: ReactNode;
  questions: ReadonlyArray<QuestionnaireQuestion>;
  optional?: boolean;
}

export interface QuestionnaireProps {
  steps: ReadonlyArray<QuestionnaireStep>;
  onSubmit: (values: Readonly<Record<string, string>>) => void;
  onCancel?: () => void;
  initialValues?: Readonly<Record<string, string>>;
  submitLabel?: string;
  nextLabel?: string;
  previousLabel?: string;
  skipLabel?: string;
  busy?: boolean;
  error?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

const OTHER_VALUE = "__other";

// CSS variables are valid font weights at runtime; csstype's union has no
// arbitrary string branch, so the token is asserted to its declared type.
function weight(name: string, fallback: string): CSSProperties["fontWeight"] {
  return `var(--bp-${name}, ${fallback})` as CSSProperties["fontWeight"];
}

const controlStyle: CSSProperties = {
  width: "100%",
  minHeight: "var(--bp-tap-min, 44px)",
  boxSizing: "border-box",
  padding: "var(--bp-space-2, 8px) var(--bp-space-3, 12px)",
  border: "var(--bp-border-width, 1px) solid var(--bp-color-border, #dcdcd8)",
  borderRadius: "var(--bp-radius-sm, 6px)",
  background: "var(--bp-color-surface, #ffffff)",
  color: "var(--bp-color-fg, #101010)",
  fontFamily: "var(--bp-font-body, ui-sans-serif, system-ui, sans-serif)",
  fontSize: "var(--bp-text-md, 1rem)",
  lineHeight: "var(--bp-leading-normal, 1.55)",
};

function requiredMark(required: boolean | undefined): ReactNode {
  if (!required) return null;
  return (
    <span aria-hidden="true" style={{ color: "var(--bp-color-error, #a33a32)" }}>
      {" *"}
    </span>
  );
}

function validateStep(
  step: QuestionnaireStep,
  values: Record<string, string>,
): Record<string, string> {
  const errors: Record<string, string> = {};

  for (const question of step.questions) {
    if (!question.required) continue;
    const value = values[question.id]?.trim() ?? "";

    if (question.kind === "choice" && value === OTHER_VALUE) {
      const other = values[`${question.id}__other`]?.trim() ?? "";
      if (!other) errors[question.id] = "Choose an option or enter your own.";
      continue;
    }

    if (!value) errors[question.id] = "This question is required.";
  }

  return errors;
}

export function Questionnaire({
  steps,
  onSubmit,
  onCancel,
  initialValues,
  submitLabel = "Submit",
  nextLabel = "Continue",
  previousLabel = "Back",
  skipLabel = "Skip",
  busy = false,
  error,
  className,
  style,
}: QuestionnaireProps) {
  const baseId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [values, setValues] = useState<Record<string, string>>(() => ({ ...initialValues }));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const total = steps.length;

  // Keeping the previous count in state lets a shrinking step list clamp the
  // current step during render instead of writing state from an effect.
  const [stepCount, setStepCount] = useState(total);
  if (stepCount !== total) {
    setStepCount(total);
    if (stepIndex > total - 1) setStepIndex(Math.max(0, total - 1));
  }

  const step = steps[stepIndex];

  useEffect(() => {
    headingRef.current?.focus({ preventScroll: true });
  }, [stepIndex]);

  const setValue = (id: string, value: string) => {
    setValues((current) => ({ ...current, [id]: value }));
    setErrors((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const advance = (skip = false) => {
    if (!step) return;

    if (!skip) {
      const stepErrors = validateStep(step, values);
      setErrors(stepErrors);
      if (Object.keys(stepErrors).length > 0) return;
    } else {
      setErrors({});
    }

    if (stepIndex < total - 1) {
      setStepIndex(stepIndex + 1);
    } else {
      onSubmit({ ...values });
    }
  };

  const handleFormKeyDown = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      advance();
      return;
    }
    if (event.key === "Escape" && onCancel) {
      event.preventDefault();
      onCancel();
    }
  };

  if (!step) return null;

  const canSkip = step.optional && !busy;

  return (
    <form
      className={className}
      style={{ display: "grid", gap: "var(--bp-space-4, 16px)", ...style }}
      onKeyDown={handleFormKeyDown}
      onSubmit={(event) => {
        event.preventDefault();
        advance();
      }}
    >
      <p
        style={{
          margin: 0,
          color: "var(--bp-color-muted, #5f5f5c)",
          fontFamily: "var(--bp-font-meta, ui-monospace, monospace)",
          fontSize: "var(--bp-text-xs, 0.75rem)",
        }}
      >
        {`Step ${stepIndex + 1} of ${total}`}
      </p>

      <div style={{ display: "grid", gap: "var(--bp-space-2, 8px)" }}>
        <h2
          ref={headingRef}
          tabIndex={-1}
          style={{
            margin: 0,
            fontFamily: "var(--bp-font-display, ui-sans-serif, system-ui, sans-serif)",
            fontWeight: weight("weight-display", "600"),
            letterSpacing: "var(--bp-tracking-display, -0.02em)",
            fontSize: "var(--bp-text-xl, 1.375rem)",
            lineHeight: "var(--bp-leading-tight, 1.2)",
          }}
        >
          {step.title}
        </h2>
        {step.description ? (
          <p style={{ margin: 0, color: "var(--bp-color-muted, #5f5f5c)" }}>
            {step.description}
          </p>
        ) : null}
      </div>

      {error ? <InlineError>{error}</InlineError> : null}

      <div style={{ display: "grid", gap: "var(--bp-space-4, 16px)" }}>
        {step.questions.map((question) => {
          const id = `${baseId}-${step.id}-${question.id}`;
          const message = errors[question.id];
          const describedBy = fieldDescribedBy(id, {
            hint: question.hint,
            error: message,
          });

          if (question.kind === "choice") {
            const hintId = `${id}-hint`;
            const errorId = `${id}-error`;
            const groupDescribedBy =
              [question.hint ? hintId : null, message ? errorId : null]
                .filter(Boolean)
                .join(" ") || undefined;

            return (
              <fieldset
                key={question.id}
                style={{
                  margin: 0,
                  padding: 0,
                  border: 0,
                  display: "grid",
                  gap: "var(--bp-space-2, 8px)",
                }}
                aria-describedby={groupDescribedBy}
                aria-required={question.required || undefined}
              >
                <legend
                  style={{
                    padding: 0,
                    fontWeight: weight("weight-semibold", "600"),
                    fontSize: "var(--bp-text-sm, 0.875rem)",
                  }}
                >
                  {question.label}
                  {requiredMark(question.required)}
                </legend>
                {question.hint ? (
                  <p
                    id={hintId}
                    style={{
                      margin: 0,
                      color: "var(--bp-color-muted, #5f5f5c)",
                      fontSize: "var(--bp-text-sm, 0.875rem)",
                    }}
                  >
                    {question.hint}
                  </p>
                ) : null}

                <div style={{ display: "grid", gap: "var(--bp-space-2, 8px)" }}>
                  {question.options.map((option) => (
                    <label
                      key={option.value}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "var(--bp-space-2, 8px)",
                        minHeight: "var(--bp-tap-min, 44px)",
                      }}
                    >
                      <input
                        type="radio"
                        name={id}
                        value={option.value}
                        checked={values[question.id] === option.value}
                        onChange={() => setValue(question.id, option.value)}
                      />
                      <span>{option.label}</span>
                    </label>
                  ))}

                  {question.allowOther ? (
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "var(--bp-space-2, 8px)",
                        minHeight: "var(--bp-tap-min, 44px)",
                      }}
                    >
                      <input
                        type="radio"
                        name={id}
                        value={OTHER_VALUE}
                        checked={values[question.id] === OTHER_VALUE}
                        onChange={() => setValue(question.id, OTHER_VALUE)}
                      />
                      <span>{question.otherLabel ?? "Other"}</span>
                      <input
                        type="text"
                        value={values[`${question.id}__other`] ?? ""}
                        onChange={(event) => {
                          setValues((current) => ({
                            ...current,
                            [question.id]: OTHER_VALUE,
                            [`${question.id}__other`]: event.target.value,
                          }));
                          setErrors((current) => {
                            if (!(question.id in current)) return current;
                            const next = { ...current };
                            delete next[question.id];
                            return next;
                          });
                        }}
                        aria-label={question.otherLabel ?? "Other"}
                        style={{ ...controlStyle, flex: "1 1 12ch" }}
                      />
                    </label>
                  ) : null}
                </div>

                {message ? (
                  <p id={errorId} role="alert" style={{ margin: 0, color: "var(--bp-color-error, #a33a32)" }}>
                    {message}
                  </p>
                ) : null}
              </fieldset>
            );
          }

          if (question.kind === "select") {
            return (
              <Field
                key={question.id}
                id={id}
                label={question.label}
                hint={question.hint}
                error={message}
                required={question.required}
              >
                <select
                  id={id}
                  value={values[question.id] ?? ""}
                  onChange={(event) => setValue(question.id, event.target.value)}
                  aria-invalid={message ? true : undefined}
                  aria-required={question.required || undefined}
                  aria-describedby={describedBy}
                  style={controlStyle}
                >
                  <option value="">{question.placeholder ?? "Choose an option"}</option>
                  {question.options.map((option) => (
                    <option key={option.value} value={option.value} disabled={option.disabled}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </Field>
            );
          }

          const common = {
            id,
            value: values[question.id] ?? "",
            placeholder: question.placeholder,
            "aria-invalid": message ? true : undefined,
            "aria-required": question.required || undefined,
            "aria-describedby": describedBy,
            style: controlStyle,
            onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) =>
              setValue(question.id, event.target.value),
          };

          return (
            <Field
              key={question.id}
              id={id}
              label={question.label}
              hint={question.hint}
              error={message}
              required={question.required}
            >
              {question.kind === "textarea" ? (
                <textarea {...common} rows={question.rows ?? 4} />
              ) : (
                <input {...common} type="text" />
              )}
            </Field>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: "var(--bp-space-2, 8px)",
        }}
      >
        {stepIndex > 0 ? (
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              setErrors({});
              setStepIndex(stepIndex - 1);
            }}
          >
            {previousLabel}
          </Button>
        ) : null}

        {canSkip ? (
          <Button variant="ghost" disabled={busy} onClick={() => advance(true)}>
            {skipLabel}
          </Button>
        ) : null}

        {onCancel ? (
          <Button variant="ghost" disabled={busy} onClick={onCancel}>
            Cancel
          </Button>
        ) : null}

        <span style={{ flex: "1 1 auto" }} />

        <Button type="submit" variant="primary" loading={busy}>
          {stepIndex >= total - 1 ? submitLabel : nextLabel}
        </Button>
      </div>
    </form>
  );
}

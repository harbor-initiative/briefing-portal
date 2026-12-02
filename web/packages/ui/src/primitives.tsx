import type {
  ButtonHTMLAttributes,
  CSSProperties,
  HTMLAttributes,
  KeyboardEvent,
  ReactNode,
  SelectHTMLAttributes,
} from "react";

function token(name: string, fallback: string): string {
  return `var(--bp-${name}, ${fallback})`;
}

// CSS variables are valid font weights at runtime; csstype's union has no
// arbitrary string branch, so the token is asserted to its declared type.
function weight(name: string, fallback: string): CSSProperties["fontWeight"] {
  return `var(--bp-${name}, ${fallback})` as CSSProperties["fontWeight"];
}

const fontBody = token("font-body", "ui-sans-serif, system-ui, sans-serif");
const fontDisplay = token("font-display", "ui-sans-serif, system-ui, sans-serif");
const fontMeta = token("font-meta", "ui-monospace, monospace");

/* ------------------------------------------------------------------ */
/* Button                                                              */
/* ------------------------------------------------------------------ */

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";
export type ButtonSize = "sm" | "md";

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  block?: boolean;
}

const buttonBase: CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: token("space-2", "8px"),
  minHeight: token("tap-min", "44px"),
  padding: `${token("space-2", "8px")} ${token("space-4", "16px")}`,
  boxSizing: "border-box",
  borderStyle: "solid",
  borderWidth: token("border-width", "1px"),
  borderColor: "transparent",
  borderRadius: token("radius-sm", "8px"),
  background: token("color-surface", "#fbf9f3"),
  boxShadow: token("shadow-1", "none"),
  color: token("color-fg", "#171612"),
  fontFamily: fontBody,
  fontSize: token("text-sm", "0.875rem"),
  fontWeight: weight("weight-semibold", "600"),
  lineHeight: token("leading-tight", "1.2"),
  textAlign: "center",
  textDecoration: "none",
  cursor: "pointer",
  touchAction: "manipulation",
  transition: [
    `background-color ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
    `border-color ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
    `color ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
    `box-shadow ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
    `filter ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
    `transform ${token("duration-fast", "120ms")} ${token("ease-standard", "ease")}`,
  ].join(", "),
};

function buttonAppearance(variant: ButtonVariant): CSSProperties {
  switch (variant) {
    case "primary":
      return {
        background: token("color-accent", "#0b6b5d"),
        color: token("color-accent-fg", "#ffffff"),
        borderColor: token("color-accent", "#0b6b5d"),
      };
    case "danger":
      return {
        background: token("color-error", "#a33a32"),
        color: token("color-on-error", "#ffffff"),
        borderColor: token("color-error", "#a33a32"),
      };
    case "ghost":
      return {
        background: "transparent",
        boxShadow: "none",
        color: token("color-fg", "#171612"),
        borderColor: "transparent",
      };
    case "secondary":
    default:
      return {
        background: token("color-surface", "#fbf9f3"),
        color: token("color-fg", "#171612"),
        borderColor: token("color-border-strong", "#8a8170"),
      };
  }
}

export function Button({
  variant = "secondary",
  size = "md",
  loading = false,
  block = false,
  type = "button",
  disabled,
  style,
  children,
  ...props
}: ButtonProps) {
  const compact = size === "sm";

  return (
    <button
      {...props}
      type={type}
      disabled={disabled || loading}
      aria-busy={loading || undefined}
      data-bp-button=""
      data-bp-focusable=""
      data-variant={variant}
      style={{
        ...buttonBase,
        ...buttonAppearance(variant),
        minHeight: compact ? token("control-height-sm", "36px") : token("tap-min", "44px"),
        padding: compact
          ? `${token("space-1", "4px")} ${token("space-3", "12px")}`
          : `${token("space-2", "8px")} ${token("space-4", "16px")}`,
        fontSize: compact ? token("text-xs", "0.75rem") : token("text-sm", "0.875rem"),
        width: block ? "100%" : undefined,
        opacity: disabled || loading ? 0.55 : undefined,
        cursor: disabled || loading ? "not-allowed" : "pointer",
        ...style,
      }}
    >
      {loading ? (
        <span aria-hidden="true" style={{ opacity: 0.7 }}>
          …
        </span>
      ) : null}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonProps, "children" | "block" | "loading"> {
  label: string;
  icon: ReactNode;
}

export function IconButton({
  label,
  icon,
  variant = "ghost",
  size = "md",
  type = "button",
  disabled,
  style,
  ...props
}: IconButtonProps) {
  const dimension = size === "sm" ? token("control-height-sm", "36px") : token("tap-min", "44px");

  return (
    <button
      {...props}
      type={type}
      aria-label={label}
      disabled={disabled}
      data-bp-button=""
      data-bp-focusable=""
      data-variant={variant}
      style={{
        ...buttonBase,
        ...buttonAppearance(variant),
        width: dimension,
        minWidth: dimension,
        height: dimension,
        minHeight: dimension,
        padding: 0,
        borderRadius: token("radius-pill", "999px"),
        opacity: disabled ? 0.55 : undefined,
        cursor: disabled ? "not-allowed" : "pointer",
        ...style,
      }}
    >
      <span aria-hidden="true" style={{ display: "inline-flex" }}>
        {icon}
      </span>
    </button>
  );
}

/* ------------------------------------------------------------------ */
/* Field                                                               */
/* ------------------------------------------------------------------ */

export interface FieldProps {
  id: string;
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  required?: boolean;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export function fieldDescribedBy(
  id: string,
  options: { hint?: unknown; error?: unknown } = {},
): string | undefined {
  const ids = [
    options.hint ? `${id}-hint` : null,
    options.error ? `${id}-error` : null,
  ].filter((value): value is string => Boolean(value));

  return ids.length > 0 ? ids.join(" ") : undefined;
}

export function Field({
  id,
  label,
  hint,
  error,
  required = false,
  children,
  className,
  style,
}: FieldProps) {
  return (
    <div
      className={className}
      style={{ display: "grid", gap: token("space-1", "4px"), ...style }}
    >
      <label
        htmlFor={id}
        style={{
          color: token("color-fg", "#171612"),
          fontFamily: fontBody,
          fontSize: token("text-sm", "0.875rem"),
          fontWeight: weight("weight-semibold", "600"),
          lineHeight: token("leading-tight", "1.2"),
        }}
      >
        {label}
        {required ? (
          <span aria-hidden="true" style={{ color: token("color-error", "#a33a32") }}>
            {" *"}
          </span>
        ) : null}
      </label>

      {hint ? (
        <p
          id={`${id}-hint`}
          style={{
            margin: 0,
            color: token("color-muted", "#5f5f5c"),
            fontFamily: fontBody,
            fontSize: token("text-xs", "0.75rem"),
            lineHeight: token("leading-normal", "1.55"),
          }}
        >
          {hint}
        </p>
      ) : null}

      {children}

      {error ? (
        <p
          id={`${id}-error`}
          role="alert"
          style={{
            margin: 0,
            color: token("color-error", "#a33a32"),
            fontFamily: fontBody,
            fontSize: token("text-xs", "0.75rem"),
            lineHeight: token("leading-normal", "1.55"),
          }}
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Select                                                              */
/* ------------------------------------------------------------------ */

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean;
}

export interface SelectProps
  extends Omit<SelectHTMLAttributes<HTMLSelectElement>, "id" | "children"> {
  id: string;
  label: ReactNode;
  options: ReadonlyArray<SelectOption>;
  placeholder?: string;
  hint?: ReactNode;
  error?: ReactNode;
}

export function Select({
  id,
  label,
  options,
  placeholder,
  hint,
  error,
  required,
  style,
  ...props
}: SelectProps) {
  return (
    <Field id={id} label={label} hint={hint} error={error} required={required}>
      <select
        {...props}
        id={id}
        required={required}
        aria-invalid={error ? true : undefined}
        aria-describedby={fieldDescribedBy(id, { hint, error })}
        data-bp-focusable=""
        style={{
          width: "100%",
          minHeight: token("tap-min", "44px"),
          boxSizing: "border-box",
          padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
          border: `${token("border-width", "1px")} solid ${token("color-border", "#d9d2c3")}`,
          borderRadius: token("radius-sm", "6px"),
          background: token("color-surface", "#fbf9f3"),
          color: token("color-fg", "#171612"),
          fontFamily: fontBody,
          fontSize: token("text-md", "1rem"),
          lineHeight: token("leading-normal", "1.55"),
          ...style,
        }}
      >
        {placeholder ? <option value="">{placeholder}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/* ------------------------------------------------------------------ */
/* Badge                                                               */
/* ------------------------------------------------------------------ */

export type BadgeTone = "neutral" | "accent" | "success" | "warning" | "danger";

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement> {
  tone?: BadgeTone;
}

function badgeAppearance(tone: BadgeTone): CSSProperties {
  switch (tone) {
    case "accent":
      return {
        background: token("color-accent-soft", "#e0f0ee"),
        color: token("color-accent", "#0b6b5d"),
        borderColor: token("color-accent", "#0b6b5d"),
      };
    case "success":
      return {
        background: token("color-success-soft", "#e2f1e7"),
        color: token("color-success", "#2f6b4f"),
        borderColor: token("color-success", "#2f6b4f"),
      };
    case "warning":
      return {
        background: token("color-warning-soft", "#f8ecd4"),
        color: token("color-warning", "#8a5c14"),
        borderColor: token("color-warning", "#8a5c14"),
      };
    case "danger":
      return {
        background: token("color-error-soft", "#f8e3e0"),
        color: token("color-error", "#a33a32"),
        borderColor: token("color-error", "#a33a32"),
      };
    case "neutral":
    default:
      return {
        background: token("color-surface-2", "#f4f4f2"),
        color: token("color-muted", "#5f5f5c"),
        borderColor: token("color-border", "#d9d2c3"),
      };
  }
}

export function Badge({ tone = "neutral", style, ...props }: BadgeProps) {
  return (
    <span
      {...props}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: token("space-1", "4px"),
        padding: `${token("space-px", "1px")} ${token("space-2", "8px")}`,
        borderStyle: "solid",
        borderWidth: token("border-width", "1px"),
        borderRadius: token("radius-pill", "999px"),
        fontFamily: fontBody,
        fontSize: token("text-xs", "0.75rem"),
        fontWeight: weight("weight-medium", "550"),
        lineHeight: token("leading-normal", "1.55"),
        whiteSpace: "nowrap",
        ...badgeAppearance(tone),
        ...style,
      }}
    />
  );
}

/* ------------------------------------------------------------------ */
/* Tabs                                                                */
/* ------------------------------------------------------------------ */

export interface TabItem {
  id: string;
  label: ReactNode;
  content?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  id: string;
  label: string;
  items: ReadonlyArray<TabItem>;
  value: string;
  onChange: (value: string) => void;
  activation?: "automatic" | "manual";
  className?: string;
  style?: CSSProperties;
}

function adjacentButton(
  event: KeyboardEvent<HTMLButtonElement>,
  selector: string,
  wrap: boolean,
): HTMLButtonElement | null {
  const list = event.currentTarget.closest<HTMLElement>(selector);
  if (!list) return null;
  const buttons = Array.from(
    list.querySelectorAll<HTMLButtonElement>('[role="tab"], [role="radio"]'),
  ).filter((button) => !button.disabled);
  if (buttons.length === 0) return null;

  const index = buttons.indexOf(event.currentTarget);
  if (index < 0) return null;

  let nextIndex: number;
  switch (event.key) {
    case "ArrowRight":
    case "ArrowDown":
      nextIndex = wrap ? (index + 1) % buttons.length : Math.min(index + 1, buttons.length - 1);
      break;
    case "ArrowLeft":
    case "ArrowUp":
      nextIndex = wrap
        ? (index - 1 + buttons.length) % buttons.length
        : Math.max(index - 1, 0);
      break;
    case "Home":
      nextIndex = 0;
      break;
    case "End":
      nextIndex = buttons.length - 1;
      break;
    default:
      return null;
  }

  return buttons[nextIndex] ?? null;
}

export function Tabs({
  id,
  label,
  items,
  value,
  onChange,
  activation = "automatic",
  className,
  style,
}: TabsProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const next = adjacentButton(event, '[role="tablist"]', true);
    if (!next) return;
    next.focus();
    if (activation === "automatic") next.click();
  };

  return (
    <div className={className} style={style}>
      <div
        role="tablist"
        aria-label={label}
        style={{
          display: "flex",
          gap: token("space-1", "4px"),
          borderBottom: `${token("rule-width", "1px")} solid ${token("color-border", "#d9d2c3")}`,
          overflowX: "auto",
          scrollbarWidth: "none",
        }}
      >
        {items.map((item) => {
          const selected = item.id === value;
          const panelId = item.content !== undefined ? `${id}-panel-${item.id}` : undefined;

          return (
            <button
              key={item.id}
              id={`${id}-tab-${item.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              disabled={item.disabled}
              data-bp-focusable=""
              onClick={() => onChange(item.id)}
              onKeyDown={handleKeyDown}
              style={{
                appearance: "none",
                minHeight: token("tap-min", "44px"),
                padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
                border: 0,
                borderBottom: `2px solid ${
                  selected ? token("color-accent", "#0b6b5d") : "transparent"
                }`,
                background: "transparent",
                color: selected
                  ? token("color-fg", "#171612")
                  : token("color-muted", "#5f5f5c"),
                fontFamily: fontBody,
                fontSize: token("text-sm", "0.875rem"),
                fontWeight: selected
                  ? weight("weight-semibold", "600")
                  : weight("weight-regular", "400"),
                cursor: item.disabled ? "not-allowed" : "pointer",
                opacity: item.disabled ? 0.55 : 1,
                whiteSpace: "nowrap",
              }}
            >
              {item.label}
            </button>
          );
        })}
      </div>

      {items.map((item) =>
        item.content === undefined ? null : (
          <div
            key={item.id}
            role="tabpanel"
            id={`${id}-panel-${item.id}`}
            aria-labelledby={`${id}-tab-${item.id}`}
            hidden={item.id !== value}
            tabIndex={0}
            style={{ paddingTop: token("space-4", "16px") }}
          >
            {item.content}
          </div>
        ),
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* SegmentedControl                                                    */
/* ------------------------------------------------------------------ */

export interface SegmentedItem {
  id: string;
  label: ReactNode;
  icon?: ReactNode;
  disabled?: boolean;
}

export interface SegmentedControlProps {
  label: string;
  items: ReadonlyArray<SegmentedItem>;
  value: string;
  onChange: (value: string) => void;
  size?: "sm" | "md";
  className?: string;
  style?: CSSProperties;
}

export function SegmentedControl({
  label,
  items,
  value,
  onChange,
  size = "md",
  className,
  style,
}: SegmentedControlProps) {
  const handleKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (!["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      return;
    }
    event.preventDefault();
    const next = adjacentButton(event, '[role="radiogroup"]', true);
    if (!next) return;
    next.focus();
    next.click();
  };

  return (
    <div
      role="radiogroup"
      aria-label={label}
      className={className}
      style={{
        display: "inline-flex",
        padding: "3px",
        gap: "2px",
        boxSizing: "border-box",
        border: `${token("border-width", "1px")} solid ${token("color-border", "#d9d2c3")}`,
        borderRadius: token("radius-sm", "6px"),
        background: token("color-surface-2", "#f4f4f2"),
        ...style,
      }}
    >
      {items.map((item) => {
        const selected = item.id === value;

        return (
          <button
            key={item.id}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected ? 0 : -1}
            disabled={item.disabled}
            data-bp-focusable=""
            onClick={() => onChange(item.id)}
            onKeyDown={handleKeyDown}
            style={{
              appearance: "none",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              gap: token("space-1", "4px"),
              minHeight: size === "sm" ? token("control-height-sm", "36px") : token("tap-min", "44px"),
              padding: `0 ${token("space-3", "12px")}`,
              border: 0,
              borderRadius: token("radius-xs", "4px"),
              background: selected ? token("color-surface", "#fbf9f3") : "transparent",
              color: selected ? token("color-fg", "#171612") : token("color-muted", "#5f5f5c"),
              boxShadow: selected ? token("shadow-raise", "0 1px 2px rgb(0 0 0 / 0.08)") : "none",
              fontFamily: fontBody,
              fontSize: token("text-sm", "0.875rem"),
              fontWeight: selected
                ? weight("weight-semibold", "600")
                : weight("weight-regular", "400"),
              cursor: item.disabled ? "not-allowed" : "pointer",
              opacity: item.disabled ? 0.55 : 1,
              whiteSpace: "nowrap",
            }}
          >
            {item.icon ? (
              <span aria-hidden="true" style={{ display: "inline-flex" }}>
                {item.icon}
              </span>
            ) : null}
            {item.label}
          </button>
        );
      })}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Progress                                                            */
/* ------------------------------------------------------------------ */

export interface ProgressProps {
  label: string;
  value?: number;
  max?: number;
  valueText?: string;
  size?: "sm" | "md";
  className?: string;
  style?: CSSProperties;
}

export function Progress({
  label,
  value,
  max = 100,
  valueText,
  size = "md",
  className,
  style,
}: ProgressProps) {
  const safeMax = max > 0 ? max : 100;
  const clamped = value === undefined ? undefined : Math.min(Math.max(value, 0), safeMax);
  const percent = clamped === undefined ? 0 : (clamped / safeMax) * 100;
  const height = size === "sm" ? "4px" : "8px";

  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={safeMax}
      aria-valuenow={clamped}
      aria-valuetext={valueText}
      className={className}
      style={{
        width: "100%",
        height,
        overflow: "hidden",
        borderRadius: token("radius-pill", "999px"),
        background: token("color-surface-2", "#f4f4f2"),
        ...style,
      }}
    >
      <div
        aria-hidden="true"
        style={{
          width: `${percent}%`,
          height: "100%",
          borderRadius: "inherit",
          background: token("color-accent", "#0b6b5d"),
          transition: `width ${token("duration-base", "160ms")} ${token("ease-standard", "ease")}`,
        }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Avatar                                                              */
/* ------------------------------------------------------------------ */

export interface AvatarProps {
  name: string;
  src?: string;
  size?: "sm" | "md" | "lg" | number;
  decorative?: boolean;
  className?: string;
  style?: CSSProperties;
}

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return "?";
  const letters = parts.slice(0, 2).map((part) => part.charAt(0));
  return letters.join("").toUpperCase();
}

export function Avatar({
  name,
  src,
  size = "md",
  decorative = false,
  className,
  style,
}: AvatarProps) {
  const dimension =
    typeof size === "number"
      ? `${size}px`
      : size === "sm"
        ? "28px"
        : size === "lg"
          ? "48px"
          : "36px";

  return (
    <span
      role={decorative ? undefined : "img"}
      aria-label={decorative ? undefined : name}
      aria-hidden={decorative || undefined}
      className={className}
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flex: "0 0 auto",
        width: dimension,
        height: dimension,
        overflow: "hidden",
        borderRadius: token("radius-pill", "999px"),
        background: token("color-accent-soft", "#e0f0ee"),
        color: token("color-accent", "#0b6b5d"),
        fontFamily: fontMeta,
        fontSize: `calc(${dimension} * 0.34)`,
        fontWeight: weight("weight-semibold", "600"),
        lineHeight: 1,
        userSelect: "none",
        ...style,
      }}
    >
      {src ? (
        <img
          src={src}
          alt=""
          width="100%"
          height="100%"
          style={{ width: "100%", height: "100%", objectFit: "cover" }}
        />
      ) : (
        initials(name)
      )}
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* Breadcrumb                                                          */
/* ------------------------------------------------------------------ */

export interface BreadcrumbItem {
  label: ReactNode;
  href?: string;
}

export type BreadcrumbLinkRenderer = (props: {
  href: string;
  children: ReactNode;
  className?: string;
  style: CSSProperties;
  "aria-current"?: "page";
}) => ReactNode;

export interface BreadcrumbProps {
  items: ReadonlyArray<BreadcrumbItem>;
  label?: string;
  renderLink?: BreadcrumbLinkRenderer;
  className?: string;
  style?: CSSProperties;
}

export function Breadcrumb({
  items,
  label = "Breadcrumb",
  renderLink,
  className,
  style,
}: BreadcrumbProps) {
  const linkStyle: CSSProperties = {
    color: token("color-accent", "#0b6b5d"),
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  };

  return (
    <nav aria-label={label} className={className} style={style}>
      <ol
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          gap: token("space-1", "4px"),
          margin: 0,
          padding: 0,
          listStyle: "none",
          fontFamily: fontBody,
          fontSize: token("text-sm", "0.875rem"),
        }}
      >
        {items.map((item, index) => {
          const last = index === items.length - 1;
          const current = last ? "page" : undefined;

          return (
            <li
              key={`${item.href ?? "crumb"}-${index}`}
              style={{ display: "inline-flex", alignItems: "center", gap: token("space-1", "4px") }}
            >
              {index > 0 ? (
                <span aria-hidden="true" style={{ color: token("color-muted", "#5f5f5c") }}>
                  /
                </span>
              ) : null}

              {last || !item.href ? (
                <span
                  aria-current={current}
                  style={{ color: last ? token("color-fg", "#171612") : token("color-muted", "#5f5f5c") }}
                >
                  {item.label}
                </span>
              ) : renderLink ? (
                renderLink({ href: item.href, children: item.label, style: linkStyle })
              ) : (
                <a href={item.href} style={linkStyle}>
                  {item.label}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/* ------------------------------------------------------------------ */
/* Empty state                                                         */
/* ------------------------------------------------------------------ */

export interface EmptyStateProps {
  title: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  icon?: ReactNode;
  className?: string;
  style?: CSSProperties;
}

export function EmptyState({
  title,
  description,
  action,
  icon,
  className,
  style,
}: EmptyStateProps) {
  return (
    <section
      className={className}
      style={{
        display: "grid",
        justifyItems: "start",
        gap: token("space-2", "8px"),
        padding: token("space-5", "24px"),
        border: `${token("rule-width", "1px")} dashed ${token("color-border", "#d9d2c3")}`,
        borderRadius: token("radius-md", "10px"),
        background: token("color-surface", "#fbf9f3"),
        color: token("color-fg", "#171612"),
        ...style,
      }}
    >
      {icon ? (
        <span aria-hidden="true" style={{ display: "inline-flex", color: token("color-muted", "#5f5f5c") }}>
          {icon}
        </span>
      ) : null}
      <h2
        style={{
          margin: 0,
          fontFamily: fontDisplay,
          fontWeight: weight("weight-display", "600"),
          letterSpacing: token("tracking-display", "-0.02em"),
          fontSize: token("text-lg", "1.125rem"),
          lineHeight: token("leading-tight", "1.2"),
        }}
      >
        {title}
      </h2>
      {description ? (
        <p
          style={{
            margin: 0,
            maxWidth: token("measure", "68ch"),
            color: token("color-muted", "#5f5f5c"),
            fontFamily: fontBody,
            fontSize: token("text-sm", "0.875rem"),
            lineHeight: token("leading-normal", "1.55"),
          }}
        >
          {description}
        </p>
      ) : null}
      {action ? <div style={{ marginTop: token("space-1", "4px") }}>{action}</div> : null}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Skeleton                                                            */
/* ------------------------------------------------------------------ */

export interface SkeletonProps {
  width?: number | string;
  height?: number | string;
  radius?: string;
  lines?: number;
  className?: string;
  style?: CSSProperties;
}

export function Skeleton({
  width = "100%",
  height = "1rem",
  radius,
  lines = 1,
  className,
  style,
}: SkeletonProps) {
  const count = Math.max(1, Math.floor(lines));

  return (
    <div
      aria-hidden="true"
      role="presentation"
      className={className}
      style={{ display: "grid", gap: token("space-2", "8px"), width, ...style }}
    >
      {Array.from({ length: count }, (_, index) => (
        <span
          key={index}
          data-bp-skeleton=""
          style={{
            display: "block",
            width: index === count - 1 && count > 1 ? "72%" : "100%",
            height,
            borderRadius: radius ?? token("radius-sm", "6px"),
            background: token("color-surface-2", "#f4f4f2"),
          }}
        />
      ))}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* InlineError and StatusMessage                                       */
/* ------------------------------------------------------------------ */

export interface InlineErrorProps extends HTMLAttributes<HTMLParagraphElement> {
  children: ReactNode;
}

export function InlineError({ children, style, role, ...props }: InlineErrorProps) {
  return (
    <p
      {...props}
      role={role ?? "alert"}
      style={{
        margin: 0,
        color: token("color-error", "#a33a32"),
        fontFamily: fontBody,
        fontSize: token("text-sm", "0.875rem"),
        lineHeight: token("leading-normal", "1.55"),
        ...style,
      }}
    >
      {children}
    </p>
  );
}

export type StatusTone = "info" | "success" | "warning" | "error";

export interface StatusMessageProps extends Omit<HTMLAttributes<HTMLDivElement>, "title"> {
  tone?: StatusTone;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  live?: "polite" | "assertive" | "off";
}

function statusAppearance(tone: StatusTone): CSSProperties {
  switch (tone) {
    case "success":
      return {
        background: token("color-success-soft", "#e2f1e7"),
        color: token("color-success", "#2f6b4f"),
        borderColor: token("color-success", "#2f6b4f"),
      };
    case "warning":
      return {
        background: token("color-warning-soft", "#f8ecd4"),
        color: token("color-warning", "#8a5c14"),
        borderColor: token("color-warning", "#8a5c14"),
      };
    case "error":
      return {
        background: token("color-error-soft", "#f8e3e0"),
        color: token("color-error", "#a33a32"),
        borderColor: token("color-error", "#a33a32"),
      };
    case "info":
    default:
      return {
        background: token("color-accent-soft", "#e0f0ee"),
        color: token("color-accent", "#0b6b5d"),
        borderColor: token("color-accent", "#0b6b5d"),
      };
  }
}

export function StatusMessage({
  tone = "info",
  title,
  children,
  action,
  live,
  style,
  ...props
}: StatusMessageProps) {
  const assertive = tone === "error";

  return (
    <div
      {...props}
      role={assertive ? "alert" : "status"}
      aria-live={live ?? (assertive ? "assertive" : "polite")}
      aria-atomic="true"
      style={{
        display: "grid",
        gap: token("space-1", "4px"),
        padding: token("space-3", "12px"),
        borderStyle: "solid",
        borderWidth: token("border-width", "1px"),
        borderRadius: token("radius-sm", "6px"),
        fontFamily: fontBody,
        fontSize: token("text-sm", "0.875rem"),
        lineHeight: token("leading-normal", "1.55"),
        ...statusAppearance(tone),
        ...style,
      }}
    >
      {title ? <strong style={{ fontWeight: weight("weight-semibold", "600") }}>{title}</strong> : null}
      {children}
      {action ? <div style={{ marginTop: token("space-1", "4px") }}>{action}</div> : null}
    </div>
  );
}

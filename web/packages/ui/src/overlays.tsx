"use client";

import {
  cloneElement,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";

import { useBodyScrollLock, useFocusTrap } from "./behavior";
import motion from "./motion.module.css";
import { IconButton } from "./primitives";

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

function isClickHandler(
  value: unknown,
): value is (event: MouseEvent<HTMLElement>) => void {
  return typeof value === "function";
}

const Z_POPOVER = 1030;
const Z_MENU = 1040;
const Z_OVERLAY = 1050;
const Z_TOAST = 1100;

const subscribeToPortalHost = () => () => {};
const getPortalHost = () =>
  typeof document === "undefined" ? null : document.body;
const getServerPortalHost = () => null;

function usePortalHost(open: boolean): HTMLElement | null {
  const host = useSyncExternalStore(
    subscribeToPortalHost,
    getPortalHost,
    getServerPortalHost,
  );
  return open ? host : null;
}

/* ------------------------------------------------------------------ */
/* Dialog and Sheet                                                    */
/* ------------------------------------------------------------------ */

export interface DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  variant?: "dialog" | "sheet";
  side?: "right" | "bottom";
  size?: "sm" | "md" | "lg";
  closeLabel?: string;
  dismissible?: boolean;
  initialFocusRef?: RefObject<HTMLElement | null>;
  className?: string;
  style?: CSSProperties;
}

const dialogWidths: Record<"sm" | "md" | "lg", string> = {
  sm: "min(100%, 380px)",
  md: "min(100%, 560px)",
  lg: "min(100%, 760px)",
};

export function Dialog({
  open,
  onClose,
  title,
  description,
  children,
  footer,
  variant = "dialog",
  side = "right",
  size = "md",
  closeLabel = "Close",
  dismissible = true,
  initialFocusRef,
  className,
  style,
}: DialogProps) {
  const host = usePortalHost(open);
  const titleId = useId();
  const descriptionId = useId();
  const panelRef = useRef<HTMLDivElement>(null);

  useBodyScrollLock(open && host !== null);
  useFocusTrap(open && host !== null, panelRef, {
    onEscape: dismissible ? onClose : undefined,
    initialFocusRef,
  });

  if (!open || !host) return null;

  const isSheet = variant === "sheet";
  const alignBottom = isSheet && side === "bottom";
  const isRightSheet = isSheet && !alignBottom;

  const backdrop: CSSProperties = {
    position: "fixed",
    inset: 0,
    zIndex: Z_OVERLAY,
    display: "flex",
    alignItems: alignBottom ? "flex-end" : "center",
    justifyContent: isSheet && !alignBottom ? "flex-end" : "center",
    padding: isSheet ? 0 : token("space-4", "16px"),
    background: token("color-overlay", "rgb(0 0 0 / 0.44)"),
  };

  const panel: CSSProperties = {
    display: "flex",
    flexDirection: "column",
    boxSizing: "border-box",
    overflow: "hidden",
    background: token("color-surface", "#ffffff"),
    color: token("color-fg", "#101010"),
    border: `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
    boxShadow: token("shadow-overlay", "0 24px 64px rgb(0 0 0 / 0.28)"),
    ...(isSheet
      ? {
          width: alignBottom ? "100%" : "min(100%, 440px)",
          height: alignBottom ? undefined : "100dvh",
          maxHeight: alignBottom ? "85dvh" : "100dvh",
          borderRadius: alignBottom
            ? `${token("radius-lg", "14px")} ${token("radius-lg", "14px")} 0 0`
            : 0,
          borderTop: alignBottom
            ? `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`
            : undefined,
          borderLeft: !alignBottom
            ? `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`
            : undefined,
        }
      : {
          width: dialogWidths[size],
          maxHeight: `calc(100dvh - ${token("space-6", "32px")})`,
          borderRadius: token("radius-md", "10px"),
        }),
    ...style,
  };

  return createPortal(
    <div
      className={motion.fade}
      data-bp-motion="fade"
      style={backdrop}
      onMouseDown={(event: MouseEvent<HTMLDivElement>) => {
        if (dismissible && event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={description ? descriptionId : undefined}
        className={[
          isSheet
            ? alignBottom
              ? motion.sheetBottom
              : motion.sheetRight
            : motion.dialogPanel,
          className,
        ]
          .filter(Boolean)
          .join(" ")}
        data-bp-motion={
          isSheet ? (alignBottom ? "sheet-bottom" : "sheet-right") : "dialog"
        }
        style={panel}
      >
        <header
          style={{
            display: "flex",
            alignItems: "flex-start",
            gap: token("space-3", "12px"),
            padding: token("space-4", "16px"),
            ...(isRightSheet
              ? {
                  paddingTop: `calc(${token("space-4", "16px")} + env(safe-area-inset-top, 0px))`,
                  paddingRight: `calc(${token("space-4", "16px")} + env(safe-area-inset-right, 0px))`,
                }
              : null),
            borderBottom: `${token("rule-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
          }}
        >
          <div style={{ display: "grid", gap: token("space-1", "4px"), flex: "1 1 auto" }}>
            <h2
              id={titleId}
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
                id={descriptionId}
                style={{
                  margin: 0,
                  color: token("color-muted", "#5f5f5c"),
                  fontFamily: fontBody,
                  fontSize: token("text-sm", "0.875rem"),
                  lineHeight: token("leading-normal", "1.55"),
                }}
              >
                {description}
              </p>
            ) : null}
          </div>
          {dismissible ? (
            <IconButton label={closeLabel} icon="×" onClick={onClose} />
          ) : null}
        </header>

        <div
          style={{
            flex: "1 1 auto",
            overflowY: "auto",
            padding: token("space-4", "16px"),
            paddingBottom: alignBottom
              ? `calc(${token("space-4", "16px")} + env(safe-area-inset-bottom, 0px))`
              : token("space-4", "16px"),
            ...(isRightSheet
              ? {
                  paddingRight: `calc(${token("space-4", "16px")} + env(safe-area-inset-right, 0px))`,
                  paddingBottom: `calc(${token("space-4", "16px")} + env(safe-area-inset-bottom, 0px))`,
                }
              : null),
          }}
        >
          {children}
        </div>

        {footer ? (
          <footer
            style={{
              display: "flex",
              flexWrap: "wrap",
              justifyContent: "flex-end",
              gap: token("space-2", "8px"),
              padding: token("space-3", "12px") + " " + token("space-4", "16px"),
              borderTop: `${token("rule-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
            }}
          >
            {footer}
          </footer>
        ) : null}
      </div>
    </div>,
    host,
  );
}

export type SheetProps = Omit<DialogProps, "variant">;

export function Sheet(props: SheetProps) {
  return <Dialog {...props} variant="sheet" />;
}

/* ------------------------------------------------------------------ */
/* Menu                                                                */
/* ------------------------------------------------------------------ */

export interface MenuItem {
  id: string;
  label: ReactNode;
  onSelect?: () => void;
  href?: string;
  disabled?: boolean;
  destructive?: boolean;
  separatorBefore?: boolean;
}

export interface MenuProps {
  label: ReactNode;
  ariaLabel?: string;
  items: ReadonlyArray<MenuItem>;
  align?: "start" | "end";
  disabled?: boolean;
  className?: string;
  style?: CSSProperties;
}

export function Menu({
  label,
  ariaLabel,
  items,
  align = "start",
  disabled = false,
  className,
  style,
}: MenuProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerId = useId();
  const menuId = useId();

  const close = useCallback((restoreFocus = true) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus({ preventScroll: true }));
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const first = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([aria-disabled="true"])');
    first?.focus({ preventScroll: true });

    const handlePointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [open]);

  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const entries = Array.from(
      event.currentTarget.querySelectorAll<HTMLElement>(
        '[role="menuitem"]:not([aria-disabled="true"])',
      ),
    );

    if (event.key === "Escape") {
      event.preventDefault();
      close();
      return;
    }
    if (event.key === "Tab") {
      close(false);
      return;
    }
    if (entries.length === 0) return;

    const focused = document.activeElement;
    const index = focused instanceof HTMLElement ? entries.indexOf(focused) : -1;
    let nextIndex: number | null = null;

    if (event.key === "ArrowDown") nextIndex = index < 0 ? 0 : (index + 1) % entries.length;
    else if (event.key === "ArrowUp")
      nextIndex = index < 0 ? entries.length - 1 : (index - 1 + entries.length) % entries.length;
    else if (event.key === "Home") nextIndex = 0;
    else if (event.key === "End") nextIndex = entries.length - 1;

    if (nextIndex !== null) {
      event.preventDefault();
      entries[nextIndex]?.focus();
    }
  };

  const select = (item: MenuItem) => {
    if (item.disabled) return;
    item.onSelect?.();
    close();
  };

  return (
    <div
      ref={containerRef}
      className={className}
      style={{ position: "relative", display: "inline-block", ...style }}
    >
      <button
        ref={triggerRef}
        id={triggerId}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        data-bp-focusable=""
        className={motion.trigger}
        onClick={() => setOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
          } else if (open && event.key === "Escape") {
            event.preventDefault();
            close();
          } else if (open && event.key === "Tab") {
            close(false);
          }
        }}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: token("space-2", "8px"),
          minHeight: token("tap-min", "44px"),
          padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
          border: `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
          borderRadius: token("radius-sm", "6px"),
          background: token("color-surface", "#ffffff"),
          color: token("color-fg", "#101010"),
          fontFamily: fontBody,
          fontSize: token("text-sm", "0.875rem"),
          fontWeight: weight("weight-medium", "550"),
          cursor: disabled ? "not-allowed" : "pointer",
          opacity: disabled ? 0.55 : 1,
        }}
      >
        {label}
      </button>

      {open ? (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-labelledby={triggerId}
          className={[
            motion.menuPanel,
            align === "end" ? motion.menuEnd : motion.menuStart,
          ].join(" ")}
          data-bp-motion="menu"
          onKeyDown={handleMenuKeyDown}
          style={{
            position: "absolute",
            top: `calc(100% + ${token("space-1", "4px")})`,
            ...(align === "end" ? { right: 0 } : { left: 0 }),
            zIndex: Z_MENU,
            minWidth: "100%",
            maxWidth: "min(92vw, 320px)",
            padding: token("space-1", "4px"),
            border: `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
            borderRadius: token("radius-sm", "6px"),
            background: token("color-surface", "#ffffff"),
            boxShadow: token("shadow-overlay", "0 24px 64px rgb(0 0 0 / 0.28)"),
          }}
        >
          {items.map((item) => (
            <div key={item.id} role="none">
              {item.separatorBefore ? (
                <div
                  role="separator"
                  style={{
                    height: token("rule-width", "1px"),
                    margin: token("space-1", "4px") + " 0",
                    background: token("color-border", "#dcdcd8"),
                  }}
                />
              ) : null}

              {item.href ? (
                <a
                  role="menuitem"
                  href={item.disabled ? undefined : item.href}
                  aria-disabled={item.disabled || undefined}
                  data-bp-focusable=""
                  className={motion.menuItem}
                  onClick={(event) => {
                    if (item.disabled) {
                      event.preventDefault();
                      return;
                    }
                    item.onSelect?.();
                    close();
                  }}
                  style={menuItemStyle(item)}
                >
                  {item.label}
                </a>
              ) : (
                <button
                  type="button"
                  role="menuitem"
                  aria-disabled={item.disabled || undefined}
                  disabled={item.disabled}
                  data-bp-focusable=""
                  className={motion.menuItem}
                  onClick={() => select(item)}
                  style={menuItemStyle(item)}
                >
                  {item.label}
                </button>
              )}
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function menuItemStyle(item: MenuItem): CSSProperties {
  return {
    display: "flex",
    alignItems: "center",
    width: "100%",
    minHeight: token("tap-min", "44px"),
    boxSizing: "border-box",
    padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
    border: 0,
    borderRadius: token("radius-xs", "4px"),
    background: "transparent",
    color: item.destructive ? token("color-error", "#a33a32") : token("color-fg", "#101010"),
    fontFamily: fontBody,
    fontSize: token("text-sm", "0.875rem"),
    lineHeight: token("leading-normal", "1.55"),
    textAlign: "left",
    textDecoration: "none",
    cursor: item.disabled ? "not-allowed" : "pointer",
    opacity: item.disabled ? 0.55 : 1,
  };
}

/* ------------------------------------------------------------------ */
/* Popover                                                             */
/* ------------------------------------------------------------------ */

export type PopoverTrigger = ReactElement;

export interface PopoverProps {
  trigger: PopoverTrigger;
  children: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  align?: "start" | "end";
  label?: string;
  className?: string;
  style?: CSSProperties;
}

export function Popover({
  trigger,
  children,
  open,
  onOpenChange,
  align = "start",
  label,
  className,
  style,
}: PopoverProps) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const controlled = open !== undefined;
  const expanded = controlled ? open : uncontrolledOpen;
  const containerRef = useRef<HTMLDivElement>(null);
  const triggerId = useId();
  const panelId = useId();

  const setExpanded = useCallback(
    (next: boolean) => {
      if (!controlled) setUncontrolledOpen(next);
      onOpenChange?.(next);
    },
    [controlled, onOpenChange],
  );

  useEffect(() => {
    if (!expanded) return;
    const handlePointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) setExpanded(false);
    };
    document.addEventListener("pointerdown", handlePointerDown);
    return () => document.removeEventListener("pointerdown", handlePointerDown);
  }, [expanded, setExpanded]);

  const triggerOverrides = {
    id: triggerId,
    "aria-haspopup": "dialog",
    "aria-expanded": expanded,
    "aria-controls": expanded ? panelId : undefined,
    onClick: (event: MouseEvent<HTMLElement>) => {
      const originalProps: unknown = trigger.props;
      if (typeof originalProps === "object" && originalProps !== null && "onClick" in originalProps) {
        const originalClick = originalProps.onClick;
        if (isClickHandler(originalClick)) originalClick(event);
      }
      if (!event.defaultPrevented) setExpanded(!expanded);
    },
  };
  const triggerNode = cloneElement(trigger, triggerOverrides);

  return (
    <div
      ref={containerRef}
      className={className}
      style={{ position: "relative", display: "inline-block", ...style }}
      onKeyDown={(event) => {
        if (!expanded) return;
        if (event.key === "Escape") {
          event.preventDefault();
          setExpanded(false);
          document.getElementById(triggerId)?.focus({ preventScroll: true });
        }
      }}
    >
      {triggerNode}

      {expanded ? (
        <div
          id={panelId}
          role="dialog"
          aria-labelledby={label ? undefined : triggerId}
          aria-label={label}
          style={{
            position: "absolute",
            top: `calc(100% + ${token("space-1", "4px")})`,
            ...(align === "end" ? { right: 0 } : { left: 0 }),
            zIndex: Z_POPOVER,
            minWidth: "min(92vw, 240px)",
            maxWidth: "min(92vw, 360px)",
            padding: token("space-3", "12px"),
            border: `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
            borderRadius: token("radius-md", "10px"),
            background: token("color-surface", "#ffffff"),
            color: token("color-fg", "#101010"),
            boxShadow: token("shadow-overlay", "0 24px 64px rgb(0 0 0 / 0.28)"),
          }}
        >
          {children}
        </div>
      ) : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Toast                                                               */
/* ------------------------------------------------------------------ */

export type ToastTone = "info" | "success" | "warning" | "error";

export interface ToastAction {
  label: string;
  onPress: () => void;
}

export interface ToastOptions {
  title: ReactNode;
  description?: ReactNode;
  tone?: ToastTone;
  duration?: number;
  dedupeKey?: string;
  action?: ToastAction;
}

export interface ToastContextValue {
  toast: (options: ToastOptions) => string;
  dismiss: (id: string) => void;
}

interface ToastRecord extends ToastOptions {
  id: string;
  tone: ToastTone;
  duration: number;
  dedupeKey?: string;
  createdAt: number;
}

const ToastContext = createContext<ToastContextValue | null>(null);
let toastSequence = 0;

export function useToast(): ToastContextValue {
  const value = useContext(ToastContext);
  if (!value) {
    throw new Error("useToast must be used inside a ToastProvider.");
  }
  return value;
}

export interface ToastProviderProps {
  children: ReactNode;
  max?: number;
  defaultDuration?: number;
}

export function ToastProvider({ children, max = 4, defaultDuration = 6000 }: ToastProviderProps) {
  const [toasts, setToasts] = useState<ToastRecord[]>([]);

  const dismiss = useCallback((id: string) => {
    setToasts((current) => current.filter((item) => item.id !== id));
  }, []);

  const toast = useCallback(
    (options: ToastOptions): string => {
      const id = `bp-toast-${++toastSequence}`;
      const record: ToastRecord = {
        ...options,
        id,
        tone: options.tone ?? "info",
        duration: options.duration ?? defaultDuration,
        createdAt: Date.now(),
      };

      setToasts((current) => {
        const dedupeKey =
          options.dedupeKey ??
          (typeof options.title === "string" ? options.title : undefined);
        if (dedupeKey) {
          const existing = current.find((item) => item.dedupeKey === dedupeKey);
          if (existing) {
            return current.map((item) =>
              item.id === existing.id ? { ...record, dedupeKey } : item,
            );
          }
        }
        return [...current, { ...record, dedupeKey }].slice(-Math.max(1, max));
      });

      return id;
    },
    [defaultDuration, max],
  );

  const value = useMemo<ToastContextValue>(() => ({ toast, dismiss }), [toast, dismiss]);

  const polite = toasts.filter((item) => item.tone !== "error");
  const assertive = toasts.filter((item) => item.tone === "error");

  return (
    <ToastContext.Provider value={value}>
      {children}
      <ToastRegion
        label="Notifications"
        live="polite"
        toasts={polite}
        onDismiss={dismiss}
      />
      <ToastRegion
        label="Errors"
        live="assertive"
        toasts={assertive}
        onDismiss={dismiss}
      />
    </ToastContext.Provider>
  );
}

function ToastRegion({
  label,
  live,
  toasts,
  onDismiss,
}: {
  label: string;
  live: "polite" | "assertive";
  toasts: ReadonlyArray<ToastRecord>;
  onDismiss: (id: string) => void;
}) {
  return (
    <div
      role="region"
      aria-label={label}
      aria-live={live}
      aria-relevant="additions"
      style={{
        position: "fixed",
        right: token("space-4", "16px"),
        bottom: token("space-4", "16px"),
        zIndex: Z_TOAST,
        display: "grid",
        gap: token("space-2", "8px"),
        width: "min(92vw, 380px)",
        pointerEvents: "none",
      }}
    >
      {toasts.map((item) => (
        <ToastItem key={item.id} toast={item} onDismiss={onDismiss} />
      ))}
    </div>
  );
}

function toastAppearance(tone: ToastTone): CSSProperties {
  switch (tone) {
    case "success":
      return {
        borderColor: token("color-success", "#2f6b4f"),
        background: token("color-success-soft", "#e2f1e7"),
        color: token("color-success", "#2f6b4f"),
      };
    case "warning":
      return {
        borderColor: token("color-warning", "#8a5c14"),
        background: token("color-warning-soft", "#f8ecd4"),
        color: token("color-warning", "#8a5c14"),
      };
    case "error":
      return {
        borderColor: token("color-error", "#a33a32"),
        background: token("color-error-soft", "#f8e3e0"),
        color: token("color-error", "#a33a32"),
      };
    case "info":
    default:
      return {
        borderColor: token("color-accent", "#0f635e"),
        background: token("color-accent-soft", "#e0f0ee"),
        color: token("color-accent", "#0f635e"),
      };
  }
}

function ToastItem({
  toast,
  onDismiss,
}: {
  toast: ToastRecord;
  onDismiss: (id: string) => void;
}) {
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    if (paused || toast.duration <= 0) return;
    const timer = window.setTimeout(() => onDismiss(toast.id), toast.duration);
    return () => window.clearTimeout(timer);
  }, [paused, toast.createdAt, toast.duration, toast.id, onDismiss]);

  return (
    <div
      className={motion.toastItem}
      data-bp-motion="toast"
      style={{
        pointerEvents: "auto",
        display: "flex",
        alignItems: "flex-start",
        gap: token("space-2", "8px"),
        padding: token("space-3", "12px"),
        borderStyle: "solid",
        borderWidth: token("border-width", "1px"),
        borderRadius: token("radius-sm", "6px"),
        boxShadow: token("shadow-overlay", "0 24px 64px rgb(0 0 0 / 0.28)"),
        fontFamily: fontBody,
        fontSize: token("text-sm", "0.875rem"),
        lineHeight: token("leading-normal", "1.55"),
        ...toastAppearance(toast.tone),
      }}
      onMouseEnter={() => setPaused(true)}
      onMouseLeave={() => setPaused(false)}
      onFocusCapture={() => setPaused(true)}
      onBlurCapture={() => setPaused(false)}
    >
      <div style={{ flex: "1 1 auto", display: "grid", gap: token("space-1", "4px") }}>
        <strong style={{ fontWeight: weight("weight-semibold", "600") }}>{toast.title}</strong>
        {toast.description ? <span>{toast.description}</span> : null}
        {toast.action ? (
          <button
            type="button"
            data-bp-focusable=""
            onClick={() => {
              toast.action?.onPress();
              onDismiss(toast.id);
            }}
            style={{
              justifySelf: "start",
              minHeight: token("tap-min", "44px"),
              marginTop: token("space-1", "4px"),
              padding: 0,
              border: 0,
              background: "transparent",
              color: "inherit",
              fontFamily: fontBody,
              fontSize: token("text-sm", "0.875rem"),
              fontWeight: weight("weight-semibold", "600"),
              textDecoration: "underline",
              cursor: "pointer",
            }}
          >
            {toast.action.label}
          </button>
        ) : null}
      </div>
      <IconButton
        label="Dismiss notification"
        icon="×"
        onClick={() => onDismiss(toast.id)}
        style={{ color: "inherit" }}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* CommandMenu                                                         */
/* ------------------------------------------------------------------ */

export interface CommandItem {
  id: string;
  label: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  shortcut?: string;
  disabled?: boolean;
  onSelect: () => void;
}

export interface CommandGroup {
  id: string;
  label: ReactNode;
  items: ReadonlyArray<CommandItem>;
}

export interface CommandMenuProps {
  open: boolean;
  onClose: () => void;
  label?: string;
  query: string;
  onQueryChange: (query: string) => void;
  groups: ReadonlyArray<CommandGroup>;
  loading?: boolean;
  error?: ReactNode;
  emptyMessage?: ReactNode;
  placeholder?: string;
  footer?: ReactNode;
}

interface FlatCommand {
  group: CommandGroup;
  item: CommandItem;
}

export function CommandMenu({
  open,
  onClose,
  label = "Command menu",
  query,
  onQueryChange,
  groups,
  loading = false,
  error,
  emptyMessage = "No matches",
  placeholder = "Search items, collections, patterns, actions",
  footer,
}: CommandMenuProps) {
  const host = usePortalHost(open);
  const inputRef = useRef<HTMLInputElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const [activeIndex, setActiveIndex] = useState(0);
  const [navigation, setNavigation] = useState({ open, query });

  const flat = useMemo<FlatCommand[]>(
    () =>
      groups.flatMap((group) =>
        group.items
          .filter((item) => !item.disabled)
          .map((item) => ({ group, item })),
      ),
    [groups],
  );

  const indexByItem = useMemo(() => {
    const map = new Map<CommandItem, number>();
    flat.forEach((entry, index) => map.set(entry.item, index));
    return map;
  }, [flat]);

  useFocusTrap(open && host !== null, panelRef, {
    onEscape: onClose,
    initialFocusRef: inputRef,
  });

  // Reset the highlighted option when the menu reopens or the query changes,
  // and clamp it when the option list shrinks, both during render.
  if (navigation.open !== open || navigation.query !== query) {
    setNavigation({ open, query });
    if (open) setActiveIndex(0);
  }

  const highlightedIndex =
    flat.length === 0 ? 0 : Math.min(activeIndex, flat.length - 1);

  const activeEntry = flat[highlightedIndex];
  const activeId =
    !loading && activeEntry
      ? `${listId}-option-${activeEntry.group.id}-${activeEntry.item.id}`
      : undefined;

  useEffect(() => {
    if (!activeId) return;
    document.getElementById(activeId)?.scrollIntoView({ block: "nearest" });
  }, [activeId]);

  if (!open || !host) return null;

  const total = flat.length;
  const showListbox = !loading && total > 0;

  const select = (item: CommandItem) => {
    item.onSelect();
    onClose();
  };

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (total > 0) setActiveIndex((highlightedIndex + 1) % total);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (total > 0) setActiveIndex((highlightedIndex - 1 + total) % total);
      return;
    }
    if (event.key === "Home") {
      event.preventDefault();
      setActiveIndex(0);
      return;
    }
    if (event.key === "End") {
      event.preventDefault();
      setActiveIndex(Math.max(0, total - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (activeEntry) select(activeEntry.item);
      return;
    }
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      onClose();
    }
  };

  return createPortal(
    <div
      className={motion.fade}
      data-bp-motion="fade"
      style={{
        position: "fixed",
        inset: 0,
        zIndex: Z_OVERLAY,
        display: "flex",
        alignItems: "flex-start",
        justifyContent: "center",
        padding: `10vh ${token("space-4", "16px")} ${token("space-4", "16px")}`,
        background: token("color-overlay", "rgb(0 0 0 / 0.44)"),
      }}
      onMouseDown={(event: MouseEvent<HTMLDivElement>) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        className={motion.commandPanel}
        data-bp-motion="command"
        style={{
          display: "flex",
          flexDirection: "column",
          width: "min(100%, 640px)",
          maxHeight: "min(80dvh, 640px)",
          overflow: "hidden",
          border: `${token("border-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
          borderRadius: token("radius-md", "10px"),
          background: token("color-surface", "#ffffff"),
          color: token("color-fg", "#101010"),
          boxShadow: token("shadow-overlay", "0 24px 64px rgb(0 0 0 / 0.28)"),
        }}
      >
        <div
          style={{
            padding: token("space-2", "8px"),
            borderBottom: `${token("rule-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
          }}
        >
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={showListbox}
            aria-controls={showListbox ? listId : undefined}
            aria-activedescendant={showListbox ? activeId : undefined}
            aria-autocomplete="list"
            aria-label={placeholder}
            autoComplete="off"
            spellCheck={false}
            placeholder={placeholder}
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={handleInputKeyDown}
            style={{
              width: "100%",
              minHeight: token("tap-min", "44px"),
              boxSizing: "border-box",
              padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
              border: 0,
              borderRadius: token("radius-sm", "6px"),
              background: token("color-surface-2", "#f4f4f2"),
              color: token("color-fg", "#101010"),
              fontFamily: fontBody,
              fontSize: token("text-md", "1rem"),
            }}
          />
        </div>

        <p
          data-bp-visually-hidden=""
          aria-live="polite"
          style={{ position: "absolute", left: "-9999px" }}
        >
          {loading ? "Searching" : `${total} ${total === 1 ? "result" : "results"}`}
        </p>

        <div
          id={listId}
          role={showListbox ? "listbox" : undefined}
          aria-label={showListbox ? label : undefined}
          aria-busy={loading || undefined}
          style={{ flex: "1 1 auto", overflowY: "auto", padding: token("space-2", "8px") }}
        >
          {loading ? (
            <p style={{ margin: 0, padding: token("space-3", "12px"), color: token("color-muted", "#5f5f5c") }}>
              Searching…
            </p>
          ) : error ? (
            <p
              role="alert"
              style={{
                margin: 0,
                padding: token("space-3", "12px"),
                color: token("color-error", "#a33a32"),
              }}
            >
              {error}
            </p>
          ) : total === 0 ? (
            <p style={{ margin: 0, padding: token("space-3", "12px"), color: token("color-muted", "#5f5f5c") }}>
              {emptyMessage}
            </p>
          ) : (
            groups.map((group) => {
              const groupLabelId = `${listId}-group-${group.id}`;
              if (group.items.length === 0) return null;

              return (
                <div key={group.id} role="group" aria-labelledby={groupLabelId}>
                  <div
                    id={groupLabelId}
                    style={{
                      padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
                      color: token("color-muted", "#5f5f5c"),
                      fontFamily: token("font-meta", "ui-monospace, monospace"),
                      fontSize: token("text-xs", "0.75rem"),
                    }}
                  >
                    {group.label}
                  </div>

                  {group.items.map((item) => {
                    const index = indexByItem.get(item);
                    const optionId = `${listId}-option-${group.id}-${item.id}`;
                    const active =
                      index !== undefined && index === highlightedIndex;

                    return (
                      <div
                        key={item.id}
                        id={optionId}
                        role="option"
                        aria-selected={active}
                        aria-disabled={item.disabled || undefined}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => {
                          if (index !== undefined) setActiveIndex(index);
                        }}
                        onClick={() => {
                          if (!item.disabled) select(item);
                        }}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: token("space-2", "8px"),
                          minHeight: token("tap-min", "44px"),
                          padding: `${token("space-2", "8px")} ${token("space-3", "12px")}`,
                          borderRadius: token("radius-sm", "6px"),
                          background: active
                            ? token("color-accent-soft", "#e0f0ee")
                            : "transparent",
                          color: item.disabled
                            ? token("color-muted", "#5f5f5c")
                            : token("color-fg", "#101010"),
                          cursor: item.disabled ? "not-allowed" : "pointer",
                          opacity: item.disabled ? 0.55 : 1,
                        }}
                      >
                        {item.icon ? (
                          <span aria-hidden="true" style={{ display: "inline-flex" }}>
                            {item.icon}
                          </span>
                        ) : null}
                        <span style={{ display: "grid", gap: "2px", flex: "1 1 auto" }}>
                          <span style={{ fontWeight: weight("weight-medium", "550") }}>
                            {item.label}
                          </span>
                          {item.description ? (
                            <span
                              style={{
                                color: token("color-muted", "#5f5f5c"),
                                fontSize: token("text-xs", "0.75rem"),
                              }}
                            >
                              {item.description}
                            </span>
                          ) : null}
                        </span>
                        {item.shortcut ? (
                          <kbd
                            style={{
                              fontFamily: token("font-meta", "ui-monospace, monospace"),
                              fontSize: token("text-xs", "0.75rem"),
                              color: token("color-muted", "#5f5f5c"),
                            }}
                          >
                            {item.shortcut}
                          </kbd>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>

        {footer ? (
          <div
            style={{
              padding: token("space-2", "8px") + " " + token("space-3", "12px"),
              borderTop: `${token("rule-width", "1px")} solid ${token("color-border", "#dcdcd8")}`,
              color: token("color-muted", "#5f5f5c"),
              fontSize: token("text-xs", "0.75rem"),
            }}
          >
            {footer}
          </div>
        ) : null}
      </div>
    </div>,
    host,
  );
}

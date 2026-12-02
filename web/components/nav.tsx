"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { workbenchVisible, type WorkbenchAccess } from "@/components/shell/types";
import styles from "./nav.module.css";

type Destination = {
  href: string;
  label: string;
  icon: "library" | "collections" | "today" | "workbench" | "you" | "admin" | "operations";
};

const PRIMARY: readonly Destination[] = [
  { href: "/", label: "Library", icon: "library" },
  { href: "/today", label: "Today", icon: "today" },
  { href: "/workbench", label: "Workbench", icon: "workbench" },
  { href: "/you", label: "You", icon: "you" },
];

const COLLECTIONS: Destination = {
  href: "/collections",
  label: "Collections",
  icon: "collections",
};

const OWNER: readonly Destination[] = [
  { href: "/admin", label: "Admin", icon: "admin" },
  { href: "/operations", label: "Operations", icon: "operations" },
];

function Icon({ name }: { name: Destination["icon"] }) {
  if (name === "today") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="8" />
        <path d="M12 8v4l3 2" />
      </svg>
    );
  }
  if (name === "workbench") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M4 6h16M4 12h10M4 18h7" />
      </svg>
    );
  }
  if (name === "you") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="12" cy="9" r="3.5" />
        <path d="M5 20c1.2-3.5 3.8-5 7-5s5.8 1.5 7 5" />
      </svg>
    );
  }
  if (name === "admin") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="M12 3 5 6v5c0 4.4 3 8.2 7 10 4-1.8 7-5.6 7-10V6l-7-3Z" />
        <path d="M9 12h6M12 9v6" />
      </svg>
    );
  }
  if (name === "operations") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <circle cx="12" cy="12" r="3" />
        <path d="M12 4v3M12 17v3M4 12h3M17 12h3M6.3 6.3l2.1 2.1M15.6 15.6l2.1 2.1M17.7 6.3l-2.1 2.1M8.4 15.6l-2.1 2.1" />
      </svg>
    );
  }
  if (name === "collections") {
    return (
      <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
        <path d="m12 4 8 4-8 4-8-4 8-4Z" />
        <path d="m4 12 8 4 8-4M4 16l8 4 8-4" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      <path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3V4Z" />
      <path d="M5 17a3 3 0 0 1 3-3h11" />
    </svg>
  );
}

function matches(
  pathname: string,
  href: string,
  libraryOwnsCollections = false,
): boolean {
  if (href === "/") {
    return (
      pathname === "/" ||
      pathname.startsWith("/b/") ||
      pathname === "/search" ||
      (libraryOwnsCollections && pathname.startsWith("/collections"))
    );
  }
  return pathname === href || pathname.startsWith(`${href}/`);
}

/**
 * The Workbench link is present only when the instance setting admits this
 * session. Owner routes are never rendered by `PrimaryNav`; they live in
 * `OwnerNav` so a member cannot reach them by tab order either. A read-only
 * public demo renders Library in the rail; the mobile bar adds Collections
 * because the rail is hidden there.
 */
function destinations(access: WorkbenchAccess, readOnly: boolean): Destination[] {
  if (readOnly) return PRIMARY.filter((destination) => destination.href === "/");
  return PRIMARY.filter(
    (destination) => destination.href !== "/workbench" || workbenchVisible(access),
  );
}

export function PrimaryNav({
  workbenchAccess,
  readOnly = false,
}: {
  workbenchAccess: WorkbenchAccess;
  readOnly?: boolean;
}) {
  const pathname = usePathname();
  return (
    <nav className={styles.primary} aria-label="Primary">
      {destinations(workbenchAccess, readOnly).map((destination) => (
        <Link
          key={destination.href}
          href={destination.href}
          className={styles.link}
          aria-current={matches(pathname, destination.href, true) ? "page" : undefined}
        >
          <span className={styles.icon}>
            <Icon name={destination.icon} />
          </span>
          <span>{destination.label}</span>
        </Link>
      ))}
    </nav>
  );
}

export function OwnerNav() {
  const pathname = usePathname();
  return (
    <nav className={styles.owner} aria-label="Owner">
      {OWNER.map((destination) => (
        <Link
          key={destination.href}
          href={destination.href}
          className={styles.ownerLink}
          aria-current={matches(pathname, destination.href) ? "page" : undefined}
        >
          <span className={styles.icon}>
            <Icon name={destination.icon} />
          </span>
          <span>{destination.label}</span>
        </Link>
      ))}
    </nav>
  );
}

export function MobileNav({
  workbenchAccess,
  readOnly = false,
}: {
  workbenchAccess: WorkbenchAccess;
  readOnly?: boolean;
}) {
  const pathname = usePathname();
  const items = readOnly
    ? [...destinations(workbenchAccess, readOnly), COLLECTIONS]
    : destinations(workbenchAccess, readOnly);
  return (
    <nav className={styles.bottom} aria-label="Primary">
      {items.map((destination) => (
        <Link
          key={destination.href}
          href={destination.href}
          className={styles.bottomItem}
          aria-current={matches(pathname, destination.href) ? "page" : undefined}
        >
          <span className={styles.icon}>
            <Icon name={destination.icon} />
          </span>
          <span className={styles.bottomLabel}>{destination.label}</span>
        </Link>
      ))}
    </nav>
  );
}

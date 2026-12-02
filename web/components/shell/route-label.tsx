"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "@/components/shell/shell.module.css";

function currentLabel(pathname: string): string {
  if (pathname === "/") return "Library";
  if (pathname.startsWith("/today")) return "Today";
  if (pathname.startsWith("/workbench")) return "Workbench";
  if (pathname.startsWith("/collections")) return "Collections";
  if (pathname.startsWith("/b/")) return "Reader";
  if (pathname.startsWith("/search")) return "Search";
  if (pathname.startsWith("/you")) return "You";
  if (pathname.startsWith("/admin")) return "Admin";
  if (pathname.startsWith("/operations")) return "Operations";
  if (pathname.startsWith("/ask")) return "Ask";
  return "Workspace";
}

export function RouteLabel() {
  const pathname = usePathname();
  return (
    <div className={styles.crumbs} role="navigation" aria-label="Breadcrumb">
      <Link href="/" className={styles.crumbRoot}>
        Brief
      </Link>
      <span className={styles.crumbSlash} aria-hidden="true">
        /
      </span>
      <span className={styles.crumbCurrent} aria-current="page">
        {currentLabel(pathname)}
      </span>
    </div>
  );
}

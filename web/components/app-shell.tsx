import Link from "next/link";
import type { Brand } from "@/lib/types";
import type { Collection } from "@/lib/collections";
import { collectionHref } from "@/components/collections/links";
import { MobileNav, OwnerNav, PrimaryNav } from "@/components/nav";
import { CommandPalette } from "@/components/search/command-palette";
import { RouteLabel } from "@/components/shell/route-label";
import type { WorkbenchAccess } from "@/components/shell/types";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import styles from "@/components/shell/shell.module.css";

type Props = {
  brand: Brand;
  email?: string;
  readOnly?: boolean;
  isOwner: boolean;
  workbenchAccess: WorkbenchAccess;
  collections: Collection[];
  children: React.ReactNode;
};

export function AppShell({
  brand,
  email,
  readOnly = false,
  isOwner,
  workbenchAccess,
  collections,
  children,
}: Props) {
  const mark = brand.mark.trim() || brand.name.trim().slice(0, 1) || "B";
  const address = email?.trim() ?? "";
  const initial = address.slice(0, 1).toUpperCase() || "?";
  const showAccount = !readOnly && address.length > 0;

  return (
    <>
      <a className={styles.skipLink} href="#main">
        Skip to content
      </a>
      <div className={styles.shell}>
        <aside className={styles.rail}>
          <Link href="/" className={styles.brand}>
            <span className={styles.brandMark} aria-hidden="true">
              {mark}
            </span>
            <span className={styles.brandName}>{brand.name}</span>
          </Link>

          <div className={styles.railScroll}>
            <p className={styles.railLabel}>Workspace</p>
            <PrimaryNav workbenchAccess={workbenchAccess} readOnly={readOnly} />

            <section className={styles.railSection} aria-labelledby="rail-collections">
              <div className={styles.railSectionHead}>
                <h2 id="rail-collections" className={styles.railSectionTitle}>
                  Collections
                </h2>
                <Link href="/collections" className={styles.railSectionLink}>
                  All
                </Link>
              </div>
              {collections.length > 0 ? (
                <ul className={styles.railList}>
                  {collections.map((collection) => (
                    <li key={collection.id}>
                      <Link
                        href={collectionHref(collection.id)}
                        className={styles.railCollection}
                      >
                        <span className={styles.railCollectionDot} aria-hidden="true" />
                        <span className={styles.railCollectionName}>{collection.name}</span>
                        <span className={styles.railCollectionCount}>
                          {collection.itemCount}
                        </span>
                      </Link>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.railEmpty}>
                  Pin a few files to build a collection.
                </p>
              )}
            </section>
          </div>

          {readOnly ? null : (
            <div className={styles.railFoot}>
              {isOwner ? <OwnerNav /> : null}
              {showAccount ? (
                <Link href="/you" className={styles.railAccount}>
                  <span className={styles.railAccountMark} aria-hidden="true">
                    {initial}
                  </span>
                  <span className={styles.railAccountText}>
                    <span className={styles.railAccountLabel}>Signed in</span>
                    <span className={styles.railAccountEmail}>{address}</span>
                  </span>
                </Link>
              ) : null}
            </div>
          )}
        </aside>

        <div className={styles.workspace}>
          {readOnly ? (
            <div className={styles.demoBanner} role="note">
              Public demo · synthetic data · read-only
            </div>
          ) : null}
          <header className={styles.bar}>
            <div className={styles.mobileBrand}>
              <Link href="/" className={styles.mobileBrandLink}>
                <span className={styles.brandMark} aria-hidden="true">
                  {mark}
                </span>
                <span className={styles.brandName}>{brand.name}</span>
              </Link>
            </div>
            <RouteLabel />
            <div className={styles.barActions}>
              <ThemeToggle
                persist={!readOnly}
                className={
                  readOnly
                    ? styles.themeToggle
                    : `${styles.themeToggle} ${styles.signedInTheme}`
                }
              />
              {readOnly ? (
                <Link href="/search" className={styles.searchAction}>
                  Search
                </Link>
              ) : (
                <CommandPalette isOwner={isOwner} workbenchAccess={workbenchAccess} />
              )}
              {showAccount ? (
                <Link
                  href="/you"
                  className={styles.account}
                  aria-label={`${initial} account for ${address}`}
                >
                  {initial}
                </Link>
              ) : null}
            </div>
          </header>
          <main id="main" className={styles.main} tabIndex={-1}>
            {children}
          </main>
        </div>
        <MobileNav workbenchAccess={workbenchAccess} readOnly={readOnly} />
      </div>
    </>
  );
}

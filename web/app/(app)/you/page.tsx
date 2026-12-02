import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge } from "@brief-portal/ui";
import { signOutAction } from "@/app/actions";
import { COLLECTIONS_HREF, collectionHref } from "@/components/collections/links";
import styles from "@/components/collections/collections.module.css";
import { OfflineCacheControl, SignOutForm } from "@/components/offline-cache";
import { PasskeyManager } from "@/components/passkeys";
import { PreferencesForm } from "@/components/preferences/preferences-form";
import "@/components/preferences/tokens.module.css";
import { MATERIALS, materialFor } from "@/lib/materials";
import { listCollections } from "@/lib/collections";
import { getPreferences } from "@/lib/preferences";
import { getSessionUser } from "@/lib/session";
import { readSettings } from "@/lib/settings";

export const metadata: Metadata = { title: "You" };
export const dynamic = "force-dynamic";

export default async function YouPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const [settings, preferences, collections] = await Promise.all([
    readSettings(),
    getPreferences(user.id),
    listCollections(user.id, { limit: 6 }),
  ]);
  const instanceMaterial = materialFor(settings.material);
  const visibleCollections = collections.slice(0, 4);

  return (
    <div className={`page ${styles.youPage}`}>
      <header className="page-head">
        <div className={styles.youHead}>
          <h1 className="page-title">You</h1>
          <p className="lede">Your identity, reading appearance, and personal collections.</p>
        </div>
      </header>

      <section className={styles.youSection} aria-labelledby="identity-title">
        <h2 id="identity-title" className="section-title">
          Identity
        </h2>
        <dl className={styles.youFacts}>
          <div className={styles.youFact}>
            <dt>Email</dt>
            <dd>{user.email}</dd>
          </div>
          <div className={styles.youFact}>
            <dt>Role</dt>
            <dd>{user.isOwner ? "Owner" : "Member"}</dd>
          </div>
          <div className={styles.youFact}>
            <dt>Instance</dt>
            <dd>{settings.brand.name}</dd>
          </div>
        </dl>
      </section>

      <section className={styles.youSection} aria-labelledby="appearance-title">
        <h2 id="appearance-title" className="section-title">
          Appearance and reading
        </h2>
        <p className="muted">
          Preferences are stored on your account, so they follow you across devices. The saved
          material and theme apply immediately after saving and on every later visit.
        </p>
        <PreferencesForm
          preferences={preferences}
          materials={MATERIALS}
          instanceMaterialName={instanceMaterial.name}
        />
      </section>

      <section className={styles.youSection} aria-labelledby="collections-title">
        <div className={styles.youSectionHead}>
          <h2 id="collections-title" className="section-title">
            Collections
          </h2>
          <Link className="btn btn--ghost" href={COLLECTIONS_HREF}>
            All collections
          </Link>
        </div>
        <p className="muted">
          Keep a saved filter and a hand-pinned order together. Private collections stay yours;
          “visible to members” collections are readable across the instance.
        </p>

        {visibleCollections.length > 0 ? (
          <ul className={styles.youCollectionList} aria-label="Recent collections">
            {visibleCollections.map((collection) => (
              <li key={collection.id}>
                <Link className={styles.youCollection} href={collectionHref(collection.id)}>
                  <span className={styles.youCollectionTitle}>{collection.name}</span>
                  <Badge tone={collection.visibility === "members" ? "success" : "neutral"}>
                    {collection.visibility === "members" ? "Visible to members" : "Private"}
                  </Badge>
                  <span className={styles.youCollectionMeta}>
                    <span>
                      {collection.itemCount}{" "}
                      {collection.itemCount === 1 ? "pinned item" : "pinned items"}
                    </span>
                    {collection.ownerId === user.id ? null : <span>shared with you</span>}
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        ) : (
          <p className="muted">You have no collections yet. Create one from the collections page.</p>
        )}

        <div className={`${styles.emptyAction} ${styles.youActions}`}>
          <Link className="btn btn--primary" href={COLLECTIONS_HREF}>
            Create or open collections
          </Link>
        </div>
      </section>

      {user.isOwner ? (
        <section className={styles.youSection} aria-labelledby="owner-title">
          <h2 id="owner-title" className="section-title">
            Owner
          </h2>
          <p className="muted">
            Instance configuration and health are separate surfaces; personal settings stay on this
            page.
          </p>
          <div className={`${styles.emptyAction} ${styles.youActions}`}>
            <Link className="btn btn--ghost" href="/admin">
              Admin
            </Link>
            <Link className="btn btn--ghost" href="/operations">
              Operations
            </Link>
            <Link className="btn btn--ghost" href="/you/keys">
              Agent keys
            </Link>
          </div>
        </section>
      ) : null}

      <PasskeyManager />

      <OfflineCacheControl />

      <section className={styles.youSection} aria-labelledby="session-title">
        <h2 id="session-title" className="section-title">
          Session
        </h2>
        <SignOutForm action={signOutAction} />
      </section>

      {settings.brand.footer ? <p className="meta page-foot">{settings.brand.footer}</p> : null}
    </div>
  );
}

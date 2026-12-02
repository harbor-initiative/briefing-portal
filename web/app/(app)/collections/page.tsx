import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge, EmptyState } from "@brief-portal/ui";
import { NewCollectionForm } from "@/components/collections/collection-form";
import { collectionHref } from "@/components/collections/links";
import styles from "@/components/collections/collections.module.css";
import "@/components/preferences/tokens.module.css";
import { formatDate } from "@/components/format";
import { listCollections } from "@/lib/collections";
import { publicDemoMode } from "@/lib/env";
import { getIndexFacets } from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";

export const metadata: Metadata = { title: "Collections" };
export const dynamic = "force-dynamic";

export default async function CollectionsPage() {
  const user = await getReadSessionUser();
  if (!user) redirect("/login");

  const readOnly = publicDemoMode();

  const [collections, facets] = await Promise.all([
    listCollections(user.id, { limit: 100 }),
    readOnly ? Promise.resolve(null) : getIndexFacets(user.id),
  ]);
  const categories = facets?.categories.map((facet) => facet.value) ?? [];

  return (
    <div className="page">
      <header className="page-head">
        <h1 className="page-title">Collections</h1>
        <p className="lede">
          A saved query plus items you pin by hand. Private by default; shared collections are
          readable to active members and editable only by their owner.
        </p>
      </header>

      {readOnly ? null : <NewCollectionForm categories={categories} />}

      {collections.length === 0 ? (
        <EmptyState
          title="No collections yet"
          description={
            readOnly
              ? "This demo instance has no collections to browse yet."
              : "Create a collection to keep a saved filter and an ordered set of pinned reading in one place."
          }
          action={
            readOnly ? null : (
              <p className="meta">
                New collections start private. You can make one visible to members later.
              </p>
            )
          }
        />
      ) : (
        <section aria-labelledby="collections-list-title">
          <div className={styles.sectionHead}>
            <h2 id="collections-list-title" className={styles.sectionTitle}>
              {readOnly ? "Library collections" : "Your library collections"}
            </h2>
            <p className="meta">
              {collections.length} {collections.length === 1 ? "collection" : "collections"}
            </p>
          </div>

          <div className={styles.grid}>
            {collections.map((collection) => {
              const owned = collection.ownerId === user.id;
              return (
                <article key={collection.id} className={`card ${styles.card}`}>
                  <div className={styles.cardHead}>
                    <h3 className={styles.cardTitle}>
                      <Link href={collectionHref(collection.id)}>{collection.name}</Link>
                    </h3>
                    <div className={styles.badges}>
                      {owned ? <Badge tone="accent">Yours</Badge> : <Badge>Shared</Badge>}
                      <Badge tone={collection.visibility === "members" ? "success" : "neutral"}>
                        {collection.visibility === "members" ? "Visible to members" : "Private"}
                      </Badge>
                    </div>
                  </div>

                  {collection.description ? (
                    <p className="muted">{collection.description}</p>
                  ) : null}

                  <p className={styles.entryMeta}>
                    <span>
                      {collection.itemCount} {collection.itemCount === 1 ? "pinned item" : "pinned items"}
                    </span>
                    {collection.query.q ? <span>Query: “{collection.query.q}”</span> : null}
                    {collection.query.category ? <span>{collection.query.category}</span> : null}
                    {collection.query.type ? <span>{collection.query.type.replace("-", " ")}</span> : null}
                    {collection.ownerName && !owned ? <span>Owner: {collection.ownerName}</span> : null}
                    {collection.updatedAt ? (
                      <span>Updated {formatDate(collection.updatedAt)}</span>
                    ) : null}
                  </p>

                  <div>
                    <Link className="btn btn--ghost" href={collectionHref(collection.id)}>
                      Open collection
                    </Link>
                  </div>
                </article>
              );
            })}
          </div>
        </section>
      )}
    </div>
  );
}

import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Badge, EmptyState } from "@brief-portal/ui";
import { deleteCollectionAction } from "@/app/collection-actions";
import {
  AddCollectionItemForm,
  CollectionItemControls,
} from "@/components/collections/collection-items";
import { EditCollectionForm } from "@/components/collections/collection-form";
import { COLLECTIONS_HREF } from "@/components/collections/links";
import styles from "@/components/collections/collections.module.css";
import "@/components/preferences/tokens.module.css";
import { formatDate, formatText } from "@/components/format";
import {
  getCollection,
  resolveCollectionItems,
  type CollectionDetail,
  type CollectionEntry,
} from "@/lib/collections";
import { publicDemoMode } from "@/lib/env";
import { ApiError } from "@/lib/http";
import { getIndexFacets, getLibrary } from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";

export const metadata: Metadata = { title: "Collection" };
export const dynamic = "force-dynamic";

type CollectionPageProps = {
  params: Promise<{ id: string }>;
};

function EntryCard({
  entry,
  collectionId,
  owner,
  canMoveUp,
  canMoveDown,
}: {
  entry: CollectionEntry;
  collectionId: string;
  owner: boolean;
  canMoveUp: boolean;
  canMoveDown: boolean;
}) {
  return (
    <li className={styles.entry}>
      <div className={styles.entryHead}>
        <h3 className={styles.entryTitle}>
          <Link href={`/b/${entry.slug}`}>{formatText(entry.title)}</Link>
        </h3>
        <div className={styles.badges}>
          {entry.source === "manual" ? <Badge tone="accent">Pinned by hand</Badge> : <Badge>Query match</Badge>}
          {entry.pinned ? <Badge tone="warning">Pinned first</Badge> : null}
        </div>
      </div>
      {entry.summary ? <p className="muted">{entry.summary}</p> : null}
      <p className={styles.entryMeta}>
        {entry.category ? <span>{entry.category}</span> : null}
        <span>{entry.type.replace("-", " ")}</span>
        {entry.status !== "published" ? <span>{entry.status}</span> : null}
        {entry.publishedAt ? <span>{formatDate(entry.publishedAt)}</span> : null}
        {entry.source === "manual" ? <span>Added {formatDate(entry.addedAt)}</span> : null}
      </p>
      {owner && entry.source === "manual" ? (
        <CollectionItemControls
          collectionId={collectionId}
          itemId={entry.itemId}
          pinned={entry.pinned}
          canMoveUp={canMoveUp}
          canMoveDown={canMoveDown}
        />
      ) : null}
    </li>
  );
}

export default async function CollectionDetailPage({ params }: CollectionPageProps) {
  const user = await getReadSessionUser();
  if (!user) redirect("/login");

  const readOnly = publicDemoMode();

  const { id } = await params;
  let detail: CollectionDetail | null = null;
  try {
    detail = await getCollection(user.id, id);
  } catch (error) {
    if (error instanceof ApiError && error.code === "not_found") notFound();
    throw error;
  }
  if (!detail) notFound();

  const { collection } = detail;
  const owner = !readOnly && collection.ownerId === user.id;

  const [entries, facets, library] = await Promise.all([
    resolveCollectionItems(user.id, collection.id, { limit: 200 }),
    owner ? getIndexFacets(user.id) : Promise.resolve(null),
    owner ? getLibrary(user.id, { limit: 120 }) : Promise.resolve(null),
  ]);

  const manual = entries.filter((entry) => entry.source === "manual");
  const matches = entries.filter((entry) => entry.source === "query");
  const manualIds = new Set(manual.map((entry) => entry.itemId));
  const addable = (library?.items ?? [])
    .filter((item) => !manualIds.has(item.id))
    .map((item) => ({ id: item.id, title: item.title, status: item.status }));
  const categories = facets?.categories.map((facet) => facet.value) ?? [];

  return (
    <div className="page">
      <p className="meta">
        <Link href={COLLECTIONS_HREF}>Collections</Link>
        <span aria-hidden="true"> / </span>
        <span>{collection.name}</span>
      </p>

      <header className="page-head">
        <h1 className="page-title">{collection.name}</h1>
        <div className={styles.badges}>
          {owner ? <Badge tone="accent">Yours</Badge> : <Badge>Shared by {collection.ownerName ?? "a member"}</Badge>}
          <Badge tone={collection.visibility === "members" ? "success" : "neutral"}>
            {collection.visibility === "members" ? "Visible to members" : "Private"}
          </Badge>
          <Badge>
            {manual.length} pinned, {matches.length} from query
          </Badge>
        </div>
        {collection.description ? <p className="lede">{collection.description}</p> : null}
        {!owner ? (
          <p className="notice">
            This collection is shared with members. You can read it, but only its owner can edit the
            query, pins, or order.
          </p>
        ) : null}
      </header>

      {owner ? (
        <>
          <EditCollectionForm collection={collection} categories={categories} />

          <section aria-labelledby="add-items-title">
            <h2 id="add-items-title" className={styles.sectionTitle}>
              Add an item
            </h2>
            <AddCollectionItemForm collectionId={collection.id} items={addable} />
          </section>
        </>
      ) : null}

      {entries.length === 0 ? (
        <EmptyState
          title="Nothing here yet"
          description={
            owner
              ? "Pin an item by hand or give the saved query a filter. An empty collection is a valid place to start."
              : "The owner has not added items or saved a matching query yet."
          }
          action={
            owner ? (
              <p className="meta">
                {collection.query.q || collection.query.category || collection.query.type
                  ? "The saved query currently matches no readable items."
                  : "Add an item above, or open collection settings to save a query."}
              </p>
            ) : null
          }
        />
      ) : null}

      {manual.length > 0 ? (
        <section aria-labelledby="manual-items-title">
          <div className={styles.sectionHead}>
            <h2 id="manual-items-title" className={styles.sectionTitle}>
              Pinned by hand
            </h2>
            <p className="meta">Pinned items stay first; the rest follow the order you set.</p>
          </div>
          <ul className={styles.entryList}>
            {manual.map((entry, index) => (
              <EntryCard
                key={`manual-${entry.itemId}`}
                entry={entry}
                collectionId={collection.id}
                owner={owner}
                canMoveUp={index > 0}
                canMoveDown={index < manual.length - 1}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {matches.length > 0 ? (
        <section aria-labelledby="query-items-title">
          <div className={styles.sectionHead}>
            <h2 id="query-items-title" className={styles.sectionTitle}>
              From the saved query
            </h2>
            <p className="meta">
              {collection.query.q
                ? `Matches for “${collection.query.q}”`
                : "Matches the saved filters"}
            </p>
          </div>
          <ul className={styles.entryList}>
            {matches.map((entry) => (
              <EntryCard
                key={`query-${entry.itemId}`}
                entry={entry}
                collectionId={collection.id}
                owner={owner}
                canMoveUp={false}
                canMoveDown={false}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {owner ? (
        <section aria-labelledby="delete-collection-title" className="card">
          <h2 id="delete-collection-title" className="section-title">
            Delete collection
          </h2>
          <p className="muted">
            Deleting a collection removes its pins and saved query. The items themselves are not
            deleted.
          </p>
          <form action={deleteCollectionAction}>
            <input type="hidden" name="collectionId" value={collection.id} />
            <button className="btn btn--ghost" type="submit">
              Delete “{collection.name}”
            </button>
          </form>
        </section>
      ) : null}
    </div>
  );
}

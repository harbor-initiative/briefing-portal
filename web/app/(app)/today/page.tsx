import { EmptyState, Progress, StatusMessage } from "@brief-portal/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { formatDate, formatPercent, formatText } from "@/components/format";
import { TodayRefresh } from "@/components/index/today-refresh";
import { ItemRow } from "@/components/item-row";
import { collectionHref } from "@/components/collections/links";
import styles from "@/components/index/today.module.css";
import { listRecentAnnotations, type RecentAnnotation } from "@/lib/annotations";
import { listCollections, type Collection } from "@/lib/collections";
import { getToday, type TodayResult } from "@/lib/queries";
import { getSessionUser } from "@/lib/session";

export const metadata: Metadata = { title: "Today" };
export const dynamic = "force-dynamic";

function Section({
  id,
  title,
  meta,
  children,
}: {
  id: string;
  title: string;
  meta?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section className={styles.section} aria-labelledby={id}>
      <div className={styles.sectionHead}>
        <h2 id={id} className={styles.sectionTitle}>
          {title}
        </h2>
        {meta ? <div className={styles.sectionMeta}>{meta}</div> : null}
      </div>
      {children}
    </section>
  );
}

export default async function TodayPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  let today: TodayResult | null = null;
  let collections: Collection[] = [];
  let recentAnnotations: RecentAnnotation[] = [];
  try {
    [today, collections, recentAnnotations] = await Promise.all([
      getToday(user.id),
      listCollections(user.id, { limit: 6 }),
      listRecentAnnotations(user.id, 5),
    ]);
  } catch {
    return (
      <div className={styles.page}>
        <StatusMessage tone="error" title="Today is unavailable">
          The reading history could not be loaded. Nothing was changed. Reload to try again.
        </StatusMessage>
      </div>
    );
  }

  const isEmpty =
    today.continueReading.length === 0 &&
    today.recentlyRead.length === 0 &&
    today.pinnedViews.length === 0 &&
    collections.length === 0 &&
    recentAnnotations.length === 0;

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div>
          <h1 className={styles.title}>Today</h1>
          <p className={styles.subtitle}>
            {today.lastReadAt
              ? `Last read ${formatDate(today.lastReadAt)}`
              : "No reading history yet"}
          </p>
        </div>
        <div className={styles.headActions}>
          <TodayRefresh />
          <Link href="/" className={styles.headLink}>
            Open index
          </Link>
        </div>
      </header>

      {isEmpty ? (
        <EmptyState
          title="Nothing to continue yet"
          description="Start reading from the index. In-progress items, finished reading, pinned collections, and highlights appear here."
          action={
            <Link className={styles.emptyAction} href="/">
              Browse the library
            </Link>
          }
        />
      ) : null}

      {today.continueReading.length > 0 ? (
        <Section id="today-continue" title="Continue reading">
          <div className={styles.grid}>
            {today.continueReading.map((entry) => (
              <article key={entry.item.id} className={styles.card}>
                <Link href={`/b/${entry.item.slug}`} className={styles.cardLink}>
                  <h3 className={styles.cardTitle}>{formatText(entry.item.title)}</h3>
                  {entry.item.summary ? (
                    <p className={styles.cardSummary}>{entry.item.summary}</p>
                  ) : null}
                  <p className={styles.cardMeta}>
                    <span className={styles.cardProgress}>
                      {formatPercent(entry.progress)} read
                    </span>
                    <span>Last read {formatDate(entry.lastReadAt)}</span>
                  </p>
                  <Progress
                    label={`Reading progress for ${formatText(entry.item.title)}`}
                    value={entry.progress}
                    max={1}
                    valueText={`${formatPercent(entry.progress)} read`}
                    size="sm"
                    className={styles.progress}
                    style={{
                      height: 6,
                      background:
                        "color-mix(in srgb, var(--bp-color-accent, #0f766e) 14%, var(--bp-color-surface-2, #f4f4f2))",
                    }}
                  />
                </Link>
              </article>
            ))}
          </div>
        </Section>
      ) : null}

      {today.recentlyRead.length > 0 ? (
        <Section
          id="today-recent"
          title="Recently read"
          meta={<Link href="/?sort=recently-read">Open recently read index</Link>}
        >
          <div className={styles.list}>
            {today.recentlyRead.map((item) => (
              <ItemRow key={item.id} item={item} />
            ))}
          </div>
        </Section>
      ) : null}

      {recentAnnotations.length > 0 ? (
        <Section id="today-annotations" title="Highlights and notes">
          <ul className={styles.annotationList}>
            {recentAnnotations.map((annotation) => {
              const href =
                annotation.orphaned === true
                  ? `/b/${annotation.itemSlug}`
                  : `/b/${annotation.itemSlug}#${encodeURIComponent(annotation.blockId)}`;
              return (
                <li key={annotation.id} className={styles.annotation}>
                  <Link href={href} className={styles.annotationLink}>
                    <div className={styles.annotationHead}>
                      <span className={styles.annotationKind}>
                        {annotation.kind === "note" ? "Note" : "Highlight"}
                      </span>
                      <span className={styles.annotationAuthor}>
                        {annotation.isOwn
                          ? "You"
                          : annotation.authorName ?? "A member"}
                      </span>
                      <span className={styles.annotationVisibility}>
                        {annotation.visibility === "members" ? "Shared" : "Private"}
                      </span>
                    </div>
                    {annotation.body ? (
                      <p className={styles.annotationBody}>{annotation.body}</p>
                    ) : (
                      <p className={styles.annotationBody}>Highlighted a passage.</p>
                    )}
                    <p className={styles.annotationMeta}>
                      <span className={styles.annotationItem}>{annotation.itemTitle}</span>
                      <span>{formatDate(annotation.updatedAt || annotation.createdAt)}</span>
                      {annotation.orphaned === true ? (
                        <span>From an earlier version</span>
                      ) : null}
                    </p>
                  </Link>
                </li>
              );
            })}
          </ul>
        </Section>
      ) : null}

      {today.pinnedViews.length > 0 ? (
        <Section id="today-pinned" title="Pinned collections">
          <div className={styles.grid}>
            {today.pinnedViews.map((view) => {
              const search = new URLSearchParams();
              for (const key of ["q", "category", "type"]) {
                const value = view.query[key];
                if (value) search.set(key, value);
              }
              const suffix = search.toString();
              return (
                <article key={view.id} className={styles.card}>
                  <Link
                    href={suffix ? `/search?${suffix}` : "/search"}
                    className={styles.cardLink}
                  >
                    <h3 className={styles.cardTitle}>{view.name}</h3>
                    <p className={styles.cardMeta}>
                      <span>Pinned query</span>
                    </p>
                  </Link>
                </article>
              );
            })}
          </div>
        </Section>
      ) : null}

      {collections.length > 0 ? (
        <Section
          id="today-collections"
          title="Collections"
          meta={<Link href="/collections">All collections</Link>}
        >
          <div className={styles.grid}>
            {collections.map((collection) => (
              <article key={collection.id} className={styles.card}>
                <Link href={collectionHref(collection.id)} className={styles.cardLink}>
                  <h3 className={styles.cardTitle}>{collection.name}</h3>
                  {collection.description ? (
                    <p className={styles.cardSummary}>{collection.description}</p>
                  ) : null}
                  <p className={styles.cardMeta}>
                    <span>
                      {collection.itemCount}{" "}
                      {collection.itemCount === 1 ? "pinned item" : "pinned items"}
                    </span>
                    <span>{collection.ownerId === user.id ? "Yours" : "Shared"}</span>
                    <span>Updated {formatDate(collection.updatedAt)}</span>
                  </p>
                </Link>
              </article>
            ))}
          </div>
        </Section>
      ) : null}
    </div>
  );
}

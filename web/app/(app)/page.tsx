import { EmptyState, StatusMessage } from "@brief-portal/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import {
  formatDate,
  formatText,
  formatTimeAgo,
  shouldShowOriginally,
} from "@/components/format";
import { FileActions } from "@/components/index/file-actions";
import { FilterSummary } from "@/components/index/filter-summary";
import { ItemRow } from "@/components/item-row";
import {
  activeFilterCount,
  indexHref,
  readIndexQuery,
  SORT_LABELS,
  type IndexQuery,
} from "@/components/index/query";
import type { SearchParams } from "@/components/params";
import styles from "@/components/index/index.module.css";
import {
  DEFAULT_PREFERENCES,
  INDEX_SORTS,
  getPreferences,
  type IndexSort,
} from "@/lib/preferences";
import { getIndexFacets, getLibrary, type IndexFacets, type LibraryResult } from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";
import type { ItemType } from "@/lib/types";

export const metadata: Metadata = { title: "Library" };
export const dynamic = "force-dynamic";

const TYPE_LABELS: Record<ItemType, string> = {
  report: "Report",
  deck: "Deck",
  diagram: "Diagram",
  tool: "Tool",
  "code-review": "Code review",
  "design-system": "Design system",
  explainer: "Explainer",
  data: "Data",
  letter: "Letter",
  answer: "Answer",
  other: "Other",
};

const TYPE_GLYPHS: Record<ItemType, string> = {
  report: "R",
  deck: "D",
  diagram: "G",
  tool: "T",
  "code-review": "C",
  "design-system": "S",
  explainer: "E",
  data: "A",
  letter: "L",
  answer: "A",
  other: "·",
};

function FileGlyph({ type }: { type: ItemType }) {
  return (
    <span className={styles.fileGlyph} data-type={type} aria-hidden="true">
      {TYPE_GLYPHS[type] ?? "·"}
    </span>
  );
}

function toggleHref(query: IndexQuery, view: "index" | "shelf"): string {
  return indexHref(query, { view, cursor: "" });
}

function SortMenu({ query }: { query: IndexQuery }) {
  return (
    <details className={styles.sortMenu}>
      <summary className={styles.sortSummary}>
        Sort: <strong>{SORT_LABELS[query.sort]}</strong>
      </summary>
      <div className={styles.sortList}>
        {INDEX_SORTS.map((sort) => (
          <Link
            key={sort}
            href={indexHref(query, { sort, cursor: "" })}
            className={styles.sortItem}
            aria-current={query.sort === sort ? "true" : undefined}
          >
            {SORT_LABELS[sort]}
          </Link>
        ))}
      </div>
    </details>
  );
}

function IndexTable({ library, sort }: { library: LibraryResult; sort: IndexSort }) {
  const header = sort === "added" ? "Added" : "Activity";
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <caption className={styles.visuallyHidden}>
          Library index. Rows link to the reader.
        </caption>
        <thead>
          <tr>
            <th scope="col">Name</th>
            <th scope="col" className={styles.dateColumn}>
              {header}
            </th>
            <th scope="col" className={styles.actionsColumn}>
              <span className={styles.srOnly}>Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {library.items.map((item) => {
            const stamp = sort === "added" ? item.createdAt : item.activityAt;
            return (
            <tr key={item.id}>
              <td className={styles.titleCell}>
                <div className={styles.nameLine}>
                  <FileGlyph type={item.type} />
                  <div className={styles.nameStack}>
                    <Link href={`/b/${item.slug}`} className={styles.rowTitle}>
                      {item.title}
                    </Link>
                    {item.summary ? (
                      <p className={styles.rowSummary}>{item.summary}</p>
                    ) : null}
                    <p className={styles.rowMobileMeta}>
                      <time dateTime={stamp} title={stamp}>
                        {formatTimeAgo(stamp)}
                      </time>
                      {item.sourceDate &&
                      shouldShowOriginally(item.sourceDate, item.activityAt) ? (
                        <span>Originally {formatDate(item.sourceDate)}</span>
                      ) : null}
                      <span>{TYPE_LABELS[item.type] ?? item.type}</span>
                      <span>{formatText(item.category || "Uncategorised")}</span>
                      {item.status !== "published" ? (
                        <span className={styles.statusDraft}>{item.status}</span>
                      ) : null}
                    </p>
                  </div>
                </div>
                <p className={styles.rowMeta}>
                  {item.sourceDate &&
                  shouldShowOriginally(item.sourceDate, item.activityAt) ? (
                    <span>Originally {formatDate(item.sourceDate)}</span>
                  ) : null}
                  {item.contentKind === "semantic" ? <span>Semantic</span> : null}
                  {item.contentKind === "interactive" || item.interactive ? (
                    <span>Interactive</span>
                  ) : null}
                  {item.tags.slice(0, 3).map((tag) => (
                    <span key={tag} className={styles.tag}>
                      {tag}
                    </span>
                  ))}
                </p>
              </td>
              <td className={styles.dateCell}>
                <time dateTime={stamp} title={stamp}>
                  {formatTimeAgo(stamp)}
                </time>
              </td>
              <td className={styles.actionsCell}>
                <FileActions
                  slug={item.slug}
                  title={item.title}
                  href={`/b/${item.slug}`}
                />
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function IndexSkeleton() {
  return (
    <div className={styles.loading} aria-busy="true">
      <p className={styles.visuallyHidden} role="status">
        Loading the library index
      </p>
      <div className={styles.skeletonTitle} />
      <div className={styles.skeletonBar} />
      <div className={styles.skeletonRow} />
      <div className={styles.skeletonRow} />
      <div className={styles.skeletonRow} />
      <div className={styles.skeletonRow} />
    </div>
  );
}

async function IndexBody({ userId, query }: { userId: string; query: IndexQuery }) {
  let library: LibraryResult;
  let facets: IndexFacets;
  try {
    [library, facets] = await Promise.all([
      getLibrary(userId, {
        q: query.q,
        category: query.category,
        type: query.type,
        view: query.view,
        sort: query.sort,
        cursor: query.cursor || undefined,
      }),
      getIndexFacets(userId),
    ]);
  } catch {
    return (
      <StatusMessage tone="error" title="The index is unavailable">
        The library database could not be reached. Nothing was changed. Reload to try again.
      </StatusMessage>
    );
  }

  const hasFilters = activeFilterCount(query) > 0;
  const expiredCursor = query.cursor !== "" && library.items.length === 0;

  return (
    <div className={styles.body}>
      <header className={styles.head}>
        <div className={styles.headTitle}>
          <div className={styles.titleRow}>
            <h1 className={styles.title}>Library</h1>
            <p className={styles.count}>
              {library.total} {library.total === 1 ? "item" : "items"}
              {hasFilters ? " match these filters" : " in the library"}
            </p>
          </div>
        </div>
        <div className={styles.headActions}>
          <div className={styles.viewToggle} role="group" aria-label="Presentation">
            <Link
              href={toggleHref(query, "index")}
              className={styles.viewLink}
              aria-current={query.view === "index" ? "true" : undefined}
            >
              <svg
                className={styles.viewGlyph}
                viewBox="0 0 16 16"
                aria-hidden="true"
                focusable="false"
              >
                <path d="M2.5 4h11M2.5 8h11M2.5 12h11" />
              </svg>
              List
            </Link>
            <Link
              href={toggleHref(query, "shelf")}
              className={styles.viewLink}
              aria-current={query.view === "shelf" ? "true" : undefined}
            >
              <svg
                className={styles.viewGlyph}
                viewBox="0 0 16 16"
                aria-hidden="true"
                focusable="false"
              >
                <rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" />
                <rect x="9" y="2.5" width="4.5" height="4.5" rx="1" />
                <rect x="2.5" y="9" width="4.5" height="4.5" rx="1" />
                <rect x="9" y="9" width="4.5" height="4.5" rx="1" />
              </svg>
              Grid
            </Link>
          </div>
          <SortMenu query={query} />
        </div>
      </header>

      <FilterSummary query={query} facets={facets} typeLabels={TYPE_LABELS} />

      <section aria-labelledby="index-results-title">
        <div className={styles.resultsHead}>
          <h2 id="index-results-title" className={styles.resultsTitle}>
            {hasFilters ? "Filtered index" : "Latest"}
          </h2>
          <p className={styles.resultsMeta}>
            {query.cursor ? "Continuing from the previous page" : SORT_LABELS[query.sort]}
          </p>
        </div>

        {library.items.length === 0 ? (
          expiredCursor ? (
            <EmptyState
              title="This page link has expired"
              description="The cursor no longer matches the current sort or filters. Start again from the first page."
              action={
                <Link className={styles.resetLink} href={indexHref(query, { cursor: "" })}>
                  Back to the first page
                </Link>
              }
            />
          ) : hasFilters || query.cursor ? (
            <EmptyState
              title="No items match"
              description="Nothing in the library matches these words and filters. Clear a filter or search the full text."
              action={
                <Link
                  className={styles.resetLink}
                  href={indexHref(query, { q: "", category: "", type: "", cursor: "" })}
                >
                  Clear filters
                </Link>
              }
            />
          ) : (
            <EmptyState
              title="Nothing is published yet"
              description="Published briefings appear here after an agent creates and publishes one. Drafts stay visible to their owner only."
              action={
                <Link className={styles.resetLink} href="/search">
                  Search the library
                </Link>
              }
            />
          )
        ) : query.view === "shelf" ? (
          <div className={styles.shelfGrid}>
            {library.items.map((item) => (
              <ItemRow key={item.id} item={item} variant="shelf" sort={query.sort} />
            ))}
          </div>
        ) : (
          <IndexTable library={library} sort={query.sort} />
        )}

        <div className={styles.pagination}>
          {query.cursor ? (
            <Link className={styles.pageLink} href={indexHref(query, { cursor: "" })}>
              Back to first page
            </Link>
          ) : null}
          {library.nextCursor ? (
            <Link
              className={styles.loadMore}
              href={indexHref(query, { cursor: library.nextCursor })}
              rel="next"
            >
              Load more
            </Link>
          ) : library.items.length > 0 ? (
            <span className={styles.endNote}>
              {library.total <= library.items.length
                ? "End of the index."
                : "No further pages for these filters."}
            </span>
          ) : null}
        </div>
      </section>

      {library.newSince ? (
        <p className={styles.footNote}>
          New items are counted since {formatDate(library.newSince)}.
        </p>
      ) : null}
    </div>
  );
}

export default async function LibraryPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await getReadSessionUser();
  if (!user) redirect("/login");

  let defaultSort: IndexSort = DEFAULT_PREFERENCES.indexSort;
  try {
    defaultSort = (await getPreferences(user.id)).indexSort;
  } catch {
    defaultSort = DEFAULT_PREFERENCES.indexSort;
  }

  const query = readIndexQuery(await searchParams, defaultSort);

  return (
    <div className={styles.page}>
      <Suspense fallback={<IndexSkeleton />}>
        <IndexBody userId={user.id} query={query} />
      </Suspense>
    </div>
  );
}

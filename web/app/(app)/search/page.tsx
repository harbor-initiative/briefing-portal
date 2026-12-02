import { EmptyState, StatusMessage } from "@brief-portal/ui";
import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Suspense } from "react";
import { formatDate, formatText } from "@/components/format";
import { firstParam, type SearchParams } from "@/components/params";
import { SavedViews } from "@/components/saved-views";
import styles from "@/components/search/search.module.css";
import { publicDemoMode } from "@/lib/env";
import {
  getIndexFacets,
  getSavedViews,
  searchItems,
  type IndexFacets,
  type SearchResult,
} from "@/lib/queries";
import { getReadSessionUser } from "@/lib/session";
import type { SavedView } from "@/lib/types";

export const metadata: Metadata = { title: "Search" };
export const dynamic = "force-dynamic";

const ITEM_TYPE_LABELS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "All types" },
  { value: "report", label: "Report" },
  { value: "deck", label: "Deck" },
  { value: "diagram", label: "Diagram" },
  { value: "tool", label: "Tool" },
  { value: "code-review", label: "Code review" },
  { value: "design-system", label: "Design system" },
  { value: "explainer", label: "Explainer" },
  { value: "data", label: "Data" },
  { value: "letter", label: "Letter" },
  { value: "answer", label: "Answer" },
  { value: "other", label: "Other" },
];

type Query = { q: string; category: string; type: string; cursor: string };

function searchHref(query: Query, patch: Partial<Query>): string {
  const next = { ...query, ...patch };
  const filtersChanged =
    patch.q !== undefined || patch.category !== undefined || patch.type !== undefined;
  if (patch.cursor === undefined && filtersChanged) next.cursor = "";
  const params = new URLSearchParams();
  if (next.q) params.set("q", next.q);
  if (next.category) params.set("category", next.category);
  if (next.type) params.set("type", next.type);
  if (next.cursor) params.set("cursor", next.cursor);
  const suffix = params.toString();
  return suffix ? `/search?${suffix}` : "/search";
}

async function SearchResults({
  userId,
  query,
  paletteAvailable,
}: {
  userId: string;
  query: Query;
  paletteAvailable: boolean;
}) {
  let result: SearchResult;
  try {
    result = await searchItems(userId, {
      q: query.q,
      category: query.category || undefined,
      type: query.type || undefined,
      cursor: query.cursor || undefined,
    });
  } catch {
    return (
      <div className={styles.state}>
        <StatusMessage tone="error" title="Search is unavailable">
          The library could not run this query. Nothing was changed. Try again in a moment.
        </StatusMessage>
      </div>
    );
  }

  if (query.q.length < 2) {
    return (
      <div className={styles.state}>
        <StatusMessage tone="info" title="Search the library">
          <span>
            Type at least two characters to search titles, summaries, and full text.
            {paletteAvailable ? (
              <>
                {" "}
                Use the command palette from any page with <kbd>/</kbd>.
              </>
            ) : null}
          </span>
        </StatusMessage>
      </div>
    );
  }

  if (result.hits.length === 0) {
    return (
      <div className={styles.state}>
        <EmptyState
          title={query.cursor ? "No more matches" : `No matches for “${query.q}”`}
          description={
            query.cursor
              ? "This is the end of the results for this query."
              : "Try fewer words, clear a filter, or search the whole library from the index."
          }
          action={
            <Link className={styles.inlineLink} href={query.cursor ? searchHref(query, { cursor: "" }) : "/"}>
              {query.cursor ? "Back to first results" : "Browse the index"}
            </Link>
          }
        />
      </div>
    );
  }

  return (
    <section className={styles.results} aria-labelledby="search-results">
      <div className={styles.resultsHead}>
        <h2 id="search-results" className={styles.resultsTitle}>
          Results
        </h2>
        <p className={styles.count} role="status" aria-live="polite">
          {result.hits.length} {result.hits.length === 1 ? "match" : "matches"} on this page
        </p>
      </div>

      <ol className={styles.resultList}>
        {result.hits.map((hit) => (
          <li key={hit.item.id} className={styles.result}>
            <article>
              <Link href={`/b/${hit.item.slug}`} className={styles.resultLink}>
                <h3 className={styles.resultTitle}>{formatText(hit.item.title)}</h3>
                {hit.snippet ? (
                  <p
                    className={styles.snippet}
                    dangerouslySetInnerHTML={{ __html: hit.snippet }}
                  />
                ) : hit.item.summary ? (
                  <p className={styles.snippet}>{hit.item.summary}</p>
                ) : null}
                <p className={styles.resultMeta}>
                  <span>{formatDate(hit.item.publishedAt ?? hit.item.createdAt)}</span>
                  {hit.item.category ? <span>{hit.item.category}</span> : null}
                  <span>{hit.item.type.replace("-", " ")}</span>
                  {hit.item.interactive ? <span>Interactive</span> : null}
                </p>
              </Link>
            </article>
          </li>
        ))}
      </ol>

      {result.nextCursor ? (
        <div className={styles.pagination}>
          <Link
            className={styles.loadMore}
            href={searchHref(query, { cursor: result.nextCursor })}
            rel="next"
          >
            Load more results
          </Link>
        </div>
      ) : (
        <p className={styles.endNote}>End of results.</p>
      )}
    </section>
  );
}

function SearchLoading() {
  return (
    <div className={styles.loading} aria-busy="true">
      <p className={styles.visuallyHidden} role="status">
        Searching
      </p>
      <div className={styles.skeletonHead}>
        <div className={styles.skeletonLine} />
        <div className={styles.skeletonPill} />
      </div>
      <div className={styles.skeletonRow} />
      <div className={styles.skeletonRow} />
      <div className={styles.skeletonRow} />
    </div>
  );
}

export default async function SearchPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const user = await getReadSessionUser();
  if (!user) redirect("/login");

  const readOnly = publicDemoMode();

  const params = await searchParams;
  const query: Query = {
    q: firstParam(params.q).trim(),
    category: firstParam(params.category).trim(),
    type: firstParam(params.type).trim(),
    cursor: firstParam(params.cursor).trim(),
  };

  let savedViews: SavedView[] = [];
  let facets: IndexFacets | null = null;
  try {
    const [views, indexFacets] = await Promise.all([
      readOnly ? Promise.resolve([]) : getSavedViews(user.id),
      getIndexFacets(user.id),
    ]);
    savedViews = views;
    facets = indexFacets;
  } catch {
    facets = null;
  }

  return (
    <div className={styles.page}>
      <header className={styles.head}>
        <div>
          <h1 className={styles.title}>Search</h1>
        </div>
      </header>

      <form className={styles.form} action="/search" method="get" role="search">
        <label className={styles.visuallyHidden} htmlFor="search-q">
          Search titles and full text
        </label>
        <div className={styles.formRow}>
          <div className={styles.field}>
            <svg
              className={styles.fieldIcon}
              viewBox="0 0 24 24"
              aria-hidden="true"
              focusable="false"
            >
              <circle cx="11" cy="11" r="6.5" />
              <path d="m16 16 4 4" />
            </svg>
            <input
              className={styles.input}
              id="search-q"
              name="q"
              type="search"
              defaultValue={query.q}
              minLength={2}
              autoComplete="off"
              placeholder="Search titles and text"
            />
          </div>
          <button className={styles.submit} type="submit">
            Search
          </button>
        </div>
        {query.category ? <input type="hidden" name="category" value={query.category} /> : null}
        {query.type ? <input type="hidden" name="type" value={query.type} /> : null}
      </form>

      <div className={styles.filters} aria-label="Search filters">
        <div className={styles.filterGroup} role="group" aria-label="Categories">
          <Link
            href={searchHref(query, { category: "" })}
            className={styles.chip}
            aria-current={query.category === "" ? "true" : undefined}
          >
            All categories
          </Link>
          {(facets?.categories ?? []).map((option) => (
            <Link
              key={option.value}
              href={searchHref(query, { category: option.value })}
              className={styles.chip}
              aria-current={query.category === option.value ? "true" : undefined}
            >
              {option.value}
              <span className={styles.chipCount}>{option.count}</span>
            </Link>
          ))}
        </div>
        <div className={styles.filterGroup} role="group" aria-label="Types">
          {ITEM_TYPE_LABELS.map((option) => {
            const count = facets?.types.find((facet) => facet.value === option.value)?.count;
            return (
              <Link
                key={option.value || "all-types"}
                href={searchHref(query, { type: option.value })}
                className={styles.chip}
                aria-current={query.type === option.value ? "true" : undefined}
              >
                {option.label}
                {option.value ? (
                  <span className={styles.chipCount}>{count ?? 0}</span>
                ) : null}
              </Link>
            );
          })}
        </div>
      </div>

      <Suspense
        key={`${query.q}|${query.category}|${query.type}|${query.cursor}`}
        fallback={<SearchLoading />}
      >
        <SearchResults
          userId={user.id}
          query={query}
          paletteAvailable={!readOnly}
        />
      </Suspense>

      {readOnly ? null : (
        <SavedViews
          views={savedViews}
          current={{ q: query.q, category: query.category, type: query.type }}
        />
      )}
    </div>
  );
}

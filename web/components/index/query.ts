import { firstParam, type SearchParams } from "@/components/params";
import { INDEX_SORTS, type IndexSort } from "@/lib/preferences-shared";

export type IndexView = "index" | "shelf";

export type IndexQuery = {
  q: string;
  category: string;
  type: string;
  view: IndexView;
  sort: IndexSort;
  cursor: string;
};

export const SORT_LABELS: Record<IndexSort, string> = {
  newest: "Latest activity",
  oldest: "Oldest activity",
  added: "Date added",
  title: "Title",
  "recently-read": "Recently read",
};

function isIndexSort(value: string): value is IndexSort {
  return (INDEX_SORTS as readonly string[]).includes(value);
}

export function readIndexQuery(params: SearchParams, defaultSort: IndexSort): IndexQuery {
  const sort = firstParam(params.sort).trim();
  const view = firstParam(params.view).trim();
  return {
    q: firstParam(params.q).trim(),
    category: firstParam(params.category).trim(),
    type: firstParam(params.type).trim(),
    view: view === "shelf" ? "shelf" : "index",
    sort: isIndexSort(sort) ? sort : defaultSort,
    cursor: firstParam(params.cursor).trim(),
  };
}

export function indexHref(query: IndexQuery, patch: Partial<IndexQuery> = {}): string {
  const next = { ...query, ...patch };
  const filtersChanged =
    patch.q !== undefined || patch.category !== undefined || patch.type !== undefined;
  if (patch.cursor === undefined && filtersChanged) next.cursor = "";

  const params = new URLSearchParams();
  if (next.view !== "index") params.set("view", next.view);
  params.set("sort", next.sort);
  if (next.q) params.set("q", next.q);
  if (next.category) params.set("category", next.category);
  if (next.type) params.set("type", next.type);
  if (next.cursor) params.set("cursor", next.cursor);
  return `/?${params.toString()}`;
}

export function activeFilterCount(query: IndexQuery): number {
  return [query.q, query.category, query.type].filter(Boolean).length;
}

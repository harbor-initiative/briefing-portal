"use client";

import Link from "next/link";
import { useEffect, useRef } from "react";
import {
  CLOSE_FILTER_PANELS_EVENT,
  CLOSE_ROW_MENUS_EVENT,
} from "@/components/index/file-actions";
import { activeFilterCount, indexHref, type IndexQuery } from "@/components/index/query";
import styles from "@/components/index/index.module.css";
import type { IndexFacets } from "@/lib/queries";
import type { ItemType } from "@/lib/types";

export function FilterSummary({
  query,
  facets,
  typeLabels,
}: {
  query: IndexQuery;
  facets: IndexFacets;
  typeLabels: Record<ItemType, string>;
}) {
  const filters = activeFilterCount(query);
  const categories = facets.categories.filter((facet) => facet.count > 0);
  const types = facets.types.filter((facet) => facet.count > 0);
  const activeTypeLabel = query.type
    ? (typeLabels[query.type as ItemType] ?? query.type)
    : "";
  const detailsRef = useRef<HTMLDetailsElement>(null);

  useEffect(() => {
    const details = detailsRef.current;
    if (!details) return;

    const summary = details.querySelector<HTMLElement>("summary");
    const close = (restoreFocus: boolean) => {
      if (!details.open) return;
      details.open = false;
      if (restoreFocus) summary?.focus({ preventScroll: true });
    };

    const handlePointerDown = (event: PointerEvent) => {
      if (details.contains(event.target as Node)) return;
      close(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !details.open) return;
      event.preventDefault();
      close(true);
    };
    const handleExternalClose = () => close(false);

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    window.addEventListener(CLOSE_FILTER_PANELS_EVENT, handleExternalClose);

    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener(CLOSE_FILTER_PANELS_EVENT, handleExternalClose);
    };
  }, []);

  return (
    <section className={styles.filterBar} aria-label="Index filters">
      <div className={styles.filterControls}>
        <details
          ref={detailsRef}
          className={styles.filterMenu}
          onToggle={(event) => {
            if (event.currentTarget.open) {
              window.dispatchEvent(new Event(CLOSE_ROW_MENUS_EVENT));
            }
          }}
        >
          <summary className={styles.filterSummary}>
            Filters{" "}
            <span className={styles.filterSummaryCount}>({filters})</span>
          </summary>
          <div className={styles.filterPanel}>
            <div className={styles.filterPanelHead}>
              <span className={styles.filterPanelTitle}>Filter</span>
              <Link
                className={styles.clearFilters}
                href={indexHref(query, { q: "", category: "", type: "", cursor: "" })}
              >
                Clear all
              </Link>
            </div>

            <div className={styles.filterGroup} role="group" aria-label="Category filters">
              <span className={styles.filterLabel}>Category</span>
              <Link
                href={indexHref(query, { category: "" })}
                className={styles.filterOption}
                aria-current={query.category === "" ? "true" : undefined}
              >
                All
              </Link>
              {categories.map((facet) => (
                <Link
                  key={facet.value}
                  href={indexHref(query, { category: facet.value })}
                  className={styles.filterOption}
                  aria-current={query.category === facet.value ? "true" : undefined}
                >
                  {facet.value}
                  <span className={styles.filterCount}>{facet.count}</span>
                </Link>
              ))}
            </div>

            <div className={styles.filterGroup} role="group" aria-label="Type filters">
              <span className={styles.filterLabel}>Type</span>
              <Link
                href={indexHref(query, { type: "" })}
                className={styles.filterOption}
                aria-current={query.type === "" ? "true" : undefined}
              >
                All
              </Link>
              {types.map((facet) => (
                <Link
                  key={facet.value}
                  href={indexHref(query, { type: facet.value })}
                  className={styles.filterOption}
                  aria-current={query.type === facet.value ? "true" : undefined}
                >
                  {typeLabels[facet.value] ?? facet.value}
                  <span className={styles.filterCount}>{facet.count}</span>
                </Link>
              ))}
            </div>
          </div>
        </details>

        <div className={styles.activeChips}>
          {query.q ? (
            <Link
              href={indexHref(query, { q: "" })}
              className={styles.activeChip}
              aria-label={`Remove search filter: ${query.q}`}
            >
              <span className={styles.activeChipLabel}>{query.q}</span>
              <span className={styles.activeChipRemove} aria-hidden="true">
                ×
              </span>
            </Link>
          ) : null}
          {query.category ? (
            <Link
              href={indexHref(query, { category: "" })}
              className={styles.activeChip}
              aria-label={`Remove category filter: ${query.category}`}
            >
              <span className={styles.activeChipLabel}>{query.category}</span>
              <span className={styles.activeChipRemove} aria-hidden="true">
                ×
              </span>
            </Link>
          ) : null}
          {query.type ? (
            <Link
              href={indexHref(query, { type: "" })}
              className={styles.activeChip}
              aria-label={`Remove type filter: ${activeTypeLabel}`}
            >
              <span className={styles.activeChipLabel}>{activeTypeLabel}</span>
              <span className={styles.activeChipRemove} aria-hidden="true">
                ×
              </span>
            </Link>
          ) : null}
        </div>
      </div>

      <span className={styles.readCounts}>
        <span>{facets.readCounts.reading} reading</span>
        <span>{facets.readCounts.unread} unread</span>
        <span>{facets.readCounts.finished} finished</span>
      </span>
    </section>
  );
}

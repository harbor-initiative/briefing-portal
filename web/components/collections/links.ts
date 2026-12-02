/**
 * Route contract for collection entry points. The Index page can link to the
 * list or to a single collection without importing collection components.
 */
export const COLLECTIONS_HREF = "/collections";

export function collectionHref(collectionId: string): string {
  return `${COLLECTIONS_HREF}/${encodeURIComponent(collectionId)}`;
}

/** The hybrid saved-query view of a collection is its detail route. */
export function collectionFilterHref(collectionId: string): string {
  return collectionHref(collectionId);
}

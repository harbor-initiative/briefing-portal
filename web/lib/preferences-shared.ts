/**
 * Browser-safe preference vocabulary.
 *
 * Keep this module free of server-only imports (database, pg, request context):
 * client components read these constants and types directly. Persistence lives
 * in `@/lib/preferences`.
 */

export const PREFERENCE_THEMES = ["light", "dark", "system"] as const;
export type PreferenceTheme = (typeof PREFERENCE_THEMES)[number];

export const PREFERENCE_MOTIONS = ["system", "reduced", "full"] as const;
export type PreferenceMotion = (typeof PREFERENCE_MOTIONS)[number];

export const INDEX_SORTS = ["newest", "oldest", "added", "title", "recently-read"] as const;
export type IndexSort = (typeof INDEX_SORTS)[number];

export const READER_MODES = ["original", "reader"] as const;
export type ReaderMode = (typeof READER_MODES)[number];

export const READER_SCALE_MIN = 0.75;
export const READER_SCALE_MAX = 2.5;

export type UserPreferences = {
  material: string | null;
  theme: PreferenceTheme;
  motion: PreferenceMotion;
  indexSort: IndexSort;
  readerScale: number;
  readerMode: ReaderMode;
  defaultCollectionFilter: string | null;
  updatedAt: string | null;
};

export type UserPreferencesPatch = {
  material?: string | null;
  theme?: PreferenceTheme;
  motion?: PreferenceMotion;
  indexSort?: IndexSort;
  readerScale?: number;
  readerMode?: ReaderMode;
  defaultCollectionFilter?: string | null;
};

export const DEFAULT_PREFERENCES: UserPreferences = {
  material: null,
  theme: "system",
  motion: "system",
  indexSort: "newest",
  readerScale: 1,
  readerMode: "original",
  defaultCollectionFilter: null,
  updatedAt: null,
};

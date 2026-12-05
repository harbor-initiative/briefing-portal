import type { PoolClient } from "pg";
import { withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";
import {
  DEFAULT_PREFERENCES,
  INDEX_SORTS,
  PREFERENCE_MOTIONS,
  PREFERENCE_THEMES,
  READER_MODES,
  READER_SCALE_MAX,
  READER_SCALE_MIN,
  type IndexSort,
  type PreferenceMotion,
  type PreferenceTheme,
  type ReaderMode,
  type UserPreferences,
  type UserPreferencesPatch,
} from "@/lib/preferences-shared";

export * from "@/lib/preferences-shared";

/**
 * Per-user appearance and reading preferences.
 *
 * The database is the source of truth across devices. Cookies may mirror these
 * values for first paint, but no reader here trusts a cookie or a request body
 * as the stored preference.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MATERIAL_SLUG = /^[a-z][a-z0-9-]{0,63}$/;
const MATERIAL_MAX = 64;

type PreferenceRow = {
  material: string | null;
  theme: string;
  motion: string;
  index_sort: string;
  reader_scale: string | number;
  reader_mode: string;
  default_collection_filter: string | null;
  updated_at: Date | string | null;
};

function invalid(message: string): ApiError {
  return ApiError.fromCode("invalid_request", message);
}

function iso(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : value;
}

function oneOf<T extends string>(values: readonly T[], value: string): value is T {
  return (values as readonly string[]).includes(value);
}

function asTheme(value: string): PreferenceTheme {
  return oneOf(PREFERENCE_THEMES, value) ? value : "system";
}

function asMotion(value: string): PreferenceMotion {
  return oneOf(PREFERENCE_MOTIONS, value) ? value : "system";
}

function asIndexSort(value: string): IndexSort {
  return oneOf(INDEX_SORTS, value) ? value : "newest";
}

function asReaderMode(value: string): ReaderMode {
  return oneOf(READER_MODES, value) ? value : "original";
}

function asScale(value: string | number): number {
  const scale = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(scale)) return 1;
  return Math.min(READER_SCALE_MAX, Math.max(READER_SCALE_MIN, scale));
}

function mapPreferences(row: PreferenceRow): UserPreferences {
  return {
    material: row.material,
    theme: asTheme(row.theme),
    motion: asMotion(row.motion),
    indexSort: asIndexSort(row.index_sort),
    readerScale: asScale(row.reader_scale),
    readerMode: asReaderMode(row.reader_mode),
    defaultCollectionFilter: row.default_collection_filter,
    updatedAt: iso(row.updated_at),
  };
}

function normalizeMaterial(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const clean = value.trim();
  if (!clean) return null;
  if (clean.length > MATERIAL_MAX) throw invalid("Material name is too long.");
  if (!MATERIAL_SLUG.test(clean)) throw invalid("Material name is not a valid slug.");
  return clean;
}

function normalizeCollectionFilter(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const clean = value.trim();
  if (!clean) return null;
  if (!UUID.test(clean)) throw invalid("Default collection filter is not a valid id.");
  return clean;
}

function normalizeScale(value: number): number {
  if (!Number.isFinite(value)) throw invalid("Reader scale must be a number.");
  if (value < READER_SCALE_MIN || value > READER_SCALE_MAX) {
    throw invalid(
      `Reader scale must be between ${READER_SCALE_MIN} and ${READER_SCALE_MAX}.`,
    );
  }
  return Math.round(value * 100) / 100;
}

function normalizePatch(patch: UserPreferencesPatch): UserPreferencesPatch {
  const clean: UserPreferencesPatch = {};
  if ("material" in patch) clean.material = normalizeMaterial(patch.material);
  if ("theme" in patch) {
    if (patch.theme === undefined || !oneOf(PREFERENCE_THEMES, patch.theme)) {
      throw invalid("Theme must be light, dark or system.");
    }
    clean.theme = patch.theme;
  }
  if ("motion" in patch) {
    if (patch.motion === undefined || !oneOf(PREFERENCE_MOTIONS, patch.motion)) {
      throw invalid("Motion must be system, reduced or full.");
    }
    clean.motion = patch.motion;
  }
  if ("indexSort" in patch) {
    if (patch.indexSort === undefined || !oneOf(INDEX_SORTS, patch.indexSort)) {
      throw invalid("Index sort must be newest, oldest, added, title or recently-read.");
    }
    clean.indexSort = patch.indexSort;
  }
  if ("readerScale" in patch) {
    if (patch.readerScale === undefined) throw invalid("Reader scale is required.");
    clean.readerScale = normalizeScale(patch.readerScale);
  }
  if ("readerMode" in patch) {
    if (patch.readerMode === undefined || !oneOf(READER_MODES, patch.readerMode)) {
      throw invalid("Reader mode must be original or reader.");
    }
    clean.readerMode = patch.readerMode;
  }
  if ("defaultCollectionFilter" in patch) {
    clean.defaultCollectionFilter = normalizeCollectionFilter(patch.defaultCollectionFilter);
  }
  return clean;
}

async function readPreferences(client: PoolClient, userId: string): Promise<UserPreferences | null> {
  const result = await client.query<PreferenceRow>(
    `select material, theme, motion, index_sort, reader_scale, reader_mode,
            default_collection_filter, updated_at
       from user_preferences
      where user_id = $1::uuid
      limit 1`,
    [userId],
  );
  const row = result.rows[0];
  return row ? mapPreferences(row) : null;
}

/** Current stored preferences; defaults are returned, not persisted. */
export async function getPreferences(userId: string): Promise<UserPreferences> {
  return withUser(userId, async (client) => {
    const stored = await readPreferences(client, userId);
    return stored ?? { ...DEFAULT_PREFERENCES };
  });
}

/**
 * Upsert one or more preferences. Fields absent from the patch keep their
 * stored value; explicit nulls clear nullable fields.
 */
export async function updatePreferences(
  userId: string,
  patch: UserPreferencesPatch,
): Promise<UserPreferences> {
  const clean = normalizePatch(patch);
  return withUser(userId, async (client) => {
    if (!Object.keys(clean).length) {
      const stored = await readPreferences(client, userId);
      return stored ?? { ...DEFAULT_PREFERENCES };
    }

    const filter = "defaultCollectionFilter" in clean ? clean.defaultCollectionFilter : null;
    if (filter) {
      const visible = await client.query(
        "select 1 from collections where id = $1::uuid limit 1",
        [filter],
      );
      if (!visible.rows[0]) throw invalid("Default collection filter is not available.");
    }

    const current = (await readPreferences(client, userId)) ?? DEFAULT_PREFERENCES;
    const next: UserPreferences = {
      material: "material" in clean ? clean.material ?? null : current.material,
      theme: clean.theme ?? current.theme,
      motion: clean.motion ?? current.motion,
      indexSort: clean.indexSort ?? current.indexSort,
      readerScale: clean.readerScale ?? current.readerScale,
      readerMode: clean.readerMode ?? current.readerMode,
      defaultCollectionFilter:
        "defaultCollectionFilter" in clean
          ? clean.defaultCollectionFilter ?? null
          : current.defaultCollectionFilter,
      updatedAt: current.updatedAt,
    };

    const result = await client.query<PreferenceRow>(
      `insert into user_preferences
         (user_id, material, theme, motion, index_sort, reader_scale, reader_mode,
          default_collection_filter, updated_at)
       values ($1::uuid, $2, $3, $4, $5, $6, $7, $8::uuid, now())
       on conflict (user_id) do update
         set material = excluded.material,
             theme = excluded.theme,
             motion = excluded.motion,
             index_sort = excluded.index_sort,
             reader_scale = excluded.reader_scale,
             reader_mode = excluded.reader_mode,
             default_collection_filter = excluded.default_collection_filter,
             updated_at = now()
       returning material, theme, motion, index_sort, reader_scale, reader_mode,
                 default_collection_filter, updated_at`,
      [
        userId,
        next.material,
        next.theme,
        next.motion,
        next.indexSort,
        next.readerScale,
        next.readerMode,
        next.defaultCollectionFilter,
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("preferences upsert returned no row");
    return mapPreferences(row);
  });
}

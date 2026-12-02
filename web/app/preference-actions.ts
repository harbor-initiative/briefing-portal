"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "zod";
import { appOrigin } from "@/lib/env";
import { ApiError } from "@/lib/http";
import { isMaterialSlug } from "@/lib/materials";
import {
  INDEX_SORTS,
  PREFERENCE_MOTIONS,
  PREFERENCE_THEMES,
  READER_MODES,
  READER_SCALE_MAX,
  READER_SCALE_MIN,
  updatePreferences,
  type UserPreferencesPatch,
} from "@/lib/preferences";
import { getSessionUser } from "@/lib/session";
import { MATERIAL_COOKIE, MOTION_COOKIE, THEME_COOKIE } from "@/lib/theme";

export type PreferenceActionState = {
  error?: string;
  ok?: string;
};

const UUID = z.string().uuid("Choose a collection that exists.");

const PATCH_SCHEMA = z.object({
  material: z
    .string()
    .trim()
    .max(64, "Material name is too long.")
    .regex(/^[a-z][a-z0-9-]*$/, "Material name is not valid.")
    .nullable()
    .optional(),
  theme: z.enum(PREFERENCE_THEMES).optional(),
  motion: z.enum(PREFERENCE_MOTIONS).optional(),
  indexSort: z.enum(INDEX_SORTS).optional(),
  readerScale: z
    .number()
    .min(READER_SCALE_MIN, `Reader scale must be at least ${READER_SCALE_MIN}.`)
    .max(READER_SCALE_MAX, `Reader scale must be at most ${READER_SCALE_MAX}.`)
    .optional(),
  readerMode: z.enum(READER_MODES).optional(),
  defaultCollectionFilter: UUID.nullable().optional(),
});

function readField(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value.trim() : "";
}

/** Cookie flags mirrored by the appearance cookie reads in `lib/theme.ts`. */
function cookieOptions() {
  return {
    sameSite: "lax" as const,
    secure: appOrigin().startsWith("https://"),
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  };
}

function actionError(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof z.ZodError) return error.issues[0]?.message ?? "Check the form and try again.";
  console.error("preferences action failed", error);
  return "Preferences could not be saved. Try again.";
}

/**
 * Persist the member's appearance and reading preferences. The database is the
 * source of truth; cookies only mirror the values the root layout needs before
 * the next database read.
 */
export async function savePreferencesAction(
  _previous: PreferenceActionState,
  formData: FormData,
): Promise<PreferenceActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  try {
    const input: Record<string, unknown> = {};
    if (formData.has("material")) {
      const material = readField(formData, "material");
      input.material = material ? material : null;
    }
    if (formData.has("theme")) input.theme = readField(formData, "theme");
    if (formData.has("motion")) input.motion = readField(formData, "motion");
    if (formData.has("indexSort")) input.indexSort = readField(formData, "indexSort");
    if (formData.has("readerScale")) {
      input.readerScale = Number(readField(formData, "readerScale"));
    }
    if (formData.has("readerMode")) input.readerMode = readField(formData, "readerMode");
    if (formData.has("defaultCollectionFilter")) {
      const collection = readField(formData, "defaultCollectionFilter");
      input.defaultCollectionFilter = collection ? collection : null;
    }

    const parsed = PATCH_SCHEMA.parse(input);
    if (parsed.material && !isMaterialSlug(parsed.material)) {
      return { error: "Choose a material from the list." };
    }
    const patch: UserPreferencesPatch = { ...parsed };
    const preferences = await updatePreferences(user.id, patch);

    const store = await cookies();
    const options = { httpOnly: true, ...cookieOptions() };

    // The theme toggle mirrors this cookie before its server round-trip so the
    // next first paint is already correct, so this one cookie cannot be
    // httpOnly. It carries only the public theme choice.
    store.set(THEME_COOKIE, preferences.theme, { ...options, httpOnly: false });
    if (preferences.material) {
      store.set(MATERIAL_COOKIE, preferences.material, options);
    } else {
      store.delete(MATERIAL_COOKIE);
    }
    if (preferences.motion === "system") {
      store.delete(MOTION_COOKIE);
    } else {
      store.set(MOTION_COOKIE, preferences.motion, options);
    }

    revalidatePath("/", "layout");
    revalidatePath("/you");
    revalidatePath("/collections");
    return { ok: "Preferences saved." };
  } catch (error) {
    return { error: actionError(error) };
  }
}

/**
 * Persist only the theme choice. The client toggle updates the document and
 * cookie immediately for first paint, then calls this to make the database the
 * source of truth across devices. An unauthenticated host (or a lost session)
 * gets a truthful failure rather than a fake success.
 */
export async function saveThemeAction(theme: string): Promise<PreferenceActionState> {
  const parsed = z.enum(PREFERENCE_THEMES).safeParse(theme);
  if (!parsed.success) {
    return { error: "Choose System, Light, or Dark." };
  }

  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  try {
    const preferences = await updatePreferences(user.id, { theme: parsed.data });
    const store = await cookies();
    // Same flags as the theme cookie written by `savePreferencesAction`; it
    // cannot be httpOnly because the client toggle mirrors it for first paint.
    store.set(THEME_COOKIE, preferences.theme, {
      ...cookieOptions(),
      httpOnly: false,
    });

    revalidatePath("/", "layout");
    return { ok: "Theme saved." };
  } catch (error) {
    return { error: actionError(error) };
  }
}

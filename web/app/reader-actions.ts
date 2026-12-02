"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "zod";
import {
  createAnnotation,
  deleteAnnotation,
  moderateSharedAnnotation,
  promoteBlockNote,
  updateAnnotation,
} from "@/lib/annotations";
import { appOrigin } from "@/lib/env";
import { ApiError } from "@/lib/http";
import {
  READER_SCALE_MAX,
  READER_SCALE_MIN,
  READER_MODES,
  updatePreferences,
  type PreferenceTheme,
  type ReaderMode,
} from "@/lib/preferences";
import { getSessionUser } from "@/lib/session";
import { THEME_COOKIE } from "@/lib/theme";

/**
 * Reader mutations that must not live in the agent/API action surface.
 *
 * Every action is scoped to the signed-in member: the annotation modules
 * enforce "own row" and "semantic item only" again in SQL, so a crafted form
 * cannot annotate legacy or interactive content or edit another member's note.
 */

export type ReaderActionState = {
  error?: string;
  ok?: string;
};

export type ReaderPreferenceState = {
  error?: string;
  ok?: boolean;
};

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9-]*$/i;

const TARGET = z.object({
  slug: z.string().trim().min(1, "Missing item.").max(200).regex(SLUG, "Invalid item."),
  itemId: z.string().regex(UUID, "Invalid item."),
});

const ANNOTATION_BODY_MAX = 10_000;

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function message(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  return "That change did not save. Try again.";
}

function revalidateReader(slug: string): void {
  revalidatePath(`/b/${slug}`);
  revalidatePath("/today");
}

export async function createAnnotationAction(
  _previous: ReaderActionState,
  formData: FormData,
): Promise<ReaderActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const parsed = TARGET.extend({
    changesetId: z.string().regex(UUID, "Invalid changeset."),
    blockId: z.string().trim().min(1, "A block is required.").max(200),
    kind: z.enum(["highlight", "note"]),
    body: z.string().max(ANNOTATION_BODY_MAX).optional(),
    visibility: z.enum(["private", "members"]).default("private"),
  }).safeParse({
    slug: field(formData, "slug"),
    itemId: field(formData, "itemId"),
    changesetId: field(formData, "changesetId"),
    blockId: field(formData, "blockId"),
    kind: field(formData, "kind") || "highlight",
    body: field(formData, "body"),
    visibility: field(formData, "visibility") || "private",
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Check the annotation and try again." };
  }

  try {
    await createAnnotation(user.id, {
      itemId: parsed.data.itemId,
      changesetId: parsed.data.changesetId,
      blockId: parsed.data.blockId,
      kind: parsed.data.kind,
      body: parsed.data.body,
      visibility: parsed.data.visibility,
    });
    revalidateReader(parsed.data.slug);
    return { ok: "Annotation saved." };
  } catch (error) {
    return { error: message(error) };
  }
}

/**
 * One form action for edit, delete, promote and owner moderation so a row
 * needs a single `useActionState`. The SQL layer checks ownership and owner
 * scope on each operation.
 */
export async function annotationRowAction(
  _previous: ReaderActionState,
  formData: FormData,
): Promise<ReaderActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const parsed = TARGET.extend({
    annotationId: z.string().regex(UUID, "Invalid annotation."),
    intent: z.enum(["update", "delete", "promote", "moderate"]),
    body: z.string().max(ANNOTATION_BODY_MAX).optional(),
    visibility: z.enum(["private", "members"]).optional(),
    reason: z.string().max(500).optional(),
  }).safeParse({
    slug: field(formData, "slug"),
    itemId: field(formData, "itemId"),
    annotationId: field(formData, "annotationId"),
    intent: field(formData, "intent"),
    body: field(formData, "body"),
    visibility: field(formData, "visibility") || undefined,
    reason: field(formData, "reason"),
  });
  if (!parsed.success) {
    return { error: parsed.error.issues[0]?.message ?? "Check the change and try again." };
  }

  try {
    if (parsed.data.intent === "delete") {
      await deleteAnnotation(user.id, parsed.data.annotationId);
      revalidateReader(parsed.data.slug);
      return { ok: "Annotation deleted." };
    }
    if (parsed.data.intent === "promote") {
      await promoteBlockNote(user.id, parsed.data.annotationId);
      revalidateReader(parsed.data.slug);
      return { ok: "Moved to document notes." };
    }
    if (parsed.data.intent === "moderate") {
      if (!parsed.data.reason?.trim()) return { error: "A moderation reason is required." };
      await moderateSharedAnnotation(user.id, parsed.data.annotationId, parsed.data.reason);
      revalidateReader(parsed.data.slug);
      return { ok: "Shared annotation removed." };
    }

    await updateAnnotation(user.id, parsed.data.annotationId, {
      body: parsed.data.body,
      visibility: parsed.data.visibility,
    });
    revalidateReader(parsed.data.slug);
    return { ok: "Annotation updated." };
  } catch (error) {
    return { error: message(error) };
  }
}

/**
 * Reader mode is remembered per member. The route replaces `?mode=` so the
 * current document, sheets and scroll position are not abandoned.
 */
export async function setReaderModeAction(mode: ReaderMode): Promise<ReaderPreferenceState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!(READER_MODES as readonly string[]).includes(mode)) {
    return { error: "Unknown reading mode." };
  }
  try {
    await updatePreferences(user.id, { readerMode: mode });
    return { ok: true };
  } catch (error) {
    return { error: message(error) };
  }
}

/**
 * Theme is stored as a preference and mirrored into the appearance cookie so
 * the next page load starts in the chosen material. `system` is written as an
 * explicit value so the client theme toggle can show the stored choice; the
 * root layout resolves it before paint.
 */
export async function setReaderThemeAction(
  theme: PreferenceTheme,
): Promise<ReaderPreferenceState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  try {
    const preferences = await updatePreferences(user.id, { theme });
    const store = await cookies();
    store.set(THEME_COOKIE, preferences.theme, {
      // The theme toggle mirrors this cookie before its server round-trip so
      // the next first paint is already correct, so this one cookie cannot be
      // httpOnly. It carries only the public theme choice.
      httpOnly: false,
      sameSite: "lax" as const,
      secure: appOrigin().startsWith("https://"),
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });
    return { ok: true };
  } catch (error) {
    return { error: message(error) };
  }
}

export async function setReaderScaleAction(scale: number): Promise<ReaderPreferenceState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (
    !Number.isFinite(scale) ||
    scale < READER_SCALE_MIN ||
    scale > READER_SCALE_MAX
  ) {
    return { error: "Reader size is outside the allowed range." };
  }
  try {
    await updatePreferences(user.id, { readerScale: scale });
    return { ok: true };
  } catch (error) {
    return { error: message(error) };
  }
}

"use server";

import { revalidatePath } from "next/cache";
import { cookies } from "next/headers";
import { z } from "zod";
import { signOut } from "@/lib/auth";
import { createAgentKey, revokeAgentKey } from "@/lib/agent-keys";
import {
  AgentIdentityNameTakenError,
  createAgentIdentity,
  findAgentIdentity,
} from "@/lib/agent-identities";
import { withUser } from "@/lib/db";
import { appOrigin } from "@/lib/env";
import { readAgentKeysEnv } from "@/lib/gates";
import { isMaterialSlug } from "@/lib/materials";
import {
  addNote,
  archiveItem,
  createAgentRequest,
  createSavedView,
  createShareLink,
  deleteNote,
  deleteSavedView,
  duplicateSavedView,
  getAgentGate,
  grantAgentKeyItem,
  markInboxHandled,
  publishItem,
  renameSavedView,
  revokeAgentKeyGrant,
  revokeShare,
  rollbackItem,
  saveReadState,
  setImportAllow,
  setSavedViewPinned,
  setSavedViewShared,
  setSourceDateHonor,
  unpublishItem,
} from "@/lib/queries";
import { isScope, normalizeScopes } from "@/lib/scopes";
import { getSessionUser } from "@/lib/session";
import { MATERIAL_COOKIE, THEME_COOKIE } from "@/lib/theme";

export type FormState = {
  error?: string;
  ok?: boolean;
};

export type ShareActionState = {
  error?: string;
  url?: string;
};

export type CreateKeyState = {
  error?: string;
  secret?: string;
  keyName?: string;
  scopes?: string[];
};

export type GateActionState = {
  error?: string;
  ok?: string;
};

export type ShareListState = {
  error?: string;
  ok?: string;
};

export type ItemActionState = {
  error?: string;
  ok?: string;
};

export type GrantActionState = {
  error?: string;
  ok?: string;
};

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function issue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form and try again.";
}

const SLUG = z
  .string()
  .trim()
  .min(1, "Missing item.")
  .max(200, "Invalid item.")
  .regex(/^[a-z0-9][a-z0-9-]*$/i, "Invalid item.");

const UUID = z.string().uuid("Invalid reference.");

const NOTE_BODY = z
  .string()
  .trim()
  .min(1, "Write a note first.")
  .max(5000, "Notes are limited to 5000 characters.");

const PROMPT = z
  .string()
  .trim()
  .min(10, "Describe the work in at least 10 characters.")
  .max(4000, "Requests are limited to 4000 characters.");

export async function updateAppearanceAction(formData: FormData): Promise<void> {
  const parsed = z
    .object({
      theme: z.enum(["light", "dark"]),
      material: z.string(),
    })
    .safeParse({ theme: field(formData, "theme"), material: field(formData, "material") });
  if (!parsed.success || !isMaterialSlug(parsed.data.material)) return;

  const store = await cookies();
  const options = {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: appOrigin().startsWith("https://"),
    path: "/",
    maxAge: 60 * 60 * 24 * 365,
  };
  store.set(THEME_COOKIE, parsed.data.theme, options);
  store.set(MATERIAL_COOKIE, parsed.data.material, options);
  revalidatePath("/", "layout");
}

export async function signOutAction(): Promise<void> {
  await signOut({ redirectTo: "/login" });
}

export async function addNoteAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const parsed = z
    .object({ slug: SLUG, itemId: UUID, body: NOTE_BODY })
    .safeParse({
      slug: field(formData, "slug"),
      itemId: field(formData, "itemId"),
      body: field(formData, "body"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await addNote(user.id, parsed.data.itemId, parsed.data.body);
  } catch {
    return { error: "Could not save the note. The database may be unavailable." };
  }
  revalidatePath(`/b/${parsed.data.slug}`);
  return { ok: true };
}

export async function deleteNoteAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user) return;
  const parsed = z
    .object({ slug: SLUG, noteId: UUID })
    .safeParse({ slug: field(formData, "slug"), noteId: field(formData, "noteId") });
  if (!parsed.success) return;

  await deleteNote(user.id, parsed.data.noteId);
  revalidatePath(`/b/${parsed.data.slug}`);
}

export async function saveProgressAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user) return;
  const parsed = z
    .object({
      slug: SLUG,
      itemId: UUID,
      progress: z.coerce.number().min(0).max(1),
      position: z.string().max(500).optional(),
    })
    .safeParse({
      slug: field(formData, "slug"),
      itemId: field(formData, "itemId"),
      progress: field(formData, "progress"),
      position: field(formData, "position") || undefined,
    });
  if (!parsed.success) return;

  await saveReadState(user.id, parsed.data.itemId, parsed.data.progress, parsed.data.position ?? null);
  revalidatePath("/today");
  revalidatePath(`/b/${parsed.data.slug}`);
}

export async function mintShareAction(
  _previous: ShareActionState,
  formData: FormData,
): Promise<ShareActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const parsed = z
    .object({
      slug: SLUG,
      itemId: UUID,
      days: z.coerce.number().refine((days) => [1, 7, 14, 90].includes(days), "Choose a valid expiry."),
      singleUse: z.boolean(),
    })
    .safeParse({
      slug: field(formData, "slug"),
      itemId: field(formData, "itemId"),
      days: field(formData, "days"),
      singleUse: field(formData, "singleUse") === "on",
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    const share = await createShareLink(user.id, parsed.data.itemId, {
      days: parsed.data.days,
      singleUse: parsed.data.singleUse,
    });
    revalidatePath(`/b/${parsed.data.slug}`);
    return { url: `${appOrigin()}/a/${share.token}` };
  } catch {
    return { error: "Could not mint a share link. Your account may not be allowed to share this item." };
  }
}

export async function createRequestAction(
  _previous: FormState,
  formData: FormData,
): Promise<FormState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can queue an agent request." };

  const parsed = z
    .object({
      agentKeyId: UUID,
      patternId: z.union([UUID, z.literal("")]),
      theme: z.string().max(40),
      prompt: PROMPT,
    })
    .safeParse({
      agentKeyId: field(formData, "agentKeyId"),
      patternId: field(formData, "patternId"),
      theme: field(formData, "theme"),
      prompt: field(formData, "prompt"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await createAgentRequest(user.id, {
      agentKeyId: parsed.data.agentKeyId,
      patternId: parsed.data.patternId || null,
      theme: parsed.data.theme || null,
      prompt: parsed.data.prompt,
    });
  } catch {
    return { error: "Could not queue the request. The database may be unavailable." };
  }
  revalidatePath("/workbench");
  return { ok: true };
}

export async function publishDraftAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user?.isOwner) return;
  const parsed = z.object({ slug: SLUG }).safeParse({ slug: field(formData, "slug") });
  if (!parsed.success) return;
  await publishItem(user.id, parsed.data.slug);
  revalidatePath("/");
  revalidatePath("/workbench");
  revalidatePath(`/b/${parsed.data.slug}`);
}

export async function saveImportAllowAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user?.isOwner) return;
  const raw = field(formData, "allow");
  const prefixes = raw
    .split(/[\n,]+/)
    .map((prefix) => prefix.trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  const invalid = prefixes.find((prefix) =>
    prefix.split("/").some((part) => part === ".." || part === "." || part === "" || part.includes("\\")),
  );
  if (invalid) return;
  await setImportAllow(user.id, [...new Set(prefixes)]);
  revalidatePath("/workbench");
}

export async function markInboxHandledAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user) return;
  const parsed = z.object({ eventId: UUID }).safeParse({ eventId: field(formData, "eventId") });
  if (!parsed.success) return;

  await markInboxHandled(user.id, parsed.data.eventId);
  revalidatePath("/workbench");
}

export async function createKeyAction(
  _previous: CreateKeyState,
  formData: FormData,
): Promise<CreateKeyState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can create agent keys." };

  const gate = await getAgentGate(user.id).catch(() => null);
  if (!gate) {
    return { error: "Could not read the agent-key gate. The database may be unavailable." };
  }
  if (!gate.open) {
    return { error: "Agent keys are closed until the owner opens the gate." };
  }

  const parsed = z
    .object({
      name: z.string().trim().min(2, "Name the key.").max(80, "Keep the name under 80 characters."),
      expiryDays: z.coerce.number().int().refine((value) => [0, 30, 90, 365].includes(value), "Choose a valid expiry."),
    })
    .safeParse({
      name: field(formData, "name"),
      // 30 days is the product default; no-expiry must be chosen explicitly.
      expiryDays: field(formData, "expiryDays") || "30",
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  const selectedScopes = formData
    .getAll("scopes")
    .filter((scope): scope is string => typeof scope === "string")
    .filter(isScope);
  // Clearing every box, or sending only unknown values, must yield a read-only
  // key. Passing an empty list to normalizeScopes would expand to the broader
  // default set (content, assets, inbox), so request the baseline explicitly.
  const scopes = normalizeScopes(selectedScopes.length === 0 ? ["read"] : selectedScopes);
  const expiresAt =
    parsed.data.expiryDays > 0
      ? new Date(Date.now() + parsed.data.expiryDays * 24 * 60 * 60 * 1000)
      : undefined;

  // 0019: every key points at a durable identity. The form either selects an
  // existing identity or names a new one inline; exactly one of the two wins.
  const identityIdValue = field(formData, "identityId");
  const identityNameValue = field(formData, "identityName").trim();
  let agentIdentityId: string;
  if (identityNameValue) {
    // The column check is 1..200 (0019); the form matched the upper bound and
    // wrongly rejected one-character names, which the database accepts.
    if (identityNameValue.length > 200) {
      return { error: "Keep the identity name within 200 characters." };
    }
    try {
      const identity = await createAgentIdentity(user.id, identityNameValue);
      agentIdentityId = identity.id;
    } catch (error) {
      if (error instanceof AgentIdentityNameTakenError) {
        return {
          error:
            "An identity with that name already exists. Select it, or choose another name.",
        };
      }
      return {
        error: "Could not create the identity. The database may be unavailable.",
      };
    }
  } else if (identityIdValue) {
    // Validate before the query: a malformed value would otherwise reach
    // `where id = $1::uuid` and raise 22P02 outside the try below. The form
    // answers with the same error it uses for a missing identity.
    const parsedIdentityId = UUID.safeParse(identityIdValue);
    if (!parsedIdentityId.success) {
      return { error: "That identity no longer exists. Choose another." };
    }
    const identity = await findAgentIdentity(user.id, parsedIdentityId.data);
    if (!identity) {
      return { error: "That identity no longer exists. Choose another." };
    }
    agentIdentityId = identity.id;
  } else {
    return { error: "Choose an identity, or name a new one." };
  }

  try {
    const key = await createAgentKey(
      user.id,
      parsed.data.name,
      scopes,
      agentIdentityId,
      expiresAt,
    );
    revalidatePath("/you/keys");
    return { secret: key.secret, keyName: parsed.data.name, scopes: key.scopes };
  } catch {
    return { error: "Could not create the key. The database may be unavailable." };
  }
}

export async function revokeKeyAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user?.isOwner) return;
  const parsed = z.object({ keyId: UUID }).safeParse({ keyId: field(formData, "keyId") });
  if (!parsed.success) return;

  await revokeAgentKey(user.id, parsed.data.keyId);
  revalidatePath("/you/keys");
}

// ---------------------------------------------------------------------------
// Agent-key gate (requirement)
// ---------------------------------------------------------------------------

/**
 * The commit the running server was built from. The browser never supplies it;
 * the form echoes it and the action compares it with this value.
 */
function runningCommit(): string {
  return (
    process.env.VERCEL_GIT_COMMIT_SHA ??
    process.env.GIT_COMMIT_SHA ??
    process.env.GITHUB_SHA ??
    process.env.SOURCE_VERSION ??
    process.env.COMMIT_SHA ??
    ""
  ).trim();
}

/**
 * The gate is never opened implicitly. The owner must acknowledge the gate
 * evidence, the deploy flag must already allow keys, and the commit recorded in
 * `access_log` is the commit the running server was built from, not a value
 * supplied by the browser.
 */
export async function openAgentGateAction(
  _previous: GateActionState,
  formData: FormData,
): Promise<GateActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can open the agent-key gate." };

  const current = runningCommit();
  if (!current) {
    return {
      error:
        "The running commit is unknown because neither VERCEL_GIT_COMMIT_SHA nor GIT_COMMIT_SHA is set. The gate cannot record which build it opened on.",
    };
  }
  if (!readAgentKeysEnv()) {
    return {
      error:
        "AGENT_KEYS_ALLOWED is not set for this deployment. Opening the instance setting alone would leave agent keys closed, so nothing was changed.",
    };
  }

  const parsed = z
    .object({
      commit: z.string().trim().min(7, "The gate commit is missing.").max(64, "Invalid commit."),
      acknowledge: z
        .string()
        .refine((value) => value === "on", "Confirm the gate evidence before opening."),
    })
    .safeParse({
      commit: field(formData, "commit"),
      acknowledge: field(formData, "acknowledge"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  if (parsed.data.commit !== current) {
    return { error: "The commit changed since this form loaded. Reload and confirm again." };
  }

  try {
    const enabled = await withUser(user.id, async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        "select app_set_agent_gate(true, $1) as enabled",
        [current],
      );
      return result.rows[0]?.enabled === true;
    });
    if (!enabled) {
      return {
        error:
          "The gate write did not open the gate. Setup may be incomplete; check the instance setting and try again.",
      };
    }
  } catch {
    return {
      error:
        "Could not open the gate. Setup must be complete, the owner must be signed in, and the database must be reachable.",
    };
  }

  revalidatePath("/you/keys");
  revalidatePath("/you");
  return { ok: `Agent keys are enabled for commit ${current}.` };
}

/**
 * Closing the gate is the containment direction. It needs no deploy flag and
 * no setup acknowledgement, but it still requires the owner, an explicit
 * confirmation, and the running commit so the audit row names the build that
 * closed it.
 */
export async function closeAgentGateAction(formData: FormData): Promise<void> {
  const user = await getSessionUser();
  if (!user?.isOwner) return;

  const current = runningCommit();
  if (!current) return;

  const parsed = z
    .object({
      commit: z.string().trim().min(7, "The gate commit is missing.").max(64, "Invalid commit."),
      confirm: z
        .string()
        .refine((value) => value === "on", "Confirm closing the agent-key gate."),
    })
    .safeParse({
      commit: field(formData, "commit"),
      confirm: field(formData, "confirm"),
    });
  if (!parsed.success || parsed.data.commit !== current) return;

  try {
    await withUser(user.id, async (client) => {
      const result = await client.query<{ enabled: boolean }>(
        "select app_set_agent_gate(false, $1) as enabled",
        [current],
      );
      if (result.rows[0]?.enabled !== false) throw new Error("agent gate did not close");
    });
  } catch {
    return;
  }

  revalidatePath("/you/keys");
  revalidatePath("/you");
}

// ---------------------------------------------------------------------------
// Owner item lifecycle and share revocation (requirement, requirement)
// ---------------------------------------------------------------------------

async function ownerItemMutation(
  formData: FormData,
  run: (userId: string, slug: string) => Promise<string>,
  failure: string,
): Promise<ItemActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can change an item's lifecycle." };

  const parsed = z.object({ slug: SLUG }).safeParse({ slug: field(formData, "slug") });
  if (!parsed.success) return { error: issue(parsed.error) };
  if (field(formData, "confirm") !== "on") {
    return { error: "Confirm the action before continuing." };
  }

  try {
    const ok = await run(user.id, parsed.data.slug);
    revalidatePath("/");
    revalidatePath("/workbench");
    revalidatePath(`/b/${parsed.data.slug}`);
    return { ok };
  } catch {
    return { error: failure };
  }
}

export async function unpublishItemAction(
  _previous: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  return ownerItemMutation(
    formData,
    async (userId, slug) => {
      await unpublishItem(userId, slug);
      return "Item unpublished. Existing share links and content tokens for it no longer serve.";
    },
    "Could not unpublish the item. It may already be a draft, or the database may be unavailable.",
  );
}

export async function archiveItemAction(
  _previous: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  return ownerItemMutation(
    formData,
    async (userId, slug) => {
      await archiveItem(userId, slug);
      return "Item archived. Existing share links and content tokens for it no longer serve.";
    },
    "Could not archive the item. It may already be archived, or the database may be unavailable.",
  );
}

/**
 * The item-page owner control for the per-item source-date switch (0020).
 *
 * The checkbox carries the desired state: checked means the item starts at
 * its original file date, unchecked means it starts at its arrival. Turning
 * the switch on requires a source time — the query refuses the write and the
 * UI disables the control when the item has none. No confirmation checkbox:
 * the action is reversible and moves no shares or tokens.
 */
export async function useSourceDateAction(
  _previous: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can change an item's source date." };

  const parsed = z.object({ slug: SLUG }).safeParse({ slug: field(formData, "slug") });
  if (!parsed.success) return { error: issue(parsed.error) };
  const honor = field(formData, "honor") === "on";

  try {
    await setSourceDateHonor(user.id, parsed.data.slug, honor);
    revalidatePath("/");
    revalidatePath("/workbench");
    revalidatePath(`/b/${parsed.data.slug}`);
    return {
      ok: honor
        ? "The item now starts at its original file date."
        : "The item now starts at its arrival date; the recorded source date was cleared.",
    };
  } catch {
    return {
      error:
        "Could not change the source date. The item may have no source file time, or the database may be unavailable.",
    };
  }
}

export async function rollbackItemAction(
  _previous: ItemActionState,
  formData: FormData,
): Promise<ItemActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can roll back an item." };

  const parsed = z
    .object({ slug: SLUG, changesetId: UUID })
    .safeParse({
      slug: field(formData, "slug"),
      changesetId: field(formData, "changesetId"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };
  if (field(formData, "confirm") !== "on") {
    return { error: "Confirm the rollback before continuing." };
  }

  try {
    const result = await rollbackItem(user.id, parsed.data.slug, parsed.data.changesetId);
    revalidatePath("/");
    revalidatePath("/workbench");
    revalidatePath(`/b/${parsed.data.slug}`);
    return {
      ok: result.changesetId
        ? `Rolled back as a new changeset (${result.changesetId}).`
        : "Rolled back as a new changeset.",
    };
  } catch {
    return {
      error:
        "Could not roll back. The changeset may not belong to this item, or the database may be unavailable.",
    };
  }
}

export async function revokeShareAction(
  _previous: ShareListState,
  formData: FormData,
): Promise<ShareListState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can revoke share links." };

  const parsed = z
    .object({ slug: SLUG, shareId: UUID })
    .safeParse({ slug: field(formData, "slug"), shareId: field(formData, "shareId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await revokeShare(user.id, parsed.data.shareId);
  } catch {
    return {
      error: "Could not revoke the link. It may already be revoked, or the database may be unavailable.",
    };
  }

  revalidatePath(`/b/${parsed.data.slug}`);
  revalidatePath("/workbench");
  return { ok: "Share link revoked." };
}

// ---------------------------------------------------------------------------
// Owner agent-key read grants (requirement)
// ---------------------------------------------------------------------------
// Grants confer read only. They never add share, publish or interactive rights.

export async function grantAgentKeyAction(
  _previous: GrantActionState,
  formData: FormData,
): Promise<GrantActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can grant item reads." };

  const parsed = z
    .object({ keyId: UUID, itemId: UUID })
    .safeParse({ keyId: field(formData, "keyId"), itemId: field(formData, "itemId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await grantAgentKeyItem(user.id, parsed.data.keyId, parsed.data.itemId);
  } catch {
    return { error: "Could not grant access. The key or item may no longer exist." };
  }

  revalidatePath("/you/keys");
  return { ok: "Read access granted. The key still needs the agent-key gate to be open." };
}

export async function revokeAgentKeyGrantAction(
  _previous: GrantActionState,
  formData: FormData,
): Promise<GrantActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };
  if (!user.isOwner) return { error: "Only the owner can revoke item reads." };

  const parsed = z
    .object({ keyId: UUID, itemId: UUID })
    .safeParse({ keyId: field(formData, "keyId"), itemId: field(formData, "itemId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await revokeAgentKeyGrant(user.id, parsed.data.keyId, parsed.data.itemId);
  } catch {
    return { error: "Could not revoke access. The grant may already be gone." };
  }

  revalidatePath("/you/keys");
  return { ok: "Read access revoked." };
}

// ---------------------------------------------------------------------------
// Saved views
// ---------------------------------------------------------------------------

export type SavedViewActionState = {
  error?: string;
  ok?: string;
};

const SAVED_VIEW_FILTER_KEYS = ["q", "category", "type"] as const;

function savedViewQueryFromForm(formData: FormData): Record<string, string> {
  const query: Record<string, string> = {};
  for (const key of SAVED_VIEW_FILTER_KEYS) {
    const value = field(formData, key).trim().slice(0, 200);
    if (value) query[key] = value;
  }
  return query;
}

function postgresErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

/**
 * One action for the saved-view controls. The operation is explicit in the
 * form; every branch re-checks the session, scopes the mutation to the member
 * (the query helper also filters by `user_id`), and revalidates the two places
 * a saved view appears: Search and Today's pinned strip.
 */
export async function savedViewAction(
  _previous: SavedViewActionState,
  formData: FormData,
): Promise<SavedViewActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const op = field(formData, "op");
  try {
    switch (op) {
      case "create": {
        const parsed = z
          .object({
            name: z
              .string()
              .trim()
              .min(1, "Name the view.")
              .max(80, "Keep the name under 80 characters."),
          })
          .safeParse({ name: field(formData, "name") });
        if (!parsed.success) return { error: issue(parsed.error) };

        await createSavedView(user.id, {
          name: parsed.data.name,
          query: savedViewQueryFromForm(formData),
          shared: field(formData, "shared") === "on",
        });
        revalidatePath("/search");
        revalidatePath("/today");
        return { ok: "Saved view created." };
      }

      case "pin":
      case "unpin": {
        const parsed = z.object({ id: UUID }).safeParse({ id: field(formData, "id") });
        if (!parsed.success) return { error: issue(parsed.error) };
        await setSavedViewPinned(user.id, parsed.data.id, op === "pin");
        revalidatePath("/search");
        revalidatePath("/today");
        return { ok: op === "pin" ? "View pinned to Today." : "View unpinned." };
      }

      case "rename": {
        const parsed = z
          .object({
            id: UUID,
            name: z
              .string()
              .trim()
              .min(1, "Name the view.")
              .max(80, "Keep the name under 80 characters."),
          })
          .safeParse({ id: field(formData, "id"), name: field(formData, "name") });
        if (!parsed.success) return { error: issue(parsed.error) };
        await renameSavedView(user.id, parsed.data.id, parsed.data.name);
        revalidatePath("/search");
        revalidatePath("/today");
        return { ok: "View renamed." };
      }

      case "duplicate": {
        const parsed = z.object({ id: UUID }).safeParse({ id: field(formData, "id") });
        if (!parsed.success) return { error: issue(parsed.error) };
        await duplicateSavedView(user.id, parsed.data.id);
        revalidatePath("/search");
        revalidatePath("/today");
        return { ok: "View duplicated." };
      }

      case "delete": {
        const parsed = z.object({ id: UUID }).safeParse({ id: field(formData, "id") });
        if (!parsed.success) return { error: issue(parsed.error) };
        await deleteSavedView(user.id, parsed.data.id);
        revalidatePath("/search");
        revalidatePath("/today");
        return { ok: "View deleted." };
      }

      case "share":
      case "unshare": {
        const parsed = z.object({ id: UUID }).safeParse({ id: field(formData, "id") });
        if (!parsed.success) return { error: issue(parsed.error) };
        await setSavedViewShared(user.id, parsed.data.id, op === "share");
        revalidatePath("/search");
        revalidatePath("/today");
        return {
          ok: op === "share" ? "View marked as shared." : "Shared marker removed.",
        };
      }

      default:
        return { error: "Unknown saved-view action." };
    }
  } catch (error) {
    if (postgresErrorCode(error) === "23505") {
      return { error: "A saved view with that name already exists." };
    }
    return {
      error: "Could not update saved views. The database may be unavailable.",
    };
  }
}

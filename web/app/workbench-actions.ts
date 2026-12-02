"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { listAgentKeys } from "@/lib/agent-keys";
import {
  APPROVAL_ACTIONS,
  APPROVAL_MODES,
  decideApproval,
  setActionPolicy,
  type ActionPolicy,
  type ApprovalDecision,
  type ApprovalMode,
} from "@/lib/approvals";
import { withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";
import { isMaterialSlug } from "@/lib/materials";
import {
  answerOwnerForm,
  getOwnerForm,
  type FormAnswer,
} from "@/lib/forms";
import {
  archiveItem,
  createAgentRequest,
  deleteDrafts,
  getOwnerDraftsBySlugs,
  markInboxHandled,
  publishDraftOnce,
  publishItem,
} from "@/lib/queries";
import { getSessionUser } from "@/lib/session";
import { storageDelete } from "@/lib/storage";
import { readWorkbenchVisibility, workbenchAccess } from "@/lib/settings";

export type WorkbenchActionState = {
  error?: string;
  ok?: string;
  details?: string[];
};

const SLUG = z
  .string()
  .trim()
  .min(1, "Missing item.")
  .max(200, "Invalid item.")
  .regex(/^[a-z0-9][a-z0-9-]*$/i, "Invalid item.");

const UUID = z.string().uuid("Invalid reference.");
const PROMPT = z
  .string()
  .trim()
  .min(10, "Describe the change in at least 10 characters.")
  .max(4000, "Requests are limited to 4000 characters.");

function field(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === "string" ? value : "";
}

function issue(error: z.ZodError): string {
  return error.issues[0]?.message ?? "Check the form and try again.";
}

async function owner() {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." } as const;
  if (!user.isOwner) return { error: "Only the owner can do that." } as const;
  return { user } as const;
}

function revalidateWorkbench(): void {
  revalidatePath("/workbench");
  revalidatePath("/operations");
  revalidatePath("/");
}

export async function publishDraftWorkbenchAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z.object({ slug: SLUG }).safeParse({ slug: field(formData, "slug") });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await publishItem(session.user.id, parsed.data.slug);
  } catch {
    return { error: "Could not publish. The draft may have no changeset, or the database is unavailable." };
  }
  revalidateWorkbench();
  revalidatePath(`/b/${parsed.data.slug}`);
  return { ok: "Published. The item is now in the library." };
}

/**
 * Bulk publish. Client slugs are only a selection hint: the action re-reads
 * the owner's drafts under their own session and publishes just the
 * intersection, so stale, non-draft, or forged slugs are skipped.
 */
export async function publishDraftsWorkbenchAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .array(SLUG)
    .min(1, "Select at least one draft.")
    .max(50, "Publish at most 50 drafts at a time.")
    .safeParse(formData.getAll("slug"));
  if (!parsed.success) return { error: issue(parsed.error) };

  const submitted = [...new Set(parsed.data)];
  const fresh = await getOwnerDraftsBySlugs(session.user.id, submitted).catch(() => null);
  if (!fresh) {
    return { error: "Could not re-read your drafts. Nothing was published. Try again." };
  }
  const drafts = new Map(fresh.map((item) => [item.slug, item]));

  const details: string[] = [];
  const published: string[] = [];

  for (const slug of submitted) {
    const draft = drafts.get(slug);
    if (!draft) {
      details.push(`Skipped ${slug}: it is no longer a draft.`);
      continue;
    }
    if (!draft.currentChangesetId) {
      details.push(`Failed ${draft.title} (${slug}): the draft has no changeset.`);
      continue;
    }
    try {
      const didPublish = await publishDraftOnce(session.user.id, slug);
      if (didPublish) {
        published.push(slug);
        details.push(`Published ${draft.title} (${slug}).`);
      } else {
        details.push(`Skipped ${draft.title} (${slug}): it is no longer a draft.`);
      }
    } catch {
      details.push(
        `Failed ${draft.title} (${slug}): the database is unavailable.`,
      );
    }
  }

  revalidateWorkbench();
  for (const slug of published) revalidatePath(`/b/${slug}`);

  if (published.length === 0) {
    return {
      error: `Nothing was published. All ${submitted.length} selected ${
        submitted.length === 1 ? "draft was" : "drafts were"
      } skipped or failed.`,
      details,
    };
  }

  return {
    ok: `Published ${published.length} of ${submitted.length} selected ${
      submitted.length === 1 ? "draft" : "drafts"
    }.${published.length < submitted.length ? " See the details below." : ""}`,
    details,
  };
}

export async function deleteDraftsWorkbenchAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .array(SLUG)
    .min(1, "Select at least one draft.")
    .max(50, "Delete at most 50 drafts at a time.")
    .safeParse(formData.getAll("slug"));
  if (!parsed.success) return { error: issue(parsed.error) };

  let deletion: Awaited<ReturnType<typeof deleteDrafts>>;
  try {
    deletion = await deleteDrafts(session.user.id, parsed.data);
  } catch {
    return { error: "Could not delete the drafts. Nothing was changed. Try again." };
  }

  const cleanup = await Promise.allSettled(
    deletion.blobKeys.map((key) => storageDelete(key)),
  );
  const failedBlobs = cleanup.filter((result) => result.status === "rejected").length;
  const details = deletion.skipped.map(
    (slug) => `Skipped ${slug}: it is no longer a draft.`,
  );
  if (failedBlobs > 0) {
    details.push(
      `${failedBlobs} stored file${failedBlobs === 1 ? "" : "s"} could not be removed.`,
    );
  }

  revalidateWorkbench();
  for (const draft of deletion.deleted) revalidatePath(`/b/${draft.slug}`);

  if (deletion.deleted.length === 0) {
    return {
      error: `Nothing was deleted. All ${parsed.data.length} selected ${
        parsed.data.length === 1 ? "draft was" : "drafts were"
      } skipped.`,
      details,
    };
  }

  return {
    ok: `Deleted ${deletion.deleted.length} of ${parsed.data.length} selected ${
      parsed.data.length === 1 ? "draft" : "drafts"
    }.${deletion.deleted.length < parsed.data.length ? " See the details below." : ""}`,
    details,
  };
}

export async function archiveWorkbenchItemAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z.object({ slug: SLUG }).safeParse({ slug: field(formData, "slug") });
  if (!parsed.success) return { error: issue(parsed.error) };
  if (field(formData, "confirm") !== "on") {
    return { error: "Confirm the archive before continuing." };
  }

  try {
    await archiveItem(session.user.id, parsed.data.slug);
  } catch {
    return { error: "Could not archive. The item may already be archived, or the database is unavailable." };
  }
  revalidateWorkbench();
  revalidatePath(`/b/${parsed.data.slug}`);
  return { ok: "Archived. Existing share links and content tokens no longer serve." };
}

export async function requestChangesAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .object({ slug: SLUG, prompt: PROMPT, keyId: z.string().trim() })
    .safeParse({
      slug: field(formData, "slug"),
      prompt: field(formData, "prompt"),
      keyId: field(formData, "keyId"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  const keys = await listAgentKeys(session.user.id, true);
  const key = parsed.data.keyId
    ? keys.find((entry) => entry.id === parsed.data.keyId)
    : keys[0];
  if (!key) {
    return { error: "Create an active agent key in You before requesting changes." };
  }

  try {
    await createAgentRequest(session.user.id, {
      patternId: null,
      theme: null,
      agentKeyId: key.id,
      prompt: `Change request for /b/${parsed.data.slug}\n\n${parsed.data.prompt}`,
    });
  } catch {
    return { error: "Could not queue the request. The database may be unavailable." };
  }
  revalidateWorkbench();
  return { ok: "Change request queued for the agent." };
}

export async function markInboxHandledWorkbenchAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  const parsed = z.object({ eventId: UUID }).safeParse({ eventId: field(formData, "eventId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  try {
    await markInboxHandled(user.id, parsed.data.eventId);
  } catch {
    return { error: "Could not mark the event handled." };
  }
  revalidateWorkbench();
  return { ok: "Marked handled." };
}

export async function decideApprovalAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .object({
      approvalId: UUID,
      decision: z.enum(["approve", "deny", "cancel"]),
      reason: z.string().trim().max(1000, "Keep the reason under 1000 characters."),
    })
    .safeParse({
      approvalId: field(formData, "approvalId"),
      decision: field(formData, "decision"),
      reason: field(formData, "reason"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };
  if (parsed.data.decision === "deny" && !parsed.data.reason) {
    return { error: "A denial needs a reason." };
  }

  try {
    await decideApproval(
      session.user.id,
      parsed.data.approvalId,
      parsed.data.decision as ApprovalDecision,
      parsed.data.reason || undefined,
    );
  } catch (error) {
    const message =
      error instanceof Error && !/database|ECONN|password/i.test(error.message)
        ? error.message
        : "Could not record the decision. The request may already be decided.";
    return { error: message };
  }
  revalidateWorkbench();
  return {
    ok:
      parsed.data.decision === "approve"
        ? "Approved. The key can perform the action once."
        : parsed.data.decision === "deny"
          ? "Denied with a reason."
          : "Cancelled.",
  };
}

export async function saveAgentPolicyAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z.object({ keyId: UUID }).safeParse({ keyId: field(formData, "keyId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  const policy = {} as ActionPolicy;
  for (const action of APPROVAL_ACTIONS) {
    const value = field(formData, action);
    if (!(APPROVAL_MODES as readonly string[]).includes(value)) {
      return { error: `Choose a mode for ${action.replace("_", " ")}.` };
    }
    policy[action] = value as ApprovalMode;
  }

  try {
    await setActionPolicy(session.user.id, parsed.data.keyId, policy);
  } catch {
    return { error: "Could not save the action matrix. The key may no longer exist." };
  }
  revalidateWorkbench();
  return { ok: "Action matrix saved." };
}

/**
 * Member request surface. It writes a request with no agent key, which the
 * existing member RLS policies allow; the owner sees it in the Inbox. Owner
 * visibility is enforced here as well as on the page.
 */
export async function createMemberRequestAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." };

  if (!user.isOwner) {
    const visibility = await readWorkbenchVisibility();
    const access = workbenchAccess({ workbenchVisibility: visibility }, false);
    if (access === "none") return { error: "The Workbench is not available on this instance." };
  }

  const parsed = z
    .object({
      prompt: PROMPT,
      patternId: z.string().trim(),
      theme: z.string().trim(),
    })
    .safeParse({
      prompt: field(formData, "prompt"),
      patternId: field(formData, "patternId"),
      theme: field(formData, "theme"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  const patternId = parsed.data.patternId || null;
  if (patternId && !UUID.safeParse(patternId).success) {
    return { error: "Choose a valid pattern." };
  }
  const theme = isMaterialSlug(parsed.data.theme) ? parsed.data.theme : null;

  try {
    await withUser(user.id, async (client) => {
      if (patternId) {
        const visible = await client.query(
          "select 1 from patterns where id = $1::uuid and is_public limit 1",
          [patternId],
        );
        if (!visible.rows[0]) throw new Error("pattern is not available");
      }
      const inserted = await client.query<{ id: string }>(
        `insert into agent_requests (pattern_id, theme, prompt, status, created_by, agent_key_id)
         values ($1::uuid, $2, $3, 'open', $4::uuid, null)
         returning id`,
        [patternId, theme, parsed.data.prompt, user.id],
      );
      const request = inserted.rows[0];
      if (!request) throw new Error("request insert returned no row");
      await client.query(
        `insert into inbox_events (kind, request_id, agent_key_id, payload)
         values ('request', $1, null, $2::jsonb)`,
        [request.id, JSON.stringify({ patternId, theme, prompt: parsed.data.prompt })],
      );
      await client.query("select app_log_access(null::uuid,'agent_request.create','app',$1::jsonb)", [
        JSON.stringify({ request_id: request.id, pattern_id: patternId, theme, member: true }),
      ]);
    });
  } catch {
    return { error: "Could not queue the request. The database may be unavailable." };
  }

  revalidatePath("/workbench");
  return { ok: "Request queued. The owner sees it in the Workbench." };
}


/**
 * Answer one schema-driven clarification. The field contract is re-read from
 * the database, so a tampered form body cannot add or relabel a field.
 */
export async function answerAgentFormAction(
  _previous: WorkbenchActionState,
  formData: FormData,
): Promise<WorkbenchActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z.object({ formId: UUID }).safeParse({ formId: field(formData, "formId") });
  if (!parsed.success) return { error: issue(parsed.error) };

  const form = await getOwnerForm(session.user.id, parsed.data.formId);
  if (!form) return { error: "The form was not found or has already been answered." };

  const response: FormAnswer = {};
  for (const entry of form.fields) {
    if (entry.type === "checkbox") {
      response[entry.key] = field(formData, `field_${entry.key}`) === "on";
    } else {
      response[entry.key] = field(formData, `field_${entry.key}`);
    }
  }

  try {
    await answerOwnerForm(session.user.id, form.id, response);
  } catch (error) {
    const message =
      error instanceof ApiError && !/database|ECONN|password/i.test(error.message)
        ? error.message
        : "Could not save the answer. The form may already be answered.";
    return { error: message };
  }

  revalidateWorkbench();
  return { ok: "Answer sent. The agent can read it from GET /api/v1/forms/{id}." };
}

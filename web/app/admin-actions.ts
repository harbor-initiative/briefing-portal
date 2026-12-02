"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { withUser } from "@/lib/db";
import { emailDomain, normalizeEmail } from "@/lib/email";
import { demoMode } from "@/lib/env";
import { isMaterialSlug } from "@/lib/materials";
import { parsePatternManifest } from "@/lib/patterns";
import { setImportAllow } from "@/lib/queries";
import { getSessionUser } from "@/lib/session";
import {
  WORKBENCH_VISIBILITY_VALUES,
  isConsumerMailDomain,
  putSetting,
  readSettings,
  setWorkbenchVisibility,
} from "@/lib/settings";
import { DEFAULT_BRAND, type Brand, type WorkbenchVisibility } from "@/lib/types";

export type AdminActionState = {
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

async function owner() {
  const user = await getSessionUser();
  if (!user) return { error: "Your session ended. Sign in again." } as const;
  if (!user.isOwner) return { error: "Only the owner can change instance settings." } as const;
  return { user } as const;
}

function parsePrefixes(raw: string): string[] | null {
  const prefixes = raw
    .split(/[\n,]+/)
    .map((prefix) => prefix.trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
  const invalid = prefixes.find((prefix) =>
    prefix
      .split("/")
      .some((part) => part === ".." || part === "." || part === "" || part.includes("\\")),
  );
  if (invalid) return null;
  return [...new Set(prefixes)];
}

function revalidateSettings(): void {
  revalidatePath("/", "layout");
  revalidatePath("/admin");
  revalidatePath("/operations");
}

const BRAND_INPUT = z.object({
  name: z.string().trim().min(1, "Name the instance.").max(80, "Keep the name under 80 characters."),
  mark: z.string().trim().max(4, "Keep the mark to four characters."),
  favicon: z.string().trim().max(500),
  footer: z.string().trim().max(500),
  supportEmail: z.string().trim().max(320),
});

export async function saveBrandAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = BRAND_INPUT.safeParse({
    name: field(formData, "name"),
    mark: field(formData, "mark"),
    favicon: field(formData, "favicon"),
    footer: field(formData, "footer"),
    supportEmail: field(formData, "supportEmail"),
  });
  if (!parsed.success) return { error: issue(parsed.error) };

  const favicon = parsed.data.favicon;
  if (
    favicon &&
    !(favicon.startsWith("/") && !favicon.startsWith("//")) &&
    !favicon.startsWith("https://")
  ) {
    return { error: "Favicon must be an internal path or an https URL." };
  }
  const supportEmail = parsed.data.supportEmail;
  if (supportEmail && !/^[^@\s<>]+@[^@\s<>]+$/.test(supportEmail)) {
    return { error: "Support email is not a valid address." };
  }

  const brand: Brand = {
    ...DEFAULT_BRAND,
    ...parsed.data,
    favicon: favicon || DEFAULT_BRAND.favicon,
  };
  try {
    await putSetting("brand", brand, session.user.id);
  } catch {
    return { error: "Could not save the brand. The database may be unavailable." };
  }
  revalidateSettings();
  return { ok: "Brand saved." };
}

const DOMAIN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/i;

export async function saveAccessAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .object({
      domain: z.string().trim().max(253, "That domain is too long."),
      emails: z.string().max(20_000, "That email list is too long."),
      workbenchVisibility: z.enum([
        "owner_only",
        "member_requests",
        "member_full",
      ]),
    })
    .safeParse({
      domain: field(formData, "domain"),
      emails: field(formData, "emails"),
      workbenchVisibility: field(formData, "workbenchVisibility"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };

  const domain = parsed.data.domain.toLowerCase();
  if (domain && !DOMAIN.test(domain)) {
    return { error: "Enter a bare domain such as example.com, or leave it empty." };
  }
  if (!WORKBENCH_VISIBILITY_VALUES.includes(parsed.data.workbenchVisibility)) {
    return { error: "Choose a valid Workbench visibility." };
  }

  const emails: string[] = [];
  for (const raw of parsed.data.emails.split(/[\n,]+/)) {
    if (!raw.trim()) continue;
    const email = normalizeEmail(raw);
    if (!email) {
      return { error: `"${raw.trim().slice(0, 80)}" is not a valid email address.` };
    }
    emails.push(email);
  }
  const allowedEmails = [...new Set(emails)];
  if (!demoMode()) {
    const consumer = allowedEmails.find((email) =>
      isConsumerMailDomain(emailDomain(email) ?? ""),
    );
    if (consumer) {
      return {
        error: `${consumer} uses a consumer mailbox domain. Use a work address or turn on demo mode.`,
      };
    }
  }

  try {
    await putSetting("allowed_email_domain", domain, session.user.id);
    await putSetting("allowed_emails", allowedEmails, session.user.id);
    await setWorkbenchVisibility(
      parsed.data.workbenchVisibility as WorkbenchVisibility,
      session.user.id,
    );
  } catch {
    return { error: "Could not save access settings. The database may be unavailable." };
  }
  revalidateSettings();
  return { ok: "Access settings saved. The next request uses them." };
}

export async function saveMaterialAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const material = field(formData, "material");
  if (!isMaterialSlug(material)) return { error: "Choose a known material." };

  try {
    await putSetting("material", material, session.user.id);
  } catch {
    return { error: "Could not save the material. The database may be unavailable." };
  }
  revalidateSettings();
  return { ok: "Instance material saved. Members can still choose their own." };
}

export async function saveImportGateAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const allow = parsePrefixes(field(formData, "allow"));
  const deny = parsePrefixes(field(formData, "deny"));
  if (!allow || !deny) {
    return { error: "Prefixes cannot contain '.', '..' or a backslash." };
  }

  try {
    await setImportAllow(session.user.id, allow);
    await putSetting("import_deny", deny, session.user.id);
  } catch {
    return { error: "Could not save the import gate. The database may be unavailable." };
  }
  revalidateSettings();
  return { ok: "Import gate saved. Future importers will read it; agents use the API." };
}

/**
 * The Home surface shares identity and material with Brand/Appearance. This
 * form writes those same keys so there is no separate dead configuration.
 */
export async function saveHomeAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .object({
      name: z.string().trim().min(1, "Name the home surface.").max(80),
      footer: z.string().trim().max(500),
      material: z.string().trim(),
    })
    .safeParse({
      name: field(formData, "name"),
      footer: field(formData, "footer"),
      material: field(formData, "material"),
    });
  if (!parsed.success) return { error: issue(parsed.error) };
  if (!isMaterialSlug(parsed.data.material)) return { error: "Choose a known material." };

  try {
    const settings = await readSettings();
    const brand: Brand = {
      ...settings.brand,
      name: parsed.data.name,
      footer: parsed.data.footer,
    };
    await putSetting("brand", brand, session.user.id);
    await putSetting("material", parsed.data.material, session.user.id);
  } catch {
    return { error: "Could not save the home surface. The database may be unavailable." };
  }
  revalidateSettings();
  return { ok: "Home surface saved." };
}

export async function savePatternAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const raw = field(formData, "manifest");
  if (!raw.trim()) return { error: "Paste a pattern manifest first." };
  if (raw.length > 512_000) return { error: "Pattern manifests are limited to 512 KB." };

  const manifest = parsePatternManifest(raw);
  if (!manifest) return { error: "That is not a valid pattern manifest (check slug and JSON)." };
  if (!manifest.template.trim()) {
    return { error: "A runnable pattern needs a body template." };
  }

  try {
    await withUser(session.user.id, async (client) => {
      await client.query(
        `insert into patterns
           (slug, name, type, description, manifest, files, preview_blob,
            version, license, attribution, is_public)
         values ($1,$2,$3,$4,$5::jsonb,'{}'::jsonb,null,$6,$7,$8,true)
         on conflict (slug) do update set
           name = excluded.name,
           type = excluded.type,
           description = excluded.description,
           manifest = excluded.manifest,
           files = excluded.files,
           preview_blob = excluded.preview_blob,
           version = excluded.version,
           license = excluded.license,
           attribution = excluded.attribution,
           is_public = true`,
        [
          manifest.slug,
          manifest.name,
          manifest.type,
          manifest.description,
          JSON.stringify(manifest),
          manifest.version,
          manifest.license,
          manifest.attribution,
        ],
      );
    });
  } catch {
    return { error: "Could not install the pattern. The database may be unavailable." };
  }
  revalidatePath("/admin");
  revalidatePath("/workbench");
  revalidatePath("/workbench/studio");
  return { ok: `Installed ${manifest.name} v${manifest.version}.` };
}

async function setPatternVisibility(
  formData: FormData,
  visible: boolean,
): Promise<AdminActionState> {
  const session = await owner();
  if ("error" in session) return { error: session.error };

  const parsed = z
    .object({
      slug: z.string().trim().min(1).max(80).regex(/^[a-z0-9][a-z0-9-]*$/i),
      confirm: z.string().trim(),
    })
    .safeParse({ slug: field(formData, "slug"), confirm: field(formData, "confirm") });
  if (!parsed.success) return { error: "Invalid pattern." };
  if (!visible && parsed.data.confirm !== parsed.data.slug) {
    return { error: "Type the pattern slug to retire it." };
  }

  try {
    await withUser(session.user.id, async (client) => {
      const result = await client.query<{ slug: string }>(
        "update patterns set is_public = $2 where slug = $1 returning slug",
        [parsed.data.slug, visible],
      );
      if (!result.rows[0]) throw new Error("pattern not found");
    });
  } catch {
    return { error: "Could not update the pattern registry." };
  }
  revalidatePath("/admin");
  revalidatePath("/workbench");
  revalidatePath("/workbench/studio");
  return { ok: visible ? "Pattern restored." : "Pattern retired from the gallery." };
}

export async function retirePatternAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  return setPatternVisibility(formData, false);
}

export async function restorePatternAction(
  _previous: AdminActionState,
  formData: FormData,
): Promise<AdminActionState> {
  return setPatternVisibility(formData, true);
}

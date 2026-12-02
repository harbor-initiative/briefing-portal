import { authQuery } from "@/lib/db";
import { normalizeEmail } from "@/lib/email";
import {
  DEFAULT_BRAND,
  type Brand,
  type Settings,
  type WorkbenchVisibility,
} from "@/lib/types";

type SettingRow = { key: string; value: unknown };

/** Instance setting controlling who can use the Workbench. */
export const WORKBENCH_VISIBILITY_KEY = "workbench_visibility" as const;

export const WORKBENCH_VISIBILITY_VALUES: readonly WorkbenchVisibility[] = [
  "owner_only",
  "member_requests",
  "member_full",
];

export const WORKBENCH_VISIBILITY_LABELS: Readonly<Record<WorkbenchVisibility, string>> = {
  owner_only: "Owner only",
  member_requests: "Members can send requests",
  member_full: "Members can use the full Workbench",
};

/**
 * Accept the canonical values plus the short aliases an earlier navigation
 * contract used. Unknown or missing values stay closed (`owner_only`).
 */
export function normalizeWorkbenchVisibility(value: unknown): WorkbenchVisibility {
  if (value === "member_requests" || value === "requests") return "member_requests";
  if (value === "member_full" || value === "full") return "member_full";
  return "owner_only";
}

/** The surface a session may use, derived from the setting and ownership. */
export type WorkbenchAccess = "owner" | "full" | "requests" | "none";

export function workbenchAccess(
  settings: Pick<Settings, "workbenchVisibility">,
  isOwner: boolean,
): WorkbenchAccess {
  if (isOwner) return "owner";
  if (settings.workbenchVisibility === "member_full") return "full";
  if (settings.workbenchVisibility === "member_requests") return "requests";
  return "none";
}

export function workbenchIsVisible(access: WorkbenchAccess): boolean {
  return access !== "none";
}

/** Exact addresses are stored normalized; drop foreign values and duplicates. */
function allowedEmailList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const emails = value
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => normalizeEmail(entry))
    .filter((entry): entry is string => entry !== null);
  return [...new Set(emails)];
}

const PUBLIC_KEYS = [
  "brand",
  "material",
  "content_origin",
  "share_defaults",
  "setup_complete",
  WORKBENCH_VISIBILITY_KEY,
] as const;

export async function readSettings(): Promise<Settings> {
  const rows = await authQuery<SettingRow>("select key, value from instance_settings");
  const values = new Map(rows.map((row) => [row.key, row.value]));

  const brandValue = values.get("brand");
  const brand: Brand =
    brandValue && typeof brandValue === "object"
      ? { ...DEFAULT_BRAND, ...(brandValue as Partial<Brand>) }
      : DEFAULT_BRAND;

  const allow = values.get("import_allow");
  const deny = values.get("import_deny");
  return {
    setupComplete: values.get("setup_complete") === true,
    allowedEmailDomain: typeof values.get("allowed_email_domain") === "string"
      ? String(values.get("allowed_email_domain"))
      : "",
    allowedEmails: allowedEmailList(values.get("allowed_emails")),
    brand,
    material: typeof values.get("material") === "string" ? String(values.get("material")) : null,
    importAllow: Array.isArray(allow) ? allow.map(String) : [],
    importDeny: Array.isArray(deny) ? deny.map(String) : [],
    contentOrigin: typeof values.get("content_origin") === "string"
      ? String(values.get("content_origin"))
      : null,
    workbenchVisibility: normalizeWorkbenchVisibility(values.get(WORKBENCH_VISIBILITY_KEY)),
  };
}

export async function readPublicSettings(): Promise<Settings> {
  const rows = await authQuery<SettingRow>(
    "select key, value from instance_settings where key = any($1::text[])",
    [[...PUBLIC_KEYS]],
  );
  const values = new Map(rows.map((row) => [row.key, row.value]));
  const brandValue = values.get("brand");
  const brand: Brand =
    brandValue && typeof brandValue === "object"
      ? { ...DEFAULT_BRAND, ...(brandValue as Partial<Brand>) }
      : DEFAULT_BRAND;
  return {
    setupComplete: values.get("setup_complete") === true,
    allowedEmailDomain: "",
    allowedEmails: [],
    brand,
    material: typeof values.get("material") === "string" ? String(values.get("material")) : null,
    importAllow: [],
    importDeny: [],
    contentOrigin: typeof values.get("content_origin") === "string"
      ? String(values.get("content_origin"))
      : null,
    workbenchVisibility: normalizeWorkbenchVisibility(values.get(WORKBENCH_VISIBILITY_KEY)),
  };
}

export async function putSetting(key: string, value: unknown, updatedBy?: string): Promise<void> {
  await authQuery(
    `insert into instance_settings (key, value, updated_by, updated_at)
     values ($1, $2::jsonb, $3, now())
     on conflict (key) do update
       set value = excluded.value,
           updated_by = excluded.updated_by,
           updated_at = now()`,
    [key, JSON.stringify(value), updatedBy ?? null],
  );
}

export async function getAllowedEmailDomain(): Promise<string | null> {
  const rows = await authQuery<{ value: unknown }>(
    "select value from instance_settings where key = 'allowed_email_domain'",
  );
  const value = rows[0]?.value;
  return typeof value === "string" && value ? value : null;
}

/** Exact addresses the sign-in policy may admit by address. */
export async function getAllowedEmails(): Promise<string[]> {
  const rows = await authQuery<{ value: unknown }>(
    "select value from instance_settings where key = 'allowed_emails'",
  );
  return allowedEmailList(rows[0]?.value);
}

/** Read the Workbench visibility setting without loading every other setting. */
export async function readWorkbenchVisibility(): Promise<WorkbenchVisibility> {
  const rows = await authQuery<{ value: unknown }>(
    `select value from instance_settings where key = $1`,
    [WORKBENCH_VISIBILITY_KEY],
  );
  return normalizeWorkbenchVisibility(rows[0]?.value);
}

/** Owner write for the Workbench visibility policy. */
export async function setWorkbenchVisibility(
  value: WorkbenchVisibility,
  updatedBy?: string,
): Promise<void> {
  if (!WORKBENCH_VISIBILITY_VALUES.includes(value)) {
    throw new Error("Unknown Workbench visibility.");
  }
  await putSetting(WORKBENCH_VISIBILITY_KEY, value, updatedBy);
}

const CONSUMER_MAIL_DOMAINS: Record<string, true> = {
  "gmail.com": true,
  "googlemail.com": true,
  "yahoo.com": true,
  "hotmail.com": true,
  "outlook.com": true,
  "live.com": true,
  "icloud.com": true,
  "me.com": true,
  "aol.com": true,
  "proton.me": true,
  "protonmail.com": true,
};

export function isConsumerMailDomain(domain: string): boolean {
  return CONSUMER_MAIL_DOMAINS[domain.toLowerCase()] === true;
}

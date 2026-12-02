"use server";

import { createHash, randomUUID } from "node:crypto";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import type { PoolClient } from "pg";
import { errorMessage, runSetupChecks } from "./checks";
import { authQuery, getAuthPool } from "@/lib/db";
import { createDemoSession } from "@/lib/demo";
import { normalizeEmail } from "@/lib/email";
import { appOrigin, contentOrigin, demoMode, registrableDomain } from "@/lib/env";
import { isConsumerMailDomain } from "@/lib/settings";
import type { Brand } from "@/lib/types";
import { isMaterialSlug } from "@/lib/materials";
import type { SetupCheck, SetupState } from "./state";
import { verifySetupToken } from "./verify-token";

const IMPORT_DENY = [
  "personal/",
  "transcripts/",
  "legal/",
  "private/",
  ".trash/",
];

const SETUP_TOKEN_BUCKET = "setup_token_ip";
const SETUP_COMPLETE_BUCKET = "setup_ip";
const SETUP_LIMIT = 5;
const SETUP_WINDOW = "15 minutes";
const SETUP_RETRY_ERROR = "Too many setup attempts. Try again shortly.";
const MAX_ADDRESS_CHARS = 64;
const IP_PATTERN = /^[0-9a-fA-F:.]+$/;

type SetupTokenState = {
  token: string;
  error: string | null;
  checks: SetupCheck[];
  originError: string | null;
};

function normalizeDomain(value: string): string | null {
  const domain = value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/^@/, "")
    .replace(/\.$/, "");
  if (domain.length > 253) return null;
  if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain)) return null;
  return domain;
}

/**
 * One bounded header read. Proxies append to `X-Forwarded-For`; only the first
 * entry is the client. Anything malformed or over the cap becomes the shared
 * `unknown` key so a header cannot pick an arbitrary bucket.
 */
async function clientAddress(): Promise<string> {
  const incoming = await headers().catch(() => null);
  if (!incoming) return "unknown";
  const forwarded = incoming.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.slice(0, MAX_ADDRESS_CHARS * 2).split(",", 1)[0]?.trim() ?? "";
    if (first.length > 0 && first.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(first)) {
      return first.toLowerCase();
    }
  }
  const real = incoming.get("x-real-ip")?.trim() ?? "";
  if (real.length > 0 && real.length <= MAX_ADDRESS_CHARS && IP_PATTERN.test(real)) {
    return real.toLowerCase();
  }
  return "unknown";
}

/**
 * Per-IP setup attempt counter from the auth pool. Consumed before the token
 * is compared, so a caller cannot keep guessing after the budget is spent.
 * A missing limiter fails closed: setup writes no owner and sends no mail.
 */
async function setupAttemptAllowed(bucket: string): Promise<boolean> {
  try {
    const rows = await authQuery<{ allowed: boolean }>(
      "select allowed from public.app_rate_limit_consume($1, $2, $3, $4::interval)",
      [
        bucket,
        createHash("sha256").update(await clientAddress(), "utf8").digest("hex"),
        SETUP_LIMIT,
        SETUP_WINDOW,
      ],
    );
    return rows[0]?.allowed === true;
  } catch (error) {
    console.error("setup rate limit unavailable", error);
    return false;
  }
}

export async function checkSetupToken(
  _previousState: SetupTokenState,
  formData: FormData,
): Promise<SetupTokenState> {
  if (!(await setupAttemptAllowed(SETUP_TOKEN_BUCKET))) {
    return { token: "", error: SETUP_RETRY_ERROR, checks: [], originError: null };
  }

  const tokenValue = formData.get("token");
  const token = typeof tokenValue === "string" ? tokenValue : "";
  try {
    if (!verifySetupToken(token)) {
      return { token: "", error: "That setup token is not valid.", checks: [], originError: null };
    }
  } catch (error) {
    return { token: "", error: errorMessage(error), checks: [], originError: null };
  }

  // The checks write to storage, so they run only after the token has been
  // accepted; a plain GET of /setup cannot trigger them.
  const checks = await runSetupChecks();
  let originError: string | null = null;
  try {
    contentOrigin();
  } catch (error) {
    originError = errorMessage(error);
  }

  return { token, error: null, checks, originError };
}

export async function completeSetup(
  _previousState: SetupState,
  formData: FormData,
): Promise<SetupState> {
  if (!(await setupAttemptAllowed(SETUP_COMPLETE_BUCKET))) {
    return { error: SETUP_RETRY_ERROR };
  }

  const tokenValue = formData.get("token");
  const token = typeof tokenValue === "string" ? tokenValue : "";

  try {
    if (!verifySetupToken(token)) {
      return { error: "The setup token is missing or invalid." };
    }
  } catch (error) {
    return { error: errorMessage(error) };
  }

  const emailValue = formData.get("ownerEmail");
  const email = normalizeEmail(typeof emailValue === "string" ? emailValue : null);
  if (!email) return { error: "Enter a valid owner email address." };

  const domainValue = formData.get("allowedDomain");
  const domain = normalizeDomain(typeof domainValue === "string" ? domainValue : "");
  if (!domain) return { error: "Enter a valid allowed email domain, for example example.com." };
  const demo = demoMode();
  if (!demo && isConsumerMailDomain(domain)) {
    return { error: "Consumer mailbox domains cannot be the instance domain." };
  }

  const allowedEmailsValue = formData.get("allowedEmails");
  const allowedEmails = new Set<string>([email]);
  for (const entry of (typeof allowedEmailsValue === "string" ? allowedEmailsValue : "").split(
    /[\n,]+/,
  )) {
    const candidate = entry.trim();
    if (!candidate) continue;
    const normalized = normalizeEmail(candidate);
    if (!normalized) {
      return { error: "Allowed email addresses must be valid, one per line or comma-separated." };
    }
    allowedEmails.add(normalized);
  }

  const nameValue = formData.get("instanceName");
  const instanceName = typeof nameValue === "string" ? nameValue.trim() : "";
  if (!instanceName || instanceName.length > 80) {
    return { error: "Enter an instance name of 80 characters or fewer." };
  }

  const materialValue = formData.get("material");
  const material = typeof materialValue === "string" ? materialValue : "";
  if (!isMaterialSlug(material)) return { error: "Choose one of the eight materials." };

  const footerValue = formData.get("footer");
  const footer = typeof footerValue === "string" ? footerValue.trim() : "";
  if (footer.length > 500) {
    return { error: "The footer must be 500 characters or fewer." };
  }

  let origin: string;
  try {
    origin = contentOrigin();
    const contentUrl = new URL(origin);
    const appUrl = new URL(appOrigin());
    const contentDomain = registrableDomain(contentUrl.hostname);
    const appDomain = registrableDomain(appUrl.hostname);
    if (
      contentUrl.origin === appUrl.origin ||
      contentUrl.hostname.toLowerCase() === appUrl.hostname.toLowerCase() ||
      (contentDomain !== null && contentDomain === appDomain)
    ) {
      return {
        error:
          "CONTENT_ORIGIN must use a different registrable domain from APP_ORIGIN; a cookie set on the app host is not port-scoped.",
      };
    }
  } catch (error) {
    return { error: errorMessage(error) };
  }

  try {
    const rows = await authQuery<{ complete: boolean }>(
      "select public.app_setup_completed() as complete",
    );
    if (rows[0]?.complete === true) return { error: "Setup is already complete." };
  } catch (error) {
    return { error: errorMessage(error) };
  }

  const checks = await runSetupChecks();
  const failed = checks.filter((check) => !check.ok);
  if (failed.length > 0) {
    return {
      error: failed.map((check) => `${check.label}: ${check.detail}`).join(" "),
    };
  }

  const brand: Brand = {
    name: instanceName,
    mark: Array.from(instanceName)[0]?.toUpperCase() ?? "B",
    favicon: "/favicon.ico",
    footer,
    supportEmail: "",
  };

  const values: Array<[string, unknown]> = [
    ["brand", brand],
    ["allowed_email_domain", domain],
    ["allowed_emails", [...allowedEmails]],
    ["material", material],
    ["import_allow", []],
    ["import_deny", IMPORT_DENY],
    ["content_origin", origin],
  ];

  const metadata = {
    owner_email: email,
    allowed_email_domain: domain,
    allowed_emails: [...allowedEmails],
    instance_name: instanceName,
    material,
    content_origin: origin,
  };

  let client: PoolClient | null = null;
  try {
    client = await getAuthPool().connect();
    await client.query("begin");

    // Serialize setup before the user row is created. app_complete_setup()
    // takes the same transaction advisory lock, so a concurrent request
    // waits here and then sees setup complete.
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended('brief_portal_setup', 0))",
    );

    const guard = await client.query<{ complete: boolean }>(
      "select public.app_setup_completed() as complete",
    );
    if (guard.rows[0]?.complete === true) {
      await client.query("rollback");
      return { error: "Setup is already complete." };
    }

    const existing = await client.query<{ id: string }>(
      "select id from users where lower(email) = $1 limit 1",
      [email],
    );

    let ownerId = existing.rows[0]?.id;
    if (ownerId) {
      // is_owner and status are deliberately not written here: the
      // setup-only definer promotes an active user.
      await client.query(
        `update users
            set email = $1,
                updated_at = now()
          where id = $2`,
        [email, ownerId],
      );
    } else {
      ownerId = randomUUID();
      await client.query(
        `insert into users (id, name, email, "emailVerified")
         values ($1, null, $2, null)`,
        [ownerId, email],
      );
    }
    if (!ownerId) throw new Error("owner user was not created");

    for (const [key, value] of values) {
      await client.query(
        `insert into instance_settings (key, value, updated_by)
         values ($1, $2::jsonb, $3)
         on conflict (key) do update
           set value = excluded.value,
               updated_by = excluded.updated_by,
               updated_at = now()`,
        [key, JSON.stringify(value), ownerId],
      );
    }

    // Writes setup_complete, setup_completed_at, setup_completed_by,
    // setup_metadata, the access-log row and the owner promotion. Never writes
    // agent_keys_enabled, so the agent gate stays closed.
    await client.query("select public.app_complete_setup($1, $2::jsonb)", [
      ownerId,
      JSON.stringify(metadata),
    ]);

    await client.query("commit");
  } catch (error) {
    if (client) {
      try {
        await client.query("rollback");
      } catch {
        // The original error is the useful one.
      }
    }
    return { error: errorMessage(error) };
  } finally {
    client?.release();
  }

  if (demo) {
    const session = await createDemoSession(email);
    const store = await cookies();
    store.set(session.cookieName, session.token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      secure: session.secure,
      maxAge: session.maxAge,
    });
    redirect("/");
  }
  redirect("/login?setup=1");
}

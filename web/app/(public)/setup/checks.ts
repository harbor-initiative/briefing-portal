import { authQuery } from "@/lib/db";
import { readDigestEmailConfig } from "@/lib/digest";
import { demoMode } from "@/lib/env";
import { storageCheck } from "@/lib/storage";
import type { SetupCheck } from "./state";

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runSetupChecks(): Promise<SetupCheck[]> {
  const checks: SetupCheck[] = [];

  try {
    const rows = await authQuery<{ ok: number }>("select 1 as ok");
    const ok = rows[0]?.ok === 1;
    checks.push({
      key: "database",
      label: "Database",
      ok,
      detail: ok ? "select 1 succeeded." : "select 1 returned an unexpected result.",
    });
  } catch (error) {
    checks.push({
      key: "database",
      label: "Database",
      ok: false,
      detail: errorMessage(error),
    });
  }

  try {
    await storageCheck();
    checks.push({
      key: "storage",
      label: "Storage",
      ok: true,
      detail: "Write, read and delete succeeded.",
    });
  } catch (error) {
    checks.push({
      key: "storage",
      label: "Storage",
      ok: false,
      detail: errorMessage(error),
    });
  }

  const email = readDigestEmailConfig();
  const demo = demoMode();
  checks.push({
    key: "email",
    label: "Email",
    ok: demo || email !== null,
    detail: demo
      ? "Demo mode: email delivery not required."
      : email !== null
        ? "Resend API key and sender address are usable; delivery is verified on the first sign-in."
        : "Set a non-placeholder AUTH_RESEND_KEY and a real, non-example EMAIL_FROM sender.",
  });

  return checks;
}

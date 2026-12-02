import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { authQuery } from "@/lib/db";
import { demoMode } from "@/lib/env";
import { readSettings } from "@/lib/settings";
import { DEFAULT_BRAND, type Settings } from "@/lib/types";
import SetupForm from "./setup-form";
import styles from "./setup.module.css";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Set up this instance",
};

type SearchValue = string | string[] | undefined;

export default async function SetupPage({
  searchParams,
}: {
  searchParams: Promise<{ token?: SearchValue }>;
}) {
  const params = await searchParams;
  const initialToken = Array.isArray(params.token) ? params.token[0] ?? "" : params.token ?? "";

  let completed = false;
  let setupStateError: string | null = null;
  try {
    const rows = await authQuery<{ complete: boolean }>(
      "select public.app_setup_completed() as complete",
    );
    completed = rows[0]?.complete === true;
  } catch (error) {
    console.error("setup state read failed", error);
    setupStateError = "Setup state is unavailable. Check the server logs and retry.";
  }

  // setup_completed_at is written only by app_complete_setup(); after that the
  // route no longer exists. A token in the URL only prefills the form; it is
  // verified in the server action and never stored in the database.
  if (completed) notFound();

  if (setupStateError) {
    return (
      <main className={styles.page}>
        <div className={styles.shell}>
          <section className={styles.card} aria-labelledby="setup-error-title">
            <div className={styles.cardTop}>
              <p className={styles.kicker}>Setup · State error</p>
            </div>
            <p className={styles.brand}>{DEFAULT_BRAND.name}</p>
            <h1 className={styles.title} id="setup-error-title">
              Setup cannot read its state
            </h1>
            <p className={styles.error} role="alert">
              {setupStateError}
            </p>
            <Link className={styles.link} href="/setup">
              Retry
            </Link>
          </section>
        </div>
      </main>
    );
  }

  let settings: Settings | null = null;
  let settingsError: string | null = null;
  try {
    settings = await readSettings();
  } catch (error) {
    console.error("setup settings read failed", error);
    settingsError = "Setup state is unavailable. Check the server logs and retry.";
  }

  if (settingsError) {
    return (
      <main className={styles.page}>
        <div className={styles.shell}>
          <section className={styles.card} aria-labelledby="setup-error-title">
            <div className={styles.cardTop}>
              <p className={styles.kicker}>Setup · Settings error</p>
            </div>
            <p className={styles.brand}>{DEFAULT_BRAND.name}</p>
            <h1 className={styles.title} id="setup-error-title">
              Setup cannot read its state
            </h1>
            <p className={styles.error} role="alert">
              {settingsError}
            </p>
            <Link className={styles.link} href="/setup">
              Retry
            </Link>
          </section>
        </div>
      </main>
    );
  }

  if (settings?.setupComplete) notFound();

  return (
    <main className={styles.page}>
      <div className={styles.shell}>
        <header className={styles.header}>
          <div className={styles.brandRow}>
            <span className={styles.mark} aria-hidden="true">
              {DEFAULT_BRAND.mark}
            </span>
            <p className={styles.brand}>{DEFAULT_BRAND.name}</p>
          </div>
          <p className={styles.kicker}>First run · One-time setup</p>
          <h1 className={styles.title}>Set up this instance</h1>
          <p className={styles.lede}>
            Choose the owner, the allowed email domain, and the default material. Setup runs once.
          </p>
          <p className={styles.headerMeta}>
            When setup completes, this route closes and sign-in opens for the owner account.
          </p>
        </header>

        <SetupForm initialToken={initialToken} demoMode={demoMode()} />
      </div>
    </main>
  );
}

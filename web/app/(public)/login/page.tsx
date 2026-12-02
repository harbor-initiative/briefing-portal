import type { Metadata } from "next";
import Link from "next/link";
import { ClearOfflineCacheOnLogin } from "@/components/offline-cache";
import { PasskeySignIn } from "@/components/passkeys";
import { ThemeToggle } from "@/components/theme/theme-toggle";
import { materialFor } from "@/lib/materials";
import { readPublicSettings } from "@/lib/settings";
import { DEFAULT_BRAND, type Settings } from "@/lib/types";
import { requestLink } from "./actions";
import styles from "./login.module.css";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const metadata: Metadata = {
  title: "Sign in",
};

type SearchValue = string | string[] | undefined;

type LoginSearchParams = {
  check?: SearchValue;
  error?: SearchValue;
  setup?: SearchValue;
};

function first(value: SearchValue): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<LoginSearchParams>;
}) {
  const params = await searchParams;
  // Auth.js appends its own query string to pages.verifyRequest, so the value
  // can arrive as "email?provider=resend&type=email" from a malformed merge.
  const check = first(params.check)?.split("?")[0];
  const requested = check === "email" || Boolean(first(params.error));
  const justSetUp = first(params.setup) === "1";

  let settings: Settings | null = null;
  let settingsUnavailable = false;
  try {
    settings = await readPublicSettings();
  } catch {
    settingsUnavailable = true;
  }

  const setupIncomplete = settings !== null && !settings.setupComplete;
  const brandName = settings?.brand.name || DEFAULT_BRAND.name;
  const brandMark =
    settings?.brand.mark.trim() || brandName.trim().slice(0, 1) || DEFAULT_BRAND.mark;
  const material = materialFor(settings?.material);

  return (
    <main className={styles.page}>
      <ClearOfflineCacheOnLogin />
      <div className={styles.frame}>
        <section className={styles.brandPanel} aria-label={`About ${brandName}`}>
          <div className={styles.lockup}>
            <span className={styles.mark} aria-hidden="true">
              {brandMark}
            </span>
            <span className={styles.brandName}>{brandName}</span>
          </div>

          <div className={styles.statementBlock}>
            <p className={styles.statement}>Agent output, kept in a calm and private library.</p>
            <p className={styles.brandCopy}>
              Reports, notes, and working documents arrive in one readable place, ready when the
              people who need them sign in.
            </p>
          </div>

          <div className={styles.materialHint}>
            <span className={styles.materialDot} aria-hidden="true" />
            <span>
              <span className={styles.materialName}>{material.name} material</span>
              <span className={styles.materialNote}>{material.description}</span>
            </span>
          </div>
        </section>

        <section className={styles.card} aria-labelledby="login-title">
          <div className={styles.cardTop}>
            <p className={styles.kicker}>Member access</p>
            <ThemeToggle persist={false} className={styles.toggle} />
          </div>

          <h1 className={styles.title} id="login-title">
            Sign in
          </h1>
          <p className={styles.subtitle}>Use a one-time email link or a passkey.</p>

          {settingsUnavailable ? (
            <p className={styles.error} role="alert">
              Sign-in is temporarily unavailable: instance settings could not be read. Try again
              shortly.
            </p>
          ) : null}

          {setupIncomplete ? (
            <div className={styles.notice}>
              <p>This instance is not set up yet.</p>
              <Link className={styles.link} href="/setup">
                Continue to setup
              </Link>
            </div>
          ) : (
            <>
              {justSetUp ? (
                <p className={styles.notice} role="status">
                  Setup is complete. Sign in with the owner email to continue.
                </p>
              ) : null}

              {requested ? (
                <div className={styles.result}>
                  <p className={styles.resultText} role="status">
                    If that address has an account, a link is on its way.
                  </p>
                  <p className={styles.meta}>The link expires in 15 minutes.</p>
                  <Link className={styles.link} href="/login">
                    Use a different email
                  </Link>
                </div>
              ) : (
                <form action={requestLink} className={styles.form}>
                  <div className={styles.field}>
                    <label className={styles.label} htmlFor="email">
                      Email address
                    </label>
                    <input
                      className={styles.input}
                      id="email"
                      name="email"
                      type="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      inputMode="email"
                      spellCheck={false}
                      required
                    />
                  </div>
                  <button className={styles.button} type="submit">
                    Email me a sign-in link
                  </button>
                </form>
              )}
              {!requested ? (
                <div className={styles.passkey}>
                  <PasskeySignIn />
                </div>
              ) : null}
            </>
          )}

          <p className={styles.footnote}>Access is limited to active accounts on this instance.</p>
        </section>
      </div>
    </main>
  );
}

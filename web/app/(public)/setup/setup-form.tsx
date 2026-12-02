"use client";

import { useActionState } from "react";
import { useFormStatus } from "react-dom";
import { checkSetupToken, completeSetup } from "./actions";
import { MATERIALS } from "@/lib/materials";
import { INITIAL_SETUP_STATE, type SetupCheck } from "./state";
import styles from "./setup.module.css";

type TokenState = {
  token: string;
  error: string | null;
  checks: SetupCheck[];
  originError: string | null;
};

const INITIAL_TOKEN_STATE: TokenState = {
  token: "",
  error: null,
  checks: [],
  originError: null,
};

function SubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button className={styles.button} type="submit" disabled={pending}>
      {pending ? "Completing setup…" : "Complete setup"}
    </button>
  );
}

function TokenSubmitButton() {
  const { pending } = useFormStatus();
  return (
    <button className={styles.button} type="submit" disabled={pending}>
      {pending ? "Checking…" : "Continue"}
    </button>
  );
}

function SetupProgress({ step }: { step: 1 | 2 }) {
  return (
    <div className={styles.progressNav} role="group" aria-label="Setup progress">
      <ol className={styles.progress}>
        <li
          className={styles.progressStep}
          data-state={step === 1 ? "current" : "done"}
          aria-current={step === 1 ? "step" : undefined}
        >
          <span className={styles.progressNum} aria-hidden="true">
            1
          </span>
          <span className={styles.progressLabel}>
            <span className={styles.progressTitle}>Verify token</span>
            <span className={styles.progressNote}>{step === 1 ? "Current step" : "Complete"}</span>
          </span>
        </li>
        <li
          className={styles.progressStep}
          data-state={step === 2 ? "current" : "upcoming"}
          aria-current={step === 2 ? "step" : undefined}
        >
          <span className={styles.progressNum} aria-hidden="true">
            2
          </span>
          <span className={styles.progressLabel}>
            <span className={styles.progressTitle}>Instance details</span>
            <span className={styles.progressNote}>{step === 2 ? "Current step" : "Next"}</span>
          </span>
        </li>
      </ol>
    </div>
  );
}

export default function SetupForm({
  initialToken = "",
  demoMode = false,
}: {
  initialToken?: string;
  demoMode?: boolean;
}) {
  const [tokenState, tokenAction] = useActionState(checkSetupToken, INITIAL_TOKEN_STATE);
  const [state, formAction] = useActionState(completeSetup, INITIAL_SETUP_STATE);

  if (!tokenState.token) {
    return (
      <>
        <SetupProgress step={1} />
        <section className={styles.card} aria-labelledby="setup-locked-title">
          <div className={styles.cardTop}>
            <p className={styles.kicker}>Owner setup · One-time value</p>
          </div>
          <h1 className={styles.title} id="setup-locked-title">
            Setup is locked
          </h1>
          <p className={styles.lede}>
            Setup requires the instance setup token from the deployment environment. Ask the
            operator for the one-time value.
          </p>
          {tokenState.error ? (
            <p className={styles.error} role="alert">
              {tokenState.error}
            </p>
          ) : null}
          {demoMode ? (
            <p className={styles.hint} role="note">
              Demo mode: email delivery is advisory only. After setup, the owner is signed in
              directly.
            </p>
          ) : null}
          <form className={styles.form} action={tokenAction}>
            <div className={styles.field}>
              <label className={styles.label} htmlFor="setup-token">
                Setup token
              </label>
              <input
                className={styles.input}
                id="setup-token"
                name="token"
                type="password"
                autoComplete="off"
                spellCheck={false}
                defaultValue={initialToken}
                required
              />
              <p className={styles.hint}>
                The token is in the URL and prefills this field. It is checked once and never
                stored in the database.
              </p>
            </div>
            <TokenSubmitButton />
          </form>
        </section>
      </>
    );
  }

  const checksReady = tokenState.checks.length > 0 && tokenState.checks.every((check) => check.ok);

  return (
    <>
      <SetupProgress step={2} />
      <section className={styles.card} aria-labelledby="checks-title">
        <div className={styles.cardTop}>
          <p className={styles.kicker}>Step 2 of 2 · Review</p>
          <span className={styles.badge} data-state={checksReady ? "pass" : "fail"}>
            {checksReady ? "Ready" : "Needs attention"}
          </span>
        </div>
        <h2 className={styles.sectionTitle} id="checks-title">
          Infrastructure checks
        </h2>
        <ul className={styles.checks}>
          {tokenState.checks.map((check) => (
            <li className={styles.check} data-state={check.ok ? "pass" : "fail"} key={check.key}>
              <span className={styles.dot} aria-hidden="true" />
              <span className={styles.checkBody}>
                <span className={styles.checkLabel}>
                  {check.label}: {check.ok ? "ready" : "failed"}
                </span>
                <span className={styles.checkDetail}>{check.detail}</span>
              </span>
            </li>
          ))}
        </ul>
        {tokenState.originError ? (
          <p className={styles.error} role="alert">
            Content origin: {tokenState.originError}
          </p>
        ) : null}
        <p className={styles.hint}>
          These checks run when you submit too. Setup does not write settings if one fails.
        </p>
      </section>

      <section className={styles.card} aria-labelledby="details-title">
        <div className={styles.cardTop}>
          <p className={styles.kicker}>Owner, domain, and appearance</p>
        </div>
        <h2 className={styles.sectionTitle} id="details-title">
          Instance details
        </h2>
        <form className={styles.form} action={formAction}>
          <input type="hidden" name="token" value={tokenState.token} />

          {state.error ? (
            <p className={styles.error} role="alert">
              Setup failed: {state.error}
            </p>
          ) : null}

          {demoMode ? (
            <p className={styles.hint} role="note">
              Demo mode: email delivery is advisory only. The owner is signed in directly after
              setup completes.
            </p>
          ) : null}

          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Owner and access</legend>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="owner-email">
                Owner email
              </label>
              <input
                className={styles.input}
                id="owner-email"
                name="ownerEmail"
                type="email"
                autoComplete="email"
                autoCapitalize="none"
                inputMode="email"
                spellCheck={false}
                required
              />
              <p className={styles.hint}>This address becomes the owner account.</p>
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="allowed-domain">
                Allowed email domain
              </label>
              <input
                className={styles.input}
                id="allowed-domain"
                name="allowedDomain"
                type="text"
                autoComplete="off"
                autoCapitalize="none"
                inputMode="url"
                spellCheck={false}
                placeholder="example.com"
                required
              />
              <p className={styles.hint}>
                {demoMode
                  ? "Demo mode allows a consumer mailbox domain. Only people with this email domain can create accounts."
                  : "Only people with this email domain can create accounts. Consumer mailbox domains are rejected."}
              </p>
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="allowed-emails">
                Allowed email addresses <span className={styles.optional}>(optional)</span>
              </label>
              <textarea
                className={`${styles.input} ${styles.textarea}`}
                id="allowed-emails"
                name="allowedEmails"
                rows={3}
                spellCheck={false}
              />
              <p className={styles.hint}>
                One address per line or comma-separated. The owner address is always allowed.
              </p>
            </div>
          </fieldset>

          <fieldset className={styles.fieldset}>
            <legend className={styles.legend}>Appearance</legend>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="instance-name">
                Instance name
              </label>
              <input
                className={styles.input}
                id="instance-name"
                name="instanceName"
                type="text"
                autoComplete="organization"
                maxLength={80}
                required
              />
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="material">
                Material
              </label>
              <select className={styles.input} id="material" name="material" required defaultValue="">
                <option value="" disabled>
                  Choose a material
                </option>
                {MATERIALS.map((material) => (
                  <option value={material.slug} key={material.slug}>
                    {material.name}
                  </option>
                ))}
              </select>
            </div>

            <div className={styles.field}>
              <label className={styles.label} htmlFor="footer">
                Footer <span className={styles.optional}>(optional)</span>
              </label>
              <textarea
                className={`${styles.input} ${styles.textarea}`}
                id="footer"
                name="footer"
                rows={3}
                maxLength={500}
              />
            </div>
          </fieldset>

          <SubmitButton />
        </form>
      </section>
    </>
  );
}

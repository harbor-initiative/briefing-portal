"use client";

import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

type PasskeySummary = {
  id: string;
  name: string;
  createdAt: string;
  lastUsedAt: string | null;
};

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : "Passkeys are unavailable.";
}

/** Login-page passkey path. Email magic links remain available beside it. */
export function PasskeySignIn() {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function run() {
    setBusy(true);
    setError("");
    try {
      const optionsResponse = await fetch("/api/passkeys/authenticate/options", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!optionsResponse.ok) throw new Error("Passkeys are unavailable.");
      const options = (await optionsResponse.json()) as {
        data: {
          options: Parameters<typeof startAuthentication>[0]["optionsJSON"];
          challengeId: string;
        };
      };
      const assertion = await startAuthentication({ optionsJSON: options.data.options });
      const verified = await fetch("/api/passkeys/authenticate/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: options.data.challengeId,
          response: assertion,
        }),
      });
      if (!verified.ok) throw new Error("This passkey was not accepted.");
      router.replace("/");
      router.refresh();
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="passkey-login">
      <button className="btn btn--secondary" type="button" onClick={() => void run()} disabled={busy}>
        {busy ? "Waiting for passkey…" : "Sign in with a passkey"}
      </button>
      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
      <p className="meta">Passkeys are an additional method; the email link still works.</p>
    </div>
  );
}

/** You-page credential management. Registration requires an active session. */
export function PasskeyManager() {
  const [passkeys, setPasskeys] = useState<PasskeySummary[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [name, setName] = useState("Passkey");

  async function refresh() {
    try {
      const response = await fetch("/api/passkeys", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) return;
      const body = (await response.json()) as { data: PasskeySummary[] };
      setPasskeys(body.data);
    } catch {
      // The section stays empty; management remains optional.
    }
  }

  useEffect(() => {
    let cancelled = false;
    fetch("/api/passkeys", { cache: "no-store", credentials: "same-origin" })
      .then(async (response) => (response.ok ? ((await response.json()) as { data: PasskeySummary[] }) : null))
      .then((body) => {
        if (!cancelled && body) setPasskeys(body.data);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  async function register() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/passkeys/register/options", {
        cache: "no-store",
        credentials: "same-origin",
      });
      if (!response.ok) throw new Error("Passkey registration is unavailable.");
      const body = (await response.json()) as {
        data: {
          options: Parameters<typeof startRegistration>[0]["optionsJSON"];
          challengeId: string;
        };
      };
      const registration = await startRegistration({ optionsJSON: body.data.options });
      const verify = await fetch("/api/passkeys/register/verify", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          challengeId: body.data.challengeId,
          response: registration,
          name,
        }),
      });
      if (!verify.ok) {
        const failure = (await verify.json().catch(() => null)) as
          | { error?: { message?: string } }
          | null;
        throw new Error(failure?.error?.message ?? "Passkey registration failed.");
      }
      setName("Passkey");
      await refresh();
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    setError("");
    try {
      await fetch(`/api/passkeys/${encodeURIComponent(id)}`, {
        method: "DELETE",
        credentials: "same-origin",
      });
      await refresh();
    } catch (caught) {
      setError(messageFor(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" aria-labelledby="passkeys-title">
      <h2 id="passkeys-title" className="section-title">
        Passkeys
      </h2>
      <p className="muted">
        Register a device passkey for faster sign-in. Email magic links remain available as a
        fallback.
      </p>
      {passkeys.length > 0 ? (
        <ul className="plain-list" aria-label="Registered passkeys">
          {passkeys.map((passkey) => (
            <li key={passkey.id}>
              <strong>{passkey.name}</strong>{" "}
              <span className="meta">
                Added {new Date(passkey.createdAt).toLocaleDateString()}
                {passkey.lastUsedAt
                  ? ` · Last used ${new Date(passkey.lastUsedAt).toLocaleDateString()}`
                  : ""}
              </span>{" "}
              <button
                className="btn btn--ghost"
                type="button"
                disabled={busy}
                onClick={() => void remove(passkey.id)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">No passkeys registered yet.</p>
      )}
      <label className="field" htmlFor="passkey-name">
        <span className="label">Passkey name</span>
        <input
          className="input"
          id="passkey-name"
          value={name}
          maxLength={80}
          onChange={(event) => setName(event.currentTarget.value)}
        />
      </label>
      <p style={{ marginTop: "var(--space-3)" }}>
        <button className="btn btn--secondary" type="button" disabled={busy} onClick={() => void register()}>
          {busy ? "Waiting for passkey…" : "Register a passkey"}
        </button>
      </p>
      {error ? (
        <p className="inline-error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}

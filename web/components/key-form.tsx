"use client";

import Link from "next/link";
import { useActionState, useState } from "react";
import {
  createKeyAction,
  grantAgentKeyAction,
  openAgentGateAction,
  revokeAgentKeyGrantAction,
  type CreateKeyState,
  type GateActionState,
  type GrantActionState,
} from "@/app/actions";
import { formatDate } from "@/components/format";
import type { AgentGateEvaluation } from "@/lib/gates";
import { DEFAULT_AGENT_SCOPES, SCOPES, SCOPE_DESCRIPTIONS, type Scope } from "@/lib/scopes";
import type { AgentKeyGrant } from "@/lib/types";

const INITIAL_KEY: CreateKeyState = {};
const INITIAL_GATE: GateActionState = {};
const INITIAL_GRANT: GrantActionState = {};

const RISKY_SCOPES: readonly Scope[] = ["library", "publish", "share", "interactive"];

const GATE_REASON_LABEL: Record<AgentGateEvaluation["reason"], string> = {
  open: "Deploy flag and instance setting are both open.",
  env_disabled: "AGENT_KEYS_ALLOWED is off in this deployment.",
  instance_disabled: "The instance setting is off, or setup is not complete.",
  both_disabled: "AGENT_KEYS_ALLOWED is off and the instance setting is off.",
};

// ---------------------------------------------------------------------------
// Key creation (requirement)
// ---------------------------------------------------------------------------

export function KeyForm({
  identities,
}: {
  identities: { id: string; name: string }[];
}) {
  const [state, formAction, pending] = useActionState(createKeyAction, INITIAL_KEY);
  const [copied, setCopied] = useState(false);
  const [identityMode, setIdentityMode] = useState<"existing" | "new">(
    identities.length > 0 ? "existing" : "new",
  );

  async function copy() {
    if (!state.secret) return;
    try {
      await navigator.clipboard.writeText(state.secret);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className="key-form">
      <form className="card" action={formAction}>
        <h2 className="section-title">Create a key</h2>
        <div className="field">
          <label className="label" htmlFor="key-name">
            Name
          </label>
          <input className="input" id="key-name" name="name" maxLength={80} required />
        </div>
        <div className="field">
          <span className="label" id="key-identity-label">
            Agent identity
          </span>
          <div className="checks checks--grid">
            <label className="check">
              <input
                type="radio"
                name="identityMode"
                value="existing"
                checked={identityMode === "existing"}
                onChange={() => setIdentityMode("existing")}
                disabled={identities.length === 0}
              />
              <span>Existing identity</span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="identityMode"
                value="new"
                checked={identityMode === "new"}
                onChange={() => setIdentityMode("new")}
              />
              <span>Name a new identity</span>
            </label>
          </div>
          {identityMode === "existing" ? (
            <select
              className="input"
              name="identityId"
              aria-labelledby="key-identity-label"
              defaultValue={identities[0]?.id ?? ""}
            >
              {identities.map((identity) => (
                <option key={identity.id} value={identity.id}>
                  {identity.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="input"
              name="identityName"
              aria-labelledby="key-identity-label"
              maxLength={200}
              placeholder="Identity name"
              required
            />
          )}
          <p className="meta">
            Keys point at a durable identity: rotating a key keeps the attribution, and two keys
            can share one identity.
          </p>
        </div>
        <fieldset className="field">
          <legend className="label">Scopes</legend>
          <div className="checks checks--grid">
            {SCOPES.map((scope) => {
              const risky = RISKY_SCOPES.includes(scope);
              return (
                <label key={scope} className="check">
                  <input
                    type="checkbox"
                    name="scopes"
                    value={scope}
                    defaultChecked={DEFAULT_AGENT_SCOPES.includes(scope)}
                  />
                  <span>
                    {scope.charAt(0).toUpperCase() + scope.slice(1)}
                    {risky ? <span className="badge badge--muted"> owner opt-in</span> : null}
                    <span className="check__hint">{SCOPE_DESCRIPTIONS[scope]}</span>
                  </span>
                </label>
              );
            })}
          </div>
          <p className="meta">
            Library, publish, share and interactive are not selected by default. Each one widens
            what a compromised or prompt-injected agent can do, so tick it deliberately.
          </p>
        </fieldset>
        <div className="field">
          <label className="label" htmlFor="key-expiry">
            Expiry
          </label>
          <select className="input" id="key-expiry" name="expiryDays" defaultValue="30">
            <option value="30">30 days</option>
            <option value="90">90 days</option>
            <option value="365">1 year</option>
            <option value="0">No expiry (not recommended)</option>
          </select>
          <p className="meta">
            Keys default to 30 days. No expiry has to be chosen explicitly and should be reserved for
            keys you rotate on a schedule.
          </p>
        </div>
        {state.error ? (
          <p className="inline-error" role="alert">
            {state.error}
          </p>
        ) : null}
        <button className="btn btn--primary" type="submit" disabled={pending}>
          {pending ? "Creating…" : "Create key"}
        </button>
      </form>
      {state.secret ? (
        <section className="card secret" aria-live="polite">
          <h2 className="section-title">Copy this secret now</h2>
          <p>
            The key for <strong>{state.keyName}</strong> is shown once. It is stored only as a hash and
            cannot be recovered.
          </p>
          <div className="share-form__row">
            <input className="input" readOnly value={state.secret} aria-label="New agent key secret" />
            <button className="btn btn--ghost" type="button" onClick={copy}>
              {copied ? "Copied" : "Copy"}
            </button>
          </div>
          {state.scopes ? <p className="meta">Scopes: {state.scopes.join(", ")}</p> : null}
        </section>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Gate notice (requirement)
// ---------------------------------------------------------------------------

export function AgentGatePanel({
  evaluation,
  commit,
}: {
  evaluation: AgentGateEvaluation;
  commit: string;
}) {
  const [state, formAction, pending] = useActionState(openAgentGateAction, INITIAL_GATE);
  const canOpen = !evaluation.open && evaluation.envAllowed && commit.length >= 7;

  if (evaluation.open) {
    return (
      <section className="card" aria-labelledby="gate-title">
        <div className="section-head">
          <h2 id="gate-title" className="section-title">
            Agent-key gate
          </h2>
          <span className="badge">Open</span>
        </div>
        <p className="meta">{GATE_REASON_LABEL[evaluation.reason]}</p>
        <p>
          Keys can authenticate on this instance. Revoking a key revokes the shares and content
          tokens it created.
        </p>
      </section>
    );
  }

  return (
    <section className="card" aria-labelledby="gate-title">
      <div className="section-head">
        <h2 id="gate-title" className="section-title">
          Agent-key gate
        </h2>
        <span className="badge badge--muted">Closed</span>
      </div>
      <p className="notice">
        Agent keys are closed. Key creation is disabled and the form is hidden, so no agent can
        authenticate until the owner opens the gate.
      </p>
      <p className="meta">{GATE_REASON_LABEL[evaluation.reason]}</p>

      <ul className="plain-list" aria-label="Gate checklist">
        <li>
          <span className="badge">{evaluation.envAllowed ? "Open" : "Closed"}</span> Deploy flag{" "}
          <code>AGENT_KEYS_ALLOWED</code>
        </li>
        <li>
          <span className="badge">{evaluation.instanceEnabled ? "Open" : "Closed"}</span> Instance
          setting <code>agent_keys_enabled</code> (requires completed setup)
        </li>
        <li>
          <span className="badge badge--muted">Required</span> Security gate evidence recorded:
          auth/RLS, content isolation, SSRF, cookie isolation, CSP/sandbox, direct-navigation tests
        </li>
        <li>
          <span className="badge badge--muted">Required</span> Gate B evidence recorded: the
          content-isolation matrix and the backup restore drill
        </li>
      </ul>

      <form className="stack" action={formAction}>
        <input type="hidden" name="commit" value={commit} />
        <label className="check">
          <input type="checkbox" name="acknowledge" value="on" required />
          <span>
            I have recorded the gate evidence for this commit. Opening the gate is an owner decision
            that is written to the audit log.
          </span>
        </label>
        {!evaluation.envAllowed ? (
          <p className="meta">
            Opening the instance setting alone cannot enable keys. Set <code>AGENT_KEYS_ALLOWED</code>{" "}
            for this deployment first.
          </p>
        ) : null}
        {commit.length < 7 ? (
          <p className="meta">
            The running commit is unknown. Set <code>VERCEL_GIT_COMMIT_SHA</code> or{" "}
            <code>GIT_COMMIT_SHA</code> so the decision can be recorded against a build.
          </p>
        ) : (
          <p className="meta">
            Opens on commit <code>{commit}</code>.
          </p>
        )}
        {state.error ? (
          <p className="inline-error" role="alert">
            {state.error}
          </p>
        ) : null}
        {state.ok ? (
          <p className="meta" role="status" aria-live="polite">
            {state.ok}
          </p>
        ) : null}
        <button className="btn btn--primary" type="submit" disabled={pending || !canOpen}>
          {pending ? "Opening…" : "Open agent gate"}
        </button>
      </form>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Item read grants (requirement)
// ---------------------------------------------------------------------------

export function GrantForm({
  agentKeys,
  items,
}: {
  agentKeys: { id: string; name: string }[];
  items: { id: string; title: string }[];
}) {
  const [state, formAction, pending] = useActionState(grantAgentKeyAction, INITIAL_GRANT);
  const ready = agentKeys.length > 0 && items.length > 0;

  return (
    <form className="card" action={formAction}>
      <h2 className="section-title">Grant an item read</h2>
      <p className="meta">
        A key reads its own items plus these explicit grants. A grant never adds share, publish or
        interactive rights.
      </p>
      {!ready ? (
        <p className="muted">
          {agentKeys.length === 0 ? "Create an active key first. " : ""}
          {items.length === 0 ? "There are no items to grant yet." : ""}
        </p>
      ) : (
        <>
          <div className="field">
            <label className="label" htmlFor="grant-key">
              Agent key
            </label>
            <select className="input" id="grant-key" name="keyId" defaultValue={agentKeys[0]?.id ?? ""}>
              {agentKeys.map((key) => (
                <option key={key.id} value={key.id}>
                  {key.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="label" htmlFor="grant-item">
              Item
            </label>
            <select className="input" id="grant-item" name="itemId" defaultValue={items[0]?.id ?? ""}>
              {items.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </div>
        </>
      )}
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p className="meta" role="status" aria-live="polite">
          {state.ok}
        </p>
      ) : null}
      <button className="btn btn--primary" type="submit" disabled={pending || !ready}>
        {pending ? "Granting…" : "Grant read access"}
      </button>
    </form>
  );
}

function GrantRevokeForm({ grant }: { grant: AgentKeyGrant }) {
  const [state, formAction, pending] = useActionState(revokeAgentKeyGrantAction, INITIAL_GRANT);

  return (
    <form action={formAction}>
      <input type="hidden" name="keyId" value={grant.agentKeyId} />
      <input type="hidden" name="itemId" value={grant.itemId} />
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.ok ? (
        <p className="meta" role="status" aria-live="polite">
          {state.ok}
        </p>
      ) : null}
      <button className="btn btn--ghost" type="submit" disabled={pending}>
        {pending ? "Revoking…" : "Revoke read"}
      </button>
    </form>
  );
}

export function GrantList({ grants }: { grants: AgentKeyGrant[] }) {
  if (grants.length === 0) {
    return <p className="muted">No item read grants. Keys can read only the items they created.</p>;
  }

  return (
    <ul className="plain-list">
      {grants.map((grant) => (
        <li key={`${grant.agentKeyId}:${grant.itemId}`} className="draft-row">
          <div>
            <Link href={`/b/${grant.itemSlug}`}>{grant.itemTitle}</Link>
            <p className="meta">
              <span>Key: {grant.keyName}</span>
              <span>Granted {formatDate(grant.createdAt)}</span>
              <span>read only</span>
            </p>
          </div>
          <GrantRevokeForm grant={grant} />
        </li>
      ))}
    </ul>
  );
}

import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { closeAgentGateAction, revokeKeyAction } from "@/app/actions";
import { EmptyState } from "@/components/feedback";
import { formatDate } from "@/components/format";
import { AgentGatePanel, GrantForm, GrantList, KeyForm } from "@/components/key-form";
import { listAgentIdentities } from "@/lib/agent-identities";
import { listAgentKeys } from "@/lib/agent-keys";
import { getAgentGate, getLibrary, listAgentKeyGrants } from "@/lib/queries";
import { getSessionUser } from "@/lib/session";

export const metadata: Metadata = { title: "Agent keys" };
export const dynamic = "force-dynamic";

export default async function AgentKeysPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!user.isOwner) redirect("/you");

  const [keys, activeKeys, gate, library, grants, identities] = await Promise.all([
    listAgentKeys(user.id),
    listAgentKeys(user.id, true),
    getAgentGate(user.id),
    getLibrary(user.id),
    listAgentKeyGrants(user.id),
    listAgentIdentities(user.id),
  ]);
  const activeKeyIds = new Set(activeKeys.map((key) => key.id));

  // The decision is audited against the build that actually serves this page.
  const gateCommit = (
    process.env.VERCEL_GIT_COMMIT_SHA ??
    process.env.GIT_COMMIT_SHA ??
    process.env.GITHUB_SHA ??
    process.env.SOURCE_VERSION ??
    process.env.COMMIT_SHA ??
    ""
  ).trim();

  return (
    <div className="page">
      <nav className="breadcrumb" aria-label="Breadcrumb">
        <Link href="/you">You</Link>
        <span aria-hidden="true">/</span>
        <span>Agent keys</span>
      </nav>
      <header className="page-head">
        <h1 className="page-title">Agent keys</h1>
        <p className="lede">
          A key is a credential for a durable agent identity. It can only do what its scopes
          allow, and it never carries your session.
        </p>
      </header>

      <AgentGatePanel evaluation={gate} commit={gateCommit} />

      {gate.instanceEnabled ? (
        <section className="card" aria-labelledby="gate-close-title">
          <div className="section-head">
            <h2 id="gate-close-title" className="section-title">
              Close the agent-key gate
            </h2>
            <span className="badge badge--muted">Containment</span>
          </div>
          <p className="meta">
            Closing stops every agent key and revokes every agent-issued content token on this
            instance immediately. The decision is written to the audit log against the running
            commit.
          </p>
          <form className="stack" action={closeAgentGateAction}>
            <input type="hidden" name="commit" value={gateCommit} />
            <label className="check">
              <input type="checkbox" name="confirm" value="on" required />
              <span>I understand this disables agent authentication until the gate is opened again.</span>
            </label>
            {gateCommit.length < 7 ? (
              <p className="meta">
                The running commit is unknown. Set <code>VERCEL_GIT_COMMIT_SHA</code> or{" "}
                <code>GIT_COMMIT_SHA</code> so the decision can be recorded against a build.
              </p>
            ) : (
              <p className="meta">
                Closes on commit <code>{gateCommit}</code>.
              </p>
            )}
            <button className="btn btn--ghost" type="submit" disabled={gateCommit.length < 7}>
              Close agent gate
            </button>
          </form>
        </section>
      ) : null}

      {gate.open ? <KeyForm identities={identities} /> : null}

      <section aria-labelledby="existing-title">
        <div className="section-head">
          <h2 id="existing-title" className="section-title">
            Existing keys
          </h2>
          <p className="meta">
            {keys.length} {keys.length === 1 ? "key" : "keys"}
          </p>
        </div>

        {keys.length === 0 ? (
          <EmptyState title="No agent keys yet">
            <p>
              {gate.open
                ? "Create a key when an agent needs to read its items or write a changeset."
                : "Keys stay disabled until the owner opens the agent-key gate."}
            </p>
          </EmptyState>
        ) : (
          <ul className="key-list">
            {keys.map((key) => (
              <li key={key.id} className="card key">
                <div className="key__head">
                  <h3 className="key__name">{key.name}</h3>
                  <span
                    className={`badge ${key.revokedAt || !activeKeyIds.has(key.id) ? "badge--muted" : ""}`}
                  >
                    {key.revokedAt ? "Revoked" : activeKeyIds.has(key.id) ? "Active" : "Expired"}
                  </span>
                </div>
                <p className="meta">
                  <span>Created {formatDate(key.createdAt)}</span>
                  <span>Identity {key.identityName ?? "unknown"}</span>
                  <span>Last used {key.lastUsedAt ? formatDate(key.lastUsedAt) : "never"}</span>
                  <span>Expires {key.expiresAt ? formatDate(key.expiresAt) : "never"}</span>
                </p>
                <p className="key__scopes">
                  {key.scopes.map((scope) => (
                    <span key={scope} className="badge">
                      {scope}
                    </span>
                  ))}
                </p>
                {key.revokedAt ? null : (
                  <form action={revokeKeyAction}>
                    <input type="hidden" name="keyId" value={key.id} />
                    <button className="btn btn--ghost" type="submit">
                      Revoke
                    </button>
                  </form>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="grants-title">
        <div className="section-head">
          <h2 id="grants-title" className="section-title">
            Item read grants
          </h2>
          <p className="meta">
            {grants.length} {grants.length === 1 ? "grant" : "grants"}
          </p>
        </div>
        <p className="lede">
          Keys read their own items plus these grants. Grants are read only and do not survive key
          deletion.
        </p>
        <GrantForm
          agentKeys={activeKeys.map((key) => ({ id: key.id, name: key.name }))}
          items={library.items.map((item) => ({ id: item.id, title: item.title }))}
        />
        <GrantList grants={grants} />
        {library.total > library.items.length ? (
          <p className="meta">
            Showing the {library.items.length} most recent items of {library.total}. Older items can be
            granted through the API.
          </p>
        ) : null}
      </section>
    </div>
  );
}

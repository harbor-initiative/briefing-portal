import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge } from "@brief-portal/ui";
import { listAgentKeys } from "@/lib/agent-keys";
import { getActionPolicy, listPendingApprovals } from "@/lib/approvals";
import { healthcheck } from "@/lib/db";
import {
  evidenceHref,
  getGateOverview,
  type GateRecord,
  type GateStatus,
} from "@/lib/digest";
import {
  projectionDatabaseUrl,
  readProjectionConfig,
} from "@/lib/git-projection";
import { formatDate } from "@/components/format";
import { getSessionUser } from "@/lib/session";
import { readSettings } from "@/lib/settings";
import { storageCheck } from "@/lib/storage";
import {
  getIngestSummary,
  getProjectionSummary,
  getRecentAudit,
} from "@/components/workbench/data";
import { ApprovalDecisionForm } from "@/components/workbench/workbench-forms";
import { ApprovalPolicyMatrix, type PolicyValues } from "@/components/workbench/policy-matrix";
import op from "@/components/workbench/operations.module.css";
import styles from "@/components/workbench/workbench.module.css";

export const metadata: Metadata = { title: "Operations" };
export const dynamic = "force-dynamic";

const GATE_LABEL: Record<string, string> = {
  passed: "Passed",
  failed: "Failed",
  blocked: "Blocked",
  not_recorded: "Not recorded",
};

const GATE_TONE: Record<string, "success" | "danger" | "warning" | "neutral"> = {
  passed: "success",
  failed: "danger",
  blocked: "warning",
  not_recorded: "neutral",
};

function GateRecordCard({ id, label, record }: { id: string; label: string; record: GateRecord }) {
  return (
    <article className={op.card} aria-labelledby={`gate-${id}`}>
      <div className={op.cardHead}>
        <h3 id={`gate-${id}`}>{label}</h3>
        <Badge tone={GATE_TONE[record.status] ?? "neutral"}>
          {GATE_LABEL[record.status] ?? "Not recorded"}
        </Badge>
      </div>
      <dl className={op.facts}>
        <div>
          <dt>Owner</dt>
          <dd>{record.owner ?? "Not recorded"}</dd>
        </div>
        <div>
          <dt>Date</dt>
          <dd>{record.date ? formatDate(record.date) : "Not recorded"}</dd>
        </div>
        <div>
          <dt>Commit</dt>
          <dd>{record.commit ? <code>{record.commit}</code> : "Not recorded"}</dd>
        </div>
      </dl>
      {record.evidence.length > 0 ? (
        <ul className={op.links}>
          {record.evidence.map((item) => {
            const href = evidenceHref(item);
            return (
              <li key={item}>
                {href ? (
                  <a href={href} target="_blank" rel="noreferrer">
                    {item}
                  </a>
                ) : (
                  <code>{item}</code>
                )}
              </li>
            );
          })}
        </ul>
      ) : (
        <p className={styles.muted}>No evidence links recorded.</p>
      )}
      {record.blockers.length > 0 ? (
        <ul className={op.blockers}>
          {record.blockers.map((blocker) => (
            <li key={blocker}>{blocker}</li>
          ))}
        </ul>
      ) : null}
    </article>
  );
}

function detailLine(detail: Record<string, unknown>): string {
  return Object.entries(detail)
    .slice(0, 5)
    .map(([key, value]) => {
      const text = typeof value === "string" ? value : JSON.stringify(value);
      return `${key}=${text && text.length > 80 ? `${text.slice(0, 77)}…` : text}`;
    })
    .join(" · ");
}

export default async function OperationsPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!user.isOwner) redirect("/you");

  const [keys, activeKeys, gate, projection, ingest, audit, approvals, settings] =
    await Promise.all([
      listAgentKeys(user.id),
      listAgentKeys(user.id, true),
      getGateOverview(user.id),
      getProjectionSummary(user.id),
      getIngestSummary(user.id),
      getRecentAudit(user.id, 30),
      listPendingApprovals(user.id, 50),
      readSettings(),
    ]);

  const policies = await Promise.all(
    activeKeys.map(async (key) => {
      const stored = await getActionPolicy(user.id, key.id).catch(() => null);
      return stored
        ? { key, policy: stored.policy as PolicyValues, updatedAt: stored.updatedAt }
        : null;
    }),
  );

  const db = await healthcheck().then(
    () => ({ ok: true, detail: "Database connection and row-level role verified." }),
    () => ({ ok: false, detail: "Database health check failed." }),
  );
  const storage = await storageCheck().then(
    () => ({ ok: true, detail: "Content storage round-trip succeeded." }),
    () => ({ ok: false, detail: "Content storage round-trip failed." }),
  );

  let projectionConfig: { provider: string; branch: string } | null = null;
  let projectionConfigError: string | null = null;
  try {
    const config = readProjectionConfig();
    if (config) {
      projectionConfig = { provider: config.provider, branch: config.branch };
    }
  } catch {
    projectionConfigError = "Projection configuration is invalid; the cron refuses to run.";
  }
  const projectionDb = projectionDatabaseUrl() !== null;
  const gateStatuses: { id: string; label: string; gate: GateStatus }[] = [
    { id: "security", label: "Security gate", gate: gate.security },
    { id: "gate-b", label: "Gate B (public)", gate: gate.gateB },
  ];
  const keyNames = new Map(keys.map((key) => [key.id, key.name]));

  return (
    <div className={`page ${styles.page}`}>
      <header className="page-head">
        <div className={styles.headRow}>
          <div>
            <h1 className="page-title">Operations</h1>
            <p className="lede">
              Keys, gates, projection and the audit trail. Status is text plus icon; nothing here
              opens a gate or retries a projection on one click.
            </p>
          </div>
          <div className={styles.ownerLinks}>
            <Link href="/admin">Admin</Link>
            <Link href="/you/keys">Key management</Link>
          </div>
        </div>
      </header>

      <nav className={styles.metaLine} aria-label="Operations sections">
        <a href="#keys">Agent keys</a>
        <a href="#approvals">Approvals</a>
        <a href="#gate">Gate</a>
        <a href="#projection">Git projection</a>
        <a href="#health">Backup and ingest</a>
        <a href="#audit">Audit</a>
      </nav>

      <p className={styles.metaLine}>
        <span>Evaluated {new Date(gate.evaluatedAt).toLocaleString("en")}</span>
        <span>
          {keys.length} {keys.length === 1 ? "key" : "keys"} · {activeKeys.length} active
        </span>
        <span>
          {projection.pending} pending · {projection.failed} failed · {projection.committed}{" "}
          committed
        </span>
      </p>

      <section className="card" id="keys" aria-labelledby="keys-title">
        <div className="section-head">
          <h2 id="keys-title" className="section-title">
            Agent keys and action matrix
          </h2>
          <Link href="/you/keys" className={styles.inlineLink}>
            Create, revoke or close the gate in You
          </Link>
        </div>
        {keys.length === 0 ? (
          <p className={styles.muted}>
            No keys exist. <Link href="/you/keys">Create one in You</Link> when an agent needs to
            work.
          </p>
        ) : (
          <div className={op.keyList}>
            {keys.map((key) => {
              const active = activeKeys.some((entry) => entry.id === key.id);
              const matrix = policies.find((entry) => entry?.key.id === key.id);
              return (
                <article key={key.id} className={op.keyCard}>
                  <div className={op.cardHead}>
                    <h3>{key.name}</h3>
                    <Badge tone={key.revokedAt ? "danger" : active ? "success" : "neutral"}>
                      {key.revokedAt ? "Revoked" : active ? "Active" : "Inactive"}
                    </Badge>
                  </div>
                  <p className={styles.metaLine}>
                    <span>{key.scopes.join(", ") || "No scopes"}</span>
                    <span>Created {formatDate(key.createdAt)}</span>
                    <span>Last used {key.lastUsedAt ? formatDate(key.lastUsedAt) : "never"}</span>
                    <span>Expires {key.expiresAt ? formatDate(key.expiresAt) : "never"}</span>
                  </p>
                  {active && matrix ? (
                    <>
                      <p className={styles.muted}>
                        Effective matrix for this key. Auto still requires the action&apos;s scope;
                        ask creates a pending request; blocked refuses it.
                      </p>
                      <ApprovalPolicyMatrix keyId={key.id} policy={matrix.policy} />
                    </>
                  ) : (
                    <p className={styles.muted}>
                      The matrix applies to active keys. Restore access in You first.
                    </p>
                  )}
                </article>
              );
            })}
          </div>
        )}
      </section>

      <section className="card" id="approvals" aria-labelledby="approvals-title">
        <div className="section-head">
          <h2 id="approvals-title" className="section-title">
            Pending approvals
          </h2>
          <Badge tone={approvals.length > 0 ? "warning" : "neutral"}>{approvals.length}</Badge>
        </div>
        {approvals.length === 0 ? (
          <p className={styles.muted}>No pending approval requests.</p>
        ) : (
          <ul className={op.approvalList}>
            {approvals.map((approval) => (
              <li key={approval.id} className={op.approval}>
                <div className={op.cardHead}>
                  <h3>
                    {approval.action.replace("_", " ")} ·{" "}
                    {keyNames.get(approval.agentKeyId) ?? approval.agentKeyId.slice(0, 8)}
                  </h3>
                  <Badge tone="warning">Pending</Badge>
                </div>
                <p className={styles.metaLine}>
                  <span>
                    {approval.resourceType} · {approval.resourceId}
                  </span>
                  <span>Payload {approval.payloadHash.slice(0, 16)}…</span>
                  <span>Requested {formatDate(approval.requestedAt)}</span>
                  <span>
                    Expires {approval.expiresAt ? formatDate(approval.expiresAt) : "never"}
                  </span>
                </p>
                <ApprovalDecisionForm approvalId={approval.id} />
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="card" id="gate" aria-labelledby="gate-title">
        <div className="section-head">
          <h2 id="gate-title" className="section-title">
            Gate
          </h2>
          <Badge tone={gate.agentKeys.open ? "success" : "warning"}>
            Agent keys {gate.agentKeys.open ? "open" : "closed"}
          </Badge>
        </div>
        <p className={styles.muted}>
          The agent gate needs both the deploy flag and the instance setting. Opening or closing is
          a deliberate action on the key page, recorded against a commit.
        </p>
        <dl className={op.facts}>
          <div>
            <dt>Deploy flag</dt>
            <dd>{gate.agentKeys.envAllowed ? "Set" : "Not set"}</dd>
          </div>
          <div>
            <dt>Instance setting</dt>
            <dd>{gate.agentKeys.instanceEnabled ? "Enabled" : "Disabled"}</dd>
          </div>
          <div>
            <dt>Reason</dt>
            <dd>{gate.agentKeys.reason.replace(/_/g, " ")}</dd>
          </div>
          <div>
            <dt>Setup</dt>
            <dd>
              {gate.setup.complete ? "Complete" : "Incomplete"}
              {gate.setup.completedAt ? ` · ${formatDate(gate.setup.completedAt)}` : ""}
            </dd>
          </div>
        </dl>
        <div className={op.gateGrid}>
          <GateRecordCard id="setup" label="Setup gate" record={gate.setup.record} />
          {gateStatuses.map((entry) => (
            <GateRecordCard key={entry.id} id={entry.id} label={entry.label} record={entry.gate} />
          ))}
        </div>
        {gate.blockers.length > 0 ? (
          <div className={op.blockersBox}>
            <h3 className={styles.subhead}>Credential blockers</h3>
            <ul className={op.blockers}>
              {gate.blockers.map((blocker) => (
                <li key={blocker.key}>
                  <strong>{blocker.label}</strong> — {blocker.detail}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p className={styles.muted}>No credential blockers reported by this process.</p>
        )}
        <Link className={styles.inlineLink} href="/you/keys">
          Open gate controls
        </Link>
      </section>

      <section className="card" id="projection" aria-labelledby="projection-title">
        <div className="section-head">
          <h2 id="projection-title" className="section-title">
            Git projection
          </h2>
          <Badge tone={projection.failed > 0 ? "danger" : projection.pending > 0 ? "warning" : "success"}>
            {projection.failed > 0 ? "Failures" : projection.pending > 0 ? "Pending" : "Current"}
          </Badge>
        </div>
        <div className={op.metrics}>
          <div>
            <span className={op.metricValue}>{projection.pending}</span>
            <span className={op.metricLabel}>Pending</span>
          </div>
          <div>
            <span className={op.metricValue}>{projection.committed}</span>
            <span className={op.metricLabel}>Committed</span>
          </div>
          <div>
            <span className={op.metricValue}>{projection.failed}</span>
            <span className={op.metricLabel}>Failed</span>
          </div>
        </div>
        <dl className={op.facts}>
          <div>
            <dt>Provider</dt>
            <dd>{projectionConfig ? `${projectionConfig.provider} · ${projectionConfig.branch}` : "Not configured"}</dd>
          </div>
          <div>
            <dt>Worker database</dt>
            <dd>{projectionDb ? "Configured" : "Missing GIT_DATABASE_URL or INGEST_DATABASE_URL"}</dd>
          </div>
          <div>
            <dt>Retry</dt>
            <dd>Runs from the configured cron route; this page does not trigger it.</dd>
          </div>
        </dl>
        {projectionConfigError ? <p className={op.error}>{projectionConfigError}</p> : null}
        {projection.failures.length > 0 ? (
          <ul className={op.links}>
            {projection.failures.map((failure) => (
              <li key={failure.id}>
                <Link href={`/workbench?tab=inbox&sel=projection:${failure.id}`}>
                  {failure.title}
                </Link>{" "}
                <span className={styles.muted}>
                  {formatDate(failure.createdAt)}
                  {failure.message ? ` · ${failure.message}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className={styles.muted}>No failed projections.</p>
        )}
      </section>

      <section className="card" id="health" aria-labelledby="health-title">
        <div className="section-head">
          <h2 id="health-title" className="section-title">
            Backup and ingest
          </h2>
          <Badge tone={db.ok && storage.ok ? "success" : "danger"}>
            {db.ok && storage.ok ? "Healthy" : "Attention"}
          </Badge>
        </div>
        <p className={styles.muted}>
          Backup is provider-managed. This process can prove database and content-storage
          reachability, not that a restore point exists.
        </p>
        <div className={op.checks}>
          <p>
            <Badge tone={db.ok ? "success" : "danger"}>{db.ok ? "OK" : "Failed"}</Badge>{" "}
            {db.detail}
          </p>
          <p>
            <Badge tone={storage.ok ? "success" : "danger"}>{storage.ok ? "OK" : "Failed"}</Badge>{" "}
            {storage.detail}
          </p>
        </div>
        <div className={op.metrics}>
          <div>
            <span className={op.metricValue}>{ingest.items}</span>
            <span className={op.metricLabel}>Items</span>
          </div>
          <div>
            <span className={op.metricValue}>{ingest.published}</span>
            <span className={op.metricLabel}>Published</span>
          </div>
          <div>
            <span className={op.metricValue}>{ingest.drafts}</span>
            <span className={op.metricLabel}>Drafts</span>
          </div>
        </div>
        <dl className={op.facts}>
          <div>
            <dt>Last catalogue change</dt>
            <dd>{ingest.lastChangeAt ? formatDate(ingest.lastChangeAt) : "No items"}</dd>
          </div>
          <div>
            <dt>Last ingest log</dt>
            <dd>{ingest.lastIngestAt ? formatDate(ingest.lastIngestAt) : "No ingest event in the audit log"}</dd>
          </div>
          <div>
            <dt>Import gate</dt>
            <dd>
              {settings.importAllow.length === 0
                ? "Closed: no allowed prefixes"
                : `${settings.importAllow.length} allowed, ${settings.importDeny.length} denied`}
            </dd>
          </div>
        </dl>
        <Link className={styles.inlineLink} href="/admin#import">
          Edit import gate in Admin
        </Link>
      </section>

      <section className="card" id="audit" aria-labelledby="audit-title">
        <div className="section-head">
          <h2 id="audit-title" className="section-title">
            Audit
          </h2>
          <p className={styles.metaLine}>
            {audit.length} recent {audit.length === 1 ? "entry" : "entries"}
          </p>
        </div>
        {audit.length === 0 ? (
          <p className={styles.muted}>No audit entries yet.</p>
        ) : (
          <ol className={op.audit}>
            {audit.map((entry) => (
              <li key={entry.id}>
                <span className={op.auditAction}>{entry.action}</span>
                <span className={op.auditMeta}>
                  {entry.via}
                  {entry.itemSlug ? (
                    <>
                      {" · "}
                      <Link href={`/b/${entry.itemSlug}`}>{entry.itemSlug}</Link>
                    </>
                  ) : null}
                  {" · "}
                  {new Date(entry.createdAt).toLocaleString("en")}
                </span>
                {Object.keys(entry.detail).length > 0 ? (
                  <code className={op.auditDetail}>{detailLine(entry.detail)}</code>
                ) : null}
              </li>
            ))}
          </ol>
        )}
      </section>

      <p className={styles.metaLine}>
        <span>Instance {settings.brand.name}</span>
        <span>
          {ingest.items} {ingest.items === 1 ? "item" : "items"} tracked
        </span>
      </p>
    </div>
  );
}

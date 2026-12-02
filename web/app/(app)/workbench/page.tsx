import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge } from "@brief-portal/ui";
import { listAgentKeys } from "@/lib/agent-keys";
import { listAgentRuns, type AgentRunSummary } from "@/lib/agent-runs";
import { listPendingApprovals, type ApprovalRequest } from "@/lib/approvals";
import { listOwnerForms, type AgentForm } from "@/lib/forms";
import { EmptyState } from "@/components/feedback";
import { formatDate } from "@/components/format";
import { HandoffForm } from "@/components/handoff-form";
import { firstParam, type SearchParams } from "@/components/params";
import {
  getImportGate,
  getInbox,
  getOwnerDrafts,
  getPatterns,
  getRequests,
} from "@/lib/queries";
import { getSessionUser } from "@/lib/session";
import { readSettings, workbenchAccess } from "@/lib/settings";
import type { InboxEvent, Item, Pattern } from "@/lib/types";
import type { FailedProjection } from "@/lib/queries";
import { parsePatternManifest, type PatternManifest } from "@/lib/patterns";
import { readAppearance } from "@/lib/theme";
import { DiffView } from "@/components/workbench/diff-view";
import { MemberRequestForm } from "@/components/workbench/member-request-form";
import {
  PatternPreviewCard,
  type PatternPreviewItem,
} from "@/components/workbench/pattern-preview";
import {
  AgentFormAnswer,
  ApprovalDecisionForm,
  ArchiveItemForm,
  DraftsBulkPanel,
  MarkHandledForm,
  PublishDraftForm,
  RequestChangesForm,
} from "@/components/workbench/workbench-forms";
import { WorkbenchLive } from "@/components/workbench/live";
import { WorkbenchTabs, type WorkbenchTab } from "@/components/workbench/workbench-tabs";
import {
  getChangesetDiff,
  getCurrentDiff,
  getOwnRequests,
  type ChangesetDiffView,
  type OwnRequest,
} from "@/components/workbench/data";
import styles from "@/components/workbench/workbench.module.css";

export const metadata: Metadata = { title: "Workbench" };
export const dynamic = "force-dynamic";

const STATUS_LABELS: Record<string, string> = {
  open: "Open",
  accepted: "Accepted",
  done: "Done",
  declined: "Declined",
};

type QueueTone = "neutral" | "accent" | "success" | "warning" | "danger";

type QueueEntry = {
  id: string;
  kind: "approval" | "event" | "draft" | "projection" | "request";
  title: string;
  detail: string;
  status: string;
  tone: QueueTone;
  timestamp: string;
  unread?: boolean;
};

function stamp(value: Date): string {
  return new Intl.DateTimeFormat("en", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(value);
}

function fallbackManifest(pattern: Pattern): PatternManifest {
  return {
    schema: 1,
    slug: pattern.slug,
    name: pattern.name,
    type: "other",
    description: pattern.description,
    version: pattern.version,
    license: "unknown",
    attribution: "",
    defaultTheme: "ink-midnight",
    preview: { kind: "fallback", summary: "" },
    slots: [],
    files: [],
    template: "",
    css: "",
  };
}

function patternItems(patterns: Pattern[]): PatternPreviewItem[] {
  return patterns.map((pattern) => ({
    id: pattern.id,
    slug: pattern.slug,
    name: pattern.name,
    description: pattern.description,
    version: pattern.version,
    manifest: parsePatternManifest(pattern.manifest) ?? fallbackManifest(pattern),
  }));
}

function entryHref(tab: WorkbenchTab, id: string): string {
  const search = new URLSearchParams();
  search.set("tab", tab);
  search.set("sel", id);
  return `/workbench?${search.toString()}`;
}

function buildQueue({
  approvals,
  inbox,
  drafts,
  failures,
  requests,
  isOwner,
}: {
  approvals: ApprovalRequest[];
  inbox: InboxEvent[];
  drafts: Item[];
  failures: FailedProjection[];
  requests: OwnRequest[];
  isOwner: boolean;
}): QueueEntry[] {
  const entries: QueueEntry[] = [];

  if (isOwner) {
    entries.push(
      ...approvals.map((approval) => ({
        id: `approval:${approval.id}`,
        kind: "approval" as const,
        title: `${approval.action.replace("_", " ")} needs approval`,
        detail: `${approval.resourceType} · ${approval.resourceId.slice(0, 8)}`,
        status: "Awaiting approval",
        tone: "warning" as const,
        timestamp: approval.requestedAt,
      })),
    );
  }

  entries.push(
    ...inbox.map((event) => ({
      id: `event:${event.id}`,
      kind: "event" as const,
      title: event.itemTitle ?? (typeof event.payload.prompt === "string" ? event.payload.prompt : "Agent request"),
      detail: event.itemSlug ? `Item ${event.itemSlug}` : `Event ${event.kind}`,
      status: event.handledAt ? "Handled" : event.readAt ? "Read" : "Unread",
      tone: event.handledAt ? ("success" as const) : event.readAt ? ("neutral" as const) : ("accent" as const),
      timestamp: event.createdAt,
      unread: !event.readAt,
    })),
  );

  if (isOwner) {
    entries.push(
      ...drafts.map((draft) => ({
        id: `draft:${draft.slug}`,
        kind: "draft" as const,
        title: draft.title,
        detail: draft.category || "Uncategorized",
        status: "Draft",
        tone: "neutral" as const,
        timestamp: draft.updatedAt,
      })),
      ...failures.map((failed) => ({
        id: `projection:${failed.id}`,
        kind: "projection" as const,
        title: failed.itemTitle,
        detail: "Git projection failed",
        status: "Failed projection",
        tone: "danger" as const,
        timestamp: failed.createdAt,
      })),
    );
  }

  if (!isOwner) {
    entries.push(
      ...requests.map((request) => ({
        id: `request:${request.id}`,
        kind: "request" as const,
        title: request.prompt,
        detail: request.patternSlug ?? "No pattern",
        status: STATUS_LABELS[request.status] ?? request.status,
        tone: request.status === "declined" ? ("danger" as const) : ("neutral" as const),
        timestamp: request.createdAt,
      })),
    );
  }

  return entries.sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

function ApprovalDetail({
  approval,
  keys,
}: {
  approval: ApprovalRequest;
  keys: { id: string; name: string }[];
}) {
  const key = keys.find((entry) => entry.id === approval.agentKeyId);
  return (
    <div className={styles.detailBody}>
      <div className={styles.detailHead}>
        <div>
          <p className={styles.kicker}>Approval request</p>
          <h2 className={styles.detailTitle}>{approval.action.replace("_", " ")}</h2>
        </div>
        <Badge tone="warning">Awaiting approval</Badge>
      </div>
      <dl className={styles.facts}>
        <div>
          <dt>Agent key</dt>
          <dd>{key?.name ?? approval.agentKeyId}</dd>
        </div>
        <div>
          <dt>Resource</dt>
          <dd>
            {approval.resourceType} · <code>{approval.resourceId}</code>
          </dd>
        </div>
        <div>
          <dt>Proposed effect</dt>
          <dd>
            Payload <code className={styles.hash}>{approval.payloadHash}</code>
          </dd>
        </div>
        <div>
          <dt>Requested</dt>
          <dd>{stamp(new Date(approval.requestedAt))}</dd>
        </div>
        <div>
          <dt>Expires</dt>
          <dd>{approval.expiresAt ? stamp(new Date(approval.expiresAt)) : "No expiry"}</dd>
        </div>
      </dl>
      <p className={styles.muted}>
        Approval performs no side effect. After approval, the key must retry the exact
        method/path/body with this request&apos;s id as <code>x-approval-id</code>; the claim is
        single-use.
      </p>
      <ApprovalDecisionForm approvalId={approval.id} />
    </div>
  );
}

function DiffBlock({ diff }: { diff: ChangesetDiffView | null }) {
  if (!diff) return <p className={styles.muted}>No changeset diff is available for this entry.</p>;
  return <DiffView diff={diff} />;
}

function FormsPanel({ forms }: { forms: AgentForm[] }) {
  return (
    <section className={styles.formsPanel} aria-labelledby="clarifications-title">
      <div className={styles.paneHead}>
        <h2 id="clarifications-title" className={styles.paneTitle}>
          Clarifications
        </h2>
        <Badge tone="warning">{forms.length} waiting</Badge>
      </div>
      <p className={styles.muted}>
        Structured questions from agent keys. Answers are saved with the form and
        returned to the agent; no item or publishing action is implied.
      </p>
      <div className={styles.formCardGrid}>
        {forms.map((form) => (
          <article key={form.id} className={styles.formCard}>
            <p className={styles.kicker}>Agent clarification</p>
            <h3 className={styles.formTitle}>{form.title}</h3>
            <p className={styles.prompt}>{form.prompt}</p>
            <p className={styles.metaLine}>
              {form.runId ? <span>Run {form.runId}</span> : null}
              <span>{form.fields.length} fields</span>
              <span>{stamp(new Date(form.createdAt))}</span>
            </p>
            <AgentFormAnswer form={form} />
          </article>
        ))}
      </div>
    </section>
  );
}

export default async function WorkbenchPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const settings = await readSettings();
  const access = workbenchAccess(settings, user.isOwner);
  if (access === "none") {
    return (
      <div className="page">
        <header className="page-head">
          <h1 className="page-title">Workbench</h1>
        </header>
        <EmptyState title="Workbench is not available">
          <p>
            This instance keeps the Workbench owner-only. You can still read and search the library,
            and any requests you already sent are in your history.
          </p>
          <p>
            <Link href="/">Return to the library</Link>
          </p>
        </EmptyState>
      </div>
    );
  }

  const query = await searchParams;
  const requestedTab = firstParam(query.tab);
  const tab: WorkbenchTab = requestedTab === "studio" && access !== "requests" ? "studio" : "inbox";
  const selection = firstParam(query.sel);
  const isOwner = user.isOwner;
  const isRequestOnly = access === "requests";

  const [inbox, requestsResult, patterns, drafts, gate, keys, approvals, ownRequests, runs, forms] =
    await Promise.all([
      getInbox(user.id),
      getRequests(user.id),
      getPatterns(user.id),
      isOwner ? getOwnerDrafts(user.id) : Promise.resolve([]),
      isOwner ? getImportGate(user.id) : Promise.resolve({ allow: [], deny: [] }),
      isOwner ? listAgentKeys(user.id, true) : Promise.resolve([]),
      isOwner ? listPendingApprovals(user.id, 50) : Promise.resolve([]),
      isOwner ? Promise.resolve([]) : getOwnRequests(user.id),
      isOwner ? listAgentRuns({ kind: "user", id: user.id }, 8) : Promise.resolve([] as AgentRunSummary[]),
      isOwner ? listOwnerForms(user.id, { status: "pending", limit: 20 }) : Promise.resolve([]),
    ]);

  const queue = buildQueue({
    approvals,
    inbox,
    drafts,
    failures: requestsResult.failedProjections,
    requests: ownRequests,
    isOwner,
  });

  const appearance = await readAppearance(settings.material);
  const previewMode = appearance.theme === "dark" ? "dark" : "light";
  const gallery = patternItems(patterns);
  const syncedAt = new Date();
  const refreshQuery = new URLSearchParams();
  refreshQuery.set("tab", tab);
  if (selection) refreshQuery.set("sel", selection);

  let diff: ChangesetDiffView | null = null;
  if (tab === "inbox" && selection?.startsWith("event:")) {
    const event = inbox.find((entry) => `event:${entry.id}` === selection);
    if (event?.itemSlug) diff = await getCurrentDiff(user.id, event.itemSlug);
  } else if (tab === "inbox" && selection?.startsWith("draft:")) {
    diff = await getCurrentDiff(user.id, selection.slice("draft:".length));
  } else if (tab === "inbox" && selection?.startsWith("projection:")) {
    diff = await getChangesetDiff(user.id, selection.slice("projection:".length));
  }

  const approval = selection?.startsWith("approval:")
    ? approvals.find((entry) => `approval:${entry.id}` === selection)
    : undefined;
  const event = selection?.startsWith("event:")
    ? inbox.find((entry) => `event:${entry.id}` === selection)
    : undefined;
  const draft = selection?.startsWith("draft:")
    ? drafts.find((entry) => `draft:${entry.slug}` === selection)
    : undefined;
  const failure = selection?.startsWith("projection:")
    ? requestsResult.failedProjections.find((entry) => `projection:${entry.id}` === selection)
    : undefined;
  const request = selection?.startsWith("request:")
    ? ownRequests.find((entry) => `request:${entry.id}` === selection)
    : undefined;

  const selectedEntry = queue.find((entry) => entry.id === selection);

  const queuePane = (
    <section className={styles.queuePane} aria-labelledby="queue-title">
      <div className={styles.paneHead}>
        <h2 id="queue-title" className={styles.paneTitle}>
          Inbox
        </h2>
        <Badge tone="neutral">{queue.length} items</Badge>
      </div>
      <p className={styles.catchUp}>
        <span>Last synced {stamp(syncedAt)}</span>
        <Link href={`/workbench?${refreshQuery.toString()}`}>Refresh</Link>
      </p>
      <WorkbenchLive />

      {runs.length > 0 ? (
        <section aria-labelledby="agent-runs-title">
          <h3 id="agent-runs-title" className={styles.sectionTitle}>
            Agent runs
          </h3>
          <ul className="plain-list">
            {runs.map((run) => (
              <li key={`${run.agentKeyId}:${run.runId}`}>
                <strong>{run.runId}</strong>{" "}
                <span className="meta">
                  {run.agentName ?? run.agentKeyId} · {run.eventCount} event
                  {run.eventCount === 1 ? "" : "s"} · {stamp(new Date(run.lastAt))}
                </span>
                <p className="muted">
                  {run.lastKind.replace("_", " ")}: {run.lastMessage || "No message"}
                </p>
                {run.itemSlug ? (
                  <p>
                    <Link href={`/b/${run.itemSlug}`}>{run.itemTitle ?? run.itemSlug}</Link>
                  </p>
                ) : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {queue.length === 0 ? (
        <EmptyState title="Nothing needs you" action={{ href: "/", label: "Browse the library" }}>
          <p>Agent events and request replies appear here. There is no unread backlog.</p>
        </EmptyState>
      ) : (
        <ul className={styles.queue}>
          {queue.map((entry) => (
            <li key={entry.id}>
              <Link
                href={entryHref("inbox", entry.id)}
                className={styles.queueRow}
                data-tone={entry.tone}
                aria-current={entry.id === selection ? "true" : undefined}
              >
                <span className={styles.queueMain}>
                  <span className={styles.queueKind}>
                    {entry.kind === "event" ? "Event" : entry.kind}
                    {entry.unread ? <span className={styles.unreadDot} aria-label="Unread" /> : null}
                  </span>
                  <span className={styles.queueTitle}>{entry.title}</span>
                  <span className={styles.queueDetail}>{entry.detail}</span>
                </span>
                <span className={styles.queueStatus}>
                  <Badge tone={entry.tone}>{entry.status}</Badge>
                  <span className={styles.queueTime}>
                    {formatDate(entry.timestamp)}{" "}
                    {new Intl.DateTimeFormat("en", { timeStyle: "short" }).format(
                      new Date(entry.timestamp),
                    )}
                  </span>
                </span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </section>
  );

  const detailPane = (
    <section className={styles.detailPane} aria-labelledby="detail-title">
      <div className={styles.paneHead}>
        <h2 id="detail-title" className={styles.paneTitle}>
          Detail
        </h2>
        {selection ? (
          <Link className={styles.backLink} href={`/workbench?tab=inbox`}>
            Clear selection
          </Link>
        ) : null}
      </div>

      {!selection || !selectedEntry ? (
        <p className={styles.muted}>Select a queue row to read its diff and next action.</p>
      ) : approval ? (
        <ApprovalDetail approval={approval} keys={keys} />
      ) : event ? (
        <div className={styles.detailBody}>
          <div className={styles.detailHead}>
            <div>
              <p className={styles.kicker}>{event.kind}</p>
              <h2 className={styles.detailTitle}>
                {event.itemSlug ? (
                  <Link href={`/b/${event.itemSlug}`}>{event.itemTitle ?? event.itemSlug}</Link>
                ) : (
                  event.itemTitle ?? "Agent request"
                )}
              </h2>
            </div>
            <Badge tone={event.handledAt ? "success" : event.readAt ? "neutral" : "accent"}>
              {event.handledAt ? "Handled" : event.readAt ? "Read" : "Unread"}
            </Badge>
          </div>
          <p className={styles.muted}>Received {stamp(new Date(event.createdAt))}</p>
          {typeof event.payload.prompt === "string" ? (
            <p className={styles.prompt}>{event.payload.prompt}</p>
          ) : null}
          <div className={styles.buttonRow}>
            {event.itemSlug ? (
              <Link className={styles.inlineLink} href={`/b/${event.itemSlug}`}>
                Open reader
              </Link>
            ) : null}
            <MarkHandledForm eventId={event.id} handled={Boolean(event.handledAt)} />
          </div>
          <DiffBlock diff={diff} />
        </div>
      ) : draft ? (
        <div className={styles.detailBody}>
          <div className={styles.detailHead}>
            <div>
              <p className={styles.kicker}>Draft changeset</p>
              <h2 className={styles.detailTitle}>
                <Link href={`/b/${draft.slug}`}>{draft.title}</Link>
              </h2>
            </div>
            <Badge tone="neutral">Draft</Badge>
          </div>
          <p className={styles.metaLine}>
            <span>{draft.category || "Uncategorized"}</span>
            <span>{draft.type}</span>
            <span>Updated {stamp(new Date(draft.updatedAt))}</span>
          </p>
          <DiffBlock diff={diff} />
          <div className={styles.actionGrid}>
            <PublishDraftForm slug={draft.slug} />
            <ArchiveItemForm slug={draft.slug} />
          </div>
          <section className={styles.subsection} aria-labelledby="request-changes-title">
            <h3 id="request-changes-title" className={styles.subhead}>
              Request changes
            </h3>
            <RequestChangesForm
              slug={draft.slug}
              agentKeys={keys.map((key) => ({ id: key.id, name: key.name }))}
            />
          </section>
          <Link className={styles.inlineLink} href={`/b/${draft.slug}`}>
            Open reader
          </Link>
        </div>
      ) : failure ? (
        <div className={styles.detailBody}>
          <div className={styles.detailHead}>
            <div>
              <p className={styles.kicker}>Git projection</p>
              <h2 className={styles.detailTitle}>{failure.itemTitle}</h2>
            </div>
            <Badge tone="danger">Failed</Badge>
          </div>
          <p className={styles.muted}>
            Saved to the database but not committed to Git. The cron projection retries it; the
            Operations page shows the run status and credentials.
          </p>
          <DiffBlock diff={diff} />
          <div className={styles.buttonRow}>
            <Link className={styles.inlineLink} href={`/b/${failure.itemSlug}`}>
              Open reader
            </Link>
            <Link className={styles.inlineLink} href="/operations#projection">
              Open Operations projection
            </Link>
          </div>
        </div>
      ) : request ? (
        <div className={styles.detailBody}>
          <div className={styles.detailHead}>
            <div>
              <p className={styles.kicker}>Request</p>
              <h2 className={styles.detailTitle}>{STATUS_LABELS[request.status] ?? request.status}</h2>
            </div>
            <Badge tone={request.status === "declined" ? "danger" : "neutral"}>
              {STATUS_LABELS[request.status] ?? request.status}
            </Badge>
          </div>
          <p className={styles.prompt}>{request.prompt}</p>
          <p className={styles.metaLine}>
            {request.patternSlug ? <span>{request.patternSlug}</span> : null}
            {request.theme ? <span>{request.theme}</span> : null}
            <span>Sent {stamp(new Date(request.createdAt))}</span>
          </p>
        </div>
      ) : (
        <p className={styles.muted}>This queue entry is no longer available. Refresh the queue.</p>
      )}
    </section>
  );

  const studioPane = (
    <div className={styles.studio}>
      <section aria-labelledby="studio-gallery-title">
        <div className={styles.paneHead}>
          <h2 id="studio-gallery-title" className={styles.paneTitle}>
            Patterns
          </h2>
          <p className={styles.metaLine}>
            {gallery.length} {gallery.length === 1 ? "pattern" : "patterns"}
          </p>
        </div>
        {gallery.length === 0 ? (
          <EmptyState title="No patterns installed">
            <p>
              The owner can install a manifest from Admin, or run the Pattern Studio seed, then
              reload this page.
            </p>
          </EmptyState>
        ) : (
          <div className={styles.patternGrid}>
            {gallery.map((pattern) => (
              <PatternPreviewCard key={pattern.id} pattern={pattern} mode={previewMode} />
            ))}
          </div>
        )}
      </section>

      <section aria-labelledby="composer-title" className={styles.composer}>
        <div className={styles.paneHead}>
          <h2 id="composer-title" className={styles.paneTitle}>
            Composer
          </h2>
        </div>
        {isOwner ? (
          <>
            <HandoffForm patterns={patterns} agentKeys={keys} />
            <section className={styles.subsection} aria-labelledby="gate-title">
              <h3 id="gate-title" className={styles.subhead}>
                Import gate
              </h3>
              <p className={styles.muted}>
                The import gate is reserved for future importers. Agents create
                drafts through the API; no importer service ships in the public
                stack. Default denies: {gate.deny.join(", ") || "none"}. The
                full form lives in Admin.
              </p>
              <p className={styles.metaLine}>
                <span>{gate.allow.length} allowed</span>
                <Link href="/admin#import">Edit in Admin</Link>
              </p>
            </section>
          </>
        ) : (
          <MemberRequestForm patterns={patterns.map((pattern) => ({ id: pattern.id, name: pattern.name }))} />
        )}
      </section>
    </div>
  );

  const requestOnly = (
    <div className={styles.requestOnly}>
      <section aria-labelledby="member-requests-title">
        <div className={styles.paneHead}>
          <h2 id="member-requests-title" className={styles.paneTitle}>
            Your requests
          </h2>
          <Badge tone="neutral">{ownRequests.length}</Badge>
        </div>
        {ownRequests.length === 0 ? (
          <p className={styles.muted}>No open requests. Send one below.</p>
        ) : (
          <ul className={styles.requestList}>
            {ownRequests.map((entry) => (
              <li key={entry.id} className={styles.requestCard}>
                <p>{entry.prompt}</p>
                <p className={styles.metaLine}>
                  <span>{STATUS_LABELS[entry.status] ?? entry.status}</span>
                  {entry.patternSlug ? <span>{entry.patternSlug}</span> : null}
                  <span>{stamp(new Date(entry.createdAt))}</span>
                </p>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-labelledby="member-compose-title">
        <div className={styles.paneHead}>
          <h2 id="member-compose-title" className={styles.paneTitle}>
            New request
          </h2>
        </div>
        <MemberRequestForm patterns={patterns.map((pattern) => ({ id: pattern.id, name: pattern.name }))} />
      </section>
    </div>
  );

  return (
    <div className={`page ${styles.page}`} data-wb-access={access}>
      <header className="page-head">
        <div className={styles.headRow}>
          <div>
            <h1 className="page-title">Workbench</h1>
            <p className="lede">
              {isRequestOnly
                ? "Send a request, then read the owner's reply here. This surface has no owner controls."
                : "Review the agent's changesets and approvals, then ask for the next briefing."}
            </p>
          </div>
          {isOwner ? (
            <div className={styles.ownerLinks}>
              <Link href="/admin">Admin</Link>
              <Link href="/operations">Operations</Link>
            </div>
          ) : null}
        </div>
      </header>

      {isRequestOnly ? (
        requestOnly
      ) : (
        <>
          {isOwner ? (
            <DraftsBulkPanel
              drafts={drafts.map((draft) => ({
                slug: draft.slug,
                title: draft.title,
                category: draft.category,
                updatedAt: draft.updatedAt,
              }))}
            />
          ) : null}
          {forms.length > 0 ? <FormsPanel forms={forms} /> : null}
          <WorkbenchTabs active={tab} />
          <div className={styles.tabsHint}>
            <span className={styles.muted}>
              {tab === "inbox"
                ? "Queue and detail. The queue is a catch-up snapshot."
                : "Pattern gallery and composer."}
            </span>
          </div>
          {tab === "inbox" ? (
            <div className={styles.inboxLayout} data-selected={selection ? "" : undefined}>
              {queuePane}
              {detailPane}
            </div>
          ) : (
            studioPane
          )}
        </>
      )}
    </div>
  );
}

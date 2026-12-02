# Roadmap

This roadmap describes outcomes, not a delivery calendar. The project does not
publish dates or adoption targets. An item is listed as shipped because it is in
the repository, not because it was announced.

Status meanings:

- **Shipped** — available in `v0.1.0-rc.1`, the current public preview.
- **Next** — agreed direction with a concrete product outcome. Not scheduled.
- **Exploring** — under evaluation; may change or never ship.
- **Not planned** — outside the product boundary unless the project explicitly
  reverses the decision.

## Shipped in v0.1.0-rc.1

### A durable library

- Library index with list and grid views, per-member default sort, category and
  type filters, active-filter chips, read counts, and cursor pagination.
- Today as a reading surface: continue reading, recently read, highlights and
  notes, pinned collections, and collection shortcuts.
- Collections that combine a saved query with manually pinned items, private by
  default and readable by active members when shared.
- A full-text search route with saved views, plus a command palette with recent
  queries, grouped results, and keyboard navigation.
- Ask, an extractive answer path over readable library passages with numbered
  citations. It does not generate text.

### A reader built for long-form work

- Host-rendered semantic documents with stable block anchors, reading progress,
  scroll restoration, notes, and highlights.
- Original and Reader views for semantic documents and Markdown, with host
  typography, text scaling, and per-member preferences.
- Read-only sandboxed rendering for legacy HTML, a host PDF viewer, and isolated
  interactive artifacts with explicit labels and no false progress.
- Owner share links with expiry, single-use mode, QR handoff, status, access
  counts, and revocation.
- Owner changeset history with readable diffs and rollback.

### Review and direction for agent work

- Workbench inbox with approvals, agent events, draft changesets, failed
  projections, and member requests in one queue.
- Readable diffs and explicit publish, request-changes, archive, and open-reader
  actions.
- Payload-bound approval requests. Approval performs no side effect; the agent
  retries the exact request with a single-use approval header.
- Agent runs and append-only run events, with run history visible in the
  Workbench.
- Schema-driven clarification forms whose answers are persisted and returned to
  the agent.
- A pattern gallery with real previews and version/license information, and a
  handoff composer that queues a request instead of claiming the work is done.
- Instance policy for Workbench visibility: owner only, member requests, or
  member full.

### Agent and operator surfaces

- Scoped REST API and an MCP server over the same routes, with API keys, scopes,
  item grants, idempotency, and access-log audit.
- Immutable changesets, publication state, archive, rollback, and Git
  projection with visible failure state.
- Admin for brand, access, material default, import gate, home values, and the
  pattern registry.
- Operations for keys, the approval matrix, gate state, projection, health, and
  audit.
- Email sign-in with optional passkeys, an allowlisted domain and exact-address
  access policy, and owner-only routes enforced on the server.
- A separate cookieless content origin with short-lived capability tokens,
  sandboxed documents, and an explicit CSP boundary.
- Installable PWA shell, an explicit online/offline state, and an opt-in
  device-local cache for recent reader pages.
- Vercel deployment with Neon, private Blob storage, and Resend; Docker Compose
  self-hosting with Caddy; synthetic demo seed data.

### Evaluation and demo

- A synthetic, idempotent local demo seed with semantic, legacy, and
  search/collection examples.
- A separate hosted read-only public demo at
  `app.brief.harborgovcon.com`, using `PUBLIC_DEMO`, a synthetic
  non-owner reader, a dedicated database and private Blob store, no sign-in,
  no email, no agent keys, and no writable routes.

## Next

These are the next product outcomes. They are ordered by dependency and by what
they unlock, not by a release date.

### Remote agent connections and delivery

- **Remote MCP peers and A2A endpoints.** Let an instance connect to another
  agent service under explicit key and owner policy, instead of requiring the
  agent to call this instance directly.
- **Outbound webhooks.** Notify an external system when an item is published,
  an approval is needed, or a projection fails, with per-integration rate
  limits, retry behavior, and a visible failure state.

Why: the current API and MCP server are inbound surfaces. Teams that run agents
elsewhere need the library to participate in their workflow without copying
credentials or polling the queue.

### Interactive answers

- Extend the answer contract so an answer can carry native text, citations, and
  optional isolated interactive HTML with a manifest and capability token.
- Keep citations attached to the answer that produced them.
- Reuse the existing content-origin sandbox; no script executes on the app
  origin.

Why: an extractive answer is honest but static. Some retrieval results are
better explored as a chart, table, or small tool. This must not become a second
content security model.

### Operations at scale

- Delivery and readiness alerting for the instance, without requiring an
  operator to watch the Operations page.
- Audit export and retention controls for notes, annotations, access logs, and
  run events.
- Clearer projection retry and failure visibility across instances that project
  to Git.

Why: the current Operations surface is a control room for one owner. Larger
deployments need the same facts in alerts and exports, with retention stated in
product terms rather than left to database administration.

### Enterprise identity

- SSO and SCIM for instances that need centrally managed accounts and groups.
- Keep the one-instance-per-organization model. Identity integration does not
  introduce multi-tenancy or self-serve billing.

Why: email-domain admission and exact-address allowlists are sufficient for
small teams but not for an organization that already runs an identity provider.

## Exploring

- **Richer pattern authoring.** Better previews and validation for pattern
  manifests, without turning the portal into a WYSIWYG editor.
- **More material variants.** Additional palettes only after the existing
  materials pass the same contrast, focus, and mobile review; material count is
  not a goal.
- **Broader import ergonomics.** Clearer mapping and validation for converted
  office files, while keeping the agent API as the catalogue writer.

## Not planned

- A shared multi-tenant database or self-serve billing inside one instance.
- An in-portal chat interface or a model provider operated by the portal.
- A WYSIWYG editor for agent-authored HTML.
- Handling controlled unclassified information (CUI).
- Per-customer code forks.
- Features that exist only to inflate a launch surface: invented usage counts,
  customer logos, testimonials, or synthetic activity.

## How direction is decided

The product stays library-first. A proposal is more likely to be accepted when
it:

- makes finished work easier to retrieve, read, or trust;
- keeps the portal out of the model path;
- preserves the content-isolation and access-control boundaries;
- reduces operator burden rather than adding a second control plane;
- works on a phone without hiding the library.

Issues and discussions in the repository are the place to argue for a change.
Inclusion on this page is direction, not a commitment to a date or a release.

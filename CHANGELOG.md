# Changelog

All notable changes to Briefing Portal are recorded here.

The format follows [Keep a Changelog 1.1.0](https://keepachangelog.com/en/1.1.0/),
and the project uses [Semantic Versioning](https://semver.org/). Before 1.0.0,
minor releases may include breaking changes. Pre-release tags are not stable
and do not promise upgrade compatibility.

## [Unreleased]

### Added

- `briefing-reader` v0: `lib/reader/` and `reader/main.ts` are a read-only
  deployment-owned viewer for the Tier 1 artifact. It reuses qm's portal session
  (the browser's host-only `portal_session` forwarded to qm `GET /me`), lists the
  artifact bundles qm shares with that viewer, verifies each bundle with the new
  `verifyArtifactBundle`, and renders the manifest with the declared entry file
  framed in an opaque-origin sandbox. Every entry carries the session tenant and
  the qm scope; a foreign tenant or an unscoped entry is refused. The existing
  portal deployment, its URLs and its share links do not change, and nothing is
  deployed. Contract, SSO shape at the qm 0.1.18 pin, and the residual Tier 2
  gaps: [`docs/briefing-reader.md`](docs/briefing-reader.md).

- `briefing-artifact` export: `lib/briefing-artifact.ts` and
  `pnpm export:briefing` turn one item and its immutable changeset into a
  deterministic artifact (manifest, checksum file, `content/` bytes) plus a
  deterministic `.briefing.tar` bundle. The export runs one `read only`
  database transaction, verifies every declared digest and byte count, refuses
  a tampered or undeclared file, and writes an artifact id that a later publish
  action can chain as a content-free evidence subject. The portal reader, the
  share links and every URL stay as they are. Layout and the share-link parity
  gap: [`docs/briefing-artifact.md`](docs/briefing-artifact.md).
- `items.activity_at`, one stored recency key owned by a `before insert or
  update` trigger, and a fifth Library sort, **Date added**. Date added orders
  by first entry time and uses the source write time to separate the rows of one
  ingester batch, whose `created_at` values tie. Migration
  `0017_item_activity_at.sql` backfills every row, widens the
  `user_preferences.index_sort` check, and adds `items_activity_idx` and
  `items_added_idx`. `0017_item_activity_at_down.sql` reverses it. The You → Preferences sort
  control offers and stores **Date added** as the default Index sort.
- `formatTimeAgo` renders a Library row's stamp: relative under seven days, then
  the short date. The full instant stays in `<time dateTime>` and the tooltip.
- The per-item source-date switch: `items.honor_source_date` and
  `items.source_date` (migration `0020_item_source_date.sql`). With the switch
  on, an item starts at the source file's own write time and records that date
  once, so a later re-ingest cannot retime it. Item reads expose `activityAt`,
  `sourceDate` and `honorSourceDate`; `POST /api/v1/briefings` accepts
  `honorSourceDate` on create only, and MCP `create_briefing` accepts
  `honor_source_date`. Owners can flip the switch in the reader's Manage
  section. The Library and the reader show an **Originally** date when it
  differs from the activity date by more than a day.
  `0020_item_source_date_down.sql` restores the 0017 trigger body and drops
  both columns.

### Changed

- The Library sorts **newest** and **oldest** on `items.activity_at` instead of
  the published-or-created timestamp, so a revised item is no longer ordered as
  old and one ingester batch no longer ties. The list view's time column reads
  **Activity**, or **Added** under the date-added sort. Every row carries the
  stamp of the active sort. Saved collections, digests and the Today reading
  lists keep their previous keys in this change.
- Library and search cursors are payload version 2. A version-1 cursor is
  rejected rather than paging a mixed key: the page comes back empty and each
  view keeps the expired-cursor state it already had. The Library reads
  **This page link has expired** with a **Back to the first page** link, and
  search reads **No more matches** with a **Back to first results** link.
  Neither view restarts from the first row on its own.
- An item inserted with an old `source_mtime` now starts at its arrival unless
  its per-item source-date switch is on. This replaces the 0017/0018 insert
  rule, which always took the source write time. No existing `activity_at`
  value changes.

## [0.1.0-rc.5] - 2026-12-04

### Changed

- Dependency maintenance: `@types/node` 26.6.11, TypeScript 6.0.3,
  `@simplewebauthn/server` 13.3.2, `tldts` 7.6.3, and the development
  minor/patch group.
- The passkey implementation is updated for the `@simplewebauthn/server` v13
  API. Existing credential rows remain valid; no re-registration is required.
- CI actions: `actions/setup-node` v6, `pnpm/action-setup` v6, and
  `actions/upload-artifact` v7.
- The web package version now follows the release tag.

### Notes

- No product-facing behavior change is intended. This release makes the public
  demo and the private deployment run one current tree.

## [0.1.0-rc.4] - 2026-12-02

### Added

- Workbench bulk deletion for drafts. Owners can select up to 50 drafts,
  confirm permanently, and remove the item, all changesets, dependent notes,
  reads, shares, collection pins, and stored files; published and archived
  items are never touched.

## [0.1.0-rc.3] - 2026-12-02

### Fixed

- The hosted demo theme control now works without an authenticated member,
  persists through navigation and reloads in browser-local storage without
  setting a cookie, and remains available in a compact form on phones and in
  the reader.
- Reader iframe sizing now fills the available scrollport instead of guessing
  the bar height, and the mobile artifact banner stays compact, so interactive
  artifacts do not spill past the viewport.
- The public demo's mobile library uses a stacked card layout, the mobile nav
  includes Collections, and search keeps both filter groups and a complete
  helper message visible at 390px.
- Resolved `system` to an explicit light/dark theme before handing HTML to the
  sandboxed content origin, so page-specific dark styles apply on OS-dark hosts.
- Repaired interactive artifact defects: consistent-hashing ring distribution
  and readout math, dark/light contrast on several pages, clipped mobile
  layouts, dead controls, and sandbox-safe SVG export fallbacks.

## [0.1.0-rc.2] - 2026-12-02

The second public preview: the hosted demo gains the adapted
HTML-effectiveness corpus and a no-cookie theme bridge, the demo gets an
operating runbook and file-backed seeder, and the repository gains an agent
entry contract.

### Added

- A file-backed demo corpus of 31 standalone HTML examples adapted from the
  public Apache-2.0 `html-effectiveness` gallery at commit
  `1787245d94aa680edf18b52027e3f859032776ba`. The adapted pages are seeded
  alongside the six synthetic briefings and are attributed in `NOTICE`,
  `docs/demo-assets.md`, and `web/demo-pages/html-effectiveness/ATTRIBUTION.md`.
- A presentation-only theme bridge for original HTML: the reader passes its
  light, dark, or system appearance to sandboxed pages as an allowlisted query
  value, with no script bridge and no change to the static content CSP.
- A hosted-demo operations path: a file-backed seeder that writes the adapted
  corpus, its interactive flags, attribution, and collection pins idempotently,
  plus a rebuild, postflight, monitoring, and rollback runbook in
  `docs/demo-operations.md`.
- Agent onboarding through an `AGENTS.md` entry contract and
  `docs/agent-guide.md`, covering the repository map, setup, database roles,
  seeding, the test matrix, deployment, troubleshooting, and licensing.
- A public launch surface: repository description, topics, social preview,
  labels, discussion categories, security settings, and release notes for the
  first external evaluation, with the README and documentation index as the
  entry points.

## [0.1.0-rc.1] - 2026-12-02

The first public preview of Briefing Portal: a self-hosted library for agent
output, with a human review path and a scoped agent API. This is a release
candidate intended for evaluation, self-hosting, and feedback. It is not a
production-readiness guarantee.

### Added

#### Library and reading

- An index-first library for reports, decks, diagrams, tools, code reviews,
  design systems, explainers, data, letters, answers, and other agent output,
  with index and shelf views, categories, facets, sorting, and saved views.
- Full-text search with filters and a keyboard command palette, backed by
  PostgreSQL search rather than an external search service.
- A **Today** surface for continuing reading, recently read items, pinned views,
  collections, and recent annotations.
- A reader for semantic HTML and Markdown documents, PDFs, CSV and TSV data,
  audio, and video, with download fallbacks for other file types.
- Block-level annotations and notes for semantic documents, page notes for PDFs,
  and reading-progress tracking.
- Private and member-visible collections that combine a saved filter with an
  ordered set of pinned items.
- Account-level appearance preferences, including theme, material, motion, and
  index density, with an installable app shell and an opt-in cache for recent
  reader pages on the current device.
- An extractive **Ask** surface that answers only from matching readable
  passages and cites its sources. The portal does not generate text with a
  model.

#### Agent access

- Owner-created agent keys with scoped authority for reading, the published
  library, content, assets, publishing, sharing, notifications, the inbox, and
  interactive content.
- Agent keys stored as SHA-256 hashes, displayed once at creation, and subject
  to expiry, revocation, deploy gates, and per-key rate limits.
- A versioned REST API with an OpenAPI document, idempotent writes, structured
  errors, and audit logging.
- An MCP Streamable HTTP endpoint at `/api/mcp` that wraps the REST surface for
  briefing, asset, publish, share, pattern, inbox, request, approval, and run
  operations.
- Immutable changesets with content-addressed files and provenance fields for
  run, model, prompt hash, and pattern. Updates use compare-and-swap and can be
  rolled back.
- A draft-first workflow: agents can write changesets without publishing, and a
  human decides when an item becomes part of the library.
- Agent runs and append-only run events, structured clarification forms,
  cited answers, and interactive artifacts isolated behind an explicit scope.

#### Workbench and review

- A Workbench inbox for agent requests, handoffs, drafts, pending approvals, and
  failed Git projections.
- Review surfaces for changeset diffs, publish or request-changes decisions,
  bulk draft handling, and handling inbox events.
- A Pattern Studio with runnable HTML patterns, versioned manifests, theme
  materials, previews, and create-from-pattern flows for agents.
- Optional Git projection of changesets to a local bare repository or GitHub,
  with retryable failures, commit trailers, and a durable record outside the
  read path.

#### Sharing and administration

- Scoped, expiring, revocable share links. Only a hash of each token is stored,
  and content access is served through short-lived capability tokens.
- A one-time setup flow that checks the database, storage, email, and content
  origin before creating the owner and instance settings.
- Owner and member roles, an exact-email allowlist, and a single allowed email
  domain, managed in **Admin → Access**.
- WebAuthn passkey registration and sign-in alongside email magic links.
- Owner operations for agent keys, approval policy, audit activity, storage and
  database health, and deployment gate records.
- White-label instance branding through setup and design tokens, including
  multiple reading materials and light, dark, and system themes.

#### Deployment and operations

- A Next.js 16 App Router application with React Server Components, a
  workspace design-system package, and PostgreSQL 17 migrations through
  `0016_allowed_emails.sql`.
- A Vercel deployment path using Neon Postgres, private Vercel Blob storage,
  Resend for magic links, and Vercel Cron for cleanup and maintenance.
- A Docker Compose path with Caddy TLS, one-shot role bootstrap and migration
  services, a read-only application container, and a cron sidecar.
- A synthetic, idempotent demo seed for local evaluation, restricted to local
  storage and unavailable in production mode.
- A separate hosted read-only public demo using `PUBLIC_DEMO`, with a dedicated
  database and private Blob store, synthetic content, no sign-in, no email, no
  agent keys, and no writable routes.
- Health endpoints, a deployment smoke script, a migration runner with an
  advisory lock, and documentation for setup, deployment, security, content
  isolation, the agent API, MCP, and troubleshooting.

### Security

- PostgreSQL row-level security is the data boundary. Application queries run as
  a non-superuser, non-`BYPASSRLS` runtime role with transaction-local user
  identity; a separate role serves Auth.js.
- Unreadable or unknown content returns the same not-found response, avoiding a
  catalogue oracle.
- Original and script-capable HTML is served only from a separate cookieless
  content origin. The app origin's `frame-src` is restricted to that origin, and
  content responses use a sandboxing CSP.
- Host-rendered documents pass through HTML sanitization. Every served file
  passes MIME allowlists, path checks, and download fallbacks; script-capable
  HTML is sandboxed on the content origin, which never receives app session
  cookies.
- Agent keys and share links are stored as hashes. Share links are scoped,
  expiring, revocable, and audited; closing the agent gate revokes outstanding
  agent-minted content tokens.
- Login, bearer failures, and agent operations are rate-limited. Agent writes
  use idempotency reservations and bounded request bodies.
- Production admission requires email sign-in and rejects consumer mailbox
  domains outside demo mode; passkeys can be added after an account exists.
  There is no anonymous owner or password fallback.

### Known limitations in 0.1.0-rc.1

- **Pre-release interfaces.** The public API, database schema, environment
  contract, and documented behavior may change before 0.1.0. Pre-release tags
  do not promise upgrade compatibility.
- **Single-tenant by design.** One instance serves one organization. There is no
  shared multi-tenancy, tenant billing, SSO/SAML/SCIM, or custom role system.
- **Instance-wide reading.** Every active member can read every published item.
  The product does not provide per-document reader permissions; use separate
  instances or share links where that boundary matters.
- **Authentication dependencies.** Auth.js is pinned at the
  `5.0.0-beta.32` release. Production magic links require Resend and a verified
  sender domain. Local demo mode is local-only, is ignored when `NODE_ENV` is
  `production`, and is not a way to run a public anonymous instance. The
  separate hosted demo uses the production-safe, read-only `PUBLIC_DEMO`
  contract with synthetic data, no sign-in, no email, and no agent keys.
- **No model in the portal.** Ask is extractive and citation-bound. The project
  does not provide a chatbot, model hosting, embeddings, or generative RAG.
  Agent features require an external agent or MCP client.
- **Content conversion is best effort.** DOCX and PPTX previews require
  LibreOffice on the ingest host; Vercel cannot run that converter. Spreadsheet
  previews require a CSV derivative in the bundle. Other formats are downloads.
- **Storage and recovery.** The web app supports local disk or private Vercel
  Blob storage only; it does not include an S3 driver. Backup, retention, and
  disaster recovery are operator responsibilities. The project does not provide
  a managed backup service, high availability, or a control plane.
- **Deployment is not one-click.** Vercel requires external Neon, Blob, Resend,
  and DNS resources. The Docker path requires a populated environment file,
  PostgreSQL, and trusting Caddy's internal CA for local HTTPS.
- **No regulated-data certification.** Do not use the portal for controlled
  unclassified information (CUI) or regulated data without an independent
  assessment and the operator's own controls. The project makes no compliance
  certification.
- **No general importer.** The public tree ships a synthetic demo seed, not a
  migration tool for arbitrary document stores or earlier internal deployments.

[Unreleased]: https://github.com/harbor-initiative/briefing-portal/compare/v0.1.0-rc.5...HEAD
[0.1.0-rc.5]: https://github.com/harbor-initiative/briefing-portal/compare/v0.1.0-rc.4...v0.1.0-rc.5
[0.1.0-rc.4]: https://github.com/harbor-initiative/briefing-portal/compare/v0.1.0-rc.3...v0.1.0-rc.4
[0.1.0-rc.3]: https://github.com/harbor-initiative/briefing-portal/compare/v0.1.0-rc.2...v0.1.0-rc.3
[0.1.0-rc.2]: https://github.com/harbor-initiative/briefing-portal/compare/v0.1.0-rc.1...v0.1.0-rc.2
[0.1.0-rc.1]: https://github.com/harbor-initiative/briefing-portal/releases/tag/v0.1.0-rc.1

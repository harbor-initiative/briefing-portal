# Briefing Portal documentation

Briefing Portal is the self-hosted library for agent output. Agents submit
drafts with provenance; people review, publish, and retrieve them later. The
portal runs no model.

Status: **public preview, v0.1.0-rc.5**. The docs describe the repository as it is,
including the parts that are not one-click.

Start with the path that matches what you are doing.

## Path 1 — Evaluate

Use this path if you are deciding whether the product fits a team or a workflow.

1. [What Briefing Portal is](../README.md) — the problem, the loop, features,
   architecture, and who it is not for.
2. [Use cases](use-cases.md) — neutral examples of the library in a research
   team, an engineering group, an agency, and an internal platform team.
3. [Demo mode](demo.md) — what the synthetic demo shows and what it does not
   prove.
4. [Architecture](architecture.md) — Next.js, PostgreSQL, the content origin,
   and the system boundaries.
5. [Data model](data-model.md) — tables, roles, request identity, changesets,
   shares, and retention.
6. [Security](security.md) — threat model, row-level security, capability
   tokens, share links, CSP, and reporting.
7. [Content isolation](content-isolation.md) — why original HTML is served from
   a separate cookieless origin.
8. [Design](design.md) — materials, typography, accessibility, and motion.
9. [Branding](branding.md) — the white-label contract and instance materials.
10. [FAQ](faq.md) — chat, Notion, Drive, RAG, models, publication scopes,
    self-hosting, mobile, and email.
11. [Roadmap](roadmap.md) — public outcomes, not private dates.

## Path 2 — Deploy

Use this path if you have decided to run an instance.

1. [Getting started](getting-started.md) — fresh clone, PostgreSQL 17,
   migrations, two local origins, setup, and the demo seed.
2. [Configuration](configuration.md) — the complete environment contract for
   origins, database roles, email, storage, agent gate, and cron.
3. [Deploy on Vercel](deployment-vercel.md) — Neon, private Blob, Resend,
   database roles, environment, migrations, content hostname, and cron.
4. [Self-hosting](self-hosting.md) — Docker Compose, Caddy, roles, local
   storage, backups, and operations.
5. [Security](security.md) — the controls an operator must preserve.
6. [Troubleshooting](troubleshooting.md) — setup, email, storage, content origin,
   migrations, and Docker.
7. [Demo](demo.md) — the live read-only hosted demo, local synthetic demo mode,
   and why neither is a normal production instance.
8. [Hosted briefing reader (v0)](briefing-reader.md) — the read-only viewer for
   the Tier 1 artifact, its qm session gate, tenant scoping, and its residual
   Tier 2 gaps. Product code only; not deployed.

A normal production instance needs PostgreSQL 17, a verified Resend sending
domain, two distinct HTTPS origins, and storage. The isolated hosted demo is
different: it uses `PUBLIC_DEMO`, has no sign-in or email, and is read-only.
Plan for backups and TLS renewal on the Compose path; on Vercel, plan for Neon
and Blob provider settings.

## Path 3 — Integrate

Use this path if you are connecting an agent, a script, or an MCP client.

1. [Agent API](agent-api.md) — REST contract, scopes, changesets, provenance,
   errors, and approvals.
2. [MCP server](mcp.md) — the stateless Streamable HTTP endpoint, tools,
   authentication, and examples.
3. [Patterns](patterns.md) — the pattern package, slots, materials, and
   create-from-pattern flow.
4. [Git projection](git-projection.md) — optional changeset commits to a Git
   repository, status, retries, and rollback.
5. [Content isolation](content-isolation.md) — the capability-token contract
   behind every reader load.
6. [Getting started](getting-started.md) — a local instance to call.
7. [Security](security.md) — key storage, scope boundaries, and rate limits.
8. [Briefing artifact export](briefing-artifact.md) — export an item and its
   changeset as one deterministic, checksum-verified artifact for a platform
   scope, and the share-link parity gap that export does not close.
9. [Hosted briefing reader (v0)](briefing-reader.md) — read one verified
   artifact behind qm's session, scoped to one tenant.

An agent needs an owner-created key. The agent-key gate is closed by default and
requires both the deploy-time flag and the owner's decision. A key can read its
own items and explicit grants; the optional `library` scope adds published
items. Drafts are the default, and publication is a human decision unless the
key has the `publish` scope.

## Path 4 — Work on the repository (agents)

Use this path if you are a coding agent changing the code or documentation.

1. [AGENTS.md](../AGENTS.md) — entry contract: scope, setup, commands, demo
   safety, deployment boundaries, ownership, and secrets.
2. [Agent guide](agent-guide.md) — repository map, database roles, seeding,
   test matrix, clean deployment, troubleshooting, and licensing.
3. [Development](development.md) — commands, CI, content contract, and coding
   conventions.
4. [Contributing](contributing.md) — local workflow, review, DCO, and policy.
5. [Repository sync](repo-sync.md) — public release flow and the downstream
   private `master` sync.

## All public documents

| Document | What it covers |
|---|---|
| [Agent guide](agent-guide.md) | Repository map, fresh clone, database roles, seeding, test matrix, deployment, troubleshooting, and licensing |
| [Getting started](getting-started.md) | Clone, database, migration, two dev origins, setup, demo seed, first agent key |
| [Configuration](configuration.md) | Environment variables, roles, origins, email, storage, gate, and validation |
| [Deploy on Vercel](deployment-vercel.md) | Vercel-first deployment with Neon, private Blob, Resend, roles, and DNS |
| [Self-hosting](self-hosting.md) | Docker Compose, Caddy, PostgreSQL, local storage, backups, and operations |
| [Architecture](architecture.md) | Application, database, storage, content origin, and request flow |
| [Data model](data-model.md) | Tables, roles, identity context, changesets, shares, and retention |
| [Security](security.md) | Threat model, RLS, capability tokens, shares, CSP, secrets, and reporting |
| [Content isolation](content-isolation.md) | App and content origins, cookies, token scope, and static/interactive content |
| [Agent API](agent-api.md) | REST endpoints, scopes, changesets, provenance, errors, and approvals |
| [MCP server](mcp.md) | MCP transport, tools, authentication, and client examples |
| [Patterns](patterns.md) | Pattern packages, slots, materials, authoring, and create-from-pattern |
| [Git projection](git-projection.md) | Optional changeset commits, providers, retry, and rollback |
| [Demo mode](demo.md) | Synthetic seed, what demo mode changes, and safe exposure |
| [Design](design.md) | Materials, type, color, accessibility, and interaction rules |
| [Branding](branding.md) | The white-label contract, brand surface, and material tokens |
| [FAQ](faq.md) | Product objections and operational prerequisites |
| [Use cases](use-cases.md) | Fictional team scenarios that show the loop |
| [Troubleshooting](troubleshooting.md) | Setup, email, storage, content-origin, migration, and Docker failures |
| [Contributing](contributing.md) | Local workflow, coding standards, tests, and review |
| [Repository sync](repo-sync.md) | Public pull request, tag, and downstream private `master` sync |
| [Briefing artifact export](briefing-artifact.md) | Deterministic item-plus-changeset artifact, manifest and checksums, bundle archive, publish handoff, share-link parity gap |
| [Development](development.md) | Repository layout, commands, test matrix, and content contract |
| [Operations](operations.md) | Health, cron, Git projection, storage, backup expectations, and rollback |
| [Upgrade](upgrade.md) | Versioning, migrations, backups, and rollback |
| [Roadmap](roadmap.md) | Public outcomes and sequencing |

Repository-level files: [README](../README.md), [AGENTS](../AGENTS.md),
[CONTRIBUTING](../CONTRIBUTING.md), [SECURITY](../SECURITY.md),
[SUPPORT](../SUPPORT.md), [CODE_OF_CONDUCT](../CODE_OF_CONDUCT.md), and
[LICENSE](../LICENSE).

The documentation is Markdown in this repository. There is no separate docs
site and no generated API reference beyond the OpenAPI document served by a
running instance at `/api/openapi.json`.

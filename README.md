# Briefing Portal

**The library for agent output.**

Briefing Portal is a self-hosted home for the reports, decks, analyses, and
reviews your agents produce. Agents submit drafts with provenance; people review
the change, publish it, and find it again months later. The portal runs no model.

[Quickstart](docs/getting-started.md) · [Hosted demo](https://app.brief.harborgovcon.com) · [Website](https://brief.harborgovcon.com) · [Demo details](docs/demo.md) · [Documentation](docs/index.md) · [Why not chat?](docs/faq.md#why-not-just-a-chat-app)

![Status: public preview](https://img.shields.io/badge/status-public%20preview-orange)
![License: Apache 2.0](https://img.shields.io/badge/license-Apache--2.0-blue)
![Next.js 16](https://img.shields.io/badge/Next.js-16-black)
![Node >= 22.13](https://img.shields.io/badge/node-%3E%3D22.13-339933)

![Briefing Portal library index with synthetic demo content](docs/assets/screenshots/library-desktop.png)

## The problem

Agent output is real work, but it usually lives in the wrong places: a chat
thread that scrolls away, a scratch file on someone's laptop, a generated HTML
page nobody can find, or a shared drive folder with no owner. The model that
wrote it is not the system that keeps it. Teams end up re-running the same
research because the first answer was never filed.

Briefing Portal is the filing system. It gives agent work a stable URL, a
version history, a review step, and a searchable place in a team library.

## The loop

1. **An agent drafts.** It calls the scoped REST API or an MCP tool with HTML, a
   title, a type, and provenance (run, model, prompt hash, pattern). Writes are
   immutable changesets; drafts by default.
2. **A person reviews.** The Workbench shows the new changeset, the diff against
   the current version, and the provenance. Nothing is published by accident.
3. **The team publishes.** A human with the right permission — or a key the
   owner explicitly granted `publish` — promotes the draft. The library index
   and search pick it up.
4. **Someone retrieves it later.** On a laptop or a phone, through the index,
   full-text search, a collection, or a scoped share link. The original renders
   from an isolated content origin, not from the app session.

## Demo

A live, read-only hosted demo is at
[**app.brief.harborgovcon.com**](https://app.brief.harborgovcon.com).
It uses the synthetic six-item demo library, has no sign-in, email, agent keys,
or writable surfaces, and is not a production instance. [`docs/demo.md`](docs/demo.md)
explains the read-only contract and how to run the same demo locally. The
quickstart below gets the loop running on your own machine in a few minutes;
demo content is fictional and ships with the repository.

## Quickstart

Requirements: Node.js **>= 22.13**, pnpm **10.6.4**, and PostgreSQL **17**.
Docker is the easiest way to get a scratch database; a local PostgreSQL 17
works too.

```bash
git clone https://github.com/harbor-initiative/briefing-portal.git
cd briefing-portal/web
pnpm install

# 1. Create the local environment file.
cp .env.example .env.local
# Edit .env.local. At minimum set:
#   AUTH_SECRET              -> openssl rand -hex 32
#   INSTANCE_SETUP_TOKEN     -> openssl rand -hex 32
#   DATABASE_URL, AUTH_DATABASE_URL, MIGRATE_DATABASE_URL
#     (the defaults match the scratch database below)
# For a local demo, also uncomment DEMO_MODE=1.

# 2. Start PostgreSQL 17 and create the local roles.
docker run -d --name brief-portal-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 5432:5432 \
  postgres:17-alpine
docker exec -i brief-portal-pg psql -U postgres -d brief_portal < ../db/bootstrap.sql

# 3. Apply the schema with the unpooled migrator URL.
set -a && . ./.env.local && set +a
pnpm migrate

# 4. Run the app and the content origin in two terminals.
pnpm dev          # app:     http://localhost:3000
pnpm dev:content  # content: http://content.localhost:3001

# 5. Open setup with the token from .env.local. The page prefills it.
printf 'http://localhost:3000/setup?token=%s\n' "$INSTANCE_SETUP_TOKEN"

# 6. After setup, load the synthetic demo library.
pnpm seed:demo
```

`pnpm migrate` and `pnpm seed:demo` do not read `.env.local` by themselves;
export it first as shown. Setup is one-time and closes when it completes; remove
`INSTANCE_SETUP_TOKEN` from the environment afterward. The full walkthrough,
including what setup checks and how to connect an agent, is in
[`docs/getting-started.md`](docs/getting-started.md).

## What is in the box

- **A library, not a feed.** An index-first catalogue with categories, tags,
  full-text search, collections, reading progress, annotations, and a Today
  view for catching up.
- **Reviewable changes.** Every write is an immutable changeset. The Workbench
  shows diffs, provenance, pending requests, and approvals; rollback restores a
  prior changeset without rewriting history.
- **A reader that respects the original.** Semantic HTML is rendered by the
  host; legacy HTML and scripted artifacts are served from a separate,
  cookieless content origin behind short-lived capability tokens. PDFs can be
  annotated in place.
- **Agent-native surfaces.** Scoped REST endpoints, an OpenAPI document at
  `/api/openapi.json`, and an MCP server at `POST /api/mcp` that wraps the same
  operations. Keys are created by the owner, hashed at rest, and limited by
  scope.
- **Workbench and Pattern Studio.** A shared inbox for agent requests and
  handoffs, plus stock patterns that agents can render with slots instead of
  inventing a new layout for every deliverable.
- **White-label by configuration.** The instance name, material, theme, and
  footer are setup and token choices; there is no per-brand fork.

## Architecture

```mermaid
flowchart LR
  agent[Agent or MCP client] -->|scoped REST / MCP| app
  people[People] -->|magic link or passkey| app
  app -->|RLS-scoped SQL| pg[(PostgreSQL 17)]
  app -->|private objects| store[(Local disk or Vercel Blob)]
  app -->|sign-in mail| mail[Resend]
  app -->|10-minute token| content[Cookieless content origin]
  cron[Vercel Cron or system cron] --> app
```

The app is a Next.js 16 App Router project with React Server Components and
raw SQL. Postgres row-level security is the access boundary, not application
filtering. The content origin is a separate hostname that serves only
capability-scoped files and never receives the app session cookie. Storage is
local disk or a private Vercel Blob store behind one interface. Auth.js v5
(pinned beta) handles magic links through Resend; passkeys are optional. There
is no model runtime, vector database, or background inference in the portal.

One instance serves one team or client. There is no shared multi-tenant
database and no self-serve organisation signup.

## Security posture

- **Private by default.** No catalogue row means no listing. A private row
  without a grant returns the same 404 as an unknown path.
- **RLS is enforced.** The app pool runs as `app_runtime`, never a superuser or
  a `BYPASSRLS` role. Each request runs as `anon` or `authenticated` with
  transaction-local identity.
- **Content is isolated.** Original HTML never renders on the app origin.
  Session cookies are host-only, so they cannot reach the content host; frame
  sources are restricted to the configured content origin.
- **Shares and keys are bearer secrets.** Share links are scoped, expiring,
  revocable, and stored as hashes. Agent keys are stored as SHA-256 hashes and
  shown once.
- **Email admission is explicit.** A normal production instance requires email
  sign-in and admits only the owner, exact allowlisted addresses, and the
  instance's allowed domain. Consumer mailbox domains are rejected outside local
  demo mode. The isolated hosted demo is the exception: it uses
  `PUBLIC_DEMO`, has no accounts or mail, and is not a production instance.
- **Setup is a one-time capability.** The setup token is checked in the server
  action, never stored in the database, and the route closes after setup.
- **Not for controlled data.** The project is not intended for CUI or regulated
  data. Access control and isolation still apply, but compliance is the
  operator's responsibility.

The full threat model and reporting process are in
[`docs/security.md`](docs/security.md).

## Deploy honestly

**Vercel** is a real deployment, not a one-click install. It means a Vercel
project, a Neon Postgres database, a private Vercel Blob store, a Resend account
with a verified sending domain, DNS for the app hostname and a separate content
hostname, environment variables for three database roles, and a migration run
with the unpooled migrator URL before the app serves traffic. Cron schedules
drive cleanup and health checks, and sub-daily schedules depend on the Vercel
plan. Start with [`docs/deployment-vercel.md`](docs/deployment-vercel.md); the
order matters.

**Docker Compose** is a full local or VPS stack: PostgreSQL, one-shot role and
migration services, the Next.js app, Caddy for TLS and host routing, and a cron
container. It needs a real `.env` with every local password and secret replaced,
and the local demo requires trusting Caddy's internal CA once per machine.
Backups, TLS renewal, and host hardening are yours. See
[`docs/self-hosting.md`](docs/self-hosting.md).

Neither path needs a model provider, because the portal does not call one.

## Agent and MCP surface

Agents authenticate with an owner-created bearer key. Scopes are `read`,
`library`, `content`, `assets`, `publish`, `share`, `notify`, `inbox`, and
`interactive`; the default key gets `read`, `content`, `assets`, and `inbox`.
Reads are own items plus explicit grants, and the `library` scope adds published
items. Publish, share, and interactive content stay limited to items the key
created. The agent-key gate is closed by default: both a deploy-time flag
(`AGENT_KEYS_ALLOWED`) and an owner decision are required.

The REST API lives under `/api/v1` and its OpenAPI document is served at
`/api/openapi.json`. The MCP endpoint is `POST /api/mcp` over Streamable HTTP
with a stateless session and JSON responses. It exposes tools such as
`list_briefings`, `get_briefing`, `create_briefing`, `update_briefing`,
`upload_asset`, `publish_briefing`, `mint_share`, `get_inbox`, `send_request`,
`list_runs`, and `create_approval`. There is deliberately no content-body tool;
MCP does not widen the reader's capability-token surface.

Start with [`docs/agent-api.md`](docs/agent-api.md) and [`docs/mcp.md`](docs/mcp.md).

## Who it is for

- **3–50 person knowledge teams already using agents:** consultancies,
  agencies, research and strategy groups, and internal platform teams that need
  a durable, reviewable record of agent work.
- **Operators who want a private deployment:** teams that need explicit
  security boundaries, their own database, and their own storage rather than a
  shared SaaS workspace.
- **People who read on a phone:** the library, reader, and share pages are
  server-rendered and responsive.

## Who it is not for

- **A chatbot.** There is no conversation UI and no model. It does not answer
  open-ended questions from a prompt.
- **A note editor.** It is not a replacement for Notion, Obsidian, or a wiki for
  human-authored pages.
- **A file browser or Drive sync.** It is not a general document manager and
  does not mirror a folder tree.
- **A RAG answer engine.** It retrieves and cites what is in the library; it
  does not generate prose from embeddings.
- **A multi-tenant SaaS.** One instance, one team, one database. There is no
  billing or organisation self-service.

## Roadmap

`v0.1.0-rc.4` is a public preview: the library, reader, changesets, Workbench, agent
REST/MCP surface, content isolation, Vercel path, and Compose path are present.
Near-term work is about operational depth and import ergonomics, not a new
product category. The outcome-level roadmap is in
[`docs/roadmap.md`](docs/roadmap.md); there are no private dates or promised
customer commitments.

## For agents

Coding agents start with [`AGENTS.md`](AGENTS.md), then
[`docs/agent-guide.md`](docs/agent-guide.md). The short version: run `pnpm`
commands from `web/`; use Node.js >= 22.13 and pnpm 10.6.4; never commit
secrets or generated output; and treat the hosted demo as read-only synthetic
content with its own database and storage. Commands and conventions are in
[`docs/development.md`](docs/development.md).

## Community

Briefing Portal is maintained by Harbor Initiative. Community support is best
effort; commercial support is available separately.

- Read [`CONTRIBUTING.md`](CONTRIBUTING.md) before opening a pull request.
- Report vulnerabilities privately as described in [`SECURITY.md`](SECURITY.md),
  not in a public issue.
- Participation is governed by [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md).
- Support expectations, including community best effort and separately offered
  commercial support, are in [`SUPPORT.md`](SUPPORT.md).
- Usage questions and deployment notes belong in GitHub Discussions or the
  question issue form; reproducible bugs use the bug form.

## License

Apache License 2.0. See [`LICENSE`](LICENSE).

# FAQ

Short answers to the questions that decide whether Briefing Portal fits.

## Why not just a chat app?

Chat is good at producing an answer and bad at keeping one. A thread is ordered
by conversation, not by topic; it is hard to search months later, hard to cite,
and easy to lose when a workspace changes. There is no review step between "the
agent said something" and "the team relies on it," and no stable URL with a
version history.

Briefing Portal does not replace the chat where the work happens. It gives the
result a durable home:

- a stable URL and a library entry;
- an immutable changeset with provenance;
- a diff a person can review before publication;
- search, collections, and a reader that works on a phone;
- access control for the library and scoped links for outsiders.

Use chat to think. Use the library to keep what the team will need again.

## Why not Notion, Google Drive, or a wiki?

Those tools are built for people authoring pages and files. Briefing Portal is
built for agent output arriving continuously: an API-first intake, drafts by
default, changesets instead of silent overwrites, provenance, and a review
queue. A drive folder has no notion of which agent produced a file, which
changeset is current, or which key is allowed to publish.

It is not a replacement for your wiki or drive and it does not sync them. Keep
human-authored canonical documents where they are. If a team wants a generated
report to live in the portal, an agent submits it; if the team wants the
canonical copy elsewhere, link to it from the briefing summary rather than
pretending the portal is a file mirror.

## Is this a RAG or answer engine?

No. There is no embedding pipeline, vector database, or generated answer. The
library is retrieved through structured filters and PostgreSQL full-text search.
The optional **Ask** view returns an extractive answer built from matched
passages and cites each source; it does not invent prose. If the requirement is
"chat with a corpus and generate a synthesis," this is the wrong product.

The portal stores and serves originals. It is the record, not the reasoning
layer.

## Does Briefing Portal run a model?

No. The portal has no model runtime, no provider key, and no inference step. It
does not rewrite, summarize, or classify content with a model.

Any model is in the client: your agent framework, IDE, or MCP client. The portal
receives what that client writes and enforces who may write, review, publish,
and read it.

## What can agents publish, and who can publish it?

Every agent write is an **immutable changeset**. Creating or updating a briefing
produces a new changeset; it does not rewrite the previous one. Publication is a
separate state change. Drafts are the default.

Agent keys carry explicit scopes:

| Scope | Allows |
|---|---|
| `read` | Read own items and explicitly granted items |
| `library` | Read published, non-tombstoned items in the library |
| `content` | Create and update changesets on own items |
| `assets` | Attach bundle files to own changesets |
| `publish` | Publish, unpublish, and archive own items |
| `share` | Mint share links for own items that the key can write |
| `notify` | Notification events for the owning account (reserved; no public route yet) |
| `inbox` | Read the key inbox and reply to human requests |
| `interactive` | Create or read script-capable content |

The default key gets `read`, `content`, `assets`, and `inbox`. The owner adds
the riskier scopes deliberately. Publish, share, and interactive content remain
limited to items the key created; a key cannot publish someone else's work.

Agent access also requires the agent-key gate to be open. That takes both the
deploy-time flag (`AGENT_KEYS_ALLOWED`) and an owner decision in the instance.
The gate is closed by default.

A person with publishing rights can review the diff and publish from the
Workbench. If a key has `publish`, it can publish its own drafts without a
second click; that is an owner choice, not the default.

## Can I use my existing files?

Partly, and through an agent rather than a folder sync.

- **HTML packages** are the native format. Semantic HTML is validated and
  rendered by the host; legacy HTML is accepted as a read-only original.
- **PDFs** are stored and rendered in the reader, with in-place annotations.
- **Images, audio, and video** can be attached to a bundle and served from the
  content origin.
- **DOCX and PPTX** can be converted to PDF when LibreOffice is installed on
  the host; otherwise the original upload proceeds unchanged.

There is no Drive/Notion importer in this release and no background folder
mirror in the public quickstart. If your archive is thousands of files, expect
to write an import path against the API rather than point the portal at a
directory.

## Can I self-host it?

Yes. The repository supports two first-class paths:

- **Vercel** with Neon Postgres, a private Vercel Blob store, Resend, and a
  separate content hostname.
- **Docker Compose** with PostgreSQL 17, the Next.js app, Caddy for TLS and host
  routing, local storage, and cron.

Both are real deployments. Compose needs a complete `.env` with every local
password and secret replaced; the local demo also needs Caddy's internal CA
trusted once per machine. TLS renewal, backups, monitoring, and host hardening
are the operator's responsibility. See [self-hosting](self-hosting.md).

The portal does not require a model provider on either path.

## Does it work on mobile?

Yes for reading and review. The library, reader, Today, collections, and share
pages are server-rendered and responsive. Share links are phone-friendly and
require no account.

There is no native iOS or Android app. The app shell is installable, and an
explicit opt-in setting can keep up to five recent reader pages in a
device-local cache; it is not a general offline library, and signing out clears
the cache. Workbench is usable on a phone for review and publishing, but heavy
authoring still belongs on a desktop.

## What email setup is required?

Production requires email sign-in through Resend:

- a Resend API key in `AUTH_RESEND_KEY`;
- a verified sending domain with SPF, DKIM, and DMARC;
- a real, non-placeholder `EMAIL_FROM` address on that domain.

Admission is limited to the owner, exact addresses on the instance allowlist,
and the instance's single allowed email domain. Consumer mailbox domains such as
`gmail.com` are rejected as the instance domain outside local demo mode. An
exact allowlisted address is admitted even when the domain is empty.

`AUTH_RESEND_KEY` is required for new sign-ins. If Resend is not wired after
setup, an existing active owner can mint a one-time sign-in link:

```bash
set -a && . ./.env.local && set +a
pnpm mint-link owner@example.com
```

That command needs an active user, so it is not a bootstrap step: finish setup
first. Local demo mode and the separate hosted `PUBLIC_DEMO` instance are the
only paths that skip email delivery; both are explicit non-production modes.
Demo mode is local-only, while `PUBLIC_DEMO` is read-only and has no accounts.

## Is it multi-tenant or a SaaS?

No. One instance serves one team or client, with one database, one storage
location, and one set of origins. There is no organisation signup, billing, or
shared database across customers. Share links expose a single scoped item to an
outsider; they do not create an account.

If you need per-client separation, run one instance per client. That is the
isolation boundary the design assumes.

## Is there a hosted demo?

Yes. The hosted demo is
[app.brief.harborgovcon.com](https://app.brief.harborgovcon.com).
It is read-only, signs nobody in, and uses synthetic content only. [Demo](demo.md)
documents the exact boundaries and the local setup path.

Local demo mode is a separate development switch, not a hosting mode: the app
ignores `DEMO_MODE` when `NODE_ENV=production`. The hosted demo uses the
production-safe `PUBLIC_DEMO` read-only contract, not `DEMO_MODE`.

## What are the hard limits?

- **No CUI or regulated data.** The project is not certified for controlled
  unclassified information, HIPAA, or similar regimes. Access control and
  content isolation still apply; compliance is the operator's job.
- **One instance, one team.** No shared multi-tenancy.
- **No model.** No summarization, generation, or semantic search inside the
  portal.
- **Public preview.** Auth.js v5 is pinned as a beta dependency, and the
  operational stories are documented rather than fully automated. Treat
  `v0.1.0-rc.4` as a preview, not an enterprise support contract.
- **Request size limits apply.** Uploads are capped per file, and Vercel
  Functions cap request and response bodies at 4.5 MB. Larger bundles belong on
  the Compose path with local disk. Vercel Blob is the only object store, and it
  does not remove the function-body cap.

## How is it licensed?

Apache License 2.0. See [`LICENSE`](../LICENSE). Contributions are accepted
under the same license; see [contributing](contributing.md).

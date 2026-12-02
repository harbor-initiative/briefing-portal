# Getting started

This guide takes a fresh clone to a running local instance with the synthetic
demo library, then shows how to connect an agent. It uses Docker only for a
scratch PostgreSQL 17 database; a local PostgreSQL 17 works the same way.

## Requirements

| Tool | Version | Notes |
|---|---|---|
| Node.js | >= 22.13 | `web/package.json` enforces this floor |
| pnpm | 10.6.4 | The repository pins `packageManager`; use Corepack or install this version |
| PostgreSQL | 17 | Docker is enough for local development |
| Docker | current | Only needed for the scratch database and the full test harness |

Enable the pinned package manager once per machine:

```bash
corepack enable
corepack prepare pnpm@10.6.4 --activate
```

`pnpm install` also works with a different pnpm 10.x, but the lockfile and CI
are built against 10.6.4.

## 1. Clone and install

```bash
git clone https://github.com/harbor-initiative/briefing-portal.git
cd briefing-portal/web
pnpm install
```

The app is the `web/` workspace. The `ui` package under `web/packages/ui` is a
workspace dependency and installs with it.

## 2. Configure the environment

```bash
cp .env.example .env.local
```

`web/.env.example` is the complete local template. At minimum, change these
values:

| Variable | Local value |
|---|---|
| `APP_ORIGIN` | `http://localhost:3000` |
| `CONTENT_ORIGIN` | `http://content.localhost:3001` |
| `AUTH_URL` | `http://localhost:3000` |
| `AUTH_SECRET` | 32 random bytes, for example `openssl rand -hex 32` |
| `DATABASE_URL` | `postgres://app_runtime:app@127.0.0.1:5432/brief_portal` |
| `AUTH_DATABASE_URL` | `postgres://auth_runtime:auth@127.0.0.1:5432/brief_portal` |
| `MIGRATE_DATABASE_URL` | `postgres://migrator:migrate@127.0.0.1:5432/brief_portal` |
| `INSTANCE_SETUP_TOKEN` | a long random value, for example `openssl rand -hex 32` |
| `STORAGE_DRIVER` | `local` |
| `STORAGE_LOCAL_ROOT` | `./.data/content` |

The three database URLs match the Docker command below and the fixed local-only
passwords in `db/bootstrap.sql`. They are throwaway development credentials,
not a production configuration.

For the synthetic demo, also uncomment:

```dotenv
DEMO_MODE=1
```

Demo mode is effective only when `NODE_ENV` is not `production`. It allows a
consumer mailbox domain (such as `gmail.com`) as the instance domain and signs
the owner in directly after setup. It does not open anonymous access to the
library. The Docker image and every production start ignore it.

Outside demo mode, setup requires a non-placeholder `AUTH_RESEND_KEY` and a real
`EMAIL_FROM` sender. Those are not needed for the first local setup if demo mode
is on. See [email prerequisites](faq.md#what-email-setup-is-required).

Do not commit `.env.local`. It is ignored by the repository.

## 3. Start PostgreSQL 17 and create the local roles

```bash
docker run -d --name brief-portal-pg \
  -e POSTGRES_PASSWORD=postgres \
  -e POSTGRES_DB=brief_portal \
  -p 5432:5432 \
  postgres:17-alpine
```

If the container name or port 5432 is already in use, choose another name and
host port, then update the three database URLs in `.env.local`. Do not reuse a
database that already contains another application's schema.

Apply the local bootstrap once, as a superuser, against the empty database:

```bash
docker exec -i brief-portal-pg psql -U postgres -d brief_portal < ../db/bootstrap.sql
```

`db/bootstrap.sql` creates `anon`, `authenticated`, `app_runtime`,
`auth_runtime`, `migrator`, and the other local roles with fixed throwaway
passwords. Production creates roles manually with real passwords and applies
only the migrations; see [deploy on Vercel](deployment-vercel.md) or
[self-hosting](self-hosting.md).

## 4. Apply the schema

The migration runner reads `MIGRATE_DATABASE_URL` from the process environment;
it does not load `.env.local` on its own. Export the file first:

```bash
set -a && . ./.env.local && set +a
pnpm migrate
```

`pnpm migrate` takes a Postgres advisory lock, records filenames and checksums
in `schema_migrations`, applies forward migrations in order, and refuses a
changed file. Do not apply `db/migrations/*.sql` with `psql -f`; that skips the
runner's ordering and checksum contract. Rollback files (`*_down.sql`) are never
applied during a normal migration.

## 5. Run the two origins

Run these in separate terminals, both from `web/`:

```bash
pnpm dev          # app origin:     http://localhost:3000
```

```bash
pnpm dev:content  # content origin: http://content.localhost:3001
```

The two origins must use different hostnames, not two ports on one hostname.
Session cookies are host-only, so a cookie set on `localhost` would otherwise be
sent to a content server on `localhost:3001`. `.localhost` names resolve to
loopback on macOS, Linux with systemd-resolved, and current browsers.

Next.js reads `.env.local` automatically for both dev commands. Only the
standalone scripts need the shell export.

## 6. Complete one-time setup

Open the setup URL with the token from `.env.local`. This prints the URL; open
the printed value in a browser:

```bash
set -a && . ./.env.local && set +a
printf 'http://localhost:3000/setup?token=%s\n' "$INSTANCE_SETUP_TOKEN"
```

The page prefills the token from the query string; you can also paste it into the
form. Setup asks for:

- the **owner email** (the first account);
- the **allowed email domain** (for example `example.com`);
- optional **exact allowed email addresses**, one per line or comma-separated;
- the **instance name**, default material, and footer.

The owner address is always admitted. Outside demo mode, a consumer mailbox
domain cannot be the instance domain. In demo mode it can, so a personal address
is usable for a local run.

### What setup checks

Setup validates the environment and then writes the owner and instance
settings. The checks are:

| Check | What it does |
|---|---|
| Database | Runs `select 1` through the Auth.js pool |
| Storage | Writes, reads, and deletes a test object with the configured driver |
| Email | Confirms a usable Resend key and a non-placeholder sender; demo mode reports delivery as not required |
| Origins | Confirms different hostnames and rejects a shared registrable domain |

The origin check is a **configuration check, not a reachability probe**. Setup
does not fetch `CONTENT_ORIGIN` over HTTP. It rejects the same hostname, the same
origin, and two hosts that share a registrable domain, because cookies are not
port-scoped and a shared parent domain would let a content host see app cookies.
Make sure `pnpm dev:content` is actually running before you rely on the reader.

Setup is a one-time capability. When it completes, the route closes. In demo
mode the owner is signed in directly. Outside demo mode, the owner receives a
magic link through Resend. After setup, remove `INSTANCE_SETUP_TOKEN` from the
environment and restart the app.

Setup does **not** create an agent key. Agent keys are a separate owner decision
covered below.

## 7. Seed the synthetic demo library

With setup complete and an active owner row, load the demo content:

```bash
set -a && . ./.env.local && set +a
pnpm seed:demo
```

The seed is idempotent, refuses any storage driver other than `local`, and
requires an active owner plus `AUTH_DATABASE_URL` and `MIGRATE_DATABASE_URL`. It
writes sample briefings, a demo collection, and the content shapes the portal
supports. Every organisation, person, figure, and quotation in it is fictional.

Refresh the app. The library index, search, collections, Today, and reader now
have content. The demo seed does not create customer data, and it does not
change access control.

## 8. Look around

| Route | What to try |
|---|---|
| `/` | The index: browse, filter, search, and open a briefing |
| `/today` | Reading momentum and recent activity |
| `/search` | Full-text search across the published library |
| `/collections` | Saved queries and pinned items |
| `/workbench` | Agent requests, drafts, diffs, approvals, and Pattern Studio |
| `/you/keys` | Owner-only agent key and gate controls |

Open a briefing on a narrow viewport to check the mobile reader. Open the
legacy demo item to see an original document render from the isolated content
origin inside the frame.

## 9. Connect an agent

Agent access is deliberately closed by default. Two things must both be true:

1. `AGENT_KEYS_ALLOWED` is truthy in the deployment environment (`1`, `true`,
   `yes`, or `on`); restart the app after changing it; and
2. the owner opens the instance half under **You → Agent keys**.

The owner then creates a key with explicit scopes. The plaintext key is shown
once and stored only as a hash. The default key gets `read`, `content`, `assets`,
and `inbox`; add `library`, `publish`, `share`, `notify`, or `interactive` only
when the workflow needs them.

Send the key as a bearer token:

```bash
export PORTAL_AGENT_KEY='...'
curl -H "Authorization: Bearer $PORTAL_AGENT_KEY" \
  http://localhost:3000/api/v1/briefings
```

The same key works for `POST /api/mcp` over MCP Streamable HTTP. The portal does
not proxy to a model and does not accept a model provider key. Read
[agent API](agent-api.md) and [MCP](mcp.md) for the full contract.

## 10. Checks and production builds

```bash
pnpm test          # unit tests; no database or browser
pnpm typecheck
pnpm build
```

The full local harness starts its own disposable PostgreSQL 17 container. It
also needs Docker and Playwright browsers (`pnpm exec playwright install`):

```bash
pnpm test:all      # DB, HTTP, agent, and Playwright suites
```

Individual suites are listed in `web/README.md`. A production content origin
uses a separate build:

```bash
pnpm build:content
pnpm content       # port 3001
```

## Reset the local instance

This destroys the local database and content. It is only for a scratch setup:

```bash
docker rm -f brief-portal-pg
rm -rf .data/content
```

Then repeat steps 3 through 7. Do not run this against an instance with data you
want to keep.

## Troubleshooting

- **Setup says the origins share a domain.** Use two hostnames that do not share
  a registrable domain in production. Locally, `localhost` and
  `content.localhost` are accepted because `.localhost` has no registrable
  domain.
- **`pnpm migrate` cannot find `MIGRATE_DATABASE_URL`.** Export `.env.local` in
  that shell; the script does not read the file itself.
- **Setup reports email missing.** Enable `DEMO_MODE=1` for a local demo, or set
  a real `AUTH_RESEND_KEY` and `EMAIL_FROM`.
- **The reader frame is blank.** Start `pnpm dev:content` and confirm
  `CONTENT_ORIGIN` matches exactly, including the port.
- **Port 5432 is busy.** Change the Docker host port and all three database
  URLs together.

More failure modes are covered in [troubleshooting](troubleshooting.md).

## Next steps

- [Deploy on Vercel](deployment-vercel.md) for a hosted instance.
- [Self-hosting](self-hosting.md) for Docker Compose, Caddy, and backups.
- [Architecture](architecture.md) and [security](security.md) for how the
  boundaries work.
- [Demo mode](demo.md) for what to show and what not to expose.

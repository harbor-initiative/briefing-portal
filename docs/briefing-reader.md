# Briefing reader v0

Status: **skeleton, not deployed.** This is the Tier 2 start (roadmap P3): a
deployment-owned read-only reader for the Tier 1 briefing artifact, SSO'd
through qm's portal and scoped to one tenant. The existing portal deployments
(`app.brief.harborgovcon.com` and `brief.porb.dev`) are untouched, and no
artifact of the reader exists on a host yet.

The product code is `web/lib/reader/` plus the process entry `web/reader/`.
The deployment shape (unit, edge block, environment file, release pin) is in the
HARBOR deployment repository,
`harbor-initiative/helm-platform-deploy`, under `services/briefing-reader/`.
That split is the repository rule: product code here, deployment config there.

## 1. Why a service, not a new route in the Next.js app

The portal is already a reader, but it reads its own PostgreSQL content model.
Tier 1 added a second content shape: a deterministic artifact
(`briefing.json` + `CHECKSUMS.sha256` + `content/`), published into a qm scope
(`docs/briefing-artifact.md`). Tier 2 needs a viewer for that shape, on the
platform, behind qm's sign-in.

Putting new routes in `web/app/` would change the deployed portal on the next
`main` build. A separate process keeps the existing deployment byte-for-byte
unchanged, lets the platform own its host surface, and keeps the artifact
verifier in the product repository where the exporter lives. Hosting the whole
Next.js reader is the later step of Tier 2; this v0 proves the artifact path,
the session path and the tenant path with the smallest surface that can carry
them.

## 2. What the reader does

```
browser ──TLS──▶ Caddy (qm vhost) ──/reader/*──▶ 127.0.0.1:8189  briefing-reader
                      │
                      └── everything else ──▶ 127.0.0.1:8182  qm front door
                                                              ▲
                              reader asks qm: GET /me, GET /api/files,
                                              GET /api/files/:id/content
```

One request path:

1. **Session.** The reader shares qm's origin, so the host-only
   `portal_session` cookie arrives. The reader forwards only qm's session
   cookies (`portal_session`, `portal_impersonate`, `portal_session_x`) to
   `GET <qm>/me`, never decodes the cookie itself and never logs it.
2. **Binding.** `/me` answers with the signed-in principal (`user`), the org
   and the branding (`displayName`, `companyName`). The reader maps that to
   `{viewerId, orgId, tenantId}`. `tenantId` is the deployment binding
   (`READER_TENANT_ID`); `READER_EXPECTED_ORG` makes a session for another org a
   refusal, not a render.
3. **Index.** `GET <qm>/api/files?q=.briefing.tar` lists the bundles qm says
   the viewer may read. qm applies its tenant binding and the artifact share
   grants. The reader adds no second index and no second store.
4. **Read.** `GET <qm>/api/files/:id/content` returns the bundle as the viewer.
   The reader verifies it with `verifyArtifactBundle` (new in
   `web/lib/briefing-artifact.ts`): schema, manifest core digest, artifact id,
   every file SHA-256 and byte count, the checksum file, and the absence of
   undeclared members. A bundle that does not recompute is a `502` page with no
   content rendered.
5. **Serve.** The page renders the manifest (title, summary, tags, provenance,
   artifact id, digest, file list) and frames the declared entry file. Every
   declared `content/<path>` is served byte for byte with its manifest content
   type under a sandbox CSP.

There is no write path, no cache and no background job. The route table is in
`web/reader/README.md`.

## 3. The qm broker and OIDC client shape at the pin

Measured on `@yc-software/qm` **0.1.18** (source `9c202190`, the deployment pin
in `qm.lock`). The numbers are file and line numbers in that checkout.

### 3.1 The built-in broker is a single-client OIDC authorization server

`plugins/auth` runs an OIDC authorization server that speaks exactly the subset
the portal consumes (`plugins/auth/README.md`). Its client configuration is one
set, read from the environment:

| Variable | Source |
|---|---|
| `AUTH_ISSUER` | derived from `publicUrl` (`plugins/auth/src/config.ts:90`) |
| `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, `AUTH_REDIRECT_URI` | `plugins/auth/src/config.ts:97-99` |

Every endpoint enforces that one client:

- `GET /authorize` refuses any other `client_id` with a constant-time compare
  (`plugins/auth/src/server.ts:82-84`);
- `POST /token` takes HTTP Basic `client_id:client_secret` and rejects anything
  else (`:500-501`);
- the authorization code is bound to that `clientId` and `redirectUri`, and the
  exchange re-checks both (`:519-521`).

**Consequence: the reader cannot be "a second OIDC client" at this pin.** There
is no client registry and no second redirect URI. A second client is a qm source
change (one registry, or a purpose-scoped client row) and belongs in the host
wave, not in a deployment file. The W2 map's "SSO via a second OIDC client of
qm's broker" (`w2-briefing-map.md` §6.3, P3-2) is still the direction; this v0
records what the pin actually supports instead of claiming it.

### 3.2 The session seam the pin does support, and that the reader uses

The portal issues a `portal_session` cookie with `path=/`, `HttpOnly`, `Secure`,
`SameSite=Lax`, a sliding lifetime and a 30-day absolute cap
(`plugins/portal/src/index.ts:652-658`), HMAC'd with `PORTAL_SESSION_SECRET`.
The cookie is host-only unless `PORTAL_COOKIE_DOMAIN` is set, which is why the
desk and the reader are **path routes on the qm origin**, not subdomains.

Core's browser lane decodes that cookie and binds the tenant
(`src/api/browser-session.ts:219-249`). `GET /v1/web/me` is the browser route
that answers with the person (`src/api/routes/web-me.ts:86`), and `/me` is its
alias (`src/api/browser-session.ts:114`). The viewer's artifact bytes come from
two more browser routes: `GET /v1/files` (`src/api/routes/surface.ts:1519`,
alias `/api/files`, `src/api/browser-session.ts:38`) and
`GET /v1/files/:id/content` (`src/api/routes/file-content.ts:107`, alias
`/api/files/:id/content`, `:107`).

So v0 needs no qm change: it reuses the same session gate qm's own deployment
surfaces use and lets qm own authorization for every artifact read.

### 3.3 The tenant id is not on `/me`

`/me` returns the org (`org`) and the person (`user`), not the session's tenant
claim (`t`). The qm tenant is bound by the browser lane, so the reader cannot
see a cross-tenant file through qm, but the reader also cannot *name* the
tenant from the session. v0 therefore binds the tenant per deployment
(`READER_TENANT_ID`) and checks the org. The production shape is one reader
deployment per tenant environment (D-89/D-90), so that is a real binding, not a
guess. If one reader ever serves several tenants, the qm change is to expose the
session tenant on `/me` (or a dedicated session route); that is recorded as a
gap, not worked around with a header.

## 4. Tenant scoping

The rule the reader adds on top of qm:

- **Every artifact entry carries `tenantId` and `scopeId`.** `scopeId` is qm's
  `createdInScope`, else `ownerScopeId`; `tenantId` is the deployment binding in
  the resolved session. An entry with an empty tenant or an empty scope is
  refused, not treated as a wildcard.
- **An entry from another tenant fails the list.** `listReaderArtifacts` throws
  `ReaderTenantError` instead of dropping the entry, so a future index bug
  cannot produce a partial cross-tenant view.
- **A session for another org is refused before any read** (`READER_EXPECTED_ORG`).
- **Unknown artifacts are a uniform 404.** No distinction between "does not
  exist" and "exists in another tenant" reaches the browser.

There is no reader table yet. When annotations, notes, read state or collections
land, every table must carry `tenant_id` and `scope_id` and be protected by
forced row-level security, following the portal's data model
(`docs/data-model.md:17-60`). A reader table without those two columns does not
ship.

## 5. Content isolation

The frame is an opaque-origin sandbox: `sandbox=""` for a semantic brief,
`sandbox="allow-scripts allow-forms allow-popups"` for an interactive one, both
without `allow-same-origin`. The content route adds a sandbox CSP
(`default-src 'none'`, inline style and, for interactive, inline script only),
`nosniff`, `no-referrer` and `private, no-store`. That matches qm's own posture
for untrusted file content (`src/api/http.ts:76-77`).

The gap is the portal's second, cookieless content origin
(`docs/content-isolation.md`): the reader's content route shares the qm origin,
so the session cookie is on the request even though the response sandboxes the
document. Keeping a separate content origin is a Tier 2 parity item, recorded in
`w2-briefing-map.md` §5.3.

## 6. Tests

`web/tests/reader.test.ts` runs 17 tests with no qm, no host and no network
beyond loopback fixtures:

| Group | Proof |
|---|---|
| Artifact layout | one bundle verifies; the same artifact verifies from a directory; an empty or truncated bundle is refused |
| Viewer | library lists the artifact; the page renders title, summary, artifact id, digest and the framed entry; content returns the exact fixture bytes with the manifest content type and a sandbox CSP; an undeclared path and an unknown artifact are 404; healthz is content-free |
| Session mapping (stub) | no cookie redirects to qm's `/auth/login?returnTo=…` with no upstream call; a qm 401 is signed out while a qm 500 is a 503; `/me` without a user is refused; another org is a 403; a missing tenant binding is a 503; only qm session cookies are forwarded |
| Tenant scoping | every entry carries the session tenant and the qm scope; a foreign tenant or an empty scope is refused; a list that cannot be scoped fails whole; the scope label comes from qm, not from the request |

The bundle verifier itself adds four tests to
`web/tests/briefing-artifact.test.ts`, which now runs 18 tests.

Run:

```bash
cd web
pnpm test -- briefing-artifact reader
```

## 7. Residual Tier 2 gaps

Explicitly not in v0. Each one needs a decision or a later wave; none is
imitated.

| Gap | What is missing | Cost / next step |
|---|---|---|
| Annotations, notes, read state | reader-owned tables and UI | schema with `tenant_id` + `scope_id`, forced RLS, then the UI |
| Search | the portal's PostgreSQL full-text index over item and changeset text | either read the portal database or build a reader index; needs a data-residency decision |
| Collections, Today, saved views | reader-owned state | same as annotations |
| Share expiry / single use / revocation | qm artifact grants are standing | new qm link service or an upstream feature; the parity table is in `docs/briefing-artifact.md` |
| Second OIDC client | the pin's broker is single-client (§3.1) | qm source change, then a reader redirect URI |
| Session tenant on `/me` | `/me` does not return `t` | qm change; until then one tenant per reader deployment |
| Cookieless content origin | content is sandboxed on the qm origin | second origin + token resolver |
| Workbench (review, diff, publish) | out of scope for a reader | stays the portal's job until Tier 2 parity |
| Multi-tenant host binding | one `READER_TENANT_ID` per process | per-environment deployment, or the `/me` change above |
| Caching and pagination | every read re-fetches and re-verifies | cache keyed by bundle SHA-256; safe because bytes are immutable |

## 8. Deployment

Not deployed. The deployment repository carries a release pin, a systemd unit,
a run script, an environment file (names only) and a staged Caddy block that
routes `/reader` on the qm vhost to `127.0.0.1:8189`. The service binds loopback,
reads no secret, opens no database and adds no evidence event. It has no runtime
dependency: the reader source is plain TypeScript and Node 26's type stripping
runs `web/reader/main.ts` from the pinned checkout directly, the same way the
deployment repository runs its other services. Applying it is the host wave's
call; until then this document is the contract and the tests are the evidence.

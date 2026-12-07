# Briefing reader (v0)

A deployment-owned, read-only reader for the Tier 1 briefing artifact. It is
the P3 start of Tier 2 (roadmap P3): host a reader on the platform, SSO it
through qm's portal, and scope every read to one tenant.

**Status: skeleton. Product code only. Nothing is deployed.** The deployment
shape (unit, edge block, environment file, release pin) lives in
`harbor-initiative/helm-platform-deploy` under `services/briefing-reader/`. The
existing portal deployment (`app.brief.harborgovcon.com`) and the private
deployment are untouched.

## What it does

The reader owns no storage and no credential. It shares qm's public origin, so
the browser's host-only `portal_session` cookie reaches it. On every request it:

1. asks qm who the cookie belongs to (`GET <qm>/me`, the browser alias of
   `GET /v1/web/me`) and maps the answer to one tenant-bound session;
2. asks qm which artifact bundles the viewer may read
   (`GET <qm>/api/files?q=.briefing.tar`);
3. reads one bundle (`GET <qm>/api/files/:id/content`), verifies it as a
   `harbor.briefing-artifact/1` artifact, and renders the manifest;
4. serves each declared `content/<path>` byte for byte under a sandbox CSP.

qm applies its own tenant binding and artifact share grants, so a viewer cannot
read an artifact they were not granted. The reader never holds a token and
never keeps content after the request.

## Routes

| Route | Auth | Purpose |
|---|---|---|
| `GET /reader` | — | `308` to `/reader/` |
| `GET /reader/` | qm session | the published briefings this viewer may read |
| `GET /reader/b/:artifactId` | qm session | one verified artifact, rendered |
| `GET /reader/b/:artifactId/content/<path>` | qm session | one declared artifact file |
| `GET /reader/reader.css` | — | the reader stylesheet |
| `GET /reader/healthz` | — | content-free liveness |

Every page is server-rendered, no-store, noindex and strict-CSP. A brief is
framed in an opaque-origin sandbox (`sandbox=""` static, `sandbox="allow-scripts"`
without `allow-same-origin` interactive), so a bundle's HTML never shares the
reader's origin or cookies.

## Run and test

```bash
cd web
pnpm test -- reader          # 17 tests, no qm and no host
pnpm reader:serve            # needs READER_QM_ORIGIN and READER_TENANT_ID
```

The reader source is plain TypeScript with no runtime dependency: Node 26's type
stripping runs it directly (`node web/reader/main.ts`), so the deployment needs
the pinned checkout and Node 26, not a `pnpm install`. The unit and edge block
are in `harbor-initiative/helm-platform-deploy` (`services/briefing-reader/`).

## SSO at the pin, and the gap that stays open

qm's built-in broker (`plugins/auth`) is a **single-client** OIDC
authorization server at `@yc-software/qm` 0.1.18: one `AUTH_CLIENT_ID`,
`AUTH_CLIENT_SECRET` and `AUTH_REDIRECT_URI`, checked with a constant-time
compare on `/authorize` and `/token`. A second OIDC client for the reader is a
qm change, not a deployment option. v0 therefore reuses the portal session
exactly as qm's own deployment surfaces do, and records the second-client path
as host-wave work. `docs/briefing-reader.md` carries the shape and the evidence.

## Limits (v0)

- One tenant per reader deployment (`READER_TENANT_ID`). Multi-tenant host
  binding needs the qm session tenant exposed, which `/me` does not do at the
  pin.
- No annotations, notes, read state, collections, full-text search or saved
  views. Those need reader-owned tables, and every one of them must carry
  `tenant_id` + `scope_id`.
- No content origin. The content route shares qm's origin and relies on the CSP
  sandbox. The portal's cookieless second origin remains the parity target.
- No share expiry or revocation. The reader only displays qm artifact grants;
  standing grants have none.
- No cache. Every read fetches and verifies the bundle again.

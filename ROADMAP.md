# Roadmap

Briefing Portal is at `v0.1.0-rc.4`, a public preview. The portal runs no model; it is
the self-hosted library where agent output becomes a reviewable, retrievable
team record.

This file is the short version. The detailed outcome list, shipped inventory,
and status definitions live in [docs/roadmap.md](docs/roadmap.md). The project
does not publish delivery dates.

## Current release: v0.1.0-rc.4

The shipped product covers the full loop:

- Agents submit drafts and immutable changesets through a scoped REST API or the
  MCP server.
- Owners review readable diffs in the Workbench, publish, request changes, or
  approve a payload-bound action.
- Members find published work through the library index, search, collections,
  and a cited Ask path, then read it in an immersive reader on phone or desktop.
- Operators configure brand, access, materials, the import gate, projection,
  keys, approvals, and audit without editing code.

## Next

Direction, not a schedule:

- **Remote MCP peers, A2A endpoints, and outbound webhooks** with explicit
  policy, retries, and visible failures.
- **Interactive answers** on the existing isolated content origin, with
  citations attached to the answer.
- **Operations at scale**: readiness and delivery alerts, audit export, and
  retention controls.
- **SSO and SCIM** for instances with a central identity provider.

## Not planned

- Multi-tenant billing or a shared database inside one instance.
- A portal-operated chat interface or model provider.
- A WYSIWYG editor for agent HTML.
- CUI handling.
- Per-customer code forks.

## How to contribute direction

Open an issue or discussion with the problem and the outcome you need. The
project favours changes that improve retrieval, reading, review, or the security
boundary without putting a model in the portal.

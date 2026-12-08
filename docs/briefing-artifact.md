# Briefing artifact export

Status: new in the unreleased tree. The portal reader, the share links and the
hosted URLs do not change.

A **briefing artifact** is one portable copy of an item and its immutable
changeset: the catalogue record, the exact bytes the changeset declares, one
manifest, and one checksum file. The export is deterministic, so the same item
and changeset always produce the same artifact id and the same archive bytes.

The artifact is the handoff unit for a platform scope. Deployment-owned tooling
in the HARBOR `helm-platform-deploy` repository (`services/briefing-publish`)
verifies it and publishes it into a qm scope. This repository owns the content
model and the export; it does not own the publish action.

## The export command

```bash
cd web
MIGRATE_DATABASE_URL=postgres://... pnpm export:briefing --slug <slug>
```

The command runs one `read only` transaction under `ingest_runtime` (or the
role that `--database-role` names), reads the item and its current changeset,
reads every declared blob from the configured storage driver, checks every
digest, writes the artifact, and verifies the written artifact before it
prints the result.

| Option | Meaning |
|---|---|
| `--slug <slug>` | Required. The item to export. |
| `--changeset <uuid>` | Export one historical changeset instead of the current one. It must belong to the item. |
| `--out <dir>` | Artifact root. Default `.briefing-artifacts/`. |
| `--bundle <path>` | Bundle path. Default `<out>/<artifact_id>.briefing.tar`. |
| `--no-bundle` | Write the directory only. |
| `--force` | Replace an existing artifact directory. |
| `--allow-draft` | Export a draft item. An archived item always refuses. |
| `--json` | Print the result as JSON, for a script. |
| `--database-url <url>` | Database connection. Default `MIGRATE_DATABASE_URL`. |
| `--database-role <role>` | Read role to assume. Default `ingest_runtime`. |

The export role must read `items` and `changesets` while RLS is forced. The
local bootstrap role `ingest_runtime` does. A deployment that does not have
that role must grant an equivalent read role; the export never writes.

Storage comes from the normal instance configuration: `STORAGE_DRIVER`,
`STORAGE_LOCAL_ROOT`, or `BLOB_READ_WRITE_TOKEN` for `vercel-blob`.

Result:

```text
exported bf-… (3 files, 2867 bytes)
  item:      control-readiness-sample [published]
  changeset: 9f2c1d4e-…
  digest:    …
  directory: /abs/path/.briefing-artifacts/bf-…
  bundle:    /abs/path/.briefing-artifacts/bf-….briefing.tar (… bytes, sha256 …)
```

## Artifact layout

```text
bf-<32 hex>/
  briefing.json          the manifest
  CHECKSUMS.sha256       `sha256  content/<path>` lines, sorted by path
  content/
    document.html        the changeset bytes, at their declared paths
    artifact.css
    assets/scorecard.svg
```

`briefing.json` has one schema, `harbor.briefing-artifact/1`:

| Field | Content |
|---|---|
| `schema` | `harbor.briefing-artifact/1` |
| `artifact_id` | `bf-` plus the first 32 hex characters of `digest` |
| `digest` | SHA-256 of the canonical manifest core (below) |
| `item` | `slug`, `title`, `summary`, `type`, `category`, `tags`, `theme`, `interactive`, `status`, `content_kind`, `schema_version`, `entry_path`, `published_at`, `created_at` |
| `changeset` | `id`, `created_at`, and `provenance` (`run_id`, `model`, `prompt_hash`, `pattern_slug`, `pattern_version`) |
| `files` | sorted by `path`: `path`, `sha256`, `bytes`, `content_type`, `change` |
| `totals` | file count and byte count, recomputed from `files` |

The **digest** is the SHA-256 of the canonical JSON of `schema`, `item`,
`changeset` and `files` only. Canonical JSON sorts object keys, keeps array
order, writes no whitespace and refuses a non-finite number. `artifact_id`,
`digest` and `totals` are therefore not part of the hashed core. A verifier
recomputes the digest from the manifest's own fields and refuses a mismatch.

`CHECKSUMS.sha256` holds one line per file:

```text
<sha256>  content/<path>
```

Every line ends with a newline and the lines are sorted by path. A verifier
recomputes the file from the manifest and refuses any difference.

## The transport bundle

`<artifact_id>.briefing.tar` is one deterministic ustar archive of the
directory: `briefing.json`, `CHECKSUMS.sha256`, then every `content/<path>` in
sorted order. Every entry has mode `0644`, owner `root:root` and timestamp `0`,
so the archive digest is stable across machines and rebuilds. The archive
carries no owner metadata and no host state.

A publisher parses the archive, verifies the manifest, the file digests, the
byte counts and the checksum file, and refuses the bundle before any upload if
one check fails.

## What the artifact does not carry

The export is deliberately narrower than a database backup. It does not carry:

- share links, share tokens, content tokens or any token hash;
- sessions, users, agent keys, actor ids or email addresses;
- reader state: notes, annotations, read state, collections, saved views;
- approval requests, inbox events, access logs or audit rows;
- the changeset `message` field, which can quote content;
- blob keys or storage credentials.

The artifact carries the catalogue record, the immutable file manifest and the
bytes. Provenance is the changeset provenance plus the artifact digest.

## Share-link posture and the parity gap

The recorded decision is that the portal keeps its own share links for now:

- a portal share link is a hash-stored bearer credential with an expiry, an
  optional single-use rule and revocation (`docs/security.md`);
- the plaintext token is never stored, so an existing link cannot be re-derived
  or re-minted by an export;
- Tier 1 keeps the reader and the URL, so existing links keep working exactly
  as they do today.

The qm publish target is a **standing read grant** to an org, a room or a
person. It has no expiry, no single-use rule and no revocable link token. That
is a real parity gap, not an implementation detail:

| Property | Portal share link | qm artifact grant |
|---|---|---|
| Credential | 256-bit bearer token, hash-stored | scope membership or ACL grant |
| Expiry | 1-90 days, default 14 | none |
| Single use | optional | no |
| Revoke one link | yes | revoke the grant, not a link |
| Anonymous reader | yes, via the content origin | no; the reader signs in |
| Re-derive or re-mint | impossible, only the hash is stored | not applicable |

So the publish tooling must not silently replace a portal link with a standing
grant. It publishes an artifact into a scope and records the grant. Existing
portal links stay portal-owned and keep their guarantees. Closing the gap
(expiring and revocable artifact links) is later work, and it needs a decision
about whether the business sells link expiry as a feature.

## Publishing

The publish action belongs to the deployment repository so that the portal
stays a product and the platform stays the operator surface:

1. verify the bundle with the deployment verifier;
2. upload the bundle to qm Files with its SHA-256;
3. share the file to the target org, room or person with read access;
4. append two content-free events to the Helm evidence chain, using registered
   types only: `document.upload` (subject is the bundle SHA-256) and
   `artifact.create` (subject is the artifact digest and the target).

The portal reader is not cut over and no URL changes. See the deployment
repository `docs/briefing-publish.md` for the publish command, targets, chain
events and tests.

## Verification in this repository

`web/tests/briefing-artifact.test.ts` proves the contract with one real-shape
synthetic brief:

```bash
cd web
pnpm test -- briefing-artifact
```

The test covers the fixture's own digests, deterministic manifests and tar
bytes, a verified write, tampered, missing and undeclared files, a forged
digest, the draft and archived refusals, path traversal, duplicate paths and a
bad entry path, and the refusal to pack unverified bytes.

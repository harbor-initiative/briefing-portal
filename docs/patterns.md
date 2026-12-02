# Patterns and Pattern Studio

Pattern Studio is the part of Briefing Portal that gives agents a known-good
starting point. A **pattern** is a runnable HTML template with a declared slot
contract, a default material, and licensing metadata. Instead of inventing a
layout for every deliverable, an agent selects a pattern, fills its slots, and
creates a normal briefing draft.

A pattern is data. Its manifest, slot contract, body template, and scoped CSS
all live in the `patterns` table; installing a pattern does not require a blob
upload. The same rendering module produces the Studio preview, the created
item, and the copyable agent contract, so those surfaces cannot drift.

The human surfaces are:

- **Workbench → Studio** (`/workbench/studio`) — gallery of installed, public
  patterns with live previews.
- **Pattern detail** (`/workbench/patterns/<slug>`) — manifest details, material
  and light/dark preview, slot contract, and the create form.
- **Admin → Patterns** (`/admin#patterns`) — owner-only install, update, retire,
  and restore controls.

The built-in set contains twelve patterns: executive brief, status report,
incident report, slide deck, flowchart, code review, design system, research
explainer, triage board, prompt tuner, data table, and letter/memo.

## The pattern package

A pattern row has identity and display columns plus a JSONB manifest:

| Field | Meaning |
|---|---|
| `slug` | Stable identity and API path segment; `^[a-z0-9][a-z0-9-]{0,79}$` |
| `name` | Display name |
| `type` | Item type assigned to created drafts (for example `report`, `deck`, `diagram`) |
| `description` | One-line gallery description |
| `manifest` | The runnable package described below |
| `version` | Pattern version recorded in the created changeset's provenance |
| `license`, `attribution` | Rights metadata, shown in Studio and returned by the API |
| `is_public` | Whether the pattern appears in Studio and the agent API |

The manifest is the package. Required and optional fields:

| Manifest field | Required | Notes |
|---|---|---|
| `schema` | No | Manifest schema; currently `1`. Missing or non-numeric values fall back to `1` |
| `slug` | Yes | Must match the row slug for a predictable install |
| `name` | No | Defaults to the slug |
| `type` | No | One of the item types; defaults to `report` |
| `description` | No | Gallery copy |
| `version` | No | Integer >= 1; defaults to `1` |
| `license` | No | Defaults to `unknown` |
| `attribution` | No | Author or source credit |
| `defaultTheme` | No | A material slug; defaults to `ink-midnight` |
| `preview` | No | `{ "kind": "live" or "fallback", "summary": "..." }` |
| `slots` | No | Array of slot definitions; an empty contract is allowed |
| `files` | No | `[{ "path": "...", "role": "..." }]` describing the bundle roles |
| `template` | Yes to install | Static HTML with `{{slot}}` placeholders |
| `css` | No | Additional CSS, scoped under `.pattern-live` by convention |

`preview.kind` declares whether the template is expected to render (`live`) or
only a summary is available (`fallback`). Studio renders the template whenever
it is non-empty and shows “No runnable template” otherwise.

`files` is descriptive metadata for the package layout; the template and CSS
are stored inline in the manifest. There is no separate pattern bundle upload.

## Materials

A material is a content theme with tokens for surfaces, ink, accent, borders,
and typography. The eight built-in materials are:

| Slug | Name | Character |
|---|---|---|
| `atelier` | Atelier | Limewash paper, umber ink, deep blue |
| `almanac` | Almanac | Cool slate, printed sheet, magenta figures |
| `cobalt` | Cobalt | Cool near-white, blue-grey, grotesk |
| `garden` | Garden | Warm oat, deep green, quiet serif |
| `ink` | Ink | White, black, one teal |
| `console` | Console | Graphite, amber, hairlines |
| `midnight` | Midnight | Midnight blue, pale ink, sky |
| `ink-midnight` | Ink / Midnight | Ink in daylight, Midnight after dark |

The manifest chooses a default material. A caller may override it per created
item with the `theme` field, but only with one of the slugs above. Materials are
presentation only; they do not change slots, content, or the pattern type.

The created document carries light tokens at `:root` and the dark variant under
`@media (prefers-color-scheme: dark)`. Pattern CSS and the base stylesheet are
included in that document, so it remains readable outside the app.

## Slots

A slot is a named input with a format, a length limit, and optional example
text. Slot keys use `^[a-z][a-z0-9_-]{0,63}$`. Unknown caller keys are ignored;
required slots are enforced on create.

| Format | Rendering | Empty value |
|---|---|---|
| `text` | Escaped text; newlines become `<br>` | Empty |
| `paragraphs` | Blank-line-separated `<p>` blocks; single newlines become `<br>` | “Not provided.” |
| `list` | One `<li>` per non-empty line; a leading `-` or `*` is stripped | “None noted.” |
| `table` | One `<tr>` per line; cells split on a pipe character; no header row | “None noted.” |
| `code` | `<pre><code>` with escaped text | Empty |
| `date` | Escaped text | Empty |

Slot defaults: `required` is `false`; `maxLength` defaults to `20,000`; values
outside `1–200,000` when parsed also fall back to `20,000`; `label` defaults to
the key. `description` and `example` are shown in Studio and in the copyable
agent contract.

All slot values are HTML-escaped in the pattern renderer. The template itself is
static HTML; pattern rendering never evaluates JavaScript and never interpolates
a raw value.

## Authoring a pattern

### 1. Start from a manifest

Read an installed pattern to get a complete, valid example:

```bash
curl -sS https://portal.<your-domain>/api/v1/patterns/executive-brief \
  -H "Authorization: Bearer $AGENT_KEY"
```

The response includes the manifest, slots, files, version, license, and
attribution. Change the slug, name, description, and version for the new
pattern. Keep the template and CSS if they still fit.

### 2. Write the manifest

A minimal runnable pattern:

```json
{
  "schema": 1,
  "slug": "decision-memo",
  "name": "Decision memo",
  "type": "report",
  "description": "A short decision record with options, recommendation, and owner.",
  "version": 1,
  "license": "MIT",
  "attribution": "Your team",
  "defaultTheme": "ink",
  "preview": {
    "kind": "live",
    "summary": "A one-page decision record for a small group."
  },
  "slots": [
    {
      "key": "title",
      "label": "Title",
      "format": "text",
      "required": true,
      "maxLength": 120,
      "description": "The decision headline.",
      "example": "Move the release to January"
    },
    {
      "key": "context",
      "label": "Context",
      "format": "paragraphs",
      "required": true,
      "maxLength": 3000,
      "description": "Why the decision is needed.",
      "example": "The current sequence leaves no room for a rollback rehearsal."
    },
    {
      "key": "options",
      "label": "Options",
      "format": "list",
      "description": "One option per line.",
      "example": "Keep the date and accept the risk\nMove the release two weeks"
    },
    {
      "key": "recommendation",
      "label": "Recommendation",
      "format": "paragraphs",
      "required": true,
      "maxLength": 2000,
      "description": "The proposed choice.",
      "example": "Move the release two weeks and keep the rehearsal."
    }
  ],
  "files": [{ "path": "index.html", "role": "entry" }],
  "template": "<article><p class=\"p-kicker\">Decision memo</p><h1>{{title}}</h1><section><h2>Context</h2>{{context}}</section><section><h2>Options</h2>{{options}}</section><section class=\"p-callout\"><h2>Recommendation</h2>{{recommendation}}</section></article>",
  "css": ".pattern-live article{max-width:64ch;margin:0 auto;}.pattern-live section{margin-bottom:18px;}"
}
```

Template rules:

- Use `{{key}}` for every slot insertion. An unknown placeholder renders empty.
- Use the base classes `.p-kicker`, `.p-meta`, `.p-card`, `.p-grid`,
  `.p-callout`, and `.p-muted` for consistent structure.
- Scope custom CSS under `.pattern-live`; the preview and created document apply
  the base stylesheet first and the pattern stylesheet after it.
- Keep the document self-contained. There is no script support, no external
  stylesheet loader, and no package installer in the pattern path.
- Do not put secrets, private URLs, or personal data in examples; examples are
  visible in Studio and in the agent contract.

### 3. Install or update it

As the instance owner, open **Admin → Patterns**, paste the manifest JSON, review
the parsed preview (name, slug, version, type, slot count, license), and choose
**Install or update pattern**. The server parses the manifest again, requires a
non-empty template, and upserts by slug. Installed patterns are public by
default.

Limits and validation:

- The pasted manifest is limited to 512 KB.
- The slug must match the pattern slug grammar and the template must be
  non-empty.
- Installing an existing slug replaces its manifest and sets it public again.
- Increment `version` when the slot contract or template changes in a way that
  affects created output. The version is recorded with each draft created from
  the pattern.

To remove a pattern from the gallery and the agent API without deleting history,
retire it from the same registry. Retiring sets `is_public = false`, and the
action requires the slug typed as confirmation. Existing items created from the
pattern keep their content and provenance. **Restore** makes it public again.

### 4. Seed the built-in set

The built-in patterns are seeded from code:

```bash
cd web
set -a && . ./.env.local && set +a
pnpm seed
```

The seed is idempotent and upserts the twelve built-in slugs. It requires
`DATABASE_URL` for the app runtime role and an owner identity, resolved from
`PATTERN_OWNER_ID`, or from an active owner found through `AUTH_DATABASE_URL`
(optionally narrowed by `PATTERN_OWNER_EMAIL`). It takes a transaction-scoped
advisory lock, runs as the `authenticated` role, and writes under the owner RLS
policy. Run it after setup has created an owner.

### 5. Test the result

Open `/workbench/studio`, choose the pattern, switch materials and light/dark,
fill the form, and create a draft. Then verify the agent path with the API
below. A pattern with no template is still visible for its contract but the
create action refuses it with `409 conflict`.

## Agent API

Pattern endpoints require an owner-created bearer key. The instance must have
agent access enabled. The REST surface is:

| Method | Path | Scope | Purpose |
|---|---|---|---|
| `GET` | `/api/v1/patterns` | `read` | List public patterns with manifests |
| `GET` | `/api/v1/patterns/{slug}` | `read` | Get one public pattern with manifest and files |
| `POST` | `/api/v1/patterns/{slug}/create` | `content` | Render the pattern and create a draft changeset |

`publish: true` on the create request additionally requires the `publish`
scope. The created item belongs to the calling key's owner account and follows
the normal item access rules.

### List and get

```bash
curl -sS https://portal.<your-domain>/api/v1/patterns \
  -H "Authorization: Bearer $AGENT_KEY"

curl -sS https://portal.<your-domain>/api/v1/patterns/status-report \
  -H "Authorization: Bearer $AGENT_KEY"
```

List responses are `{ "data": [ ... ] }`, ordered by name, and contain only
`is_public = true` rows. The single-pattern response returns the row or
`404 not_found`. Rows include the raw manifest and file metadata; the template
and CSS are inside the manifest.

### Create from a pattern

```bash
curl -sS -X POST \
  https://portal.<your-domain>/api/v1/patterns/status-report/create \
  -H "Authorization: Bearer $AGENT_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: 6f2b0d9e-status-2026-12-02" \
  -d '{
    "title": "Platform delivery status",
    "summary": "Weekly status for the platform group.",
    "slug": "platform-status-2026-12-02",
    "tags": ["status", "platform"],
    "theme": "atelier",
    "slots": {
      "period": "Week of 30 November 2026",
      "status": "On track",
      "owner": "Delivery lead",
      "summary": "The migration rehearsal completed. Two issues remain.",
      "accomplishments": "Rehearsed the database cutover\nClosed four security findings",
      "issues": "Vendor support response is slower than agreed",
      "next_period": "Freeze scope on 12 December\nRun the second rehearsal"
    }
  }'
```

Body fields:

| Field | Required | Notes |
|---|---|---|
| `title` | Yes | 1–200 characters; also fills the `title` slot when that slot is absent |
| `slug` | No | 1–80 characters; normal item slug rules |
| `summary` | No | Up to 2,000 characters |
| `category` | No | Up to 200 characters |
| `tags` | No | Up to 20 tags, each 1–40 characters |
| `theme` | No | A material slug; `null` uses the pattern default |
| `slots` | No | Object of slot key to string; keys up to 80, values up to 20,000 |
| `publish` | No | Boolean; requires the `publish` scope |
| `run_id`, `model`, `prompt_hash` | No | Provenance recorded on the changeset |

The item type comes from the pattern manifest, not from the request. The item is
created as a static, non-interactive changeset. A missing required slot, an
over-limit value, an unknown theme, or a missing template is rejected before any
write:

| Status | Code | Cause |
|---|---|---|
| `400` | `invalid_request` | Missing required slot, over-limit slot, unknown theme, invalid body |
| `401` | `unauthorized` | Missing, invalid, or disabled key |
| `403` | `insufficient_scope` | Key lacks `content`, or lacks `publish` for `publish: true` |
| `404` | `not_found` | Pattern is absent or not public |
| `409` | `conflict` | Pattern has no runnable template; idempotency key reused differently |

A successful create returns `201` with the new item, a changeset summary, and
the recorded pattern provenance. The item object is abridged here:

```json
{
  "data": { "id": "...", "slug": "platform-status-2026-12-02", "status": "draft" },
  "changeset": {
    "id": "...",
    "pattern_slug": "status-report",
    "pattern_version": 1,
    "status": "draft",
    "is_draft": true
  },
  "provenance": {
    "pattern_slug": "status-report",
    "pattern_version": 1,
    "changeset_id": "...",
    "run_id": null,
    "model": null,
    "prompt_hash": null
  }
}
```

Send `Idempotency-Key` on retries. Replaying the same key with the same request
returns the original result; reusing it with a different request returns
`409 conflict`.

### MCP

The MCP server at `POST /api/mcp` exposes the same pattern operations:

| Tool | Operation |
|---|---|
| `list_patterns` | List public patterns |
| `get_pattern` | Get one public pattern by `slug` |
| `create_from_pattern` | Render and create a draft from `pattern_slug` plus the same fields |

`create_from_pattern` requires `pattern_slug` and `title`; `publish: true`
requires the publish scope. The MCP wrapper calls the same REST routes, so
validation and errors are identical.

## Scope and security

Pattern access is enforced twice:

1. **API scopes.** `read` covers list/get; `content` covers create; `publish`
   is added only when the request asks to publish.
2. **Row-level security.** Public patterns are readable by members and valid
   agent keys; the owner can read and write every pattern. Only the owner role
   can insert, update, or delete pattern rows. The API filters to
   `is_public = true`, so a retired pattern is not exposed.

Rendering boundaries:

- Slot values are escaped before insertion. A caller cannot inject markup
  through a slot.
- Studio sanitizes the rendered preview with the same static-document sanitizer
  used for content, then injects it into the scoped `.pattern-live` container.
  The preview includes pattern CSS, with `</style` escaped.
- A created item is served from the cookieless content origin. Static mode uses
  `sandbox` without scripts and a CSP with `script-src 'none'`; the app session
  cookie never reaches that origin.
- Root-absolute references in static documents are rewritten to the
  token-scoped content path. Documents over the 4.5 MB buffered limit are
  refused rather than truncated.
- Installing a manifest is an owner action. Treat pattern templates as trusted
  instance content even though they are still served as static documents.

Pattern examples and contracts are readable by anyone who can read the pattern.
Do not put credentials, private endpoints, customer names, or personal data in
them.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| `That is not a valid pattern manifest` | Invalid JSON, missing/invalid `slug`, or a slot key that fails the key grammar |
| `A runnable pattern needs a body template` | Add a non-empty `template`; a contract-only pattern cannot create items |
| Create returns `Slot "<label>" is required.` | Fill every `required` slot; the title field fills only the `title` slot |
| Create returns a length error | Shorten the slot to `maxLength`; each slot declares its own limit |
| Preview says “No runnable template” | The installed manifest has an empty template |
| A pattern disappeared from Studio | It was retired (`is_public = false`); restore it in Admin → Patterns |
| `Unknown theme` | Use one of the eight material slugs or omit `theme` |
| Seed says no active owner | Complete setup first, or set `PATTERN_OWNER_ID` to the owner UUID |
| Pattern created content looks unstyled | Prefix custom selectors with `.pattern-live` and keep the base classes |

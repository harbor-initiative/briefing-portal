# Content isolation

Content isolation is the contract that lets Briefing Portal serve arbitrary
agent-authored HTML without exposing the application session or another item.
It is not optional for interactive content, and there is no same-origin
fallback for original HTML.

The implementation is split between `web/proxy.ts`,
`web/app/c/[token]/[...path]/route.ts`, `web/lib/content.ts`,
`web/lib/mime.ts` and the SQL functions in `db/migrations/`. The security
rationale is in [Security](security.md).

## The dual-origin rule

| Surface | App origin | Content origin |
|---|---|---|
| Example | `https://portal.example.com` | `https://content.example.net` |
| Owns | Sign-in, navigation, metadata, search, notes, share pages, reader chrome, token-gated PDF reader | Exact `/c` bundle bytes only |
| Session cookie | Host-only, `HttpOnly`, `SameSite=Lax`; `__Host-` over HTTPS | None |
| Share content-token cookie | Host-only `bp_content_*`, `HttpOnly`, `SameSite=Lax`, no `Domain`; carries a ten-minute content token as a 24-hour browser proof | None; no response on this host sets `Set-Cookie` |
| Paths | The application | Only `/c/<token>/<path>` |
| CORS | Same-origin app behavior | Narrow opt-in for non-document assets only |
| Scripts | Nonce-based app scripts | Interactive only, in an opaque sandbox; static has `script-src 'none'` |

The two hosts must have different hostnames and, in production, different
registrable domains. A cookie set on `portal.example.com` must not be readable
by `content.example.net`. The example hostnames are illustrative; replace the
reserved example domains with real production names. `APP_ORIGIN` and
`CONTENT_ORIGIN` are validated at startup and again at setup; a same-hostname or
same-registrable-domain pair is a configuration error, not a supported mode.

The same Next.js application can serve both hosts. Routing is by `Host`; the
content host does not initialize Auth.js, session middleware or the app CSP.

## Host routing

`web/proxy.ts` runs for app and build paths. It enforces:

1. If the request `Host` is exactly the configured content host:
   - a path matching `^/c/[A-Za-z0-9_-]{16,128}/.+$` continues to the content
     route;
   - every other path, including `/`, `/login`, `/setup`, `/api/*` and
     `/_next/static/*`, returns the uniform 404.
2. If the request is on the app host and the path is `/c` or begins with `/c/`,
   it returns the same uniform 404 before any route, CSP or session work. The app
   host never serves a content-origin `/c/*` URL.
3. Other app paths continue with the app CSP and app security headers.

The content route repeats the host check against `contentHost()`. The proxy
check is defence in depth, not the only gate. A request to any other hostname
cannot reach content bytes through the content route.

`/c`, `/c/`, `/c/<token>` and `/c/<token>/` are all 404. A token alone is not a
bundle request; the route needs a non-empty manifest path.

## Capability tokens

A content URL has the shape:

```
https://content.example.net/c/<token>/<path-inside-bundle>
```

Examples:

```
/c/9f2c.../index.html
/c/9f2c.../assets/chart.js
/c/9f2c.../assets/fonts/inter.woff2
```

Tokens are 32 random bytes encoded as unpadded base64url. The database stores
only the SHA-256 hash. A token is scoped to one item, one changeset, one mode
and, when minted for a share, one share row.

### `content_tokens`

The table includes:

- `token_hash text not null unique`
- `item_id`, `changeset_id` and optional `share_id`
- `mode` constrained to `static` or `interactive`
- `expires_at not null`
- `created_by`, `created_by_agent`, `created_at`, `revoked_at`

`share_id` is part of the implemented schema. It is null for session/agent
reads and set for share reads. A share revocation cascades to its content
tokens; `share_links_revoke_tokens()` updates them, and cleanup also revokes
tokens whose share has been revoked. A share-minted token is therefore
revocable even after it has left the app.

### Minting

`app_mint_content_token()` and the internal `app_mint_token_for_share()` mint a
ten-minute token only after the database validates:

- The item exists, is not tombstoned, and has a current changeset.
- The token mode matches `items.interactive`: a static item cannot receive an
  interactive token and an interactive item cannot receive a static one.
- A published item is readable by the caller; a draft requires owner, write or
  read authority for a preview.
- An agent key has the `interactive` scope before an interactive token is
  minted.
- A share row is live, belongs to the same item, has a live creating key, and the
  item is published. A single-use share is spent at most once.

The plaintext token is generated in SQL with `gen_random_bytes(32)`, encoded as
base64url, and inserted only as a hash. It is returned to the application once.

### Resolution

`app_resolve_content_token(token_hash, path)` returns at most one row:
`storage_key`, `content_type`, `size`, `mode`, `item_id`, `changeset_id`. It
requires:

- `revoked_at is null`;
- `expires_at > now()`;
- the item is published, or the token was minted by a user/agent for a draft
  preview;
- the item is not tombstoned;
- `items.current_changeset_id = content_tokens.changeset_id`;
- `content_tokens.mode` equals the mode implied by `items.interactive`;
- the share row is live when `share_id` is set;
- the requested path is a non-empty, relative, non-traversing exact entry in the
  changeset's `files` manifest, with a non-null `blob_key`.

Any failure yields no row. The route converts that to the uniform 404.

## Serving a bundle

`web/app/c/[token]/[...path]/route.ts` accepts only `GET` and `HEAD`. Every
other method returns the uniform 404. It then:

1. Checks the exact `Host`.
2. Checks the token against `[A-Za-z0-9_-]{16,128}` and decodes the path
   segments.
3. Rejects empty segments, `.`, `..`, slashes or backslashes inside a segment,
   NUL bytes, absolute paths and over-encoded traversal.
4. Resolves the token and exact manifest path through SQL.
5. Chooses a content type from the manifest MIME or a filename fallback,
   constrained by an allowlist. HTML, XHTML and SVG are documents; unknown
   types become `application/octet-stream` with `Content-Disposition:
   attachment`.
6. Buffers and transforms only when needed:
   - HTML and XHTML always;
   - static SVG because it is sanitized;
   - CSS because root-absolute `url()` and `@import` references are rewritten.
7. Rewrites root-absolute URLs. The sanitizer and rewriter handle `src`,
   `href`, `poster`, `cite`, `srcset`, `imagesrcset`, `xlink:href`, inline
   styles, `<style>` blocks and SVG paint-server attributes. Protocol-relative
   URLs and absolute/scheme URLs are left alone; the CSP blocks them where they
   are not allowed.
8. Injects `<base href="/c/<token>/<document-directory>/">` before any
   surviving author `<base>`, so the injected base wins. CSS URLs resolve
   relative to the stylesheet URL; root-absolute URLs have already been
   rewritten.
9. Returns the body through the content response path.

Static mode also runs a parser-based sanitizer (`sanitizeStaticDocument`) before
the base is injected. It removes `script`, `base`, `iframe`, `object`, `embed`,
`meta http-equiv="refresh"`, event-handler attributes and unsafe URL schemes;
it rejects `javascript:` URLs and strips `foreignObject` and active elements
from standalone SVG. Interactive mode does not sanitize the author document
because scripts are the point; it relies on the opaque sandbox and CSP.

The route never turns a request path into a storage key directly. The only
storage key it uses is the one returned by the database for the exact manifest
entry.

## Same-origin PDF exception

PDFs are not HTML or SVG, but browser PDF viewers commonly refuse a document
served with `sandbox`. For that reason the app also exposes:

```
https://portal.example.com/api/pdf/<token>/<path>
```

This route is intentionally limited:

- It requires the **app** host, not the content host.
- It accepts only `GET` and `HEAD`.
- It validates the token shape, decodes a safe path, resolves the same
  `content_tokens` row and exact manifest entry, and classifies the MIME.
- It refuses anything whose base type is not `application/pdf` with the uniform
  404. An allowlisted HTML, XHTML or SVG entry cannot be rendered here.
- It sets `Content-Type: application/pdf`,
  `Content-Disposition: inline`, `Referrer-Policy: no-referrer`,
  `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`.
  It sets no cookie and no CORS header. The response remains covered by the
  app-origin CSP from the proxy; the route adds no content-origin sandbox
  policy.
- It supports single byte ranges when the storage driver can seek. Private Blob
  has no range read in the SDK path and degrades to a full `200`, as the content
  route does.
- An unsatisfiable range returns `416`. An unexpected internal failure returns
  `500 PDF unavailable`.

The PDF route is an app-origin reader aid, not a second content origin. It cannot
serve active markup, and it is the only app-origin route that streams an item's
manifest bytes.

## Uniform 404

Every failure — wrong host, missing or malformed token, expired or revoked
token, wrong item, wrong mode, path outside the manifest, traversal, directory
index, unsupported method — returns the same response:

```
Status: 404
Content-Type: text/plain; charset=utf-8
Content-Disposition: inline
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Cache-Control: private, no-store
Body: "Not Found\n"
```

There is no “expired” page, “wrong item” page, token echo or distinguishing
header. The app host's `/c/*` 404 matches the content route's 404 in body,
content type and cache policy; the proxy duplicates the body so it does not load
the database and sanitizer modules just to answer the request.

An unexpected internal failure returns `500 Content unavailable` rather than
leaking a database or storage error. That is distinct from the access-control
404 and contains no token or path.

## Response headers and CSP

### Interactive content

```
Content-Security-Policy: sandbox allow-scripts; default-src 'none';
  img-src https://content.example.net data:;
  media-src https://content.example.net;
  style-src https://content.example.net 'unsafe-inline';
  script-src https://content.example.net 'unsafe-inline';
  font-src https://content.example.net data:;
  connect-src 'none'; object-src 'none';
  base-uri https://content.example.net;
  form-action 'none'; frame-ancestors https://portal.example.com
Referrer-Policy: no-referrer
X-Content-Type-Options: nosniff
Cache-Control: private, no-store
```

### Static content

The same policy with `sandbox` instead of `sandbox allow-scripts` and
`script-src 'none'`. The document has already been sanitized.

### App origin

The app proxy sets a nonce-based policy on the request and response:

```
Content-Security-Policy: default-src 'none';
  style-src 'self' 'unsafe-inline';
  script-src 'self' 'nonce-<random>' 'strict-dynamic';
  worker-src 'self'; manifest-src 'self'; connect-src 'self';
  img-src 'self' data: blob: <CONTENT_ORIGIN>;
  font-src 'self';
  media-src 'self' <CONTENT_ORIGIN>;
  frame-src <CONTENT_ORIGIN>;
  form-action 'self'; base-uri 'none'; frame-ancestors 'none';
  object-src 'none'
```

`frame-src` and the reader's media/image entries use the exact content origin,
never `'self'`. The session cookie is not available to the content origin, and
the content origin cannot frame the app.

### CORS

No CORS header is added to documents or to any response with credentials. A
non-document asset may receive:

```
Access-Control-Allow-Origin: *
Cross-Origin-Resource-Policy: cross-origin
```

This is limited to CSS, JavaScript, fonts, raster images, audio and video. HTML,
XHTML, SVG, JSON, plain text, Markdown, CSV and PDF never receive
`Access-Control-Allow-Origin`. There is no `Access-Control-Allow-Credentials`.

The narrow allowance exists because an opaque-origin sandbox fetches
`@font-face` resources and module scripts in CORS mode. It does not make the
asset public: the token is still required, and the asset is still one exact
manifest entry.

## Share links and the content origin

Share links stay on the app origin:

1. `/a/<share-token>` reads metadata through `app_share_target()`. That function
   is inert: no spend, no counters, no audit row. A preview, `HEAD` request or
   crawler cannot spend a single-use link.
2. The reader page shows an “Open briefing” form. Its `POST` goes to the app
   route, which hashes the share token and calls `app_open_share()`.
3. `app_open_share()` locks the share row, checks revocation, expiry, creating
   key liveness, item status, tombstone state and the current changeset, then:
   - spends a single-use link exactly once;
   - sets `opened_at`;
   - increments access counters and writes an `open` audit row;
   - mints a ten-minute content token with the item's required mode.
4. The app stores the content token in a host-only cookie named
   `bp_content_<first-16-hex-of-share-hash>` with value
   `v1.<expiry-epoch-seconds>.<token>`. The cookie is `HttpOnly`,
   `SameSite=Lax`, `Path=/`, `Secure` when the request is HTTPS, and has no
   `Domain`. It lives for 24 hours as the browser-possession proof; the token it
   names expires after ten minutes.
5. The reader embeds the item from the content origin. The share token is never
   sent to the content host.

A same-browser reload reuses the cookie if the token still resolves. If the
token has expired or the item's changeset moved, the reader calls the refresh
route. Refresh sends the share token hash and the hash of the cookie's content
token to `app_refresh_share_token()`. The database accepts only a matching,
non-revoked content-token row for the same share and item; an expired row is
proof for 24 hours. It mints a fresh ten-minute token, never spends the share
again, and never accepts a caller-selected mode that differs from the proof.
The cookie is host-only, so a cross-site request cannot supply it; that is the
CSRF control for refresh.

A spent single-use link can still render its metadata to the same browser after
the first open, but the reader consults the inert share state and refuses to
show the open form or content without a valid proof. A different browser cannot
open it again.

Revocation paths:

- Revoking a share marks it revoked and revokes its content tokens.
- Expiring a share is handled by cleanup, which revokes it and its tokens.
- Closing the agent gate revokes agent-created shares and their tokens.
- Revoking or deleting an agent key revokes the key's shares and tokens before
  the key row disappears.
- Unpublish, archive, delete, rollback and changeset movement invalidate token
  resolution through item status and `current_changeset_id`.

## Size, range and caching behavior

### Buffered documents

HTML, XHTML and static SVG are buffered for sanitization and URL rewriting. CSS
is buffered for URL rewriting. Any buffered response whose manifest size
exceeds `4,500,000` bytes is refused before reading with:

```
Status: 413
Content-Type: text/plain; charset=utf-8
Body: "Document exceeds the 4.5 MB buffered content limit\n"
```

The transformed result is checked again and the same 413 is returned if
sanitization or rewriting grows it beyond the cap. Nothing is silently
truncated. The limit matches the buffered response budget of the deployment
platform; it is a hard product limit, not a suggestion.

Non-document assets stream from storage and are not subject to the buffered
document cap. The hosting platform may still impose its own stream or request
limits.

### Ranges

- A single `bytes=start-end`, `bytes=start-` or `bytes=-suffix` range is
  honored.
- A malformed or multi-range header is ignored and the full representation is
  returned, which RFC 9110 permits.
- An unsatisfiable range returns `416` with `Content-Range: bytes */<size>` and
  no body.
- Buffered documents serve the requested slice with `206`.
- Local streaming assets serve ranges with `206`.
- Private Blob's SDK path does not expose a range read, so a Blob deployment
  returns the full object with `200` rather than claiming a partial response it
  cannot produce. It does not claim `Accept-Ranges: bytes` in that case.

### Caching

Every content-origin response, the uniform 404, the 413, and the share open and
refresh responses use `Cache-Control: private, no-store` because the URL
contains a capability. A shared cache must not retain the bytes.

## Operator checks

When deploying or changing this boundary, verify:

- The app and content origins are different hostnames and different registrable
  domains.
- The content host is routed to the app, whose content-host branch serves only
  `/c/*` and returns the uniform 404 for everything else.
- The content route does not initialize Auth.js or read the session cookie.
- No response on the content host sets `Set-Cookie`.
- The app CSP uses the exact content origin for `frame-src`, `img-src` and
  `media-src`.
- Unknown, expired, revoked, cross-item and wrong-mode tokens all return the same
  404 body.
- A single-use share is not spent by a page load, crawler, `HEAD` or preview.
- Static documents have no scripts; interactive documents run only inside the
  opaque `allow-scripts` sandbox.
- The app-origin PDF route serves only `application/pdf`, requires the app host,
  and returns the uniform 404 for every other manifest type.
- The content host cannot mint or set a share cookie.

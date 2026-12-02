import type { Metadata } from "next";
import { cookies } from "next/headers";
import { DocumentView } from "@/components/document-view";
import { firstParam, type SearchParams } from "@/components/params";
import { ShareSession } from "@/components/pdf-viewer";
import { hashToken, resolveContentToken } from "@/lib/content";
import { getShareState, getShareTarget } from "@/lib/queries";
import { readPublicSettings } from "@/lib/settings";
import { DEFAULT_BRAND, type Brand } from "@/lib/types";

export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ token: string }>;
  searchParams: Promise<SearchParams>;
};

export const metadata: Metadata = { title: "Shared briefing", robots: { index: false, follow: false } };

/**
 * Cookie contract shared with `app/api/share/[token]/open/route.ts` and
 * `app/api/share/[token]/refresh/route.ts`. The name carries a truncated hash
 * of the share token so separate share links do not overwrite each other. The
 * value is `v1.<expiry-epoch-seconds>.<content-token>`. The refresh route sends
 * the token's hash to `app_refresh_share_token`, which requires a matching
 * `content_tokens` row for this share (revoked rows never count; an expired row
 * remains proof for 24 hours), so the cookie cannot be forged from its shape
 * alone. The server computes the next refresh from the cookie expiry and the
 * database transaction time returned with the share metadata.
 */
const CONTENT_COOKIE_PREFIX = "bp_content_";

type ContentSession = { token: string; expiresAt: number };

function contentCookieName(shareToken: string): string {
  return `${CONTENT_COOKIE_PREFIX}${hashToken(shareToken).slice(0, 16)}`;
}

function parseContentSession(value: string | undefined): ContentSession | null {
  if (!value) return null;
  const parts = value.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return null;
  const seconds = Number(parts[1]);
  const token = parts[2];
  if (!Number.isSafeInteger(seconds) || seconds <= 0) return null;
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(token)) return null;
  return { token, expiresAt: seconds * 1000 };
}

function Unavailable({ brand, spent = false }: { brand: Brand; spent?: boolean }) {
  return (
    <main className="share-page">
      <div className="share-shell">
        <p className="meta">{brand.name}</p>
        <h1>This link is not available</h1>
        <p>
          {spent
            ? "This share link has already been used, expired, or been revoked. Ask the sender for a new one."
            : "The share link is invalid, expired, revoked, or already used. Ask the sender for a new one."}
        </p>
      </div>
    </main>
  );
}

export default async function SharePage({ params, searchParams }: Props) {
  const { token } = await params;
  const query = await searchParams;

  let brand = DEFAULT_BRAND;
  try {
    brand = (await readPublicSettings()).brand;
  } catch {
    brand = DEFAULT_BRAND;
  }

  /*
   * Previews, HEAD requests and crawlers only ever read this inert page; they
   * cannot spend a link. Only `POST /api/share/<token>/open` spends it.
   */
  // `app_share_target` returns only published, non-tombstoned items, so a draft
  // share renders the unavailable state without any title, summary or category.
  const target = await getShareTarget(token);
  if (!target) {
    return <Unavailable brand={brand} />;
  }

  // A previous explicit open left a short-lived content-token cookie. Re-read
  // it on reload; this never spends the share again.
  const store = await cookies();
  const session = parseContentSession(store.get(contentCookieName(token))?.value);
  let contentToken: string | null = null;
  let refreshInMs = 0;

  if (session && target.entryPath) {
    // Resolve once so an expired or revoked token is not rendered as content.
    const resolved = await resolveContentToken(session.token, target.entryPath);
    if (resolved) {
      contentToken = session.token;
      // Compare the cookie expiry with the database transaction time returned
      // alongside the metadata. This is a stable server timestamp, so the
      // render never calls Date.now() and hydration cannot diverge.
      const remaining = session.expiresAt - target.serverNow;
      refreshInMs =
        Number.isFinite(remaining) && remaining > 120_000 ? remaining - 60_000 : 0;
    }
  }

  /*
   * A content cookie can outlive the 10-minute token it names: the cookie is
   * the 24-hour possession proof, so a reload after expiry or after the item's
   * changeset moves must ask the refresh route for a fresh token before showing
   * the terminal unavailable state. The route clears the cookie if the proof is
   * no longer accepted; the following refresh then lands in the normal open or
   * unavailable branch.
   */
  if (!contentToken && session && target.entryPath) {
    return (
      <main className="share-page">
        <div className="share-shell">
          <header className="share-head">
            <p className="meta">{brand.name} shared briefing</p>
            <h1>{target.title}</h1>
          </header>
          <ShareSession shareToken={token} refreshInMs={0} />
          <p className="notice">Refreshing this share…</p>
        </div>
      </main>
    );
  }

  /*
   * A failed open redirects here with `?open=unavailable`, which must not
   * reveal item metadata. A valid same-browser cookie still wins: a
   * double-submitted form can fail after the first response stored a token.
   * Without one, `app_share_target` keeps returning metadata for a spent
   * single-use link so the same browser can reload after opening it, so the
   * page consults `app_share_state` (inert: no spend, counters or log) and
   * shows the neutral shell instead of title, summary and the open form.
   */
  if (!contentToken) {
    const state = await getShareState(token);
    const spent = Boolean(state?.singleUse && state?.usedAt);

    if (firstParam(query.open) === "unavailable") {
      return <Unavailable brand={brand} spent={spent} />;
    }

    if (!state || !state.live) return <Unavailable brand={brand} />;
    if (spent) return <Unavailable brand={brand} spent />;
  }

  const markdown =
    (target.mime ?? "").toLowerCase().includes("markdown") ||
    Boolean(target.entryPath && /\.md$/i.test(target.entryPath));

  return (
    <main className="share-page">
      <div className="share-shell">
        <header className="share-head">
          <p className="meta">{brand.name} shared briefing</p>
          <h1>{target.title}</h1>
          {target.summary ? <p className="lede">{target.summary}</p> : null}
          <p className="meta">
            {target.category ? <span>{target.category}</span> : null}
            <span>{target.type.replace("-", " ")}</span>
            {target.interactive ? <span className="badge">Interactive</span> : null}
          </p>
        </header>

        {contentToken ? (
          <>
            <ShareSession shareToken={token} refreshInMs={refreshInMs} />
            <DocumentView
              title={target.title}
              entryPath={target.entryPath}
              mime={target.mime}
              files={target.files}
              interactive={target.interactive}
              contentToken={contentToken}
              view={markdown ? "reader" : "original"}
            />
          </>
        ) : target.entryPath ? (
          <section className="share-open" aria-labelledby="open-title">
            <h2 id="open-title" className="section-title">
              Read this briefing
            </h2>
            <p>
              Opening the briefing loads the document from the separate content origin. The link is
              not spent by previews or by this page.
            </p>
            <form
              method="post"
              action={`/api/share/${encodeURIComponent(token)}/open`}
              className="share-open__form"
            >
              <button className="btn btn--primary" type="submit">
                Open briefing
              </button>
            </form>
          </section>
        ) : (
          <div className="notice">This briefing has no readable document.</div>
        )}

        <footer className="meta share-foot">
          Shared from {brand.name}. This page does not require an account.
        </footer>
      </div>
    </main>
  );
}

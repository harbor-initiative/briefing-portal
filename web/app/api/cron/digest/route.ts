import { createHash, timingSafeEqual } from "node:crypto";
import { Resend } from "resend";
import {
  digestEmailEnabled,
  enqueueDigestEvents,
  filterVisibleDigestEvents,
  findOwnerId,
  markDigestEmailSent,
  readDigestEmailConfig,
  savedDigestSections,
  type DigestEmailConfig,
  type DigestEvent,
  type SavedDigestSection,
} from "@/lib/digest";
import { authQuery } from "@/lib/db";
import { normalizeEmail } from "@/lib/email";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_RECIPIENTS = 50;
const MAX_EMAIL_EVENTS = 20;

type EmailOutcome =
  | { status: "sent"; recipients: number }
  | { status: "skipped"; reason: "credentials_missing" | "disabled" | "no_owner" | "no_events" | "no_recipients" };

/**
 * The route has no user session. Require the deploy secret; a missing or
 * malformed secret is a 404, not an "open in development" branch.
 */
function authorized(request: Request): boolean {
  const secret = process.env.CRON_SECRET?.trim();
  if (!secret) return false;
  const header = request.headers.get("authorization");
  if (!header) return false;

  const expected = createHash("sha256").update(`Bearer ${secret}`).digest();
  const actual = createHash("sha256").update(header).digest();
  return timingSafeEqual(expected, actual);
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function appLink(href: string | null): string | null {
  if (!href) return null;
  const origin = (process.env.APP_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return origin ? `${origin}${href}` : null;
}

function eventHtml(event: DigestEvent): string {
  const link = appLink(event.href);
  const title = link
    ? `<a href="${escapeHtml(link)}">${escapeHtml(event.title)}</a>`
    : escapeHtml(event.title);
  return `<li><p>${title}</p>${event.summary ? `<p>${escapeHtml(event.summary)}</p>` : ""}</li>`;
}

function eventText(event: DigestEvent): string {
  const link = appLink(event.href);
  return [`- ${event.title}`, event.summary, link].filter(Boolean).join("\n  ");
}

function sectionHtml(section: SavedDigestSection): string {
  const link = appLink(section.href);
  const heading = link
    ? `<a href="${escapeHtml(link)}">${escapeHtml(section.name)}</a>`
    : escapeHtml(section.name);
  return `<h2>${heading}</h2><ul>${section.events.map(eventHtml).join("")}</ul>`;
}

function sectionText(section: SavedDigestSection): string {
  const link = appLink(section.href);
  return [
    section.name,
    ...section.events.map(eventText),
    link,
  ].filter(Boolean).join("\n");
}

function emailBodies(
  events: readonly DigestEvent[],
  sections: readonly SavedDigestSection[] = [],
): { html: string; text: string } {
  return {
    html: `<h1>What's new</h1><ul>${events.map(eventHtml).join("")}</ul>${sections
      .map(sectionHtml)
      .join("")}`,
    text: [
      "What's new",
      ...events.map(eventText),
      ...sections.flatMap((section) => ["", sectionText(section)]),
    ].join("\n\n"),
  };
}

async function sendEmail(
  config: DigestEmailConfig,
  events: readonly DigestEvent[],
  since: Date,
): Promise<number> {
  const recipients = await authQuery<{ id: string; email: string | null }>(
    `select id, email from users
      where status = 'active' and email is not null and email <> ''
      order by created_at asc
      limit $1`,
    [MAX_RECIPIENTS],
  );

  const addresses = new Map<string, string>();
  for (const row of recipients) {
    const email = normalizeEmail(row.email);
    if (email) addresses.set(email, row.id);
  }
  if (addresses.size === 0) return 0;

  const shown = events.slice(0, MAX_EMAIL_EVENTS);
  const resend = new Resend(config.apiKey);
  let sent = 0;

  for (const [email, userId] of addresses) {
    let sections: SavedDigestSection[] = [];
    try {
      sections = await savedDigestSections(userId, since);
    } catch (error) {
      // The personal sections are additive. Keep the shared digest usable if
      // one member's saved-view query fails under RLS.
      console.error("saved-view digest sections unavailable", error);
    }
    const body = emailBodies(shown, sections);
    const batch = createHash("sha256")
      .update(
        [
          userId,
          ...shown.map((event) => event.id),
          ...sections.flatMap((section) => [
            section.id,
            ...section.events.map((event) => event.id),
          ]),
        ].join("\n"),
      )
      .digest("hex")
      .slice(0, 32);
    const recipient = createHash("sha256").update(email).digest("hex").slice(0, 16);
    const result = await resend.emails.send(
      {
        from: config.from,
        to: email,
        subject: "What's new",
        html: body.html,
        text: body.text,
      },
      { idempotencyKey: `digest-${batch}-${recipient}` },
    );
    if (result.error) {
      throw new Error(`Resend rejected a digest email: ${result.error.name}`);
    }
    sent += 1;
  }

  return sent;
}

async function runDigest(): Promise<{
  added: number;
  total: number;
  email: EmailOutcome;
}> {
  const ownerId = await findOwnerId();
  if (!ownerId) {
    return { added: 0, total: 0, email: { status: "skipped", reason: "no_owner" } };
  }

  const queued = await enqueueDigestEvents(ownerId);
  const config = readDigestEmailConfig();
  if (!config) {
    return {
      added: queued.added,
      total: queued.feed.events.length,
      email: { status: "skipped", reason: "credentials_missing" },
    };
  }
  if (!digestEmailEnabled()) {
    return {
      added: queued.added,
      total: queued.feed.events.length,
      email: { status: "skipped", reason: "disabled" },
    };
  }

  // The first run only sends the last day, not the whole stored feed. A
  // retry after a failed send sees the same window because `lastEmailAt` is
  // not advanced until every recipient succeeds.
  const now = Date.now();
  const since = queued.feed.lastEmailAt
    ? Date.parse(queued.feed.lastEmailAt)
    : now - DAY_MS;
  const pending = queued.feed.events.filter((event) => {
    const at = Date.parse(event.createdAt);
    return Number.isFinite(at) && at > since;
  });

  // The stored feed can retain an item that was unpublished after enqueueing.
  // Re-check current publication state before any recipient sees the payload.
  const visible = await filterVisibleDigestEvents(ownerId, pending);
  if (visible.length === 0) {
    return {
      added: queued.added,
      total: queued.feed.events.length,
      email: { status: "skipped", reason: "no_events" },
    };
  }

  const recipients = await sendEmail(config, visible, new Date(since));
  if (recipients === 0) {
    return {
      added: queued.added,
      total: queued.feed.events.length,
      email: { status: "skipped", reason: "no_recipients" },
    };
  }

  await markDigestEmailSent(ownerId, new Date());
  return {
    added: queued.added,
    total: queued.feed.events.length,
    email: { status: "sent", recipients },
  };
}

export async function GET(request: Request): Promise<Response> {
  if (!authorized(request)) {
    return new Response("Not found", {
      status: 404,
      headers: { "Cache-Control": "no-store" },
    });
  }

  try {
    const result = await runDigest();
    return Response.json(
      { ok: true, ...result },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("digest failed", error);
    return Response.json(
      { ok: false },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}

export const POST = GET;

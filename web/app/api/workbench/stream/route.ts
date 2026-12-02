import { withUser } from "@/lib/db";
import { getSessionUser } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const TICK_MS = 5_000;
const MAX_OPEN_MS = 45_000;

type Snapshot = {
  inbox: string | null;
  changesets: string | null;
  approvals: string | null;
};

async function snapshot(userId: string): Promise<Snapshot> {
  return withUser(userId, async (client) => {
    const result = await client.query<Snapshot>(
      `select
         (select max(created_at)::text from inbox_events) as inbox,
         (select max(created_at)::text from changesets) as changesets,
         (select max(coalesce(decided_at, requested_at))::text from approval_requests) as approvals`,
    );
    return result.rows[0] ?? { inbox: null, changesets: null, approvals: null };
  });
}

function frame(event: string, data: unknown): Uint8Array {
  return new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

/**
 * Real, owner-only Workbench change stream. It carries no feed content: it only
 * tells the existing server-rendered queue that its authoritative data changed,
 * so the client refreshes through the normal RLS-scoped page. The stream closes
 * after 45 seconds and EventSource reconnects; no write or background state is
 * created.
 */
export async function GET(request: Request) {
  const user = await getSessionUser();
  if (!user || !user.isOwner) {
    return new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  }

  let timer: ReturnType<typeof setInterval> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let last: Snapshot | null = null;
      let closed = false;
      const started = Date.now();

      const close = () => {
        if (closed) return;
        closed = true;
        if (timer) clearInterval(timer);
        controller.close();
      };

      controller.enqueue(frame("ready", { connected: true }));
      try {
        last = await snapshot(user.id);
      } catch {
        controller.enqueue(frame("unavailable", { connected: false }));
        close();
        return;
      }

      timer = setInterval(() => {
        if (Date.now() - started >= MAX_OPEN_MS || request.signal.aborted) {
          close();
          return;
        }
        void snapshot(user.id)
          .then((next) => {
            if (closed) return;
            if (
              last &&
              (next.inbox !== last.inbox ||
                next.changesets !== last.changesets ||
                next.approvals !== last.approvals)
            ) {
              controller.enqueue(frame("changed", { at: new Date().toISOString() }));
            }
            last = next;
          })
          .catch(() => close());
      }, TICK_MS);

      request.signal.addEventListener("abort", close, { once: true });
    },
    cancel() {
      if (timer) clearInterval(timer);
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

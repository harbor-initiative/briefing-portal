import type { PoolClient } from "pg";
import { withAgent, withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";

/**
 * Append-only agent-run activity. These rows are evidence, not a task queue and
 * not a replacement for changesets. A run groups explicit agent-emitted events
 * under a caller-supplied run id.
 */

export const AGENT_RUN_KINDS = [
  "started",
  "step",
  "draft",
  "approval",
  "completed",
  "failed",
  "message",
] as const;
export type AgentRunKind = (typeof AGENT_RUN_KINDS)[number];

export type AgentRunEvent = {
  id: string;
  agentKeyId: string;
  agentName: string | null;
  runId: string;
  kind: AgentRunKind;
  itemId: string | null;
  itemSlug: string | null;
  itemTitle: string | null;
  message: string;
  payload: Record<string, unknown>;
  createdAt: string;
};

export type AgentRunSummary = {
  runId: string;
  agentKeyId: string;
  agentName: string | null;
  eventCount: number;
  firstAt: string;
  lastAt: string;
  lastKind: AgentRunKind;
  lastMessage: string;
  itemSlug: string | null;
  itemTitle: string | null;
};

type RunRow = {
  id: string;
  agent_key_id: string;
  agent_name: string | null;
  run_id: string;
  kind: string;
  item_id: string | null;
  item_slug: string | null;
  item_title: string | null;
  message: string;
  payload: unknown;
  created_at: Date;
};

type Actor = { kind: "agent" | "user"; id: string };

const KIND_SET: Readonly<Record<string, AgentRunKind>> = Object.fromEntries(
  AGENT_RUN_KINDS.map((kind) => [kind, kind]),
);

function asKind(value: string): AgentRunKind {
  return KIND_SET[value] ?? "message";
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : value;
}

function mapEvent(row: RunRow): AgentRunEvent {
  return {
    id: row.id,
    agentKeyId: row.agent_key_id,
    agentName: row.agent_name,
    runId: row.run_id,
    kind: asKind(row.kind),
    itemId: row.item_id,
    itemSlug: row.item_slug,
    itemTitle: row.item_title,
    message: row.message,
    payload: record(row.payload),
    createdAt: iso(row.created_at),
  };
}

const EVENT_SELECT = `
  select e.id, e.agent_key_id, k.name as agent_name, e.run_id, e.kind,
         e.item_id, i.slug as item_slug, i.title as item_title,
         e.message, e.payload, e.created_at
    from agent_run_events e
    left join agent_keys k on k.id = e.agent_key_id
    left join items i on i.id = e.item_id
`;

function runAs<T>(
  actor: Actor,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return actor.kind === "agent"
    ? withAgent(actor.id, work)
    : withUser(actor.id, work);
}

export async function appendAgentRunEvent(
  agentKeyId: string,
  input: {
    runId: string;
    kind: AgentRunKind;
    itemId?: string | null;
    message?: string;
    payload?: Record<string, unknown>;
  },
): Promise<AgentRunEvent> {
  const runId = input.runId.trim();
  if (!runId || runId.length > 200) throw ApiError.fromCode("invalid_request", "Invalid run id.");
  if (!KIND_SET[input.kind]) throw ApiError.fromCode("invalid_request", "Invalid run event kind.");
  const message = (input.message ?? "").trim().slice(0, 4000);
  const payload = input.payload ?? {};
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > 32 * 1024) {
    throw ApiError.fromCode("invalid_request", "Run event payload is too large.");
  }

  return withAgent(agentKeyId, async (client) => {
    const inserted = await client.query<{ id: string }>(
      `insert into agent_run_events
         (agent_key_id, run_id, kind, item_id, message, payload)
       values ($1::uuid, $2, $3, $4::uuid, $5, $6::jsonb)
       returning id`,
      [agentKeyId, runId, input.kind, input.itemId ?? null, message, JSON.stringify(payload)],
    );
    const row = await client.query<RunRow>(
      `${EVENT_SELECT} where e.id = $1::uuid limit 1`,
      [inserted.rows[0]!.id],
    );
    const saved = row.rows[0];
    if (!saved) throw new Error("run event was not written");
    return mapEvent(saved);
  });
}

export async function listAgentRuns(
  actor: Actor,
  limit = 20,
): Promise<AgentRunSummary[]> {
  const capped = Math.max(1, Math.min(100, Math.trunc(limit)));
  return runAs(actor, async (client) => {
    const result = await client.query<RunRow>(
      `${EVENT_SELECT}
       order by e.created_at desc, e.id desc
       limit $1`,
      [Math.min(1000, capped * 20)],
    );
    const groups = new Map<string, AgentRunSummary>();
    for (const row of result.rows) {
      const key = `${row.agent_key_id}:${row.run_id}`;
      const existing = groups.get(key);
      if (existing) {
        existing.eventCount += 1;
        if (!existing.itemSlug && row.item_slug) {
          existing.itemSlug = row.item_slug;
          existing.itemTitle = row.item_title;
        }
      } else {
        groups.set(key, {
          runId: row.run_id,
          agentKeyId: row.agent_key_id,
          agentName: row.agent_name,
          eventCount: 1,
          firstAt: iso(row.created_at),
          lastAt: iso(row.created_at),
          lastKind: asKind(row.kind),
          lastMessage: row.message,
          itemSlug: row.item_slug,
          itemTitle: row.item_title,
        });
      }
    }
    return [...groups.values()]
      .sort((left, right) => Date.parse(right.lastAt) - Date.parse(left.lastAt))
      .slice(0, capped);
  });
}

export async function getAgentRun(
  actor: Actor,
  runId: string,
  limit = 200,
): Promise<AgentRunEvent[]> {
  const capped = Math.max(1, Math.min(500, Math.trunc(limit)));
  return runAs(actor, async (client) => {
    const result = await client.query<RunRow>(
      `${EVENT_SELECT}
       where e.run_id = $1
       order by e.created_at asc, e.id asc
       limit $2`,
      [runId, capped],
    );
    return result.rows.map(mapEvent);
  });
}

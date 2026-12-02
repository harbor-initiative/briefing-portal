import { z } from "zod";
import {
  actorFromAgent,
  createBriefingWithClient,
  type Actor,
  type BriefingInput,
} from "@/lib/briefings";
import { withAgent, withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";
import type { AgentIdentity } from "@/lib/types";

/**
 * Cited answer envelope.
 *
 * The answer is durable text plus citations; it is not a chat transcript. When
 * an answer needs scripted UI, `html` creates an ordinary interactive item on
 * the existing content origin, and the answer stores that item id. This keeps
 * the content boundary unchanged while making the citation attachment
 * first-class.
 */

export const ANSWER_CITATION_MAX = 20;
export const ANSWER_TEXT_MAX = 20_000;

export const citationSchema = z
  .object({
    slug: z.string().trim().min(1).max(200),
    block_id: z.string().trim().min(1).max(64).optional(),
    quote: z.string().trim().min(1).max(1000).optional(),
  })
  .strict();

export const createAnswerSchema = z
  .object({
    question: z.string().trim().min(1).max(4000),
    answer: z.string().trim().min(1).max(ANSWER_TEXT_MAX),
    citations: z.array(citationSchema).max(ANSWER_CITATION_MAX).default([]),
    html: z.string().min(1).max(8 * 1024 * 1024).optional(),
    title: z.string().trim().min(1).max(200).optional(),
    publish: z.boolean().optional(),
    run_id: z.string().trim().min(1).max(200).optional(),
    model: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type CreateAnswerInput = z.infer<typeof createAnswerSchema>;
export type AnswerCitation = z.infer<typeof citationSchema>;

export type AgentAnswer = {
  id: string;
  agentKeyId: string;
  runId: string | null;
  model: string | null;
  question: string;
  answer: string;
  citations: AnswerCitation[];
  itemId: string | null;
  itemSlug: string | null;
  itemTitle: string | null;
  createdAt: string;
};

type AnswerRow = {
  id: string;
  agent_key_id: string;
  run_id: string | null;
  model: string | null;
  question: string;
  answer: string;
  citations: unknown;
  item_id: string | null;
  item_slug: string | null;
  item_title: string | null;
  created_at: Date;
};

function parseCitations(value: unknown): AnswerCitation[] {
  const parsed = z.array(citationSchema).safeParse(value);
  return parsed.success ? parsed.data : [];
}

function mapAnswer(row: AnswerRow): AgentAnswer {
  return {
    id: row.id,
    agentKeyId: row.agent_key_id,
    runId: row.run_id,
    model: row.model,
    question: row.question,
    answer: row.answer,
    citations: parseCitations(row.citations),
    itemId: row.item_id,
    itemSlug: row.item_slug,
    itemTitle: row.item_title,
    createdAt: row.created_at.toISOString(),
  };
}

const SELECT_ANSWER = `select a.id, a.agent_key_id, a.run_id, a.model, a.question,
                              a.answer, a.citations, a.item_id, a.created_at,
                              i.slug as item_slug, i.title as item_title
                         from agent_answers a
                         left join items i on i.id = a.item_id`;

export async function createAnswer(
  agent: AgentIdentity,
  input: CreateAnswerInput,
): Promise<AgentAnswer> {
  const parsed = createAnswerSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "invalid_request",
      parsed.error.issues.map((issue) => issue.message).join("; "),
    );
  }

  return withAgent(agent.id, async (client) => {
    const citations = parsed.data.citations;
    const slugs = [...new Set(citations.map((citation) => citation.slug))];
    if (slugs.length > 0) {
      const found = await client.query<{ slug: string }>(
        "select slug from items where slug = any($1::text[]) and tombstoned_at is null",
        [slugs],
      );
      const visible = new Set(found.rows.map((row) => row.slug));
      const missing = slugs.filter((slug) => !visible.has(slug));
      if (missing.length > 0) {
        throw new ApiError(
          400,
          "invalid_request",
          `Citation is not readable by this key: ${missing.join(", ")}.`,
        );
      }
    }

    let itemId: string | null = null;
    let itemSlug: string | null = null;
    let itemTitle: string | null = null;
    if (parsed.data.html) {
      const briefing: BriefingInput = {
        title: parsed.data.title ?? parsed.data.question.slice(0, 200),
        summary: parsed.data.answer.slice(0, 2000),
        type: "answer",
        interactive: true,
        html: parsed.data.html,
        publish: parsed.data.publish === true,
        run_id: parsed.data.run_id,
        model: parsed.data.model,
      };
      const item = await createBriefingWithClient(
        client,
        actorFromAgent(agent),
        briefing,
        null,
      );
      itemId = item.id;
      itemSlug = item.slug;
      itemTitle = item.title;
    }

    const inserted = await client.query<AnswerRow>(
      `insert into agent_answers
         (agent_key_id, run_id, model, question, answer, citations, item_id)
       values ($1::uuid, $2, $3, $4, $5, $6::jsonb, $7::uuid)
       returning id, agent_key_id, run_id, model, question, answer, citations,
                 item_id, created_at, null::text as item_slug, null::text as item_title`,
      [
        agent.id,
        parsed.data.run_id ?? null,
        parsed.data.model ?? null,
        parsed.data.question,
        parsed.data.answer,
        JSON.stringify(citations),
        itemId,
      ],
    );
    const row = inserted.rows[0];
    if (!row) throw new Error("answer insert returned no row");
    return mapAnswer({ ...row, item_slug: itemSlug, item_title: itemTitle });
  });
}

export async function listAgentAnswers(
  agentId: string,
  options: { limit?: number } = {},
): Promise<AgentAnswer[]> {
  return withAgent(agentId, async (client) => {
    const result = await client.query<AnswerRow>(
      `${SELECT_ANSWER}
        where a.agent_key_id = $1::uuid
        order by a.created_at desc, a.id
        limit $2`,
      [agentId, options.limit ?? 50],
    );
    return result.rows.map(mapAnswer);
  });
}

export async function getAgentAnswer(
  agentId: string,
  answerId: string,
): Promise<AgentAnswer | null> {
  return withAgent(agentId, async (client) => {
    const result = await client.query<AnswerRow>(
      `${SELECT_ANSWER}
        where a.id = $1::uuid and a.agent_key_id = $2::uuid
        limit 1`,
      [answerId, agentId],
    );
    return result.rows[0] ? mapAnswer(result.rows[0]) : null;
  });
}

export async function listOwnerAnswers(
  ownerId: string,
  options: { limit?: number } = {},
): Promise<AgentAnswer[]> {
  return withUser(ownerId, async (client) => {
    const result = await client.query<AnswerRow>(
      `${SELECT_ANSWER}
        order by a.created_at desc, a.id
        limit $1`,
      [options.limit ?? 50],
    );
    return result.rows.map(mapAnswer);
  });
}

/** Build the interactive artifact from the same actor path used by REST. */
export async function createAnswerArtifact(
  agent: AgentIdentity,
  input: BriefingInput,
): Promise<{ id: string; slug: string; title: string }> {
  const actor: Actor = actorFromAgent(agent);
  const result = await withAgent(agent.id, (client) =>
    createBriefingWithClient(client, actor, input, null),
  );
  return { id: result.id, slug: result.slug, title: result.title };
}

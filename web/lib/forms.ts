import { z } from "zod";
import { withAgent, withUser } from "@/lib/db";
import { ApiError } from "@/lib/http";

/**
 * Structured agent-to-owner clarifications.
 *
 * The field contract is deliberately small: text, select and checkbox. That is
 * enough for clarifications and approvals without turning the Workbench into a
 * form builder. Validation lives here so the API, server action and database
 * response all use one schema.
 */

export const FORM_FIELD_TYPES = ["text", "select", "checkbox"] as const;
export const FORM_STATUSES = ["pending", "answered", "cancelled"] as const;

export type FormFieldType = (typeof FORM_FIELD_TYPES)[number];
export type FormStatus = (typeof FORM_STATUSES)[number];

export type AgentFormField = {
  key: string;
  label: string;
  type: FormFieldType;
  required: boolean;
  options?: string[];
};

export type AgentForm = {
  id: string;
  agentKeyId: string;
  runId: string | null;
  title: string;
  prompt: string;
  fields: AgentFormField[];
  status: FormStatus;
  response: Record<string, unknown> | null;
  createdAt: string;
  answeredAt: string | null;
  answeredBy: string | null;
};

const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;

export const formFieldSchema = z
  .object({
    key: z.string().trim().regex(FIELD_KEY, "Field keys must be lowercase identifiers."),
    label: z.string().trim().min(1, "Every field needs a label.").max(160),
    type: z.enum(FORM_FIELD_TYPES),
    required: z.boolean().default(false),
    options: z.array(z.string().trim().min(1).max(160)).max(20).optional(),
  })
  .strict()
  .superRefine((field, ctx) => {
    if (field.type === "select" && (!field.options || field.options.length === 0)) {
      ctx.addIssue({ code: "custom", message: "Select fields need at least one option." });
    }
    if (field.type !== "select" && field.options) {
      ctx.addIssue({ code: "custom", message: "Only select fields can carry options." });
    }
  });

export const formFieldsSchema = z
  .array(formFieldSchema)
  .min(1, "A form needs at least one field.")
  .max(8, "A form can have at most 8 fields.")
  .superRefine((fields, ctx) => {
    const seen = new Set<string>();
    for (const field of fields) {
      if (seen.has(field.key)) {
        ctx.addIssue({ code: "custom", message: `Duplicate field key: ${field.key}` });
      }
      seen.add(field.key);
    }
  });

export const createAgentFormSchema = z
  .object({
    title: z.string().trim().min(1, "Give the form a title.").max(200),
    prompt: z.string().trim().min(1, "Explain what you need.").max(4000),
    fields: formFieldsSchema,
    run_id: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export type CreateAgentFormInput = z.infer<typeof createAgentFormSchema>;

export type FormAnswer = Record<string, string | boolean>;

type AgentFormRow = {
  id: string;
  agent_key_id: string;
  run_id: string | null;
  title: string;
  prompt: string;
  fields: unknown;
  status: FormStatus;
  response: unknown;
  created_at: Date;
  answered_at: Date | null;
  answered_by: string | null;
};

function parseFields(value: unknown): AgentFormField[] {
  const parsed = formFieldsSchema.safeParse(value);
  if (!parsed.success) return [];
  return parsed.data;
}

function mapForm(row: AgentFormRow): AgentForm {
  return {
    id: row.id,
    agentKeyId: row.agent_key_id,
    runId: row.run_id,
    title: row.title,
    prompt: row.prompt,
    fields: parseFields(row.fields),
    status: row.status,
    response:
      row.response && typeof row.response === "object" && !Array.isArray(row.response)
        ? (row.response as Record<string, unknown>)
        : null,
    createdAt: row.created_at.toISOString(),
    answeredAt: row.answered_at?.toISOString() ?? null,
    answeredBy: row.answered_by,
  };
}

export async function createAgentForm(
  agentKeyId: string,
  input: CreateAgentFormInput,
): Promise<AgentForm> {
  const parsed = createAgentFormSchema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(
      400,
      "invalid_request",
      parsed.error.issues.map((issue) => issue.message).join("; "),
    );
  }

  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<AgentFormRow>(
      `insert into agent_forms (agent_key_id, run_id, title, prompt, fields)
       values ($1::uuid, $2, $3, $4, $5::jsonb)
       returning id, agent_key_id, run_id, title, prompt, fields, status,
                 response, created_at, answered_at, answered_by`,
      [
        agentKeyId,
        parsed.data.run_id ?? null,
        parsed.data.title,
        parsed.data.prompt,
        JSON.stringify(parsed.data.fields),
      ],
    );
    const row = result.rows[0];
    if (!row) throw new Error("form insert returned no row");
    return mapForm(row);
  });
}

export async function listAgentForms(
  agentKeyId: string,
  options: { status?: FormStatus; limit?: number } = {},
): Promise<AgentForm[]> {
  const limit = options.limit ?? 50;
  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<AgentFormRow>(
      `select id, agent_key_id, run_id, title, prompt, fields, status,
              response, created_at, answered_at, answered_by
         from agent_forms
        where agent_key_id = $1::uuid
          and ($2::text is null or status = $2::text)
        order by created_at desc, id
        limit $3`,
      [agentKeyId, options.status ?? null, limit],
    );
    return result.rows.map(mapForm);
  });
}

export async function getAgentForm(
  agentKeyId: string,
  formId: string,
): Promise<AgentForm | null> {
  return withAgent(agentKeyId, async (client) => {
    const result = await client.query<AgentFormRow>(
      `select id, agent_key_id, run_id, title, prompt, fields, status,
              response, created_at, answered_at, answered_by
         from agent_forms
        where id = $1::uuid and agent_key_id = $2::uuid
        limit 1`,
      [formId, agentKeyId],
    );
    return result.rows[0] ? mapForm(result.rows[0]) : null;
  });
}

export async function listOwnerForms(
  ownerId: string,
  options: { status?: FormStatus; limit?: number } = {},
): Promise<AgentForm[]> {
  const limit = options.limit ?? 50;
  return withUser(ownerId, async (client) => {
    const result = await client.query<AgentFormRow>(
      `select id, agent_key_id, run_id, title, prompt, fields, status,
              response, created_at, answered_at, answered_by
         from agent_forms
        where ($1::text is null or status = $1::text)
        order by created_at desc, id
        limit $2`,
      [options.status ?? null, limit],
    );
    return result.rows.map(mapForm);
  });
}

export async function getOwnerForm(
  ownerId: string,
  formId: string,
): Promise<AgentForm | null> {
  return withUser(ownerId, async (client) => {
    const result = await client.query<AgentFormRow>(
      `select id, agent_key_id, run_id, title, prompt, fields, status,
              response, created_at, answered_at, answered_by
         from agent_forms
        where id = $1::uuid
        limit 1`,
      [formId],
    );
    return result.rows[0] ? mapForm(result.rows[0]) : null;
  });
}

function answerValue(field: AgentFormField, raw: unknown): string | boolean | null {
  if (field.type === "checkbox") {
    return raw === "on" || raw === "true" || raw === true ? true : false;
  }
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return null;
  if (field.type === "select" && !field.options?.includes(value)) return null;
  return value.slice(0, 4000);
}

/**
 * Validate a submitted answer against the stored field contract. Returns a
 * human-readable error instead of trusting a JSON object from the client.
 */
export function validateFormAnswer(
  fields: AgentFormField[],
  input: FormAnswer,
): { response: Record<string, string | boolean> } | { error: string } {
  const response: Record<string, string | boolean> = {};
  for (const field of fields) {
    const raw = input[field.key];
    const value = answerValue(field, raw);
    if (field.type === "checkbox") {
      response[field.key] = value === true;
      if (field.required && value !== true) {
        return { error: `${field.label} must be checked.` };
      }
      continue;
    }
    if (value === null) {
      if (field.required) return { error: `${field.label} is required.` };
      continue;
    }
    response[field.key] = value;
  }
  return { response };
}

export async function answerOwnerForm(
  ownerId: string,
  formId: string,
  response: FormAnswer,
): Promise<AgentForm> {
  return withUser(ownerId, async (client) => {
    const current = await client.query<AgentFormRow>(
      `select id, agent_key_id, run_id, title, prompt, fields, status,
              response, created_at, answered_at, answered_by
         from agent_forms
        where id = $1::uuid
        for update`,
      [formId],
    );
    const row = current.rows[0];
    if (!row) throw new ApiError(404, "not_found", "The form was not found.");
    if (row.status !== "pending") {
      throw new ApiError(409, "conflict", "This form has already been answered.");
    }
    const validated = validateFormAnswer(parseFields(row.fields), response);
    if ("error" in validated) {
      throw new ApiError(400, "invalid_request", validated.error);
    }
    const updated = await client.query<AgentFormRow>(
      `update agent_forms
          set status = 'answered', response = $2::jsonb,
              answered_at = clock_timestamp(), answered_by = $3::uuid
        where id = $1::uuid
        returning id, agent_key_id, run_id, title, prompt, fields, status,
                  response, created_at, answered_at, answered_by`,
      [formId, JSON.stringify(validated.response), ownerId],
    );
    const result = updated.rows[0];
    if (!result) throw new Error("form update returned no row");
    return mapForm(result);
  });
}

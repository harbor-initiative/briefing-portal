/**
 * Agent-key containment gate (security).
 *
 * The gate is default closed: agent keys are usable only when the deploy-time
 * flag AND the database setting are both true. Nothing in this module opens the
 * gate or writes to the database; it only evaluates sources and shapes the audit
 * record that the owner action must persist.
 *
 * `AGENT_KEYS_ALLOWED` is intentionally a deploy-time switch. A database-only
 * flip, or a single environment variable, must never be enough to expose the
 * agent surface before Gate B.
 */

export const AGENT_KEYS_ENV_FLAG = "AGENT_KEYS_ALLOWED" as const;
export const AGENT_KEYS_SETTING_KEY = "agent_keys_enabled" as const;

export type GateEnvSource = Record<string, string | undefined>;

export type AgentGateState = {
  readonly envAllowed: boolean;
  /**
   * The effective instance half. Prefer the database's
   * `app_agent_keys_enabled()`, which also requires setup completion; the raw
   * `agent_keys_enabled` setting is only safe once setup is complete.
   */
  readonly instanceEnabled: boolean;
};

export type AgentGateReason =
  | "open"
  | "env_disabled"
  | "instance_disabled"
  | "both_disabled";

export type AgentGateEvaluation = {
  readonly open: boolean;
  readonly reason: AgentGateReason;
  readonly envAllowed: boolean;
  readonly instanceEnabled: boolean;
};

const TRUE_FLAGS: Readonly<Record<string, true>> = {
  "1": true,
  true: true,
  yes: true,
  on: true,
};

/**
 * Parse a gate flag. Only an explicit truthy value opens a side of the gate;
 * unknown strings, typos and numeric values stay closed.
 */
export function parseGateFlag(value: unknown): boolean {
  if (value === true) return true;
  if (typeof value !== "string") return false;
  return TRUE_FLAGS[value.trim().toLowerCase()] === true;
}

/** Read the deploy-time half. Missing or malformed means closed. */
export function readAgentKeysEnv(env: GateEnvSource = process.env): boolean {
  return parseGateFlag(env[AGENT_KEYS_ENV_FLAG]);
}

/**
 * Read the raw database setting. `instance_settings.agent_keys_enabled` is
 * JSONB and must be the JSON boolean `true`; the string "true" is a
 * misconfiguration and stays closed. The effective database half is
 * `app_agent_keys_enabled()`, which additionally requires setup completion.
 */
export function readAgentKeysSetting(value: unknown): boolean {
  return value === true;
}

export function evaluateAgentGate(state: AgentGateState): AgentGateEvaluation {
  const envAllowed = state.envAllowed === true;
  const instanceEnabled = state.instanceEnabled === true;
  if (envAllowed && instanceEnabled) {
    return { open: true, reason: "open", envAllowed, instanceEnabled };
  }
  if (!envAllowed && !instanceEnabled) {
    return { open: false, reason: "both_disabled", envAllowed, instanceEnabled };
  }
  if (!envAllowed) {
    return { open: false, reason: "env_disabled", envAllowed, instanceEnabled };
  }
  return { open: false, reason: "instance_disabled", envAllowed, instanceEnabled };
}

/**
 * Evaluate the deploy flag plus the instance half. Pass the database's
 * effective `app_agent_keys_enabled()` boolean (or the raw setting once setup
 * is complete); the result is closed unless both sides are true.
 */
export function evaluateAgentGateSources(
  env: GateEnvSource = process.env,
  settingValue: unknown = false,
): AgentGateEvaluation {
  return evaluateAgentGate({
    envAllowed: readAgentKeysEnv(env),
    instanceEnabled: readAgentKeysSetting(settingValue),
  });
}

export class GateClosedError extends Error {
  readonly code = "gate_closed" as const;
  readonly evaluation: AgentGateEvaluation;

  constructor(
    evaluation: AgentGateEvaluation,
    message = "Agent keys are closed until the agent-key gate is opened.",
  ) {
    super(message);
    this.name = "GateClosedError";
    this.evaluation = evaluation;
  }
}

export function assertAgentGateOpen(evaluation: AgentGateEvaluation): void {
  if (!evaluation.open) throw new GateClosedError(evaluation);
}

export type GateDecisionKind = "open" | "close" | "refuse";

/**
 * Audit shape for a gate decision. The owner action writes this (plus the
 * authenticated actor, the gate commit SHA and the access-log row) so a later
 * review can prove when and why the gate changed.
 */
export type GateDecisionRecord = {
  readonly gate: "agent_keys";
  readonly decision: GateDecisionKind;
  readonly open: boolean;
  readonly reason: AgentGateReason;
  readonly envAllowed: boolean;
  readonly instanceEnabled: boolean;
  readonly actorId: string | null;
  readonly gateCommitSha: string | null;
  readonly decidedAt: string;
};

export type GateDecisionInput = {
  readonly evaluation: AgentGateEvaluation;
  readonly decision: GateDecisionKind;
  readonly actorId: string | null;
  /** Required when `decision` is "open"; the commit the gate was opened on. */
  readonly gateCommitSha?: string | null;
  readonly at?: Date | string;
};

/**
 * Build the record to persist. Refuses to construct an "open" record from a
 * closed evaluation, so a stale UI cannot record a bypass as success.
 */
export function buildGateDecisionRecord(input: GateDecisionInput): GateDecisionRecord {
  if (input.decision === "open") {
    if (!input.evaluation.open) throw new GateClosedError(input.evaluation);
    if (!input.actorId) {
      throw new TypeError("actorId is required when opening the agent-key gate");
    }
    if (!input.gateCommitSha?.trim()) {
      throw new TypeError("gateCommitSha is required when opening the agent-key gate");
    }
  }

  const at = input.at instanceof Date ? input.at : input.at ? new Date(input.at) : new Date();
  if (Number.isNaN(at.getTime())) throw new TypeError("at must be a valid date");

  return {
    gate: "agent_keys",
    decision: input.decision,
    open: input.evaluation.open,
    reason: input.evaluation.reason,
    envAllowed: input.evaluation.envAllowed,
    instanceEnabled: input.evaluation.instanceEnabled,
    actorId: input.actorId,
    gateCommitSha: input.gateCommitSha?.trim() || null,
    decidedAt: at.toISOString(),
  };
}

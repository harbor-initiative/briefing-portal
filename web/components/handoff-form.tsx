"use client";

import { useActionState, useEffect, useRef } from "react";
import { createRequestAction, type FormState } from "@/app/actions";
import { MATERIALS } from "@/lib/materials";
import type { Pattern } from "@/lib/types";

const INITIAL: FormState = {};

export function HandoffForm({
  patterns,
  agentKeys,
}: {
  patterns: Pattern[];
  agentKeys: { id: string; name: string; revokedAt: string | null; expiresAt: string | null }[];
}) {
  const [state, formAction, pending] = useActionState(createRequestAction, INITIAL);
  const prompt = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (state.ok && prompt.current) prompt.current.value = "";
  }, [state.ok]);

  return (
    <form className="card handoff" action={formAction}>
      <h2 className="section-title">Request a briefing</h2>
      <p className="lede">
        This writes a request to the agent queue. It does not run a model here.
      </p>
      <div className="field">
        <label className="label" htmlFor="request-agent">
          Agent
        </label>
        <select
          className="input"
          id="request-agent"
          name="agentKeyId"
          defaultValue={agentKeys[0]?.id ?? ""}
          required
        >
          {agentKeys.length === 0 ? <option value="">Create an agent key first</option> : null}
          {agentKeys.map((key) => (
            <option key={key.id} value={key.id}>
              {key.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="label" htmlFor="request-pattern">
          Pattern
        </label>
        <select className="input" id="request-pattern" name="patternId" defaultValue="">
          <option value="">No pattern</option>
          {patterns.map((pattern) => (
            <option key={pattern.id} value={pattern.id}>
              {pattern.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="label" htmlFor="request-theme">
          Material
        </label>
        <select className="input" id="request-theme" name="theme" defaultValue="">
          <option value="">Instance default</option>
          {MATERIALS.map((material) => (
            <option key={material.slug} value={material.slug}>
              {material.name}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label className="label" htmlFor="request-prompt">
          What should the agent make?
        </label>
        <textarea
          ref={prompt}
          className="input"
          id="request-prompt"
          name="prompt"
          rows={5}
          minLength={10}
          maxLength={4000}
          required
        />
      </div>
      {state.error ? (
        <p className="inline-error" role="alert">
          {state.error}
        </p>
      ) : null}
      <button
        className="btn btn--primary"
        type="submit"
        disabled={pending || agentKeys.length === 0}
      >
        {pending ? "Sending…" : "Send request"}
      </button>
      {agentKeys.length === 0 ? (
        <p className="meta">Create an active agent key in You before queuing a request.</p>
      ) : null}
      <p className="meta" aria-live="polite">
        {state.ok ? "Request queued. It appears below until an agent picks it up." : ""}
      </p>
    </form>
  );
}

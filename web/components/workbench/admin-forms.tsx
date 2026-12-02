"use client";

import { useActionState, useState } from "react";
import { Badge, Button, InlineError } from "@brief-portal/ui";
import {
  restorePatternAction,
  retirePatternAction,
  saveAccessAction,
  saveBrandAction,
  saveHomeAction,
  saveImportGateAction,
  saveMaterialAction,
  savePatternAction,
  type AdminActionState,
} from "@/app/admin-actions";
import { normalizeEmail } from "@/lib/email";
import { MATERIALS } from "@/lib/materials";
import type { Brand, WorkbenchVisibility } from "@/lib/types";
import styles from "./workbench.module.css";
import admin from "./admin.module.css";

const INITIAL: AdminActionState = {};

function Feedback({ state }: { state: AdminActionState }) {
  if (state.error) return <InlineError>{state.error}</InlineError>;
  if (state.ok) {
    return (
      <p className={styles.ok} role="status">
        {state.ok}
      </p>
    );
  }
  return null;
}

function Preview({ children, label }: { children: React.ReactNode; label: string }) {
  return (
    <div className={admin.preview} aria-label={label}>
      <p className={admin.previewLabel}>Preview before save</p>
      {children}
    </div>
  );
}

export function BrandForm({ brand }: { brand: Brand }) {
  const [state, action, pending] = useActionState(saveBrandAction, INITIAL);
  const [draft, setDraft] = useState(brand);
  const mark = draft.mark.trim() || draft.name.trim().slice(0, 1) || "B";

  function update<K extends keyof Brand>(key: K, value: Brand[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  return (
    <form action={action} className={admin.form}>
      <div className={admin.fields}>
        <label className={styles.field}>
          <span className={styles.label}>Instance name</span>
          <input
            className={styles.select}
            name="name"
            maxLength={80}
            required
            value={draft.name}
            onChange={(event) => update("name", event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Mark</span>
          <input
            className={styles.select}
            name="mark"
            maxLength={4}
            value={draft.mark}
            onChange={(event) => update("mark", event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Favicon path or https URL</span>
          <input
            className={styles.select}
            name="favicon"
            maxLength={500}
            value={draft.favicon}
            onChange={(event) => update("favicon", event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Support email</span>
          <input
            className={styles.select}
            name="supportEmail"
            type="email"
            maxLength={320}
            value={draft.supportEmail}
            onChange={(event) => update("supportEmail", event.target.value)}
          />
        </label>
        <label className={`${styles.field} ${admin.wide}`}>
          <span className={styles.label}>Footer line</span>
          <input
            className={styles.select}
            name="footer"
            maxLength={500}
            value={draft.footer}
            onChange={(event) => update("footer", event.target.value)}
          />
        </label>
      </div>

      <Preview label="Brand preview">
        <div className={admin.brandPreview}>
          <span className={admin.brandMark} aria-hidden="true">
            {mark}
          </span>
          <strong>{draft.name || "Instance name"}</strong>
        </div>
        <p className={styles.muted}>{draft.footer || "No footer line set."}</p>
        {draft.supportEmail ? <p className={styles.muted}>Support: {draft.supportEmail}</p> : null}
      </Preview>

      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save brand"}
      </Button>
    </form>
  );
}

const VISIBILITY_COPY: Record<WorkbenchVisibility, string> = {
  owner_only: "Members do not see Workbench in navigation; the route explains it is unavailable.",
  member_requests: "Members get a request-only surface with their own replies and no owner controls.",
  member_full: "Members get the queue, studio and composer; approvals and destructive actions stay owner-only.",
};

function splitEmails(raw: string): string[] {
  const emails = raw
    .split(/[\n,]+/)
    .map((email) => normalizeEmail(email))
    .filter((email): email is string => email !== null);
  return [...new Set(emails)];
}

export function AccessForm({
  domain,
  emails,
  visibility,
}: {
  domain: string;
  emails: string[];
  visibility: WorkbenchVisibility;
}) {
  const [state, action, pending] = useActionState(saveAccessAction, INITIAL);
  const [draftDomain, setDraftDomain] = useState(domain);
  const [draftEmails, setDraftEmails] = useState(emails.join("\n"));
  const [draftVisibility, setDraftVisibility] = useState<WorkbenchVisibility>(visibility);
  const emailList = splitEmails(draftEmails);
  const normalizedDomain = draftDomain.trim().replace(/^@/, "").toLowerCase();
  const exact =
    emailList.length === 0
      ? null
      : `${emailList.length} exact ${emailList.length === 1 ? "address" : "addresses"}`;
  const domainPart = normalizedDomain ? `@${normalizedDomain}` : null;
  const accessSummary = exact
    ? domainPart
      ? `${exact} + ${domainPart}`
      : `${exact} + no domain`
    : domainPart ?? "No sign-in allowlist stored";

  return (
    <form action={action} className={admin.form}>
      <div className={admin.fields}>
        <label className={styles.field}>
          <span className={styles.label}>Allowed email domain</span>
          <input
            className={styles.select}
            name="domain"
            maxLength={253}
            placeholder="example.com"
            value={draftDomain}
            onChange={(event) => setDraftDomain(event.target.value)}
          />
          <span className={styles.muted}>
            A bare domain admits any address on it. Leave empty to admit only the exact
            addresses below.
          </span>
        </label>
        <label className={`${styles.field} ${admin.wide}`}>
          <span className={styles.label}>Allowed emails</span>
          <textarea
            className={styles.textarea}
            name="emails"
            rows={4}
            value={draftEmails}
            onChange={(event) => setDraftEmails(event.target.value)}
            placeholder={"owner@example.com\ncolleague@example.com"}
          />
          <span className={styles.muted}>
            One address per line or comma-separated. Exact addresses are admitted even when
            the domain is empty. Consumer mailbox addresses need demo mode.
          </span>
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Workbench visibility</span>
          <select
            className={styles.select}
            name="workbenchVisibility"
            value={draftVisibility}
            onChange={(event) => setDraftVisibility(event.target.value as WorkbenchVisibility)}
          >
            <option value="owner_only">Owner only</option>
            <option value="member_requests">Members can send requests</option>
            <option value="member_full">Members can use the full Workbench</option>
          </select>
        </label>
      </div>

      <Preview label="Access preview">
        <p className={styles.muted}>{accessSummary}</p>
        <p className={styles.muted}>
          {domainPart
            ? `Any address at ${domainPart} can sign in; other addresses need an exact match.`
            : "Only exact addresses can sign in; no domain is allowed."}
        </p>
        <p className={styles.muted}>{VISIBILITY_COPY[draftVisibility]}</p>
      </Preview>

      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save access"}
      </Button>
    </form>
  );
}

export function MaterialForm({ material }: { material: string }) {
  const [state, action, pending] = useActionState(saveMaterialAction, INITIAL);
  const [draft, setDraft] = useState(material || MATERIALS[0]?.slug || "ink-midnight");
  const selected = MATERIALS.find((entry) => entry.slug === draft);

  return (
    <form action={action} className={admin.form}>
      <label className={styles.field}>
        <span className={styles.label}>Instance default material</span>
        <select
          className={styles.select}
          name="material"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
        >
          {MATERIALS.map((entry) => (
            <option key={entry.slug} value={entry.slug}>
              {entry.name}
            </option>
          ))}
        </select>
      </label>
      <Preview label="Material preview">
        <p>
          <strong>{selected?.name ?? draft}</strong>
        </p>
        <p className={styles.muted}>{selected?.description ?? "No description."}</p>
        <p className={styles.muted}>
          This is the setup default. Members can override it in You; their choice wins on their
          device.
        </p>
      </Preview>
      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save material"}
      </Button>
    </form>
  );
}

function splitPrefixes(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((prefix) => prefix.trim().replace(/^\.\//, "").replace(/^\/+|\/+$/g, ""))
    .filter(Boolean);
}

export function ImportForm({ allow, deny }: { allow: string[]; deny: string[] }) {
  const [state, action, pending] = useActionState(saveImportGateAction, INITIAL);
  const [draftAllow, setDraftAllow] = useState(allow.join("\n"));
  const [draftDeny, setDraftDeny] = useState(deny.join("\n"));
  const allowList = splitPrefixes(draftAllow);
  const denyList = splitPrefixes(draftDeny);

  return (
    <form action={action} className={admin.form}>
      <div className={admin.fields}>
        <label className={styles.field}>
          <span className={styles.label}>Allowed prefixes</span>
          <textarea
            className={styles.textarea}
            name="allow"
            rows={4}
            value={draftAllow}
            onChange={(event) => setDraftAllow(event.target.value)}
            placeholder={"reports\nprojects"}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Denied prefixes</span>
          <textarea
            className={styles.textarea}
            name="deny"
            rows={4}
            value={draftDeny}
            onChange={(event) => setDraftDeny(event.target.value)}
          />
        </label>
      </div>
      <Preview label="Import gate preview">
        <p className={styles.muted}>
          {allowList.length === 0
            ? "No importer ships in the public stack; future importers will refuse until a prefix is allowed."
            : `Future importers may use: ${allowList.join(", ")}.`}
        </p>
        {denyList.length > 0 ? (
          <p className={styles.muted}>Always denied: {denyList.join(", ")}.</p>
        ) : null}
        <p className={styles.muted}>New imports still arrive as drafts.</p>
      </Preview>
      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save import gate"}
      </Button>
    </form>
  );
}

export function HomeForm({
  name,
  footer,
  material,
}: {
  name: string;
  footer: string;
  material: string;
}) {
  const [state, action, pending] = useActionState(saveHomeAction, INITIAL);
  const [draftName, setDraftName] = useState(name);
  const [draftFooter, setDraftFooter] = useState(footer);
  const [draftMaterial, setDraftMaterial] = useState(material || MATERIALS[0]?.slug || "ink-midnight");
  const selected = MATERIALS.find((entry) => entry.slug === draftMaterial);

  return (
    <form action={action} className={admin.form}>
      <p className={styles.muted}>
        The home shell shares the instance name, footer and default material with Brand and
        Appearance, so this form writes those same settings rather than a separate dead key.
      </p>
      <div className={admin.fields}>
        <label className={styles.field}>
          <span className={styles.label}>Home title</span>
          <input
            className={styles.select}
            name="name"
            maxLength={80}
            required
            value={draftName}
            onChange={(event) => setDraftName(event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Footer line</span>
          <input
            className={styles.select}
            name="footer"
            maxLength={500}
            value={draftFooter}
            onChange={(event) => setDraftFooter(event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Default material</span>
          <select
            className={styles.select}
            name="material"
            value={draftMaterial}
            onChange={(event) => setDraftMaterial(event.target.value)}
          >
            {MATERIALS.map((entry) => (
              <option key={entry.slug} value={entry.slug}>
                {entry.name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Preview label="Home preview">
        <div className={admin.homePreview}>
          <strong>{draftName || "Instance name"}</strong>
          <span className={admin.homeMaterial}>{selected?.name ?? draftMaterial}</span>
        </div>
        <p className={styles.muted}>{draftFooter || "No footer line set."}</p>
      </Preview>
      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Saving…" : "Save home shell"}
      </Button>
    </form>
  );
}

type ParsedPreview = {
  name?: unknown;
  slug?: unknown;
  type?: unknown;
  version?: unknown;
  slots?: unknown;
  license?: unknown;
  error?: string;
};

export function PatternInstallForm() {
  const [state, action, pending] = useActionState(savePatternAction, INITIAL);
  const [raw, setRaw] = useState("");
  let preview: ParsedPreview = {};
  try {
    preview = raw.trim() ? (JSON.parse(raw) as ParsedPreview) : {};
  } catch {
    preview = { error: "Not valid JSON yet." };
  }
  const slots = Array.isArray(preview.slots) ? preview.slots.length : 0;

  return (
    <form action={action} className={admin.form}>
      <label className={styles.field}>
        <span className={styles.label}>Pattern manifest (JSON)</span>
        <textarea
          className={`${styles.textarea} ${styles.contract}`}
          name="manifest"
          rows={14}
          value={raw}
          onChange={(event) => setRaw(event.target.value)}
          placeholder='{"slug":"executive-brief","name":"Executive brief",...}'
          spellCheck={false}
        />
      </label>
      <Preview label="Pattern install preview">
        {preview.error ? (
          <p className={styles.muted}>{preview.error}</p>
        ) : raw.trim() ? (
          <>
            <p>
              <strong>{String(preview.name ?? "Untitled pattern")}</strong>{" "}
              <Badge tone="neutral">{String(preview.type ?? "other")}</Badge>
            </p>
            <p className={styles.muted}>
              slug {String(preview.slug ?? "missing")} · v{String(preview.version ?? 1)} ·{" "}
              {slots} {slots === 1 ? "slot" : "slots"}
            </p>
            <p className={styles.muted}>License {String(preview.license ?? "unknown")}</p>
          </>
        ) : (
          <p className={styles.muted}>Paste a manifest to preview it. The server validates again.</p>
        )}
      </Preview>
      <Feedback state={state} />
      <Button type="submit" variant="primary" loading={pending}>
        {pending ? "Installing…" : "Install or update pattern"}
      </Button>
    </form>
  );
}

export function PatternRowActions({
  slug,
  isPublic,
}: {
  slug: string;
  isPublic: boolean;
}) {
  const [state, action, pending] = useActionState(
    isPublic ? retirePatternAction : restorePatternAction,
    INITIAL,
  );
  const [confirm, setConfirm] = useState("");

  return (
    <form action={action} className={admin.rowActions}>
      <input type="hidden" name="slug" value={slug} />
      {isPublic ? (
        <>
          <label className={styles.field}>
            <span className={styles.label}>Type {slug} to retire</span>
            <input
              className={styles.select}
              name="confirm"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
            />
          </label>
          <Button
            type="submit"
            variant="danger"
            size="sm"
            loading={pending}
            disabled={confirm !== slug}
          >
            Retire
          </Button>
        </>
      ) : (
        <Button type="submit" variant="secondary" size="sm" loading={pending}>
          Restore
        </Button>
      )}
      {state.error ? <InlineError>{state.error}</InlineError> : null}
      {state.ok ? (
        <p className={styles.ok} role="status">
          {state.ok}
        </p>
      ) : null}
    </form>
  );
}

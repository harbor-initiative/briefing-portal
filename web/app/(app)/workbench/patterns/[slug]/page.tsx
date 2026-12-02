import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { firstParam, type SearchParams } from "@/components/params";
import { BriefingError, createBriefing } from "@/lib/briefings";
import { sanitizeStaticDocument } from "@/lib/content";
import { MATERIALS, isMaterialSlug, materialFor } from "@/lib/materials";
import {
  PatternInputError,
  getPatternBySlug,
  patternAgentContract,
  renderPatternDocument,
  renderPatternPreview,
  themeStyle,
} from "@/lib/patterns";
import { getSessionUser } from "@/lib/session";
import { readSettings, workbenchAccess } from "@/lib/settings";
import { readAppearance } from "@/lib/theme";
import { AgentContract } from "@/components/workbench/agent-contract";

export const metadata: Metadata = { title: "Pattern Studio" };
export const dynamic = "force-dynamic";

type Props = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<SearchParams>;
};

function failure(slug: string, message: string): string {
  return `/workbench/patterns/${encodeURIComponent(slug)}?error=${encodeURIComponent(
    message.slice(0, 500),
  )}`;
}

async function createDraftAction(formData: FormData): Promise<void> {
  "use server";

  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!user.isOwner) redirect("/workbench");

  const slug = String(formData.get("pattern") ?? "").trim();
  const pattern = slug ? await getPatternBySlug(user.id, slug) : null;
  if (!pattern) redirect("/workbench/studio?error=Pattern+not+found");

  const title = String(formData.get("title") ?? "").trim().slice(0, 200) || pattern.name;
  const summary = String(formData.get("summary") ?? "").trim().slice(0, 2000);
  const themeRaw = String(formData.get("theme") ?? "");
  const theme = isMaterialSlug(themeRaw) ? themeRaw : pattern.manifest.defaultTheme;

  const slots: Record<string, string> = { title };
  for (const slot of pattern.manifest.slots) {
    if (slot.key === "title") continue;
    const value = formData.get(`slot:${slot.key}`);
    if (typeof value === "string") slots[slot.key] = value;
  }

  let html: string;
  try {
    html = renderPatternDocument(pattern.manifest, slots, theme).html;
  } catch (error) {
    const message =
      error instanceof PatternInputError ? error.message : "The pattern could not be rendered.";
    redirect(failure(pattern.slug, message));
  }

  let item: Awaited<ReturnType<typeof createBriefing>> | undefined;
  try {
    item = await createBriefing(
      { kind: "user", id: user.id },
      {
        title,
        summary: summary || undefined,
        type: pattern.manifest.type,
        theme,
        interactive: false,
        publish: false,
        html,
        pattern_slug: pattern.slug,
        pattern_version: pattern.version,
      },
    );
  } catch (error) {
    const message =
      error instanceof BriefingError ? error.message : "The draft could not be created.";
    redirect(failure(pattern.slug, message));
  }

  if (!item) redirect(failure(pattern.slug, "The draft could not be created."));
  redirect(`/b/${item.slug}`);
}

export default async function PatternDetailPage({ params, searchParams }: Props) {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const settings = await readSettings();
  const access = workbenchAccess(settings, user.isOwner);
  if (access === "none" || access === "requests") redirect("/workbench");

  const { slug } = await params;
  const query = await searchParams;
  const pattern = await getPatternBySlug(user.id, slug);
  if (!pattern) notFound();

  const appearance = await readAppearance();
  const requestedTheme = firstParam(query.theme);
  const requestedMode = firstParam(query.mode);
  const material = isMaterialSlug(requestedTheme)
    ? requestedTheme
    : pattern.manifest.defaultTheme;
  const mode =
    requestedMode === "dark" ? "dark" : requestedMode === "light" ? "light" : appearance.theme;
  const preview = renderPatternPreview(pattern.manifest, material, mode);
  const agentContract = patternAgentContract(pattern.manifest);
  const titleSlot = pattern.manifest.slots.find((slot) => slot.key === "title");

  let previewBody: string | null = null;
  if (pattern.manifest.template.trim()) {
    try {
      previewBody = sanitizeStaticDocument(preview.body, "html");
    } catch {
      previewBody = null;
    }
  }
  const previewCss = preview.css.replace(/<\/style/gi, "<\\/style");
  const errorMessage = firstParam(query.error).slice(0, 500);

  return (
    <div className="page">
      <p className="meta">
        <Link href="/workbench">Workbench</Link>
        <span aria-hidden="true">/</span>
        <Link href="/workbench/studio">Studio</Link>
        <span aria-hidden="true">/</span>
        <span>{pattern.name}</span>
      </p>

      <header className="page-head">
        <h1 className="page-title">{pattern.name}</h1>
        <p className="lede">{pattern.description}</p>
      </header>

      {errorMessage ? (
        <p className="inline-error" role="alert">
          {errorMessage}
        </p>
      ) : null}

      <div className="workbench">
        <section className="card" aria-labelledby="manifest-title">
          <div className="section-head">
            <h2 id="manifest-title" className="section-title">
              Manifest
            </h2>
            <span className="badge">{pattern.type}</span>
          </div>
          <dl className="details">
            <div>
              <dt>Version</dt>
              <dd>v{pattern.version}</dd>
            </div>
            <div>
              <dt>License</dt>
              <dd>{pattern.license}</dd>
            </div>
            <div>
              <dt>Attribution</dt>
              <dd>{pattern.attribution || "Not stated"}</dd>
            </div>
            <div>
              <dt>Default material</dt>
              <dd>{materialFor(pattern.manifest.defaultTheme).name}</dd>
            </div>
            <div>
              <dt>Slots</dt>
              <dd>{pattern.manifest.slots.length}</dd>
            </div>
            <div>
              <dt>Files</dt>
              <dd>
                {pattern.manifest.files.map((file) => file.path).join(", ") || "Inline manifest"}
              </dd>
            </div>
          </dl>
          {pattern.manifest.preview.summary ? (
            <p className="muted">{pattern.manifest.preview.summary}</p>
          ) : null}
        </section>

        <section aria-labelledby="preview-title">
          <div className="section-head">
            <h2 id="preview-title" className="section-title">
              Theme preview
            </h2>
            <p className="meta">
              <span>{preview.theme.name}</span>
              <span>{preview.theme.mode}</span>
            </p>
          </div>

          <nav className="chips" aria-label="Preview material">
            {MATERIALS.map((entry) => (
              <Link
                key={entry.slug}
                className="chip"
                href={`?theme=${entry.slug}&mode=${preview.theme.mode}`}
                aria-current={entry.slug === preview.theme.slug ? "page" : undefined}
              >
                {entry.name}
              </Link>
            ))}
          </nav>
          <nav className="chips" aria-label="Preview theme mode">
            <Link
              className="chip"
              href={`?theme=${preview.theme.slug}&mode=light`}
              aria-current={preview.theme.mode === "light" ? "page" : undefined}
            >
              Light
            </Link>
            <Link
              className="chip"
              href={`?theme=${preview.theme.slug}&mode=dark`}
              aria-current={preview.theme.mode === "dark" ? "page" : undefined}
            >
              Dark
            </Link>
          </nav>

          {previewBody ? (
            <div
              style={{
                ...themeStyle(preview.theme.tokens),
                marginTop: "var(--space-3)",
                overflow: "hidden",
                border: "1px solid var(--border)",
                borderRadius: "var(--radius)",
                background: "var(--p-bg)",
                color: "var(--p-fg)",
              }}
            >
              <style dangerouslySetInnerHTML={{ __html: previewCss }} />
              <div
                className="pattern-live"
                dangerouslySetInnerHTML={{ __html: previewBody }}
              />
            </div>
          ) : (
            <div className="notice">
              This pattern has no runnable preview. Its manifest and slot contract are still
              available, and the create action will refuse it rather than ship an empty page.
            </div>
          )}
        </section>

        <section className="card" aria-labelledby="slots-title">
          <div className="section-head">
            <h2 id="slots-title" className="section-title">
              Slot contract
            </h2>
            <span className="meta">
              {pattern.manifest.slots.filter((slot) => slot.required).length} required
            </span>
          </div>
          {pattern.manifest.slots.length === 0 ? (
            <p className="muted">This pattern declares no slots.</p>
          ) : (
            <ul className="plain-list">
              {pattern.manifest.slots.map((slot) => (
                <li key={slot.key}>
                  <strong>{slot.label}</strong>{" "}
                  <code>{slot.key}</code>
                  <p className="meta">
                    <span>{slot.format}</span>
                    <span>{slot.required ? "required" : "optional"}</span>
                    <span>max {slot.maxLength.toLocaleString("en-US")}</span>
                  </p>
                  {slot.description ? <p className="muted">{slot.description}</p> : null}
                </li>
              ))}
            </ul>
          )}
        </section>

        {user.isOwner ? (
          <section className="card" aria-labelledby="create-title">
            <div className="section-head">
              <h2 id="create-title" className="section-title">
                Create from pattern
              </h2>
              <p className="meta">
                <span>Draft</span>
                <span>Changeset provenance</span>
              </p>
            </div>
            <p className="muted">
              This writes a draft item with the pattern slug and version recorded on the
              changeset. Publishing stays a separate, explicit step.
            </p>
            {pattern.manifest.template.trim() ? (
              <form action={createDraftAction} className="stack">
                <input type="hidden" name="pattern" value={pattern.slug} />
                <div className="field">
                  <label className="label" htmlFor="pattern-title">
                    Draft title
                  </label>
                  <input
                    className="input"
                    id="pattern-title"
                    name="title"
                    required
                    maxLength={titleSlot?.maxLength ?? 200}
                    defaultValue={titleSlot?.example ?? pattern.name}
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="pattern-summary">
                    Summary (optional)
                  </label>
                  <textarea
                    className="input"
                    id="pattern-summary"
                    name="summary"
                    rows={2}
                    maxLength={2000}
                  />
                </div>
                <div className="field">
                  <label className="label" htmlFor="pattern-theme">
                    Material
                  </label>
                  <select
                    className="input"
                    id="pattern-theme"
                    name="theme"
                    defaultValue={pattern.manifest.defaultTheme}
                  >
                    {MATERIALS.map((entry) => (
                      <option key={entry.slug} value={entry.slug}>
                        {entry.name}
                      </option>
                    ))}
                  </select>
                </div>
                {pattern.manifest.slots
                  .filter((slot) => slot.key !== "title")
                  .map((slot) => (
                    <div className="field" key={slot.key}>
                      <label className="label" htmlFor={`slot-${slot.key}`}>
                        {slot.label}
                        {slot.required ? " (required)" : ""}
                      </label>
                      {slot.format === "text" || slot.format === "date" ? (
                        <input
                          className="input"
                          id={`slot-${slot.key}`}
                          name={`slot:${slot.key}`}
                          required={slot.required}
                          maxLength={slot.maxLength}
                          defaultValue={slot.example}
                        />
                      ) : (
                        <textarea
                          className="input"
                          id={`slot-${slot.key}`}
                          name={`slot:${slot.key}`}
                          rows={slot.format === "paragraphs" ? 4 : 3}
                          required={slot.required}
                          maxLength={slot.maxLength}
                          defaultValue={slot.example}
                        />
                      )}
                      {slot.description ? (
                        <p className="meta">{slot.description}</p>
                      ) : null}
                    </div>
                  ))}
                <button className="btn btn--primary" type="submit">
                  Create draft
                </button>
              </form>
            ) : (
              <p className="muted">
                This pattern has no runnable template, so it cannot create a draft. Restore the
                manifest template before using it.
              </p>
            )}
          </section>
        ) : (
          <p className="muted">
            Only the owner can create an item here. Ask the owner to queue an agent request from
            this pattern.
          </p>
        )}

        <section className="card" aria-labelledby="agent-title">
          <div className="section-head">
            <h2 id="agent-title" className="section-title">
              Copy for agent
            </h2>
            <span className="meta">Select all and copy</span>
          </div>
          <p className="muted">
            Send this contract to an agent with the content scope. The create call returns a draft
            changeset; add <code>publish: true</code> only for a key with the publish scope.
          </p>
          <AgentContract contract={agentContract} />
        </section>
      </div>
    </div>
  );
}

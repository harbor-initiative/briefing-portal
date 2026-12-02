import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { Badge } from "@brief-portal/ui";
import { formatDate } from "@/components/format";
import {
  AccessForm,
  BrandForm,
  HomeForm,
  ImportForm,
  MaterialForm,
  PatternInstallForm,
  PatternRowActions,
} from "@/components/workbench/admin-forms";
import { getPatternRegistry } from "@/components/workbench/data";
import { getSessionUser } from "@/lib/session";
import { readSettings } from "@/lib/settings";
import admin from "@/components/workbench/admin.module.css";
import styles from "@/components/workbench/workbench.module.css";

export const metadata: Metadata = { title: "Admin" };
export const dynamic = "force-dynamic";

const SECTIONS = [
  { id: "brand", label: "Brand" },
  { id: "access", label: "Access" },
  { id: "appearance", label: "Appearance" },
  { id: "import", label: "Import" },
  { id: "home", label: "Home" },
  { id: "patterns", label: "Patterns" },
] as const;

export default async function AdminPage() {
  const user = await getSessionUser();
  if (!user) redirect("/login");
  if (!user.isOwner) redirect("/you");

  const [settings, patterns] = await Promise.all([
    readSettings(),
    getPatternRegistry(user.id),
  ]);

  return (
    <div className={`page ${styles.page}`}>
      <header className="page-head">
        <div className={styles.headRow}>
          <div>
            <h1 className="page-title">Admin</h1>
            <p className="lede">
              Instance configuration: identity, access, appearance, import and the pattern
              registry. Each form previews before it saves; Operations holds keys and health.
            </p>
          </div>
          <div className={styles.ownerLinks}>
            <Link href="/operations">Operations</Link>
            <Link href="/you/keys">Agent keys</Link>
          </div>
        </div>
      </header>

      <nav className={styles.metaLine} aria-label="Admin sections">
        {SECTIONS.map((section) => (
          <a key={section.id} href={`#${section.id}`}>
            {section.label}
          </a>
        ))}
      </nav>

      <p className={styles.metaLine}>
        <span>Setup {settings.setupComplete ? "complete" : "incomplete"}</span>
        <span>Workbench {settings.workbenchVisibility.replace("_", " ")}</span>
        <span>{patterns.filter((pattern) => pattern.isPublic).length} public patterns</span>
      </p>

      <div className={admin.sections}>
        <section className="card" id="brand" aria-labelledby="brand-title">
          <div className="section-head">
            <h2 id="brand-title" className="section-title">
              Brand
            </h2>
            <Badge tone="neutral">Identity</Badge>
          </div>
          <BrandForm brand={settings.brand} />
        </section>

        <section className="card" id="access" aria-labelledby="access-title">
          <div className="section-head">
            <h2 id="access-title" className="section-title">
              Access
            </h2>
            <Badge tone="neutral">Members</Badge>
          </div>
          <AccessForm
            domain={settings.allowedEmailDomain}
            emails={settings.allowedEmails}
            visibility={settings.workbenchVisibility}
          />
        </section>

        <section className="card" id="appearance" aria-labelledby="appearance-title">
          <div className="section-head">
            <h2 id="appearance-title" className="section-title">
              Appearance
            </h2>
            <Badge tone="neutral">Instance default</Badge>
          </div>
          <MaterialForm material={settings.material ?? ""} />
        </section>

        <section className="card" id="import" aria-labelledby="import-title">
          <div className="section-head">
            <h2 id="import-title" className="section-title">
              Import gate
            </h2>
            <Badge tone={settings.importAllow.length === 0 ? "warning" : "neutral"}>
              {settings.importAllow.length === 0 ? "Closed" : "Open"}
            </Badge>
          </div>
          <ImportForm allow={settings.importAllow} deny={settings.importDeny} />
        </section>

        <section className="card" id="home" aria-labelledby="home-title">
          <div className="section-head">
            <h2 id="home-title" className="section-title">
              Home
            </h2>
            <Badge tone="neutral">Shared shell</Badge>
          </div>
          <HomeForm
            name={settings.brand.name}
            footer={settings.brand.footer}
            material={settings.material ?? ""}
          />
        </section>

        <section className="card" id="patterns" aria-labelledby="patterns-title">
          <div className="section-head">
            <h2 id="patterns-title" className="section-title">
              Pattern registry
            </h2>
            <p className={styles.metaLine}>
              {patterns.length} {patterns.length === 1 ? "pattern" : "patterns"}
            </p>
          </div>
          <p className={styles.muted}>
            Installing a manifest updates the same slug and makes it public. Retiring removes it
            from the Studio gallery without deleting items already created from it.
          </p>
          <PatternInstallForm />

          <div className={admin.registry}>
            {patterns.length === 0 ? (
              <p className={styles.muted}>No patterns installed yet.</p>
            ) : (
              patterns.map((pattern) => (
                <article key={pattern.id} className={admin.registryRow}>
                  <div className={admin.registryHead}>
                    <h3 className={styles.patternName}>
                      <Link href={`/workbench/patterns/${pattern.slug}`}>{pattern.name}</Link>
                    </h3>
                    <Badge tone={pattern.isPublic ? "accent" : "neutral"}>
                      {pattern.isPublic ? "Public" : "Retired"}
                    </Badge>
                  </div>
                  <p className={styles.metaLine}>
                    <span>{pattern.type}</span>
                    <span>v{pattern.version}</span>
                    <span>
                      {pattern.slotCount} {pattern.slotCount === 1 ? "slot" : "slots"}
                    </span>
                    <span>Added {formatDate(pattern.updatedAt)}</span>
                  </p>
                  {pattern.description ? (
                    <p className={styles.muted}>{pattern.description}</p>
                  ) : null}
                  <PatternRowActions slug={pattern.slug} isPublic={pattern.isPublic} />
                </article>
              ))
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

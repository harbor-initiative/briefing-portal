import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { EmptyState } from "@/components/feedback";
import { firstParam, type SearchParams } from "@/components/params";
import { parsePatternManifest, type PatternManifest } from "@/lib/patterns";
import { getPatterns } from "@/lib/queries";
import { getSessionUser } from "@/lib/session";
import { readSettings, workbenchAccess } from "@/lib/settings";
import { readAppearance } from "@/lib/theme";
import type { Pattern } from "@/lib/types";
import {
  PatternPreviewCard,
  type PatternPreviewItem,
} from "@/components/workbench/pattern-preview";
import styles from "@/components/workbench/workbench.module.css";

export const metadata: Metadata = { title: "Pattern Studio" };
export const dynamic = "force-dynamic";

function fallbackManifest(pattern: Pattern): PatternManifest {
  return {
    schema: 1,
    slug: pattern.slug,
    name: pattern.name,
    type: "other",
    description: pattern.description,
    version: pattern.version,
    license: "unknown",
    attribution: "",
    defaultTheme: "ink-midnight",
    preview: { kind: "fallback", summary: "" },
    slots: [],
    files: [],
    template: "",
    css: "",
  };
}

export default async function StudioPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const user = await getSessionUser();
  if (!user) redirect("/login");

  const settings = await readSettings();
  const access = workbenchAccess(settings, user.isOwner);
  if (access === "none" || access === "requests") redirect("/workbench");

  const [patterns, appearance] = await Promise.all([
    getPatterns(user.id),
    readAppearance(settings.material),
  ]);
  const query = await searchParams;
  const requestedMode = firstParam(query.mode);
  const mode =
    requestedMode === "dark" || (requestedMode !== "light" && appearance.theme === "dark")
      ? "dark"
      : "light";
  const gallery: PatternPreviewItem[] = patterns.map((pattern) => ({
    id: pattern.id,
    slug: pattern.slug,
    name: pattern.name,
    description: pattern.description,
    version: pattern.version,
    manifest: parsePatternManifest(pattern.manifest) ?? fallbackManifest(pattern),
  }));

  return (
    <div className={`page ${styles.page}`}>
      <p className={styles.metaLine}>
        <Link href="/workbench">Workbench</Link>
        <span aria-hidden="true">/</span>
        <span>Studio</span>
      </p>

      <header className="page-head">
        <h1 className="page-title">Pattern Studio</h1>
        <p className="lede">
          Runnable patterns with a slot contract, a default material and a copyable agent
          contract. Open one to inspect its slots or create a draft.
        </p>
      </header>

      <nav className={styles.buttonRow} aria-label="Preview theme">
        <Link
          className={styles.inlineLink}
          href="/workbench/studio?mode=light"
          aria-current={mode === "light" ? "page" : undefined}
        >
          Light preview
        </Link>
        <Link
          className={styles.inlineLink}
          href="/workbench/studio?mode=dark"
          aria-current={mode === "dark" ? "page" : undefined}
        >
          Dark preview
        </Link>
      </nav>

      <section aria-labelledby="studio-library-title">
        <div className={styles.paneHead}>
          <h2 id="studio-library-title" className={styles.paneTitle}>
            Library
          </h2>
          <p className={styles.metaLine}>
            {gallery.length} {gallery.length === 1 ? "pattern" : "patterns"}
          </p>
        </div>

        {gallery.length === 0 ? (
          <EmptyState title="No patterns installed">
            <p>
              The owner can install a manifest from Admin, or run the Pattern Studio seed, then
              reload this page.
            </p>
          </EmptyState>
        ) : (
          <div className={styles.patternGrid}>
            {gallery.map((pattern) => (
              <PatternPreviewCard key={pattern.id} pattern={pattern} mode={mode} />
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

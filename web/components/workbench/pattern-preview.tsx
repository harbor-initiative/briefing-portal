import Link from "next/link";
import { Badge } from "@brief-portal/ui";
import { sanitizeStaticDocument } from "@/lib/content";
import { materialFor } from "@/lib/materials";
import {
  renderPatternPreview,
  themeStyle,
  type PatternManifest,
} from "@/lib/patterns";
import styles from "./workbench.module.css";

export type PatternPreviewItem = {
  id: string;
  slug: string;
  name: string;
  description: string;
  version: number;
  manifest: PatternManifest;
};

/**
 * The gallery card renders the pattern's actual template with its example
 * slots. There is no colour-bar stand-in: a broken preview says so instead of
 * pretending to be content.
 */
export function PatternPreviewCard({
  pattern,
  mode,
}: {
  pattern: PatternPreviewItem;
  mode: "light" | "dark";
}) {
  const preview = renderPatternPreview(pattern.manifest, pattern.manifest.defaultTheme, mode);
  let body: string | null = null;
  if (pattern.manifest.template.trim()) {
    try {
      body = sanitizeStaticDocument(preview.body, "html");
    } catch {
      body = null;
    }
  }
  const css = preview.css.replace(/<\/style/gi, "<\\/style");
  const slots = pattern.manifest.slots.length;

  return (
    <article className={`${styles.patternCard} card`}>
      <div
        className={styles.previewFrame}
        style={{ ...themeStyle(preview.theme.tokens), background: "var(--p-bg)", color: "var(--p-fg)" }}
        aria-label={`Preview of ${pattern.name}`}
        role="img"
      >
        {body ? (
          <>
            <style dangerouslySetInnerHTML={{ __html: css }} />
            <div className="pattern-live" dangerouslySetInnerHTML={{ __html: body }} />
          </>
        ) : (
          <p className={styles.previewEmpty}>No runnable template</p>
        )}
      </div>

      <div className={styles.patternHead}>
        <h3 className={styles.patternName}>
          <Link href={`/workbench/patterns/${pattern.slug}`}>{pattern.name}</Link>
        </h3>
        <Badge tone="neutral">{pattern.manifest.type}</Badge>
      </div>
      {pattern.description ? <p className={styles.patternDescription}>{pattern.description}</p> : null}
      <p className={styles.metaLine}>
        <span>v{pattern.version}</span>
        <span>
          {slots} {slots === 1 ? "slot" : "slots"}
        </span>
        <span>{materialFor(pattern.manifest.defaultTheme).name}</span>
        <span>{pattern.manifest.license}</span>
      </p>
      <Link className={styles.cardAction} href={`/workbench/patterns/${pattern.slug}`}>
        Open in Studio
      </Link>
    </article>
  );
}
